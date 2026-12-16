import type { CapabilityContract, Grant, TestCase } from '@weave/agentsop';
import type { AgentFabricHost } from './host.js';
import {
  CODE_RUN_FAILURES,
  IsolateRunner,
  type CodeBrokerCall,
  type CodeRunFailure,
  type CodeRunResult,
} from './isolate.js';
import type { ShellClock, ShellTimer } from './shell.js';
import type { WeftPort, WeftRecordShape } from './weft.js';

export const CODE_RUN: CapabilityContract = {
  id: 'code.run',
  revision: 'r1',
  purpose: 'Execute a bounded untrusted script inside Fabric isolation with read-only brokered capability calls',
  input: {
    source: 'string',
    input: 'unknown',
  },
  output: {
    output: 'unknown',
    source_digest: 'string',
    broker_calls: '[BrokerCall]',
  },
  effects: [],
  permissions: [],
  failures: [...CODE_RUN_FAILURES],
  depends_on: [],
};

export interface CodeModeCapabilityEntry {
  readonly id: string;
  readonly revision: string;
  readonly purpose: string;
  readonly input: Readonly<Record<string, string>>;
  readonly output: Readonly<Record<string, string>>;
}

export interface CodeRunSnapshot {
  readonly invocation_id: string;
  readonly source_digest: string;
  readonly source: string;
  readonly input_digest: string;
  readonly input: unknown;
  readonly broker_operations: readonly string[];
  readonly pure: boolean;
  readonly ok: boolean;
  readonly output_digest: string | null;
  readonly output?: unknown;
  readonly failure: CodeRunFailure | null;
  readonly latency_ms: number;
  readonly broker_call_count: number;
}

export interface CodeModeRunRequest {
  readonly invocation_id?: string;
  readonly source: string;
  readonly input: unknown;
  readonly grantFor?: (operation: string, inputs: unknown, callIndex: number) => Grant | undefined;
  readonly max_broker_calls?: number;
  readonly max_output_bytes?: number;
  readonly cpu_limit_ms?: number;
  readonly max_wall_ms?: number;
  readonly signal?: AbortSignal;
}

export interface CodeModeRunOutcome {
  readonly invocation_id: string;
  readonly result: CodeRunResult;
  readonly snapshot: CodeRunSnapshot;
}

export interface CodeModeSessionOptions {
  readonly host: AgentFabricHost;
  readonly runner?: IsolateRunner;
  readonly weft?: WeftPort;
  readonly clock?: ShellClock;
  readonly timer?: ShellTimer;
  readonly max_broker_calls?: number;
  readonly max_output_bytes?: number;
  readonly cpu_limit_ms?: number;
  readonly max_wall_ms?: number;
}

export interface CrystallizationCandidate {
  readonly source_digest: string;
  readonly source: string;
  readonly occurrences: number;
  readonly pure: boolean;
  readonly broker_operations: readonly string[];
  readonly visible: readonly TestCase[];
  readonly held_out: readonly TestCase[];
}

export interface CrystallizationCandidateOptions {
  readonly minOccurrences?: number;
  readonly minExamples?: number;
  readonly pureOnly?: boolean;
}

const VALID_WEFT_ID = /^[A-Za-z0-9_.:@-]{1,128}$/;
const VALID_WEFT_CODE = /^[a-z][a-z0-9_.@:-]{0,63}$/;

export function isReadOnlyContract(contract: CapabilityContract): boolean {
  if (contract.process_effects && contract.process_effects.length > 0) {
    return false;
  }
  return (
    contract.effects.every((effect) => effect.mode === 'read') &&
    contract.permissions.every((permission) => permission.mode === 'read')
  );
}

export function describeReadOnlyCatalogue(
  contracts: readonly CapabilityContract[],
): readonly CodeModeCapabilityEntry[] {
  return [...contracts]
    .filter(isReadOnlyContract)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((contract) => ({
      id: contract.id,
      revision: contract.revision,
      purpose: contract.purpose,
      input: { ...contract.input },
      output: { ...contract.output },
    }));
}

export function formatReadOnlyCatalogue(contracts: readonly CapabilityContract[]): string {
  const entries = describeReadOnlyCatalogue(contracts);
  if (entries.length === 0) {
    return '(no read-only capabilities granted)';
  }
  return entries
    .map((entry) => {
      const args = Object.entries(entry.input)
        .map(([k, v]) => `${k}: ${v}`)
        .join(', ');
      const out = Object.entries(entry.output)
        .map(([k, v]) => `${k}: ${v}`)
        .join(', ');
      return `${entry.id}@${entry.revision}({ ${args} }) -> { ${out} } — ${entry.purpose}`;
    })
    .join('\n');
}

function sanitizeWeftId(raw: string, fallback: string): string {
  if (VALID_WEFT_ID.test(raw)) {
    return raw;
  }
  const cleaned = raw.replace(/[^A-Za-z0-9_.:@-]/g, '_').slice(0, 128);
  return VALID_WEFT_ID.test(cleaned) ? cleaned : fallback;
}

function sanitizeWeftCode(raw: string, fallback = 'execution_fault'): string {
  const lower = raw
    .toLowerCase()
    .replace(/[^a-z0-9_.@:-]/g, '_')
    .slice(0, 64);
  return VALID_WEFT_CODE.test(lower) ? lower : fallback;
}

function emitSafe(port: WeftPort | undefined, record: WeftRecordShape): void {
  if (!port) {
    return;
  }
  try {
    const result: unknown = port.emit(record);
    if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
      const then = (result as { then?: unknown }).then;
      if (typeof then === 'function') {
        (then as (resolved: undefined, rejected: () => void) => unknown).call(result, undefined, () => undefined);
      }
    }
  } catch {}
}

export class CodeModeSession {
  readonly runner: IsolateRunner;
  private readonly host: AgentFabricHost;
  private readonly weft: WeftPort | undefined;
  private readonly clock: ShellClock | undefined;
  private readonly timer: ShellTimer | undefined;
  private readonly defaultMaxBrokerCalls: number | undefined;
  private readonly defaultMaxOutputBytes: number | undefined;
  private readonly defaultCpuLimitMs: number | undefined;
  private readonly defaultMaxWallMs: number | undefined;
  private runSeq = 0;
  private weftSeq = 0;
  private readonly recorded: CodeRunSnapshot[] = [];

  constructor(options: CodeModeSessionOptions) {
    this.host = options.host;
    this.runner = options.runner ?? new IsolateRunner('enforcing');
    this.weft = options.weft;
    this.clock = options.clock;
    this.timer = options.timer;
    this.defaultMaxBrokerCalls = options.max_broker_calls;
    this.defaultMaxOutputBytes = options.max_output_bytes;
    this.defaultCpuLimitMs = options.cpu_limit_ms;
    this.defaultMaxWallMs = options.max_wall_ms;
  }

  snapshots(): readonly CodeRunSnapshot[] {
    return this.recorded.map((item) => ({
      ...item,
      broker_operations: [...item.broker_operations],
    }));
  }

  catalogue(): readonly CodeModeCapabilityEntry[] {
    return describeReadOnlyCatalogue(this.host.liveContracts());
  }

  private emit(
    record_id: string,
    kind: string,
    parent_id: string | null,
    links: readonly { readonly rel: string; readonly record_id: string }[],
    evidence: readonly { readonly source: string; readonly ref: string }[],
    fields: Readonly<Record<string, unknown>>,
  ): void {
    if (!this.weft) {
      return;
    }
    this.weftSeq += 1;
    emitSafe(this.weft, {
      schema: 'weft.record@1',
      trace_id: this.weft.trace_id,
      record_id: sanitizeWeftId(record_id, `${this.weft.emitter_id}:code:${this.weftSeq}`),
      emitter: { kind: 'fabric', id: this.weft.emitter_id },
      sequence: this.weftSeq,
      kind,
      thread_id: null,
      parent_id,
      links,
      evidence,
      fields,
    });
  }

  async run(request: CodeModeRunRequest): Promise<CodeModeRunOutcome> {
    this.runSeq += 1;
    const invocation_id = sanitizeWeftId(request.invocation_id ?? `code:${this.runSeq}`, `code:${this.runSeq}`);
    const emitterPrefix = this.weft?.emitter_id ?? 'fabric.code';
    const selectedRecordId = sanitizeWeftId(
      `${emitterPrefix}:code.sel:${invocation_id}`,
      `${emitterPrefix}:sel:${this.runSeq}`,
    );
    const brokerMeta = new Map<number, { contract_rev: string; implementation: string; invocation_ref: string }>();

    const liveById = (): Map<string, CapabilityContract> => {
      const map = new Map<string, CapabilityContract>();
      for (const contract of this.host.liveContracts()) {
        map.set(contract.id, contract);
      }
      return map;
    };

    const result = await this.runner.runCode({
      source: request.source,
      input: request.input,
      ...(this.clock ? { clock: this.clock } : {}),
      ...(this.timer ? { timer: this.timer } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
      ...(request.max_broker_calls !== undefined
        ? { max_broker_calls: request.max_broker_calls }
        : this.defaultMaxBrokerCalls !== undefined
          ? { max_broker_calls: this.defaultMaxBrokerCalls }
          : {}),
      ...(request.max_output_bytes !== undefined
        ? { max_output_bytes: request.max_output_bytes }
        : this.defaultMaxOutputBytes !== undefined
          ? { max_output_bytes: this.defaultMaxOutputBytes }
          : {}),
      ...(request.cpu_limit_ms !== undefined
        ? { cpu_limit_ms: request.cpu_limit_ms }
        : this.defaultCpuLimitMs !== undefined
          ? { cpu_limit_ms: this.defaultCpuLimitMs }
          : {}),
      ...(request.max_wall_ms !== undefined
        ? { max_wall_ms: request.max_wall_ms }
        : this.defaultMaxWallMs !== undefined
          ? { max_wall_ms: this.defaultMaxWallMs }
          : {}),
      broker: async (call) => {
        const innerInvocationId = sanitizeWeftId(`${invocation_id}:b${call.call_id}`, `code:b${call.call_id}`);
        const contract = liveById().get(call.operation);
        const implId = sanitizeWeftId(`op.${call.operation}`, 'op.unknown');
        if (!contract || !isReadOnlyContract(contract)) {
          brokerMeta.set(call.call_id, {
            contract_rev: contract ? contract.revision : 'none',
            implementation: implId,
            invocation_ref: innerInvocationId,
          });
          return { ok: false, code: 'DENIED' };
        }
        brokerMeta.set(call.call_id, {
          contract_rev: contract.revision,
          implementation: implId,
          invocation_ref: innerInvocationId,
        });
        const grant = request.grantFor?.(call.operation, call.inputs, call.call_id);
        if (!grant) {
          return { ok: false, code: 'DENIED' };
        }
        const handle = this.host.invoke(grant, call.operation, call.inputs, { invocation_id: innerInvocationId });
        if (handle.kind === 'rejected') {
          return { ok: false, code: handle.code };
        }
        if (this.host.openActionIds().includes(handle.action_id)) {
          this.host.release(handle.action_id);
        }
        const settled = await handle.result;
        if (settled.outcome === 'succeeded') {
          return { ok: true, output: settled.output };
        }
        if (settled.outcome === 'failed') {
          return { ok: false, code: settled.failure };
        }
        return { ok: false, code: settled.outcome.toUpperCase() };
      },
    });

    const implId = sanitizeWeftId(`code.${result.source_digest.slice(0, 16)}`, 'code.script');
    this.emit(selectedRecordId, 'capability.lifecycle', null, [], [{ source: 'invocation', ref: invocation_id }], {
      operation: CODE_RUN.id,
      implementation: implId,
      event: 'selected',
      contract_rev: CODE_RUN.revision,
    });

    for (const call of result.broker_calls) {
      const meta = brokerMeta.get(call.call_id) ?? {
        contract_rev: 'none',
        implementation: sanitizeWeftId(`op.${call.operation}`, 'op.unknown'),
        invocation_ref: sanitizeWeftId(`${invocation_id}:b${call.call_id}`, `code:b${call.call_id}`),
      };
      const childRecordId = sanitizeWeftId(
        `${emitterPrefix}:code.brk:${invocation_id}:${call.call_id}`,
        `${emitterPrefix}:brk:${this.runSeq}:${call.call_id}`,
      );
      const status = call.ok ? 'succeeded' : 'failed';
      const failureCode = !call.ok ? sanitizeWeftCode(call.code ?? 'denied', 'denied') : undefined;
      this.emit(
        childRecordId,
        'capability.invoked',
        selectedRecordId,
        [{ rel: 'caused_by', record_id: selectedRecordId }],
        [{ source: 'invocation', ref: meta.invocation_ref }],
        {
          contract_rev: sanitizeWeftId(meta.contract_rev, 'none'),
          implementation: meta.implementation,
          status,
          invocation_ref: meta.invocation_ref,
          execution_tier: 'brokered_read',
          ...(failureCode ? { failure: failureCode } : {}),
          latency_ms: call.latency_ms,
        },
      );
      if (failureCode) {
        this.emit(
          sanitizeWeftId(
            `${emitterPrefix}:code.err:${invocation_id}:${call.call_id}`,
            `${emitterPrefix}:err:${this.runSeq}:${call.call_id}`,
          ),
          'error',
          childRecordId,
          [{ rel: 'caused_by', record_id: childRecordId }],
          [{ source: 'invocation', ref: meta.invocation_ref }],
          {
            code: failureCode,
            retryable: false,
          },
        );
      }
    }

    const outerStatus = result.ok ? 'succeeded' : result.failure === 'cancelled' ? 'cancelled' : 'failed';
    const outerFailure = !result.ok && outerStatus === 'failed' ? sanitizeWeftCode(result.failure) : undefined;
    const outerInvokedId = sanitizeWeftId(
      `${emitterPrefix}:code.inv:${invocation_id}`,
      `${emitterPrefix}:inv:${this.runSeq}`,
    );
    this.emit(
      outerInvokedId,
      'capability.invoked',
      selectedRecordId,
      [{ rel: 'caused_by', record_id: selectedRecordId }],
      [{ source: 'invocation', ref: invocation_id }],
      {
        contract_rev: CODE_RUN.revision,
        implementation: implId,
        status: outerStatus,
        invocation_ref: invocation_id,
        execution_tier: 'untrusted',
        ...(outerFailure ? { failure: outerFailure } : {}),
        latency_ms: result.latency_ms,
      },
    );

    if (outerFailure) {
      this.emit(
        sanitizeWeftId(`${emitterPrefix}:code.err:${invocation_id}`, `${emitterPrefix}:err:${this.runSeq}`),
        'error',
        outerInvokedId,
        [{ rel: 'caused_by', record_id: outerInvokedId }],
        [{ source: 'invocation', ref: invocation_id }],
        {
          code: outerFailure,
          retryable: outerFailure === 'timeout',
        },
      );
    }

    this.emit(
      sanitizeWeftId(`${emitterPrefix}:code.out:${invocation_id}`, `${emitterPrefix}:out:${this.runSeq}`),
      'outcome',
      outerInvokedId,
      [{ rel: 'caused_by', record_id: outerInvokedId }],
      [{ source: 'invocation', ref: invocation_id }],
      {
        subject: 'action',
        subject_ref: invocation_id,
        status: outerStatus,
      },
    );

    const brokerOps = uniqueOrdered(result.broker_calls.map((call: CodeBrokerCall) => call.operation));
    const snapshot: CodeRunSnapshot = {
      invocation_id,
      source_digest: result.source_digest,
      source: request.source,
      input_digest: result.input_digest,
      input: request.input,
      broker_operations: brokerOps,
      pure: result.broker_calls.length === 0,
      ok: result.ok,
      output_digest: result.ok ? result.output_digest : null,
      ...(result.ok ? { output: result.output } : {}),
      failure: result.ok ? null : result.failure,
      latency_ms: result.latency_ms,
      broker_call_count: result.broker_calls.length,
    };
    this.recorded.push(snapshot);
    return { invocation_id, result, snapshot };
  }
}

export function extractCrystallizationCandidates(
  snapshots: readonly CodeRunSnapshot[],
  options?: CrystallizationCandidateOptions,
): readonly CrystallizationCandidate[] {
  const minOccurrences = options?.minOccurrences ?? 2;
  const minExamples = options?.minExamples ?? 2;
  const pureOnly = options?.pureOnly ?? true;

  type Group = {
    source_digest: string;
    source: string;
    occurrences: number;
    pure: boolean;
    brokerOps: Set<string>;
    deterministic: boolean;
    examples: Map<string, { input: unknown; output: unknown; output_digest: string }>;
  };

  const groups = new Map<string, Group>();
  for (const snap of snapshots) {
    if (!snap.ok || snap.output_digest === null) {
      continue;
    }
    if (pureOnly && !snap.pure) {
      continue;
    }
    if (typeof snap.input !== 'object' || snap.input === null || Array.isArray(snap.input)) {
      continue;
    }
    let group = groups.get(snap.source_digest);
    if (!group) {
      group = {
        source_digest: snap.source_digest,
        source: snap.source,
        occurrences: 0,
        pure: snap.pure,
        brokerOps: new Set<string>(),
        deterministic: true,
        examples: new Map(),
      };
      groups.set(snap.source_digest, group);
    }
    group.occurrences += 1;
    if (!snap.pure) {
      group.pure = false;
    }
    for (const op of snap.broker_operations) {
      group.brokerOps.add(op);
    }
    const prior = group.examples.get(snap.input_digest);
    if (prior) {
      if (prior.output_digest !== snap.output_digest) {
        group.deterministic = false;
      }
    } else {
      group.examples.set(snap.input_digest, {
        input: snap.input,
        output: snap.output,
        output_digest: snap.output_digest,
      });
    }
  }

  const candidates: CrystallizationCandidate[] = [];
  for (const group of groups.values()) {
    if (!group.deterministic || group.occurrences < minOccurrences || group.examples.size < minExamples) {
      continue;
    }
    const items = [...group.examples.entries()];
    const heldOutCount = Math.max(1, Math.floor(items.length / 3));
    const visibleItems = items.slice(0, items.length - heldOutCount);
    const heldOutItems = items.slice(items.length - heldOutCount);
    const prefix = group.source_digest.slice(0, 8);
    const visible: TestCase[] = visibleItems.map(([, entry], idx) => ({
      id: `c-${prefix}-v${idx + 1}`,
      split: 'visible',
      input: entry.input,
      expected: { kind: 'output', output: entry.output },
    }));
    const held_out: TestCase[] = heldOutItems.map(([, entry], idx) => ({
      id: `c-${prefix}-h${idx + 1}`,
      split: 'held_out',
      input: entry.input,
      expected: { kind: 'output', output: entry.output },
    }));
    candidates.push({
      source_digest: group.source_digest,
      source: group.source,
      occurrences: group.occurrences,
      pure: group.pure,
      broker_operations: [...group.brokerOps].sort(),
      visible,
      held_out,
    });
  }

  return candidates.sort((a, b) => b.occurrences - a.occurrences || (a.source_digest < b.source_digest ? -1 : 1));
}

function uniqueOrdered(values: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}
