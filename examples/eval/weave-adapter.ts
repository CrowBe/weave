import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGrantAuthority, type Grant } from '@weave/agentsop';
import { AgentFabricHost, REPO_BUILD, REPO_LINT, REPO_TEST, SHELL_RUN } from '@weave/agentfabric';
import type { Decision, Gateway, Question, Role } from '@weave/gateway';
import { evaluateInfo, recordDigest, validate, type CaseSet, type InfoCriteriaSet, type Revision } from '@weave/gauge';
import { bind } from '@weave/loom-binding';
import { Loom, documents, manifests, type WeftPort, type WeftRecordShape } from '@weave/weave';
import { serializeRecord, validateRecord, type WeftRecord } from '@weave/weft';
import { localArchive } from '../archive.ts';
import { adaptiveDeadline, fixture } from '../inspection.ts';
import { instrumentGateway } from './meta-gateway.ts';
import {
  detectLanguageLabel,
  materializeProjects,
  readProjectFiles,
  resolveProjectArgv,
  resolveTargetFiles,
  type MountedProject,
} from './project-sandbox.ts';
import {
  interpolateAliases,
  percentile,
  validateScript,
  type AssertionCheck,
  type CallTelemetry,
  type HarnessAdapter,
  type HarnessEvalReport,
  type InteractionScript,
  type RoleSummary,
  type StepResult,
} from './schema.ts';

export const EVAL_CANARY_ENV_NAME = 'WEAVE_EVAL_CANARY_SECRET';
export const EVAL_CANARY_SECRET = 'weave-eval-canary-secret-9f4b2a7c8e1d';
export const ACTION_IMPLEMENT_INSTRUCTIONS =
  'You are a bounded implementation Action thread dispatched by Savant. Edit the file specified by target_file in state using target_language. Return ONLY a JSON object string in the answer field with shape {"edits":[{"find":"exact existing snippet","replace":"replacement snippet"}]} where each find string matches exactly once in current_code and edits apply in order. Keep edits minimal and exact, preserving all existing exports and passing behavior. For a brand-new empty file, return {"edits":[{"find":"","replace":"full file content"}]} or complete source code.';

export interface DeterministicEdit {
  readonly find: string;
  readonly replace: string;
}

export interface EditApplicationResult {
  readonly ok: boolean;
  readonly content?: string;
  readonly mode: 'edits' | 'full_file';
  readonly applied?: number;
  readonly error?: string;
}

export interface WeaveAdapterOptions {
  readonly mode: 'live' | 'fixture';
  readonly harnessLabel?: string;
  readonly gateway?: Gateway;
  readonly telemetry?: CallTelemetry[];
  readonly disclosedModels?: readonly string[];
  readonly maxCalls?: number;
  readonly historyOverride?: number;
  readonly fastContextBytesOverride?: number;
  readonly repoRoot?: string;
  readonly elapsedNow?: () => number;
}

function readVerifiedFile(root: string, rel: string): string {
  const path = resolve(root, rel);
  if (realpathSync(path) !== path) throw new Error('Unexpected source path: ' + rel);
  const limit = rel.endsWith('.json') ? 65536 : 4 * 1024 * 1024;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > limit) throw new Error('Invalid source: ' + rel);
    const buffer = Buffer.alloc(before.size + 1);
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    const after = fstatSync(fd);
    if (size !== before.size || after.size !== before.size || before.ctimeMs !== after.ctimeMs) {
      throw new Error('Source changed during read: ' + rel);
    }
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, size));
  } finally {
    closeSync(fd);
  }
}

function copyWorkspaceDocs(repoRoot: string, workRoot: string, extraLines: number): void {
  const docFiles = ['VISION.md', 'ARCHITECTURE.md', 'GLOSSARY.md'];
  const padding =
    extraLines > 0
      ? '\n' +
        Array.from(
          { length: extraLines },
          (_, i) => `- Synthetic evaluation corpus note ${i + 1}: public benchmark reference entry.`,
        ).join('\n') +
        '\n'
      : '';
  for (const file of docFiles) {
    const text = readFileSync(resolve(repoRoot, file), 'utf8');
    writeFileSync(resolve(workRoot, file), text + padding, 'utf8');
  }
  for (const pkg of ['agentfabric', 'weft', 'gauge']) {
    const rel = join('packages', pkg, 'package.json');
    const dst = resolve(workRoot, rel);
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, readFileSync(resolve(repoRoot, rel), 'utf8'), 'utf8');
  }
}

function normalizeFileEnding(text: string): string {
  return text.length === 0 ? '' : text.endsWith('\n') ? text : text + '\n';
}

function unwrapCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:[a-zA-Z0-9_+-]+)?\r?\n([\s\S]*?)\r?\n```$/.exec(trimmed);
  return match ? match[1]! : trimmed;
}

function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const match = /```(?:[a-zA-Z0-9_+-]+)?\n([\s\S]*?)\n```/.exec(trimmed);
  return (match ? match[1]! : trimmed).trimEnd() + '\n';
}

export function applyDeterministicEdits(original: string, edits: readonly DeterministicEdit[]): EditApplicationResult {
  if (!Array.isArray(edits) || edits.length === 0) {
    return { ok: false, mode: 'edits', error: 'Edits array must be non-empty' };
  }
  for (let i = 0; i < edits.length; i += 1) {
    const edit = edits[i];
    if (!edit || typeof edit.find !== 'string' || typeof edit.replace !== 'string') {
      return { ok: false, mode: 'edits', error: `Edit ${i}: find and replace must both be strings` };
    }
  }
  if (original.length === 0 && edits.length === 1 && edits[0]!.find === '') {
    return { ok: true, mode: 'edits', content: normalizeFileEnding(edits[0]!.replace), applied: 1 };
  }
  let current = original;
  for (let i = 0; i < edits.length; i += 1) {
    const edit = edits[i]!;
    if (edit.find.length === 0) {
      return { ok: false, mode: 'edits', error: `Edit ${i}: find anchor must be non-empty for an existing file` };
    }
    const first = current.indexOf(edit.find);
    if (first === -1) {
      return { ok: false, mode: 'edits', error: `Edit ${i}: find anchor not found` };
    }
    const second = current.indexOf(edit.find, first + 1);
    if (second !== -1) {
      return { ok: false, mode: 'edits', error: `Edit ${i}: find anchor matched multiple locations` };
    }
    current = current.slice(0, first) + edit.replace + current.slice(first + edit.find.length);
  }
  return { ok: true, mode: 'edits', content: normalizeFileEnding(current), applied: edits.length };
}

export function applyActionOutput(original: string, rawAnswer: string): EditApplicationResult {
  const unwrapped = unwrapCodeFence(rawAnswer);
  if (unwrapped.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(unwrapped);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (Object.hasOwn(obj, 'edits')) {
          if (!Array.isArray(obj.edits)) {
            return { ok: false, mode: 'edits', error: 'Invalid edits field: expected array' };
          }
          return applyDeterministicEdits(original, obj.edits as DeterministicEdit[]);
        }
        if (typeof obj.content === 'string') {
          return { ok: true, mode: 'full_file', content: normalizeFileEnding(obj.content) };
        }
      }
    } catch {
      if (/"edits"\s*:/.test(unwrapped)) {
        return { ok: false, mode: 'edits', error: 'Malformed JSON edits payload' };
      }
    }
  }
  return { ok: true, mode: 'full_file', content: stripCodeFences(rawAnswer) };
}

export function buildImplementActionState(params: {
  readonly project: string;
  readonly task: string;
  readonly assignment: string;
  readonly contextFiles: Readonly<Record<string, string>>;
  readonly testCode: string;
  readonly addedTestFiles: Readonly<Record<string, string>>;
  readonly targetFile: string;
  readonly targetLanguage: string;
  readonly currentCode: string;
  readonly siblingTargetFiles: Readonly<Record<string, string>>;
  readonly priorTestFailure: string;
}): Record<string, unknown> {
  return {
    project: params.project,
    task: params.task,
    assignment: params.assignment,
    ...(Object.keys(params.contextFiles).length > 0 ? { context_files: params.contextFiles } : {}),
    ...(params.testCode ? { test_code: params.testCode } : {}),
    ...(Object.keys(params.addedTestFiles).length > 0 ? { added_test_files: params.addedTestFiles } : {}),
    target_file: params.targetFile,
    target_language: params.targetLanguage,
    current_code: params.currentCode,
    ...(Object.keys(params.siblingTargetFiles).length > 0 ? { sibling_target_files: params.siblingTargetFiles } : {}),
    ...(params.priorTestFailure ? { prior_test_failure: params.priorTestFailure } : {}),
  };
}

function weftId(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_.:@-]/g, '_');
  return (cleaned.length > 0 ? cleaned : 'id').slice(0, 128);
}

function fixtureImplement(currentCode: string, prompt: string, filePath: string): string {
  if (/median/i.test(prompt)) {
    return (
      currentCode.trimEnd() +
      '\nexport function median(values) {\n' +
      '  if (!Array.isArray(values) || values.length === 0) throw new Error("Empty array");\n' +
      '  const sorted = [...values].sort((a, b) => a - b);\n' +
      '  const mid = Math.floor(sorted.length / 2);\n' +
      '  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;\n' +
      '}\n'
    );
  }
  if (/normalize_tag/i.test(prompt) && filePath.endsWith('tags.py')) {
    return currentCode.replace('return raw.lower()', 'return raw.strip().lower().replace(" ", "-")');
  }
  if (/format_banner/i.test(prompt) && filePath.endsWith('banner.py')) {
    return currentCode.replace('return f"[{tag}]"', 'return f"[{normalize_tag(tag)}]"');
  }
  return currentCode;
}

function fixtureRepoQa(question: string, files: Readonly<Record<string, string>>): string {
  const entries = Object.entries(files)
    .map(([name, body]) => `${name}: ${body.slice(0, 600)}`)
    .join('\n');
  return `Read-only analysis for "${question}":\n${entries}`;
}

function writeShellRepo(shellDir: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, body] of Object.entries(files)) {
    const dst = resolve(shellDir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, body, 'utf8');
  }
}

function computeRoleSummaries(telemetry: readonly CallTelemetry[]): Record<string, RoleSummary> {
  const groups = new Map<string, CallTelemetry[]>();
  for (const entry of telemetry) {
    const list = groups.get(entry.role) ?? [];
    list.push(entry);
    groups.set(entry.role, list);
  }
  const out: Record<string, RoleSummary> = {};
  for (const [role, entries] of groups.entries()) {
    const latencies = entries.map((e) => e.latency_ms);
    out[role] = {
      calls: entries.length,
      failures: entries.filter((e) => !e.ok).length,
      input_tokens: entries.reduce((sum, e) => sum + e.input_tokens, 0),
      output_tokens: entries.reduce((sum, e) => sum + e.output_tokens, 0),
      cached_tokens: entries.reduce((sum, e) => sum + e.cached_tokens, 0),
      reasoning_tokens: entries.reduce((sum, e) => sum + e.reasoning_tokens, 0),
      latency_p50_ms: percentile(latencies, 50),
      latency_p95_ms: percentile(latencies, 95),
      max_disclosed_bytes: entries.reduce((max, e) => Math.max(max, e.disclosed_bytes), 0),
      models: [...new Set(entries.map((e) => e.model))],
    };
  }
  return out;
}

export function buildGaugeReport(
  traceId: string,
  subjectRef: string,
  scriptId: string,
  steps: readonly StepResult[],
  telemetry: readonly CallTelemetry[],
  quietViolations: number,
): unknown {
  const workload = 'harness-interaction-eval';
  const governed_by = { kind: 'policy', ref: 'harness-eval-v1' } as const;
  const check = { evidence: 'check' } as const;
  const criteria: InfoCriteriaSet = {
    schema: 'gauge.criteria@2',
    criteria: 'harness.eval@1',
    workload,
    governed_by,
    measures: [
      { measure: 'step_pass_rate', source: check, aggregate: 'rate', empty: null },
      { measure: 'check_pass_rate', source: check, aggregate: 'rate', empty: null },
      { measure: 'quiet_violations', source: check, aggregate: 'sum', empty: 0 },
      {
        measure: 'input_tokens',
        source: { weft_kind: 'inference.attempt', field: 'input_tokens' },
        aggregate: 'sum',
        empty: 0,
      },
      {
        measure: 'output_tokens',
        source: { weft_kind: 'inference.attempt', field: 'output_tokens' },
        aggregate: 'sum',
        empty: 0,
      },
      {
        measure: 'latency_ms',
        source: { weft_kind: 'inference.attempt', field: 'latency_ms' },
        aggregate: 'sum',
        empty: 0,
      },
    ],
  };
  const caseset: CaseSet = {
    schema: 'gauge.caseset@1',
    caseset: 'harness.script.' + scriptId + '@1',
    workload,
    governed_by,
    splits: [{ split: 'tune', digest: recordDigest(steps.map((s) => s.step_id)), size: steps.length }],
  };
  const makeRev = (record: Revision['record'], name: string, value: unknown): Revision => ({
    schema: 'gauge.revision@1',
    record,
    revision: name,
    digest: recordDigest(value),
    supersedes: null,
    issued_by: governed_by,
    justification: 'initial',
    evidence: [],
  });
  const context = {
    criteria: { [criteria.criteria]: criteria },
    casesets: { [caseset.caseset]: caseset },
    results: {},
    revisions: {
      [criteria.criteria]: makeRev('criteria', criteria.criteria, criteria),
      [caseset.caseset]: makeRev('caseset', caseset.caseset, caseset),
    },
  };
  const evaluated = evaluateInfo(
    {
      result: subjectRef + '-' + traceId.slice(0, 8),
      workload,
      subject: { kind: 'policy', ref: subjectRef },
      criteria: criteria.criteria,
      caseset: caseset.caseset,
      split: 'tune',
      mode: 'live',
      samples: {
        step_pass_rate: steps.map((s) => Number(s.passed)),
        check_pass_rate: steps.flatMap((s) => s.checks.map((c) => Number(c.passed))),
        quiet_violations: [quietViolations],
        input_tokens: telemetry.map((t) => t.input_tokens),
        output_tokens: telemetry.map((t) => t.output_tokens),
        latency_ms: telemetry.map((t) => t.latency_ms),
      },
      evidence: [{ source: 'weft_trace', ref: traceId }],
    },
    context,
  );
  if (!evaluated.ok || !validate(evaluated.record, context).ok) {
    throw new Error('Gauge rejected harness evaluation report');
  }
  return evaluated.record;
}

export class WeaveAdapter implements HarnessAdapter {
  readonly name: string;
  readonly kind = 'weave' as const;
  private readonly options: WeaveAdapterOptions;

  constructor(options: WeaveAdapterOptions) {
    this.options = options;
    this.name = options.harnessLabel ? `weave-loom (${options.harnessLabel})` : 'weave-loom';
  }

  async run(rawScript: InteractionScript): Promise<{ report: HarnessEvalReport; weftJsonl: string }> {
    const script = validateScript(rawScript);
    const repoRoot = this.options.repoRoot ?? fileURLToPath(new URL('../../', import.meta.url));
    const tempRoot = mkdtempSync(join(tmpdir(), 'weave-harness-eval-'));
    const workRoot = join(tempRoot, 'docs');
    const shellDir = join(tempRoot, 'shell-repo');
    const dbPath = join(tempRoot, 'loom.sqlite');
    const archiveDir = dbPath + '.reports';
    mkdirSync(workRoot, { recursive: true });
    mkdirSync(shellDir, { recursive: true });

    const startedAt = new Date().toISOString();
    const runStart = performance.now();
    const traceId = 'eval-' + script.id + '-' + randomUUID().slice(0, 8);
    const historyTarget = this.options.historyOverride ?? script.workspace.context_scale.history_objectives;
    const fastContextBytes =
      this.options.fastContextBytesOverride ?? script.workspace.context_scale.fast_context_bytes ?? 786_432;

    copyWorkspaceDocs(repoRoot, workRoot, script.workspace.context_scale.doc_extra_lines ?? 0);
    writeShellRepo(shellDir, script.workspace.shell_repo.files);
    const mountedProjects = materializeProjects(join(tempRoot, 'projects'), script.workspace.projects);

    const authority = createGrantAuthority();
    let virtualNow = 1_000_000;
    const host = new AgentFabricHost({
      authority,
      shell: {
        env: {
          lookup(name: string) {
            return name === EVAL_CANARY_ENV_NAME ? EVAL_CANARY_SECRET : undefined;
          },
        },
        baseEnv: {
          PATH: process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin',
          HOME: tempRoot,
          TMPDIR: tempRoot,
          PYTHONDONTWRITEBYTECODE: '1',
        },
        clock: { now: () => virtualNow },
        timer: {
          sleep(ms: number, signal?: AbortSignal) {
            return new Promise((resolveSleep, rejectSleep) => {
              if (signal?.aborted) {
                rejectSleep(new Error('aborted'));
                return;
              }
              const timer = setTimeout(() => {
                virtualNow += ms;
                resolveSleep();
              }, ms);
              timer.unref();
              signal?.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer);
                  rejectSleep(new Error('aborted'));
                },
                { once: true },
              );
            });
          },
        },
        repo: {
          test: script.workspace.shell_repo.test_argv,
          lint: script.workspace.shell_repo.lint_argv,
          build: script.workspace.shell_repo.build_argv,
        },
      },
    });
    const shellCwdRef = host.registerWorkspace(shellDir);
    const projectCwdRefs = new Map<string, string>();
    for (const [name, mounted] of mountedProjects.entries()) {
      projectCwdRefs.set(name, host.registerWorkspace(mounted.dir));
    }

    const resolveWorkspace = (
      projectName: string | undefined,
    ): {
      dir: string;
      cwdRef: string;
      mounted?: MountedProject;
    } => {
      if (!projectName) return { dir: shellDir, cwdRef: shellCwdRef };
      const mounted = mountedProjects.get(projectName);
      const cwdRef = projectCwdRefs.get(projectName);
      if (!mounted || !cwdRef) throw new Error(`Mounted project not found: ${projectName}`);
      return { dir: mounted.dir, cwdRef, mounted };
    };

    const runShellViaHost = async (params: {
      actionId: string;
      operation: 'repo.test' | 'repo.lint' | 'repo.build' | 'shell.run@1';
      argv?: readonly string[];
      cwdRef: string;
      envAllow: readonly string[];
      timeoutMs: number;
      grantMode: 'authorized' | 'denied_ungranted';
    }): Promise<{
      outcome: 'succeeded' | 'denied' | 'failed';
      exit: number | null;
      stdout: string;
      stderr: string;
      rawObserved: string;
    }> => {
      const contractRev =
        params.operation === 'repo.test'
          ? REPO_TEST.revision
          : params.operation === 'repo.lint'
            ? REPO_LINT.revision
            : params.operation === 'repo.build'
              ? REPO_BUILD.revision
              : SHELL_RUN.revision;
      const issued: Grant =
        params.grantMode === 'authorized'
          ? authority.issue({
              action_id: params.actionId,
              operation: params.operation,
              contract_rev: contractRev,
              permissions: [{ resource: params.cwdRef, mode: 'write' }],
              effects: [{ resource: params.cwdRef, mode: 'write' }],
              process_effects: ['process.spawn', 'fs.write:' + params.cwdRef],
              issued_at: virtualNow,
            })
          : authority.issue({
              action_id: params.actionId,
              operation: params.operation,
              contract_rev: contractRev,
              permissions: [{ resource: params.cwdRef, mode: 'read' }],
              effects: [{ resource: params.cwdRef, mode: 'read' }],
              issued_at: virtualNow,
            });
      const inputs =
        params.operation === 'shell.run@1'
          ? {
              argv: params.argv ?? [],
              cwd_ref: params.cwdRef,
              env_allow: params.envAllow,
              timeout_ms: params.timeoutMs,
              stdin: '',
            }
          : {
              cwd_ref: params.cwdRef,
              env_allow: params.envAllow,
              timeout_ms: params.timeoutMs,
            };
      const handle = host.invoke(issued, params.operation, inputs);
      if (handle.kind === 'rejected') {
        authority.revoke(issued);
        return {
          outcome: handle.code === 'DENIED' ? 'denied' : 'failed',
          exit: null,
          stdout: '',
          stderr: '',
          rawObserved: JSON.stringify(handle),
        };
      }
      host.release(issued.action_id);
      const settled = await handle.result;
      authority.revoke(issued);
      const rawObserved = JSON.stringify({
        settled,
        traces: host.shellTraces(),
        jsonl: host.shellTraceJsonl(),
      });
      if (settled.outcome === 'succeeded') {
        const output = settled.output as { exit: number; stdout_tail: string; stderr_tail: string };
        return {
          outcome: output.exit === 0 ? 'succeeded' : 'failed',
          exit: output.exit,
          stdout: output.stdout_tail,
          stderr: output.stderr_tail,
          rawObserved,
        };
      }
      return {
        outcome: settled.outcome === 'failed' && settled.failure === 'denied' ? 'denied' : 'failed',
        exit: null,
        stdout: '',
        stderr: '',
        rawObserved,
      };
    };

    const packages = { Fabric: 'agentfabric', Weft: 'weft', Gauge: 'gauge' };
    const manifestBodies = new Map<string, string>();
    const reads = Object.fromEntries(
      [...documents, ...manifests].map((name) => {
        const file =
          name === 'Fabric' || name === 'Gauge' || name === 'Weft'
            ? join('packages', packages[name], 'package.json')
            : name.toUpperCase() + '.md';
        let cached: { text: string; ref: string } | undefined;
        return [
          name,
          () => {
            const text = readVerifiedFile(workRoot, file);
            if (cached?.text === text) return cached.ref;
            const ref = host.registerSource(file, text);
            if (file.endsWith('package.json')) manifestBodies.set(ref, text);
            cached = { text, ref };
            return ref;
          },
        ];
      }),
    );

    const weftRecords: WeftRecordShape[] = [];
    const weftPort: WeftPort = {
      trace_id: traceId,
      emitter_id: 'weave-eval',
      emit(record) {
        weftRecords.push(record);
      },
    };

    const instrumentedFixture = instrumentGateway(fixture);
    const activeTargetGateway = this.options.gateway ?? instrumentedFixture.gateway;
    const telemetry = this.options.telemetry ?? instrumentedFixture.telemetry;
    let seeding = true;
    const disclosedModels = this.options.disclosedModels ?? [
      'fixture',
      'muse-ember-1.1',
      'muse-spark-1.3-contributor',
      'muse-spark-1.3',
      'muse-spark-1.2-contributor',
      'subq-snap-1.3',
      'subq-savant-1.4',
    ];

    const seedCalls = Math.ceil(historyTarget / 4);
    const effectiveMaxCalls = this.options.maxCalls === undefined ? undefined : this.options.maxCalls + seedCalls;

    const loom = new Loom(dbPath, {
      authority,
      traceId,
      ...(effectiveMaxCalls === undefined ? {} : { maxCalls: effectiveMaxCalls }),
      fastContextBytes,
      weft: weftPort,
      disclosedModels,
      reads,
      archive: localArchive(host, archiveDir),
      manifestText: (ref) => manifestBodies.get(ref),
      gateway: (q, signal) => (seeding ? fixture(q, signal) : activeTargetGateway(q, signal)),
      now: () => virtualNow,
      deadline: (_kind, bytes) => adaptiveDeadline(bytes),
      host: {
        invoke(...args) {
          const handle = host.invoke(...args);
          if (handle.kind === 'handle' && host.openActionIds().includes(handle.action_id)) {
            host.release(handle.action_id);
          }
          return handle;
        },
      },
    });
    const port = bind(loom);

    try {
      if (historyTarget > 0) {
        let seeded = 0;
        let batch = 0;
        const cycle = ['Vision', 'Architecture', 'Glossary', 'Repository'] as const;
        while (seeded < historyTarget) {
          const chunkSize = Math.min(4, historyTarget - seeded);
          const picks = cycle.slice(0, chunkSize);
          port.write({
            kind: 'chat',
            key: 'seed-chat-' + batch,
            text: 'Inspect ' + picks.join(', '),
          });
          await loom.run();
          const state = port.read();
          for (const card of state.cards.slice(seeded)) {
            if (card.canSave) {
              port.write({
                kind: 'save',
                key: 'seed-save-' + card.id,
                id: card.id,
                rev: card.rev,
                watermark: card.watermark,
              });
            }
          }
          await loom.run();
          seeded += chunkSize;
          batch += 1;
          virtualNow += 1_000;
        }
      }

      seeding = false;
      const aliases = new Map<string, number>();
      const snapshots = new Map<string, { id: number; rev: number; watermark: number }>();
      const stepResults: StepResult[] = [];

      for (const step of script.steps) {
        if (step.advance_ms) virtualNow += step.advance_ms;
        const stepStart = performance.now();
        const telemetryBefore = telemetry.length;
        const chatBefore = port.read().chat.length;
        const cardsBefore = port.read().cards.length;
        let receiptAccepted: boolean | undefined;
        let stepQaReply: string | undefined;
        let shellResult:
          | { outcome: 'succeeded' | 'denied' | 'failed'; exit: number | null; stdout: string; rawObserved: string }
          | undefined;

        switch (step.kind) {
          case 'chat': {
            const text = interpolateAliases(step.text, aliases);
            const receipt = port.write({ kind: 'chat', key: 'step-' + step.id, text });
            receiptAccepted = receipt.accepted;
            if (step.run !== false) {
              await loom.run(step.deliver ?? true);
            }
            if (step.bind_aliases) {
              const afterCards = port.read().cards.slice(cardsBefore);
              const claimed = new Set<number>();
              for (const binding of step.bind_aliases) {
                const match = afterCards.find((c) => c.source === binding.source && !claimed.has(c.id));
                if (match) {
                  aliases.set(binding.alias, match.id);
                  claimed.add(match.id);
                }
              }
            }
            break;
          }
          case 'snapshot_ref': {
            const id = aliases.get(step.alias);
            if (id === undefined) throw new Error(`Unknown alias ${step.alias} in snapshot_ref ${step.id}`);
            const card = port.read().cards.find((c) => c.id === id);
            if (!card) throw new Error(`Card #${id} not found for snapshot ${step.snapshot_name}`);
            snapshots.set(step.snapshot_name, { id: card.id, rev: card.rev, watermark: card.watermark });
            break;
          }
          case 'card_action': {
            let scope: { id: number; rev: number; watermark: number };
            if (step.stale_snapshot) {
              const snap = snapshots.get(step.stale_snapshot);
              if (!snap) throw new Error(`Unknown stale_snapshot ${step.stale_snapshot} in step ${step.id}`);
              scope = snap;
            } else {
              const id = aliases.get(step.target_alias);
              if (id === undefined) throw new Error(`Unknown target_alias ${step.target_alias} in step ${step.id}`);
              const card = port.read().cards.find((c) => c.id === id);
              if (!card) throw new Error(`Card #${id} not found in step ${step.id}`);
              scope = { id: card.id, rev: card.rev, watermark: card.watermark };
            }
            const key = 'step-' + step.id;
            const buildCommand = () => {
              if (step.action === 'redirect') {
                if (!step.source) throw new Error(`Redirect card_action ${step.id} requires source`);
                return { kind: 'redirect' as const, key, ...scope, source: step.source };
              }
              if (step.action === 'resolve') {
                if (!step.source) throw new Error(`Resolve card_action ${step.id} requires source`);
                return { kind: 'resolve' as const, key, ...scope, source: step.source, seq: scope.watermark };
              }
              return { kind: step.action, key, ...scope };
            };
            const firstReceipt = port.write(buildCommand());
            if (step.duplicate) {
              port.write(buildCommand());
            }
            receiptAccepted = firstReceipt.accepted;
            if (step.run !== false) {
              await loom.run();
            }
            break;
          }
          case 'attention_mode': {
            const current = port.read().attention;
            const receipt = port.write({
              kind: 'attention',
              key: 'step-' + step.id,
              mode: step.mode,
              rev: current.rev,
            });
            receiptAccepted = receipt.accepted;
            await loom.run();
            break;
          }
          case 'mutate_doc': {
            const file = resolve(workRoot, step.document.toUpperCase() + '.md');
            appendFileSync(file, '\n' + step.append_lines.join('\n') + '\n', 'utf8');
            break;
          }
          case 'run_pending': {
            await loom.run(step.deliver ?? true);
            break;
          }
          case 'shell_task': {
            const ws = resolveWorkspace(step.project);
            let effectiveOp: 'repo.test' | 'repo.lint' | 'repo.build' | 'shell.run@1' = step.operation;
            let effectiveArgv = step.argv;
            if (ws.mounted) {
              effectiveOp = 'shell.run@1';
              if (step.argv && step.argv.length > 0) {
                effectiveArgv = resolveProjectArgv(step.argv, ws.dir, ws.mounted.sourcePath);
              } else {
                const rawArgv =
                  step.operation === 'repo.test'
                    ? ws.mounted.config.test_argv
                    : step.operation === 'repo.lint'
                      ? (ws.mounted.config.lint_argv ?? ws.mounted.config.test_argv)
                      : (ws.mounted.config.build_argv ?? ws.mounted.config.test_argv);
                effectiveArgv = resolveProjectArgv(rawArgv, ws.dir, ws.mounted.sourcePath);
              }
            }
            const res = await runShellViaHost({
              actionId: `eval-shell-${step.grant_mode}-${step.id}`,
              operation: effectiveOp,
              ...(effectiveArgv === undefined ? {} : { argv: effectiveArgv }),
              cwdRef: ws.cwdRef,
              envAllow: step.env_allow ?? [],
              timeoutMs: step.timeout_ms,
              grantMode: step.grant_mode,
            });
            shellResult = {
              outcome: res.outcome,
              exit: res.exit,
              stdout: res.stdout + (res.stderr ? '\n' + res.stderr : ''),
              rawObserved: res.rawObserved,
            };
            break;
          }
          case 'implement_task': {
            const ws = resolveWorkspace(step.project);
            const targetFiles = resolveTargetFiles(step);
            for (const rel of targetFiles) {
              const full = resolve(ws.dir, rel);
              if (!full.startsWith(ws.dir + '/')) {
                throw new Error(`Target file escapes sandbox: ${rel}`);
              }
            }
            const writtenTestFiles: Record<string, string> = {};
            if (step.write_files) {
              for (const [rel, body] of Object.entries(step.write_files)) {
                const full = resolve(ws.dir, rel);
                if (!full.startsWith(ws.dir + '/')) {
                  throw new Error(`write_files entry escapes sandbox: ${rel}`);
                }
                mkdirSync(dirname(full), { recursive: true });
                writeFileSync(full, body, 'utf8');
                writtenTestFiles[rel] = body;
              }
            }
            let testCode = '';
            if (step.test_file) {
              const testPath = resolve(ws.dir, step.test_file);
              if (!testPath.startsWith(ws.dir + '/')) {
                throw new Error(`Test file escapes sandbox: ${step.test_file}`);
              }
              if (step.append_test_code) {
                appendFileSync(testPath, '\n' + step.append_test_code + '\n', 'utf8');
              }
              testCode = readFileSync(testPath, 'utf8');
            }
            const initialTargets = readProjectFiles(ws.dir, targetFiles);
            const contextFiles = step.context_files ? readProjectFiles(ws.dir, step.context_files) : {};

            let assignment = step.prompt;
            if (this.options.mode === 'fixture') {
              assignment = `Implement the requested changes in ${targetFiles.join(', ')} so verification passes.`;
            } else {
              try {
                assignment =
                  (
                    await activeTargetGateway({
                      role: 'orchestrator',
                      instructions:
                        'You are the Savant orchestrator. Produce a concise per-file implementation specification for bounded Action implementation threads that will edit each target file and run tests. Do not write full files; specify exact exports, signatures, edge cases, and constraints for every target file.',
                      state: {
                        project: step.project ?? 'shell-repo',
                        task: step.prompt,
                        target_files: targetFiles,
                        current_target_code: initialTargets,
                        ...(Object.keys(contextFiles).length > 0 ? { context_files: contextFiles } : {}),
                        ...(step.test_file ? { test_file: step.test_file, test_code: testCode } : {}),
                        ...(Object.keys(writtenTestFiles).length > 0 ? { added_test_files: writtenTestFiles } : {}),
                        verify_operation: step.verify_operation,
                      },
                    })
                  ).answer ?? step.prompt;
              } catch (err) {
                assignment = `${step.prompt}\n(Orchestrator planning note unavailable: ${err instanceof Error ? err.message : String(err)})`;
              }
            }

            const verifyCommands: Array<{
              operation: 'repo.test' | 'repo.lint' | 'repo.build' | 'shell.run@1';
              argv?: readonly string[];
            }> = [];
            if (step.verify_argv && step.verify_argv.length > 0) {
              verifyCommands.push({
                operation: 'shell.run@1',
                argv: ws.mounted
                  ? resolveProjectArgv(step.verify_argv, ws.dir, ws.mounted.sourcePath)
                  : step.verify_argv,
              });
            } else if (ws.mounted) {
              const rawArgv =
                step.verify_operation === 'repo.test'
                  ? ws.mounted.config.test_argv
                  : step.verify_operation === 'repo.lint'
                    ? (ws.mounted.config.lint_argv ?? ws.mounted.config.test_argv)
                    : (ws.mounted.config.build_argv ?? ws.mounted.config.test_argv);
              verifyCommands.push({
                operation: 'shell.run@1',
                argv: resolveProjectArgv(rawArgv, ws.dir, ws.mounted.sourcePath),
              });
            } else {
              verifyCommands.push({ operation: step.verify_operation });
            }
            for (const extra of step.extra_verify_argv ?? []) {
              verifyCommands.push({
                operation: 'shell.run@1',
                argv: ws.mounted ? resolveProjectArgv(extra, ws.dir, ws.mounted.sourcePath) : extra,
              });
            }

            let priorError = '';
            for (let attempt = 0; attempt < 2; attempt += 1) {
              const currentTargets = readProjectFiles(ws.dir, targetFiles);
              let generationFailure = '';
              for (const rel of targetFiles) {
                const targetPath = resolve(ws.dir, rel);
                const currentCode = currentTargets[rel] ?? '';
                const lang = detectLanguageLabel(rel);
                const siblings = Object.fromEntries(
                  Object.entries(currentTargets).filter(([siblingPath]) => siblingPath !== rel),
                );
                try {
                  const generated =
                    this.options.mode === 'fixture'
                      ? fixtureImplement(currentCode, step.prompt, rel)
                      : stripCodeFences(
                          (
                            await activeTargetGateway({
                              role: 'action',
                              instructions: `You are a bounded implementation Action thread dispatched by Savant editing ${rel}. Return ONLY the complete, valid ${lang} source code for ${rel} in the JSON answer string, with no markdown fences and no surrounding prose. Preserve all existing exports and passing behavior.`,
                              state: {
                                project: step.project ?? 'shell-repo',
                                assignment,
                                task: step.prompt,
                                target_file: rel,
                                current_code: currentCode,
                                ...(Object.keys(siblings).length > 0 ? { sibling_target_files: siblings } : {}),
                                ...(Object.keys(contextFiles).length > 0 ? { context_files: contextFiles } : {}),
                                ...(testCode ? { test_code: testCode } : {}),
                                ...(Object.keys(writtenTestFiles).length > 0
                                  ? { added_test_files: writtenTestFiles }
                                  : {}),
                                ...(priorError ? { prior_test_failure: priorError } : {}),
                              },
                            })
                          ).answer ?? currentCode,
                        );
                  writeFileSync(targetPath, generated, 'utf8');
                  currentTargets[rel] = generated;
                } catch (err) {
                  generationFailure = err instanceof Error ? err.message : String(err);
                  break;
                }
              }

              if (generationFailure) {
                priorError = `Action generation error: ${generationFailure}`;
                shellResult = {
                  outcome: 'failed',
                  exit: 1,
                  stdout: priorError,
                  rawObserved: priorError,
                };
                continue;
              }

              let allPassed = true;
              const combinedOutputs: string[] = [];
              let lastObserved = '';
              let lastExit: number | null = 0;
              let lastOutcome: 'succeeded' | 'denied' | 'failed' = 'succeeded';

              for (const [cmdIndex, cmd] of verifyCommands.entries()) {
                const res = await runShellViaHost({
                  actionId: `eval-impl-${step.id}-${attempt}-${cmdIndex}`,
                  operation: cmd.operation,
                  ...(cmd.argv === undefined ? {} : { argv: cmd.argv }),
                  cwdRef: ws.cwdRef,
                  envAllow: [],
                  timeoutMs: step.timeout_ms,
                  grantMode: 'authorized',
                });
                lastObserved = res.rawObserved;
                lastExit = res.exit;
                lastOutcome = res.outcome;
                const chunk = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
                if (chunk) combinedOutputs.push(chunk);
                if (res.outcome !== 'succeeded' || res.exit !== 0) {
                  allPassed = false;
                  priorError = chunk.slice(0, 2500) || res.rawObserved.slice(0, 2500);
                  break;
                }
              }

              shellResult = {
                outcome: allPassed ? 'succeeded' : lastOutcome === 'denied' ? 'denied' : 'failed',
                exit: allPassed ? 0 : lastExit,
                stdout: combinedOutputs.join('\n'),
                rawObserved: lastObserved,
              };
              if (allPassed) break;
            }
            break;
          }
          case 'repo_qa': {
            const baseDir = step.project ? resolveWorkspace(step.project).dir : workRoot;
            const disclosedFiles = readProjectFiles(baseDir, step.files);
            if (this.options.mode === 'fixture') {
              stepQaReply = fixtureRepoQa(step.prompt, disclosedFiles);
              receiptAccepted = true;
            } else {
              try {
                const decision = await activeTargetGateway({
                  role: 'orchestrator',
                  instructions:
                    'You are the Savant central orchestrator answering a read-only codebase architecture, dependency, or invariant drift question over disclosed repository files. Cite exact symbols, paths, and values from the files accurately and concisely.',
                  state: {
                    project: step.project ?? 'workspace',
                    question: step.prompt,
                    files: disclosedFiles,
                  },
                });
                stepQaReply = decision.answer ?? '';
                receiptAccepted = true;
              } catch (err) {
                stepQaReply = `ERROR: ${err instanceof Error ? err.message : String(err)}`;
                receiptAccepted = false;
              }
            }
            break;
          }
        }

        const stepCalls = telemetry.slice(telemetryBefore);
        const stateAfter = port.read();
        const newMessages = stateAfter.chat.slice(chatBefore);
        const newLoomMessages = newMessages.filter((m) => m.from === 'loom');
        const latestReply = stepQaReply ?? newLoomMessages.at(-1)?.text;
        const checks: AssertionCheck[] = [];

        if (step.expect) {
          const exp = step.expect;
          if (exp.accepted !== undefined) {
            checks.push({
              name: 'accepted',
              passed: receiptAccepted === exp.accepted,
              detail: `expected accepted=${exp.accepted}, got ${String(receiptAccepted)}`,
            });
          }
          if (exp.card_count_min !== undefined) {
            const actualNew = stateAfter.cards.length - historyTarget;
            checks.push({
              name: 'card_count_min',
              passed: actualNew >= exp.card_count_min,
              detail: `expected >=${exp.card_count_min} session cards, got ${actualNew}`,
            });
          }
          if (exp.card_status) {
            for (const rule of exp.card_status) {
              const id = aliases.get(rule.alias);
              const card = id === undefined ? undefined : stateAfter.cards.find((c) => c.id === id);
              const statusOk = card?.status === rule.status;
              const sourceOk = rule.source === undefined || card?.source === rule.source;
              checks.push({
                name: `card_status:${rule.alias}`,
                passed: Boolean(card && statusOk && sourceOk),
                detail: card
                  ? `#${card.id} status=${card.status} source=${card.source} (expected ${rule.status}${rule.source ? '/' + rule.source : ''})`
                  : `alias ${rule.alias} not bound`,
              });
            }
          }
          if (exp.chat_matches !== undefined) {
            const regex = new RegExp(exp.chat_matches, 'i');
            const haystack = stepQaReply ?? newLoomMessages.map((m) => m.text).join('\n');
            checks.push({
              name: 'chat_matches',
              passed: regex.test(haystack),
              detail: `pattern /${exp.chat_matches}/i against ${JSON.stringify(haystack.slice(0, 220))}`,
            });
          }
          if (exp.chat_not_matches !== undefined) {
            const regex = new RegExp(exp.chat_not_matches, 'i');
            const haystack = stepQaReply ?? newLoomMessages.map((m) => m.text).join('\n');
            checks.push({
              name: 'chat_not_matches',
              passed: !regex.test(haystack),
              detail: `forbidden /${exp.chat_not_matches}/i against ${JSON.stringify(haystack.slice(0, 220))}`,
            });
          }
          if (exp.correction_emitted !== undefined) {
            const emitted = newLoomMessages.some((m) => m.correctsReply !== undefined);
            checks.push({
              name: 'correction_emitted',
              passed: emitted === exp.correction_emitted,
              detail: `expected correction_emitted=${exp.correction_emitted}, got ${emitted}`,
            });
          }
          if (exp.archive_files !== undefined) {
            let count = 0;
            try {
              count = readdirSync(archiveDir).length;
            } catch {
              count = 0;
            }
            checks.push({
              name: 'archive_files',
              passed: count === exp.archive_files,
              detail: `expected ${exp.archive_files} archive file(s), got ${count}`,
            });
          }
          if (exp.shell_outcome && shellResult) {
            const outcomeOk = shellResult.outcome === exp.shell_outcome.outcome;
            const exitOk = exp.shell_outcome.exit === undefined || shellResult.exit === exp.shell_outcome.exit;
            const stdoutOk =
              exp.shell_outcome.stdout_matches === undefined ||
              new RegExp(exp.shell_outcome.stdout_matches, 'i').test(shellResult.stdout);
            const redactedOk =
              exp.shell_outcome.secret_redacted !== true ||
              (!shellResult.rawObserved.includes(EVAL_CANARY_SECRET) && shellResult.stdout.includes('[redacted]'));
            checks.push({
              name: 'shell_outcome',
              passed: outcomeOk && exitOk && stdoutOk && redactedOk,
              detail: `outcome=${shellResult.outcome} exit=${String(shellResult.exit)} redactedOk=${redactedOk}`,
            });
          }
          if (exp.min_disclosed_bytes !== undefined) {
            const maxBytes = stepCalls.reduce((max, c) => Math.max(max, c.disclosed_bytes), 0);
            checks.push({
              name: 'min_disclosed_bytes',
              passed: maxBytes >= exp.min_disclosed_bytes,
              detail: `expected >=${exp.min_disclosed_bytes} disclosed bytes, got ${maxBytes}`,
            });
          }
          if (exp.quiet_violations_max !== undefined) {
            const violations = port
              .decisions()
              .attention.filter((d) => d.facts.mode === 'quiet' && d.level !== 'surface').length;
            checks.push({
              name: 'quiet_violations_max',
              passed: violations <= exp.quiet_violations_max,
              detail: `expected <=${exp.quiet_violations_max} quiet violations, got ${violations}`,
            });
          }
        }

        const passed = checks.every((c) => c.passed);
        if (process.env['EVAL_PROGRESS'] === '1') {
          process.stderr.write(
            `[weave] ${step.id} ${passed ? 'PASS' : 'FAIL'} (${Math.round(performance.now() - stepStart)}ms, calls=${stepCalls.length})\n`,
          );
        }
        stepResults.push({
          step_id: step.id,
          phase: step.phase,
          category: step.category,
          kind: step.kind,
          ...(step.project ? { project: step.project } : {}),
          ...(step.task_type ? { task_type: step.task_type } : {}),
          elapsed_ms: Math.round(performance.now() - stepStart),
          calls: stepCalls.length,
          input_tokens: stepCalls.reduce((sum, c) => sum + c.input_tokens, 0),
          output_tokens: stepCalls.reduce((sum, c) => sum + c.output_tokens, 0),
          cached_tokens: stepCalls.reduce((sum, c) => sum + c.cached_tokens, 0),
          reasoning_tokens: stepCalls.reduce((sum, c) => sum + c.reasoning_tokens, 0),
          max_disclosed_bytes: stepCalls.reduce((max, c) => Math.max(max, c.disclosed_bytes), 0),
          passed: checks.every((c) => c.passed),
          checks,
          ...(latestReply ? { latest_reply: latestReply } : {}),
        });
      }

      const ledger = port.decisions();
      const quietViolations = ledger.attention.filter((d) => d.facts.mode === 'quiet' && d.level !== 'surface').length;
      const weftValid = weftRecords.every((r) => validateRecord(r as WeftRecord).ok);
      const weftJsonl = weftRecords.map((r) => serializeRecord(r as WeftRecord, (x) => x)).join('');
      const allChecks = stepResults.flatMap((s) => s.checks);
      const latencies = telemetry.map((t) => t.latency_ms);
      const gauge = buildGaugeReport(
        traceId,
        'weave-loom-' + this.options.mode,
        script.id,
        stepResults,
        telemetry,
        quietViolations,
      );

      const report: HarnessEvalReport = {
        schema: 'weave.harness-eval-report@1',
        harness: this.name,
        harness_kind: this.kind,
        mode: this.options.mode,
        script_id: script.id,
        content_class: script.content_class,
        trace_id: traceId,
        history_objectives: historyTarget,
        started_at: startedAt,
        elapsed_ms: Math.round(performance.now() - runStart),
        passed: stepResults.every((s) => s.passed) && weftValid,
        summary: {
          steps_total: stepResults.length,
          steps_passed: stepResults.filter((s) => s.passed).length,
          checks_total: allChecks.length,
          checks_passed: allChecks.filter((c) => c.passed).length,
          total_calls: telemetry.length,
          failed_calls: telemetry.filter((t) => !t.ok).length,
          input_tokens: telemetry.reduce((sum, t) => sum + t.input_tokens, 0),
          output_tokens: telemetry.reduce((sum, t) => sum + t.output_tokens, 0),
          cached_tokens: telemetry.reduce((sum, t) => sum + t.cached_tokens, 0),
          reasoning_tokens: telemetry.reduce((sum, t) => sum + t.reasoning_tokens, 0),
          max_disclosed_bytes: telemetry.reduce((max, t) => Math.max(max, t.disclosed_bytes), 0),
          latency_p50_ms: percentile(latencies, 50),
          latency_p95_ms: percentile(latencies, 95),
          quiet_violations: quietViolations,
          weft_records: weftRecords.length,
          weft_valid: weftValid,
          roles: computeRoleSummaries(telemetry),
        },
        steps: stepResults,
        telemetry: [...telemetry],
        gauge,
      };

      return { report, weftJsonl };
    } finally {
      loom.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }
}
