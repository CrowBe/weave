import { packetsFor, recordBasis, sourceControl } from './packets.js';
import { changeTarget } from './changes.js';
import { project, reportNumbers } from './context.js';
import { assessAttention } from './attention.js';
export { attentionLevel, type AttentionFacts } from './attention.js';
export type { DecisionLedger } from './ledger.js';
import { decisionLedger, type DecisionLedger } from './ledger.js';
import { dependencies, dependencyQuestion } from './manifest.js';
import { DatabaseSync } from 'node:sqlite';
import {
  grantCovers,
  type CapabilityHost,
  type Grant,
  type GrantAuthority,
  type InvocationHandle,
} from '@weave/agentsop';
import type { Decision, Gateway, Question } from '@weave/gateway';
import {
  State,
  cardActions,
  planArchive,
  comparable,
  statusQuestion,
  type Settlement,
  type ArchiveCheck,
  scope,
  sources,
  type Command,
  type Evidence,
  type Event,
  type Input,
  type Receipt,
  type Scope,
  type ReadSource,
  type ReadProblem,
  type ReadScope,
  type Task,
} from './state.js';
export {
  nextMove,
  branchMove,
  cardActions,
  documents,
  manifests,
  sources,
  type Command,
  type Source,
  type Receipt,
} from './state.js';

export interface ArchivePort {
  destination: string;
  confirmedStop?(key: string, body: string): boolean;
  check(key: string, body: string, stoppedBeforeWrite?: boolean): ArchiveCheck;
}
export interface Ports {
  traceId?: string;
  maxCalls?: number;
  disclosedModels?: readonly string[];
  archive?: ArchivePort;
  gateway: Gateway;
  now: () => number;
  deadline: (kind: Task['kind'] | 'action') => AbortSignal;
  host: Pick<CapabilityHost, 'invoke'>;
  authority: GrantAuthority;
  manifestText?: (ref: string) => string | undefined;
  // The composition root explicitly grants read access only to these registered sources.
  reads: Readonly<Partial<Record<ReadSource, string | (() => string)>>>;
}

const routing = {
  inspect: 'Start one report per named document or a combined package manifest report for Repository',
  redirect: 'Change the source for one or more explicitly named reports',
  compare: 'Compare line counts of finished inspections',
  clarify: 'Unsupported, ambiguous or unrelated request',
};

function dependencyScope(state: State, text: string): Scope | null {
  const query = dependencyQuestion(text);
  if (!query) return null;
  // Delivery order can differ from report creation order after a recheck or a slow branch.
  for (let i = state.deliveredEvidence.length - 1; i >= 0; i--) {
    const { report } = state.deliveredEvidence[i]!;
    if (query.report !== undefined && query.report !== report) continue;
    const o = state.objectives[report - 1]!;
    if (o.source === 'Repository' && comparable(o)) return scope(o);
  }
  return null;
}

function comparisonFor(state: State, text: string) {
  const targets = [...new Set(reportNumbers(text))];
  if (!targets.length)
    return { selection: 'finished' as const, ids: state.objectives.filter(comparable).map((o) => o.id) };
  const valid =
    targets.length >= 2 &&
    targets.every((id) => {
      const o = state.objectives[id - 1];
      return o && comparable(o);
    });
  return { selection: 'numbered' as const, ids: valid ? targets : [] };
}

// Exact controls are bound at receipt. They never authorize an effect or advance past an older fence.
function interaction(s: State, text: string): Input['interaction'] {
  const stop = /^(?:please\s+)?(?:cancel|stop)\s+(?:report\s+)?#([1-9]\d{0,14})[.!]?$/i.exec(text);
  if (stop) {
    const id = Number(stop[1]);
    const o = s.objectives[id - 1];
    return { kind: 'cancel', id, ...(o ? { expected: scope(o) } : {}) };
  }
  if (
    /\b(?:stop|cancel|pause|hold on|wait|never ?mind|don['’]t (?:save|write|archive)|do not (?:save|write|archive))\b/i.test(
      text,
    )
  )
    return { kind: 'stop', approvals: s.objectives.filter((o) => o.phase === 'authorized').map(scope) };
  if (s.fenced && statusQuestion(text)) {
    const first = s.outbox[s.classifiedThrough]!;
    return { kind: 'waiting', seq: first.seq, stalled: !!first.stalled };
  }
}

function canonical(command: Command): Command {
  if (!valid(command)) throw new Error('Invalid command');
  const { key } = command;
  if (command.kind === 'attention') return { kind: 'attention', key, mode: command.mode, rev: command.rev };
  if (command.kind === 'chat') return { kind: 'chat', key, text: command.text };
  if (command.kind === 'withdraw') return { kind: 'withdraw', key, seq: command.seq };
  const card = { key, ...scope(command) };
  if (command.kind === 'resolve') return { kind: 'resolve', ...card, source: command.source, seq: command.seq };
  return command.kind === 'redirect'
    ? { kind: command.kind, ...card, source: command.source }
    : { kind: command.kind, ...card };
}

function valid(command: Command) {
  if (typeof command?.key !== 'string' || !/^[\w-]{1,100}$/.test(command.key)) return false;
  if (command.kind === 'attention')
    return ['normal', 'quiet'].includes(command.mode) && Number.isSafeInteger(command.rev) && command.rev > 0;
  if (command.kind === 'chat')
    return typeof command.text === 'string' && command.text.trim().length > 0 && command.text.length <= 500;
  if (command.kind === 'withdraw') return Number.isSafeInteger(command.seq) && command.seq > 0;
  return (
    (['save', 'cancel', 'seen', 'defer', 'reopen', 'retry', 'refresh', 'archive', 'reconcile'].includes(command.kind) ||
      (command.kind === 'redirect' && sources.includes(command.source)) ||
      (command.kind === 'resolve' &&
        sources.includes(command.source) &&
        Number.isSafeInteger(command.seq) &&
        command.seq > 0)) &&
    [command.id, command.rev, command.watermark].every((v) => Number.isSafeInteger(v) && v > 0)
  );
}

// Keep the requested scope independent of the objects given to the authority.
// A grant adapter can fail or reenter Loom, so the caller must still check its scope afterwards.
function issueGrant(
  authority: GrantAuthority,
  operation: 'source.inspect' | 'report.archive',
  actionId: string,
  watermark: number,
  resource: string,
) {
  const mode = operation === 'source.inspect' ? ('read' as const) : ('write' as const);
  let grant: Grant | undefined;
  try {
    grant = authority.issue({
      operation,
      contract_rev: 'r1',
      action_id: actionId,
      issued_at: watermark,
      permissions: [{ resource, mode }],
      effects: [{ resource, mode }],
    });
    const required = [{ resource, mode }];
    if (
      authority.isValid(grant) &&
      grant.action_id === actionId &&
      grant.issued_at === watermark &&
      grant.permissions.length === 1 &&
      grantCovers(grant, operation, 'r1', required, required, []).ok
    )
      return grant;
  } catch {
    // No host call is permitted without a verified grant.
  }
  if (grant) authority.revoke(grant);
  return undefined;
}

class RuntimeCommitter {
  private readonly db: DatabaseSync;
  readonly state = new State();
  constructor(
    path: string,
    private readonly archive: ArchivePort | undefined,
    traceId: string | undefined,
    private readonly now: () => number,
    private readonly maxCalls: number | undefined,
  ) {
    if (maxCalls !== undefined && (!Number.isSafeInteger(maxCalls) || maxCalls < 0))
      throw Error('Invalid inference call limit');
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(
        'PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, body TEXT NOT NULL); COMMIT',
      );
      for (const row of this.db.prepare('SELECT body FROM events ORDER BY id').iterate())
        this.state.apply(JSON.parse(String(row.body)));
      if (traceId && !this.state.traceId) this.commit({ kind: 'trace', id: traceId });
      // An old approval cannot be redispatched. An interrupted dispatch may already have written.
      for (const o of this.state.objectives) {
        if (o.phase === 'authorized' || o.phase === 'dispatched')
          this.commit({
            kind: 'settled',
            scope: scope(o),
            outcome: o.phase === 'authorized' ? 'cancelled_before_effect' : 'uncertain_effect',
          });
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() {
    this.db.close();
  }
  private get budget() {
    if (this.maxCalls === undefined) return;
    const reserved = this.state.requests.length;
    return { limit: this.maxCalls, reserved, remaining: Math.max(0, this.maxCalls - reserved) };
  }

  reserve(task: Task, question: Question) {
    const at = this.now();
    const budget = this.budget;
    if (budget?.remaining === 0) {
      this.commit({ kind: 'limited', task, at, limit: budget.limit });
      return;
    }
    const request = this.state.requests.length;
    this.commit({
      kind: 'asked',
      task,
      question,
      at,
      policy: 'inspection-v2',
      attempt: this.state.attempts(task) + 1,
      ...(budget ? { remaining: budget.remaining - 1 } : {}),
    });
    return { request, at };
  }

  snapshot() {
    const { outbox, objectives, messages, packets, classifiedThrough } = this.state;
    return structuredClone({
      attention: this.state.attention,
      budget: this.budget,
      outbox,
      objectives,
      messages,
      deliveredEvidence: this.state.deliveredEvidence,
      packets,
      classifiedThrough,
    });
  }

  commit(event: Event) {
    this.db.prepare('INSERT INTO events(body) VALUES (?)').run(JSON.stringify(event));
    this.state.apply(event);
  }

  bindClassified() {
    const s = this.state;
    while (s.fenced) {
      const input = s.outbox[s.classifiedThrough]!;
      if (!input.route || input.stalled) break;
      const packets = packetsFor(s, input);
      if (!packets) {
        this.commit({ kind: 'ambiguous', seq: input.seq });
        break;
      }
      const route = packets.length
        ? s.requests.filter((r) => r.task.kind === 'route' && r.task.seq === input.seq).at(-1)
        : undefined;
      const chat =
        route && input.command.kind === 'chat' ? { text: input.command.text, role: route.question.role } : undefined;
      const cancel = input.interaction?.kind === 'cancel' ? s.objectives[input.interaction.id - 1] : undefined;
      this.commit({
        kind: 'bound',
        seq: input.seq,
        route: input.route,
        ...(input.route === 'dependencies' && input.command.kind === 'chat'
          ? { dependency: dependencyScope(s, input.command.text) }
          : {}),
        ...(input.route === 'compare' && input.command.kind === 'chat'
          ? { comparison: comparisonFor(s, input.command.text) }
          : {}),
        packets: chat ? packets.map((p) => recordBasis(p, chat)) : packets,
        ...(cancel ? { expected: scope(cancel) } : {}),
      });
    }
  }

  deliver() {
    const s = this.state;
    if (s.fenced) return;
    // Publish inspection evidence first. A replacement answer can then use the new
    // delivered revision in this same wake, even after recovery with no running calls.
    for (const [index, m] of s.messages.entries()) {
      if (m.query || m.state !== 'queued' || !m.scope.every((v) => s.current(v))) continue;
      const attention = assessAttention(s, m, this.now());
      this.commit({ kind: 'delivered', index, ...(attention ? { attention } : {}) });
    }
    for (const [index, m] of s.messages.entries()) {
      if (!m.query || m.state === 'delivered' || m.recomputed) continue;
      if (m.state === 'queued' && m.scope.every((v) => s.current(v))) {
        this.commit({ kind: 'delivered', index });
        continue;
      }
      const targets = m.scope.map((v) => s.objectives[v.id - 1]!);
      if (targets.some((o) => o.phase === 'reading' || o.phase === 'planning' || o.phase === 'queued')) continue;
      // Reuse the validated operation only. The previous answer and evidence are stale.
      this.commit({ kind: 'recomputed', index, scope: targets.map(scope) });
    }
  }

  dispatch(expected: Scope, authority: GrantAuthority, signal: AbortSignal) {
    const o = this.state.current(expected);
    if (this.state.fenced || o?.phase !== 'authorized' || !o.archive || !this.archive) return;
    const { key, body } = o.archive;
    const destination = this.archive.destination;
    const grant = issueGrant(authority, 'report.archive', key, o.watermark, destination);
    if (!grant) {
      if (this.state.current(expected))
        this.commit({ kind: 'settled', scope: expected, outcome: 'cancelled_before_effect' });
      return;
    }
    // Recheck the approved branch revisions and exact payload immediately before the single effect.
    let dispatched = false;
    try {
      if (this.state.fenced || !this.state.current(expected)) return;
      const planned = planArchive(o, o.watermark);
      if (signal.aborted || planned.key !== key || planned.body !== body) {
        this.commit({ kind: 'settled', scope: expected, outcome: 'cancelled_before_effect' });
        return;
      }
      this.commit({ kind: 'dispatched', scope: expected });
      dispatched = true;
      return { grant, inputs: { destination, key, body }, scope: scope(o) };
    } finally {
      if (!dispatched) authority.revoke(grant);
    }
  }

  submit(raw: Command): Receipt {
    const command = canonical(raw);
    const s = this.state;
    const prior = s.outbox.find((i) => i.command.key === command.key);
    if (prior) {
      if (JSON.stringify(prior.command) !== JSON.stringify(command)) throw new Error('Conflicting idempotency key');
      return { seq: prior.seq, accepted: prior.accepted };
    }
    const seq = s.outbox.length + 1;
    let accepted = true;
    const detail: Pick<Input, 'route' | 'archive' | 'check' | 'interaction' | 'packet' | 'stoppedBeforeWrite'> = {};
    if (command.kind === 'withdraw') accepted = s.outbox[command.seq - 1]?.stalled === true;
    else if (command.kind === 'attention')
      accepted = command.rev === s.attention.rev && command.mode !== s.attention.mode;
    else if (command.kind === 'chat') {
      const direct = interaction(s, command.text.trim());
      if (direct) detail.interaction = direct;
      else if (changeTarget(command.text)) detail.route = 'changes';
      else {
        const control = sourceControl(command.text);
        if (control) detail.route = control.kind;
      }
    } else {
      const o = s.current(command);
      if (!o) accepted = false;
      else {
        const policy = cardActions(o, s.fenced, !!this.archive, s.outbox[s.classifiedThrough]);
        switch (command.kind) {
          case 'archive':
            accepted = policy.canArchive;
            if (accepted) detail.archive = planArchive(o, seq);
            break;
          case 'reconcile':
            accepted = policy.canReconcile;
            if (accepted) {
              try {
                const { key, body } = o.archive!;
                // The host may only have stopped after the initial wait ended. Keep
                // that evidence even when this file check is inconclusive.
                const stopped = o.stoppedBeforeWrite || this.archive!.confirmedStop?.(key, body) === true;
                if (stopped) detail.stoppedBeforeWrite = true;
                const check = this.archive!.check(key, body, stopped);
                detail.check =
                  (stopped && check === 'completed') || (!stopped && check === 'not_committed') ? 'unknown' : check;
              } catch {
                detail.check = 'unknown';
              }
            }
            break;
          case 'retry':
            accepted = policy.canRetry;
            break;
          case 'save':
            accepted = policy.canSave;
            break;
          case 'cancel':
            accepted = policy.canCancel;
            break;
          case 'seen':
            accepted = policy.canMarkSeen;
            break;
          case 'defer':
            accepted = policy.canDefer;
            break;
          case 'reopen':
            accepted = policy.canReopen;
            break;
          case 'refresh':
          case 'resolve':
          case 'redirect':
            accepted =
              command.kind === 'refresh'
                ? policy.canRefresh
                : command.kind === 'resolve'
                  ? policy.resolution?.seq === command.seq && policy.resolution.sources.includes(command.source)
                  : policy.canRedirect && command.source !== o.source;
            if (accepted)
              detail.packet = recordBasis({
                id: o.id,
                source: command.kind === 'refresh' ? o.source : command.source,
                rev: o.rev + 1,
                watermark: seq,
                previous: s.latestPacket(o.id).watermark,
              });
            if (command.kind === 'refresh' && detail.packet?.basis)
              detail.packet.basis.interpretation = o.phase === 'failed' ? 'inspect' : 'refresh';
            if (command.kind === 'resolve' && detail.packet?.basis) detail.packet.basis.resolves = command.seq;
            break;
        }
      }
    }
    // A pipelined request can name a report whose earlier message has not been bound yet.
    const awaitTarget = detail.interaction?.kind === 'cancel' && !detail.interaction.expected && s.fenced;
    const input = {
      ...detail,
      command: structuredClone(command),
      at: this.now(),
      seq,
      accepted,
      bound: command.kind !== 'chat' || (!!detail.interaction && !awaitTarget),
    };
    this.commit({ kind: 'received', input });
    return { seq, accepted };
  }
}

// A host or provider can ignore abort. Stop waiting anyway and keep the late result
// outside the commit path. A lost write acknowledgement requires reconciliation.
async function bounded<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let stop!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
  });
  try {
    const result = await Promise.race([aborted, work()]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

// A held Action can be released in the same turn as a stop. Revoke synchronously,
// even if the host reenters Loom before returning its handle.
async function invokeBounded(
  signal: AbortSignal,
  authority: GrantAuthority,
  grant: Grant,
  invoke: () => ReturnType<CapabilityHost['invoke']>,
) {
  let handle: InvocationHandle | undefined;
  const stop = () => {
    authority.revoke(grant);
    try {
      handle?.requestCancel();
    } catch {
      // A host fault cannot restore the grant or prevent cancellation of the wait.
    }
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    const call = invoke();
    if (call.kind === 'rejected') return call;
    handle = call;
    if (signal.aborted) stop();
    return await bounded(signal, () => call.result);
  } finally {
    signal.removeEventListener('abort', stop);
    authority.revoke(grant);
  }
}

// Reserve before yielding. Separate limits keep steering and read-only answers responsive
// when planning or Action work is waiting on a provider.
const concurrency = { route: 4, plan: 4, compare: 2, action: 6 } as const;
export class Loom {
  private readonly inFlight = { route: 0, plan: 0, compare: 0, action: 0 };
  private readonly writer: RuntimeCommitter;
  private readonly running = new Map<string, Promise<void>>();
  private readonly operations = new Map<string, { controller: AbortController; scope: Scope[] }>();
  private closed = false;
  private recovering = true;
  constructor(
    path: string,
    private readonly ports: Ports,
  ) {
    this.writer = new RuntimeCommitter(path, ports.archive, ports.traceId, ports.now, ports.maxCalls);
    this.ports = { ...ports, reads: { ...ports.reads } };
  }
  private get state() {
    return this.writer.state;
  }
  submit(command: Command) {
    const receipt = this.writer.submit(command);
    this.abortObsolete();
    return receipt;
  }
  decisions(): DecisionLedger {
    return decisionLedger(this.state, this.ports.disclosedModels ?? []);
  }
  snapshot() {
    return { ...this.writer.snapshot(), archiveEnabled: !!this.ports.archive };
  }
  close() {
    this.closed = true;
    this.abortObsolete();
    this.writer.close();
  }

  private question(task: Task): Question {
    const s = this.state;
    const seq = task.kind === 'plan' ? task.scope.watermark : task.seq;
    const command = s.outbox[seq - 1]!.command;
    if (command.kind !== 'chat') throw new Error('Expected chat');
    const fast = task.kind === 'route' && s.attempts(task) < 2;
    const state = project(s.objectives, command.text, task, fast);
    if (task.kind === 'route')
      return {
        role: fast ? 'fast_decision' : 'orchestrator',
        options: routing,
        instructions:
          'Classify this chat message. A correction names one or more existing reports. Never authorize an effect.',
        state,
      };
    if (task.kind === 'compare')
      return {
        role: 'orchestrator',
        state,
        instructions:
          'Select the comparison requested by the user. Loom computes it over all selected reports, including omitted ones.',
        options: { most: 'Longest by line count', fewest: 'Shortest by line count', clarify: 'Other or ambiguous' },
      };
    return {
      role: 'orchestrator',
      state: { ...state, assignment: s.current(task.scope)!.source },
      instructions:
        'Choose the next step for this one assigned document. A redirect requests a fresh inspection. Do not infer write authority.',
      options: {
        inspect: 'Inspect the assigned document or repository package manifests for line counts and digests',
        clarify: 'The request cannot be satisfied by this inspection',
      },
    };
  }

  private async decide(task: Task, signal: AbortSignal) {
    const s = this.state;
    if (task.kind === 'plan' && !s.current(task.scope)) return;
    const question = this.question(task);
    const reservation = this.writer.reserve(task, question);
    if (!reservation) return;
    const { request, at } = reservation;
    let decision: Decision | null = null;
    try {
      const result = await bounded(signal, () => this.ports.gateway(structuredClone(question), signal));
      if (
        typeof result.choice === 'string' &&
        Object.hasOwn(question.options, result.choice) &&
        typeof result.model === 'string' &&
        [result.inputTokens, result.outputTokens].every((n) => Number.isSafeInteger(n) && n >= 0)
      ) {
        const { choice, model, inputTokens, outputTokens } = result;
        decision = { choice, model, inputTokens, outputTokens };
      }
    } catch {
      /* An unavailable provider is recorded as an unsuccessful attempt. */
    }
    if (!this.closed)
      this.writer.commit({ kind: 'decided', request, decision, elapsed: Math.max(0, this.ports.now() - at) });
  }

  private async inspect(expected: ReadScope, signal: AbortSignal) {
    const o = this.state.current(expected);
    if (
      !o ||
      o.phase !== 'reading' ||
      !o.branches.some(
        (b) => b.source === expected.source && b.branch_rev === expected.branch_rev && b.status === 'pending',
      )
    )
      return;
    const { authority, host, reads } = this.ports;
    const read = reads[expected.source];
    let ref: string | undefined;
    try {
      signal.throwIfAborted();
      ref = typeof read === 'function' ? read() : read;
    } catch {
      // A missing or rejected source is handled by the same failed-branch transition.
    }
    let evidence: Evidence | null = null;
    let problem: ReadProblem = 'source';
    if (ref) {
      try {
        problem = 'grant';
        const grant = issueGrant(
          authority,
          'source.inspect',
          'read-' + expected.id + '-' + expected.watermark + '-' + expected.source,
          expected.watermark,
          ref,
        );
        if (!grant) throw Error('Read grant unavailable');
        problem = 'host';
        const result = await invokeBounded(signal, authority, grant, () =>
          host.invoke(grant, 'source.inspect', { source: ref }),
        );
        if ('code' in result) {
          if (result.code === 'DENIED') problem = 'denied';
        } else if (result.outcome === 'failed' && result.failure === 'denied') {
          problem = 'denied';
        } else if (result.outcome === 'succeeded') {
          problem = 'evidence';
          const data = result.output as { source: string; line_count: number; digest: string };
          if (
            data.source === ref &&
            Number.isSafeInteger(data.line_count) &&
            data.line_count >= 0 &&
            typeof data.digest === 'string' &&
            /^[a-f0-9]{16}$/.test(data.digest)
          ) {
            const facts = { lines: data.line_count, digest: data.digest };
            if (o.source === 'Repository') {
              problem = 'manifest';
              const body = this.ports.manifestText?.(ref);
              if (body === undefined) throw Error('Missing manifest snapshot');
              const labels = dependencies(expected.source, body, facts.digest);
              if (body.split('\n').length !== facts.lines) throw Error('Manifest line count mismatch');
              evidence = { ...facts, dependencies: labels };
            } else evidence = facts;
          }
        }
      } catch {
        /* A host fault must settle the assignment visibly. */
      }
    }
    if (!this.closed)
      this.writer.commit({
        kind: 'inspected',
        scope: expected,
        evidence,
        ...(evidence ? {} : { problem: signal.aborted ? ('timeout' as const) : problem }),
      });
  }

  private async archive(expected: Scope, signal: AbortSignal) {
    const { authority, host, archive } = this.ports;
    const dispatch = this.writer.dispatch(expected, authority, signal);
    if (!dispatch) return;
    const { grant, inputs } = dispatch;
    let outcome: Settlement = 'uncertain_effect';
    let stoppedBeforeWrite = false;
    try {
      const result = await invokeBounded(signal, authority, grant, () =>
        host.invoke(grant, 'report.archive', inputs, { invocation_id: inputs.key, reject_existing: true }),
      );
      // DENIED may also mean the invocation identity already exists.
      if ('code' in result) {
        if (result.code !== 'DENIED') outcome = 'failed';
      } else {
        if (
          result.outcome === 'succeeded' &&
          (result.output as { receipt: string })?.receipt === inputs.key &&
          archive!.check(inputs.key, inputs.body) === 'completed'
        )
          outcome = 'completed';
      }
    } catch {
      // Dispatch is durable. A lost acknowledgement is never permission to retry.
    }
    if (this.closed) return;
    if (outcome === 'uncertain_effect') {
      try {
        stoppedBeforeWrite = archive!.confirmedStop?.(inputs.key, inputs.body) === true;
      } catch {
        // Without a trusted record, the effect remains uncertain.
      }
    }
    this.writer.commit({
      kind: 'settled',
      scope: dispatch.scope,
      outcome,
      ...(stoppedBeforeWrite ? { stoppedBeforeWrite } : {}),
    });
  }

  // Work runs outside the writer. Each result re-enters with only its own dependencies.
  private abortObsolete() {
    for (const { scope, controller } of this.operations.values()) {
      if (this.closed || scope.some((expected) => !this.state.current(expected))) controller.abort();
    }
  }

  private launch(
    key: string,
    kind: Task['kind'] | 'action',
    expected: Scope[],
    work: (signal: AbortSignal) => Promise<void>,
  ) {
    if (this.running.has(key) || this.inFlight[kind] >= concurrency[kind]) return;
    this.inFlight[kind]++;
    const controller = new AbortController();
    this.operations.set(key, { controller, scope: expected });
    const promise = Promise.resolve()
      .then(() => (this.closed ? undefined : work(AbortSignal.any([controller.signal, this.ports.deadline(kind)]))))
      .finally(() => {
        this.inFlight[kind]--;
        this.operations.delete(key);
        this.running.delete(key);
      });
    this.running.set(key, promise);
  }

  private schedule(deliver: boolean) {
    const s = this.state;
    for (const input of s.outbox) {
      if (input.bound || input.route || input.stalled) continue;
      const task = { kind: 'route', seq: input.seq } as const;
      this.launch('route' + input.seq, task.kind, [], (signal) => this.decide(task, signal));
    }
    this.writer.bindClassified();
    if (deliver) this.deliver();
    this.abortObsolete();
    for (const o of s.objectives) {
      const expected = scope(o);
      const key = o.id + '-' + o.rev;
      if (o.phase === 'authorized' && !s.fenced) {
        this.launch('archive' + key, 'action', [], (signal) => this.archive(expected, signal));
      } else if (o.phase === 'planning') {
        const task = { kind: 'plan', scope: expected } as const;
        this.launch('plan' + key, task.kind, [expected], (signal) => this.decide(task, signal));
      } else if (o.phase === 'reading') {
        for (const branch of o.branches) {
          if (branch.status !== 'pending') continue;
          const assignment = { ...expected, source: branch.source, branch_rev: branch.branch_rev };
          this.launch('read' + key + '-' + branch.source, 'action', [expected], (signal) =>
            this.inspect(assignment, signal),
          );
        }
      }
    }
    if (!s.fenced)
      for (const [seq, { wait, comparison }] of s.pendingComparisons) {
        if (wait.some((id) => ['planning', 'reading', 'queued'].includes(s.objectives[id - 1]!.phase))) continue;
        const reports = comparison ? comparison.ids.map((id) => s.objectives[id - 1]!) : s.objectives;
        const task = {
          kind: 'compare',
          seq,
          scope: reports.map(scope),
          ...(comparison ? { selection: comparison.selection } : {}),
        } as const;
        this.launch('compare' + seq, task.kind, task.scope, (signal) => this.decide(task, signal));
      }
  }

  deliver() {
    this.writer.deliver();
  }

  async run(deliver = true) {
    // Outstanding calls at restart already consumed their reservations. Never reissue a plan silently.
    if (this.recovering && !this.closed) {
      this.recovering = false;
      for (const request of this.state.unsettled)
        this.writer.commit({ kind: 'decided', request, decision: null, elapsed: 0, interrupted: true });
    }
    while (!this.closed) {
      this.schedule(deliver);
      if (!this.running.size) return;
      await Promise.race(this.running.values());
    }
  }
}
