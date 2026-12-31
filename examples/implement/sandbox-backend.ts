import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Gateway, TranscriptMessage } from '@weave/gateway';
import {
  OPEN_ENDED_TOOL_INSTRUCTIONS,
  OPEN_ENDED_TOOL_SPECS,
  executeOpenEndedAction,
  listWorkspaceFiles,
  parseNativeToolCalls,
  validateCheckArgv,
  type OpenEndedTestRunResult,
} from '../eval/open-ended-loop.ts';
import { materializeProjects } from '../eval/project-sandbox.ts';
import { applyDeterministicEdits } from '../eval/weave-adapter.ts';
import { buildCompactDiff } from './diff.ts';
import type {
  ImplementationBackend,
  ImplementationBackendHandle,
  ImplementationBackendHooks,
  ImplementationBackendOutcome,
  ImplementationCheck,
  ImplementationDiff,
  ImplementationDispatchRequest,
} from './types.ts';

function runCommand(
  cwd: string,
  argv: readonly string[],
  signal: AbortSignal,
  timeoutMs = 30_000,
): Promise<OpenEndedTestRunResult> {
  const [bin, ...args] = argv;
  if (!bin) {
    return Promise.resolve({ ok: false, outcome: 'invalid', exit: null, output: 'Missing executable' });
  }
  return new Promise((resolvePromise) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();
    const combined = AbortSignal.any([signal, controller.signal]);
    execFile(
      bin,
      args,
      {
        cwd,
        signal: combined,
        maxBuffer: 512_000,
        encoding: 'utf8',
        env: { ...process.env, NODE_NO_WARNINGS: '1' },
      },
      (error, stdout, stderr) => {
        clearTimeout(timer);
        const combinedOutput = [String(stdout || ''), String(stderr || '')].filter(Boolean).join('\n').trim();
        const clipped =
          combinedOutput.length > 2400 ? combinedOutput.slice(0, 2400) + '\n…(truncated)' : combinedOutput;
        if (!error) {
          resolvePromise({ ok: true, outcome: 'passed', exit: 0, output: clipped });
          return;
        }
        const code =
          typeof (error as { code?: unknown }).code === 'number' ? Number((error as { code: number }).code) : 1;
        resolvePromise({
          ok: false,
          outcome: combined.aborted ? 'timeout' : 'failed',
          exit: code,
          output: clipped || error.message,
        });
      },
    );
  });
}

export interface SandboxBackendOptions {
  readonly repoRoot: string;
  readonly gateway: Gateway;
  readonly actionModel: string;
  readonly maxSteps?: number;
}

export class SandboxImplementationBackend implements ImplementationBackend {
  readonly name = 'sandbox';
  readonly defaultModelLabel: string;
  readonly maxSteps: number;
  readonly supportsSteer = false;
  private readonly options: SandboxBackendOptions;

  constructor(options: SandboxBackendOptions) {
    this.options = options;
    this.defaultModelLabel = options.actionModel;
    this.maxSteps = options.maxSteps ?? 10;
  }

  async start(
    request: ImplementationDispatchRequest,
    hooks: ImplementationBackendHooks,
    signal: AbortSignal,
  ): Promise<ImplementationBackendOutcome> {
    const sandboxParent = mkdtempSync(join(tmpdir(), 'weave-impl-'));
    hooks.setHandle({
      runId: request.runId,
      clientRequestId: request.clientRequestId,
      data: { sandboxDir: sandboxParent },
    });
    const mounted = materializeProjects(sandboxParent, {
      weave: {
        source_path: this.options.repoRoot,
        stack: 'typescript',
        include_paths: ['packages', 'examples', 'package.json', 'tsconfig.json'],
        symlink_paths: ['node_modules'],
        test_argv: ['node', '--test', 'packages/tapestry/test/tapestry.test.ts'],
      },
    });
    const workspaceDir = mounted.get('weave')!.dir;
    const workspaceFiles = listWorkspaceFiles(workspaceDir, '.', 200);
    const originals = new Map<string, string>();
    const editedSet = new Set<string>();
    const checks: ImplementationCheck[] = [];
    const transcript: TranscriptMessage[] = [
      {
        role: 'user',
        content: JSON.stringify({
          task: request.prompt,
          repo_rule: 'Do not write code comments (// or /* */) in any edited file.',
          workspace_files: workspaceFiles,
        }),
      },
    ];

    let doneSummary: string | undefined;
    let latestDiffs: ImplementationDiff[] = [];
    for (let step = 1; step <= this.maxSteps; step++) {
      if (signal.aborted) return { status: 'cancelled' };
      hooks.update({ steps: step });
      const decision = await this.options.gateway(
        {
          role: 'action',
          instructions: OPEN_ENDED_TOOL_INSTRUCTIONS,
          state: { step, maxSteps: this.maxSteps },
          tools: OPEN_ENDED_TOOL_SPECS,
          messages: transcript,
        },
        signal,
      );
      if (signal.aborted) return { status: 'cancelled' };

      if (!decision.toolCalls || decision.toolCalls.length === 0) {
        doneSummary = decision.answer?.trim() || 'Completed without tool calls.';
        break;
      }

      transcript.push({
        role: 'assistant',
        content: decision.answer ?? null,
        toolCalls: decision.toolCalls,
      });

      const parsedCalls = parseNativeToolCalls(decision.toolCalls);
      for (const parsed of parsedCalls) {
        if (signal.aborted) return { status: 'cancelled' };
        if (!parsed.ok) {
          transcript.push({
            role: 'tool',
            toolCallId: parsed.id,
            name: parsed.name,
            content: JSON.stringify({ ok: false, error: parsed.error }),
          });
          continue;
        }

        if (parsed.action.tool === 'edit_file') {
          const rel = parsed.action.path.trim().replace(/^\/+/, '');
          const full = resolve(workspaceDir, rel);
          if (full.startsWith(resolve(workspaceDir) + '/') && existsSync(full) && !originals.has(rel)) {
            originals.set(rel, readFileSync(full, 'utf8'));
          }
        }

        const result = await executeOpenEndedAction(parsed.action, {
          workspaceDir,
          applyEdits: (orig, edits) => {
            const applied = applyDeterministicEdits(orig, edits);
            return applied.ok
              ? { ok: true, content: applied.content ?? orig }
              : { ok: false, error: applied.error ?? 'Edit failed' };
          },
          runTests: () =>
            runCommand(workspaceDir, ['node', '--test', 'packages/tapestry/test/tapestry.test.ts'], signal),
          runCheck: async (argv: readonly string[]) => {
            const checked = validateCheckArgv(argv);
            if (!checked.ok) {
              return { ok: false, outcome: 'invalid', exit: null, output: checked.error };
            }
            const res = await runCommand(workspaceDir, checked.argv, signal);
            checks.push({ command: checked.argv.join(' '), ok: res.ok, output: res.output });
            return res;
          },
        });

        if (result.editedFile) editedSet.add(result.editedFile);

        const diffs: ImplementationDiff[] = [];
        for (const rel of editedSet) {
          const full = resolve(workspaceDir, rel);
          if (existsSync(full)) {
            diffs.push(buildCompactDiff(rel, originals.get(rel) ?? '', readFileSync(full, 'utf8')));
          }
        }
        latestDiffs = diffs;
        hooks.update({
          editedFiles: [...editedSet],
          diffs,
          checks: [...checks],
        });

        transcript.push({
          role: 'tool',
          toolCallId: parsed.id,
          name: parsed.name,
          content: JSON.stringify(result.output),
        });
      }
    }

    if (signal.aborted) return { status: 'cancelled' };
    return {
      status: 'ready',
      summary: doneSummary ?? `Reached step limit (${this.maxSteps}) with ${editedSet.size} edited file(s) in sandbox.`,
      editedFiles: [...editedSet],
      diffs: latestDiffs,
      checks: [...checks],
    };
  }

  async cleanup(handle: ImplementationBackendHandle): Promise<void> {
    const dir = handle.data?.sandboxDir;
    if (typeof dir === 'string' && dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
