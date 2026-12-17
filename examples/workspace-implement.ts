import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Gateway, TranscriptMessage } from '@weave/gateway';
import {
  NonProgressTracker,
  OPEN_ENDED_TOOL_INSTRUCTIONS,
  OPEN_ENDED_TOOL_SPECS,
  executeOpenEndedAction,
  parseNativeToolCalls,
  validateCheckArgv,
  type OpenEndedTestRunResult,
} from './eval/open-ended-loop.ts';
import { materializeProjects } from './eval/project-sandbox.ts';
import { applyDeterministicEdits } from './eval/weave-adapter.ts';

export interface ImplementationDiff {
  readonly path: string;
  readonly beforeLines: number;
  readonly afterLines: number;
  readonly preview: string;
}

export interface ImplementationCheck {
  readonly command: string;
  readonly ok: boolean;
  readonly output: string;
}

export interface ImplementationRunView {
  readonly id: number;
  readonly prompt: string;
  readonly status: 'planning' | 'implementing' | 'ready' | 'failed' | 'cancelled';
  readonly responsible_party: 'orchestrator' | 'action' | 'user' | 'nobody';
  readonly planModel: string;
  readonly actionModel: string;
  readonly plan?: string;
  readonly steps: number;
  readonly maxSteps: number;
  readonly editedFiles: readonly string[];
  readonly diffs: readonly ImplementationDiff[];
  readonly checks: readonly ImplementationCheck[];
  readonly summary?: string;
  readonly error?: string;
  readonly canCancel: boolean;
}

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

function buildCompactDiff(path: string, before: string, after: string): ImplementationDiff {
  const beforeLines = before ? before.split('\n') : [];
  const afterLines = after ? after.split('\n') : [];
  const lines: string[] = [];
  const max = Math.max(beforeLines.length, afterLines.length);
  for (let i = 0; i < max && lines.length < 36; i++) {
    const b = beforeLines[i];
    const a = afterLines[i];
    if (b === a) continue;
    if (b !== undefined) lines.push(`- ${i + 1}: ${b}`);
    if (a !== undefined) lines.push(`+ ${i + 1}: ${a}`);
  }
  return {
    path,
    beforeLines: beforeLines.length,
    afterLines: afterLines.length,
    preview: lines.length ? lines.join('\n') : '(content unchanged)',
  };
}

export interface ImplementationManagerOptions {
  readonly repoRoot: string;
  readonly gateway: Gateway;
  readonly planModel: string;
  readonly actionModel: string;
  readonly maxSteps?: number;
  readonly onComplete?: (run: ImplementationRunView) => void;
}

interface InternalRun {
  view: ImplementationRunView;
  controller: AbortController;
  sandboxDir?: string;
}

export class ImplementationManager {
  private nextId = 1;
  private readonly runs = new Map<number, InternalRun>();
  private readonly options: ImplementationManagerOptions;
  private readonly maxSteps: number;

  constructor(options: ImplementationManagerOptions) {
    this.options = options;
    this.maxSteps = options.maxSteps ?? 10;
  }

  list(): ImplementationRunView[] {
    return [...this.runs.values()].map((entry) => entry.view);
  }

  start(prompt: string): ImplementationRunView {
    const id = this.nextId++;
    const controller = new AbortController();
    const initial: ImplementationRunView = {
      id,
      prompt,
      status: 'planning',
      responsible_party: 'orchestrator',
      planModel: this.options.planModel,
      actionModel: this.options.actionModel,
      steps: 0,
      maxSteps: this.maxSteps,
      editedFiles: [],
      diffs: [],
      checks: [],
      canCancel: true,
    };
    const internal: InternalRun = { view: initial, controller };
    this.runs.set(id, internal);
    void this.execute(internal);
    return initial;
  }

  cancel(id: number): boolean {
    const entry = this.runs.get(id);
    if (!entry || !entry.view.canCancel) return false;
    entry.controller.abort(new Error('Cancelled by user'));
    entry.view = {
      ...entry.view,
      status: 'cancelled',
      responsible_party: 'nobody',
      canCancel: false,
      summary: entry.view.summary ?? 'Cancelled by user.',
    };
    return true;
  }

  dismiss(id: number): boolean {
    const entry = this.runs.get(id);
    if (!entry) return false;
    if (entry.view.canCancel) entry.controller.abort(new Error('Dismissed by user'));
    if (entry.sandboxDir) {
      rmSync(entry.sandboxDir, { recursive: true, force: true });
    }
    this.runs.delete(id);
    return true;
  }

  close(): void {
    for (const entry of this.runs.values()) {
      entry.controller.abort(new Error('Server closing'));
      if (entry.sandboxDir) {
        rmSync(entry.sandboxDir, { recursive: true, force: true });
      }
    }
    this.runs.clear();
  }

  private async execute(entry: InternalRun): Promise<void> {
    const { controller } = entry;
    const { signal } = controller;
    const sandboxParent = mkdtempSync(join(tmpdir(), 'weave-impl-'));
    entry.sandboxDir = sandboxParent;
    try {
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

      let plan = '';
      try {
        const planDecision = await this.options.gateway(
          {
            role: 'orchestrator',
            instructions:
              'You are Weave Orchestrator planning a bounded implementation task inside an isolated sandbox copy of the Weave TypeScript repository. Return a concise 3-bullet plan naming likely files and verification checks. No code comments are allowed in this repo.',
            state: { task: entry.view.prompt, workspace: 'weave-sandbox' },
          },
          signal,
        );
        plan = planDecision.answer?.trim() ?? '';
      } catch (planErr) {
        if (signal.aborted) return;
        plan = `Proceeding directly with Action execution (${planErr instanceof Error ? planErr.message : 'planner unavailable'}).`;
      }
      if (signal.aborted) return;

      entry.view = {
        ...entry.view,
        status: 'implementing',
        responsible_party: 'action',
        plan,
      };

      const originals = new Map<string, string>();
      const editedSet = new Set<string>();
      const checks: ImplementationCheck[] = [];
      const tracker = new NonProgressTracker();
      const transcript: TranscriptMessage[] = [
        {
          role: 'user',
          content: [
            `Task: ${entry.view.prompt}`,
            plan ? `Orchestrator plan:\n${plan}` : '',
            'Repo rule: Do not write code comments (// or /* */) in any edited file.',
            'Work inside this isolated sandbox. Use list_files/grep/read_file, apply minimal exact edits with edit_file, verify with run_check (e.g. ["node", "--experimental-strip-types", "-e", "..."] or ["node", "--test", "..."]), then call done.',
          ]
            .filter(Boolean)
            .join('\n\n'),
        },
      ];

      let doneSummary: string | undefined;
      for (let step = 1; step <= this.maxSteps; step++) {
        if (signal.aborted) return;
        entry.view = { ...entry.view, steps: step };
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
        if (signal.aborted) return;

        if (!decision.toolCalls || decision.toolCalls.length === 0) {
          doneSummary = decision.answer?.trim() || 'Completed without tool calls.';
          break;
        }

        transcript.push({
          role: 'assistant',
          content: decision.answer ?? null,
          toolCalls: decision.toolCalls,
        });

        let finished = false;
        const parsedCalls = parseNativeToolCalls(decision.toolCalls);
        for (const parsed of parsedCalls) {
          if (signal.aborted) return;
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

          tracker.record(step, parsed.action.tool, result, parsed.action);
          if (result.editedFile) editedSet.add(result.editedFile);

          const diffs: ImplementationDiff[] = [];
          for (const rel of editedSet) {
            const full = resolve(workspaceDir, rel);
            if (existsSync(full)) {
              diffs.push(buildCompactDiff(rel, originals.get(rel) ?? '', readFileSync(full, 'utf8')));
            }
          }
          entry.view = {
            ...entry.view,
            editedFiles: [...editedSet],
            diffs,
            checks: [...checks],
          };

          transcript.push({
            role: 'tool',
            toolCallId: parsed.id,
            name: parsed.name,
            content: JSON.stringify(result.output),
          });

          if (result.finished) {
            doneSummary =
              parsed.action.tool === 'done' && parsed.action.summary
                ? parsed.action.summary
                : 'Implementation finished.';
            finished = true;
          }
        }

        if (finished) break;
      }

      if (signal.aborted) return;
      entry.view = {
        ...entry.view,
        status: 'ready',
        responsible_party: 'user',
        canCancel: false,
        summary:
          doneSummary ??
          `Reached step limit (${this.maxSteps}) with ${entry.view.editedFiles.length} edited file(s) in sandbox.`,
      };
      this.options.onComplete?.(entry.view);
    } catch (error) {
      if (signal.aborted) return;
      entry.view = {
        ...entry.view,
        status: 'failed',
        responsible_party: 'user',
        canCancel: false,
        error: error instanceof Error ? error.message : String(error),
      };
      this.options.onComplete?.(entry.view);
    }
  }
}
