import { createHash } from 'node:crypto';
import type { Decision, Question } from '@weave/gateway';
import type { Attention, AttentionFacts, Mode } from './attention.js';
import type { dependencies } from './manifest.js';

export const documents = ['Vision', 'Architecture', 'Glossary'] as const;
export const manifests = ['Fabric', 'Weft', 'Gauge'] as const;
export const sources = [...documents, 'Repository'] as const;
export type Source = (typeof sources)[number];
export type ReadSource = (typeof documents)[number] | (typeof manifests)[number];

const readProblems = {
  source: 'Check the registered file, its size and UTF-8 encoding.',
  grant: 'Could not issue a read grant. Check the configured read policy.',
  denied: 'Read denied. Check the source permissions.',
  timeout: 'Read timed out. Check the host before retrying.',
  host: 'The host could not complete the read. Check the host before retrying.',
  manifest: 'Could not verify the manifest. Check the package name and dependencies.',
  evidence: 'Could not verify the read result. Check the source and host.',
} as const;
export type ReadProblem = keyof typeof readProblems;

export interface Scope {
  id: number;
  rev: number;
  watermark: number;
}
export interface ReadScope extends Scope {
  source: ReadSource;
  branch_rev: number;
}
export interface Evidence {
  lines: number;
  digest: string;
  dependencies?: ReturnType<typeof dependencies>;
}
export interface DeliveredReport {
  report: number;
  packet: number;
  seq: number;
  evidence: Evidence;
  entries: { source: ReadSource; evidence: Evidence }[];
}
export interface Branch {
  source: ReadSource;
  branch_rev: number;
  status: 'pending' | 'completed' | 'failed';
  evidence?: Evidence;
  problem?: { kind: ReadProblem; count: number };
}

export type ArchiveCheck = 'completed' | 'not_committed' | 'unknown';
export type Settlement = 'completed' | 'failed' | 'cancelled_before_effect' | 'uncertain_effect';
export type EffectState = 'authorized' | 'dispatched' | Settlement;
export interface EffectRecord {
  operation: string;
  key: string;
  body: string;
  state: EffectState;
  stoppedBeforeWrite?: boolean;
}

export type ObjectiveStatus =
  | 'reading'
  | 'queued'
  | 'ready'
  | 'saved'
  | 'cancelled'
  | 'failed'
  | 'authorized'
  | 'dispatched'
  | 'uncertain_effect'
  | 'archived';

export interface Objective extends Scope {
  source: Source;
  phase: 'reading' | 'queued' | 'ready' | 'saved' | 'cancelled' | 'failed';
  branches: Branch[];
  seen?: boolean;
  deferred?: boolean;
  evidence?: Evidence;
  changes?: { since: number; details: string[] };
  failure?: string;
  effect?: EffectRecord;
}

export interface Packet extends Scope {
  source: Source;
  previous: number | null;
  basis?: {
    origin: 'chat' | 'card';
    resolves?: number;
    span?: [number, number];
    role?: Question['role'];
    reads: ReadSource[];
    authority: 'read';
    operation: 'source.inspect';
    criteria: 'lines_and_digest' | 'verified_manifest_dependencies';
    interpretation: 'inspect' | 'redirect' | 'refresh';
  };
}

export type Route = 'inspect' | 'redirect' | 'read_inference' | 'clarify' | 'implement' | 'status' | 'cancel';
export type Command =
  | { kind: 'attention'; key: string; rev: number; mode: Mode }
  | { kind: 'chat'; key: string; text: string }
  | { kind: 'withdraw'; key: string; seq: number }
  | (Scope & { kind: 'refresh'; key: string })
  | (Scope & { kind: 'save' | 'cancel' | 'seen' | 'defer' | 'reopen' | 'retry' | 'archive' | 'reconcile'; key: string })
  | (Scope & { kind: 'resolve'; seq: number; source: Source; key: string })
  | (Scope & { kind: 'redirect'; source: Source; key: string });
export type Receipt = { seq: number; accepted: boolean };

export type Input = Receipt & {
  command: Command;
  packet?: Packet;
  at?: number;
  effect?: Pick<EffectRecord, 'operation' | 'key' | 'body'>;
  check?: ArchiveCheck;
  stoppedBeforeWrite?: true;
  interaction?:
    | { kind: 'cancel'; id: number; expected?: Scope }
    | { kind: 'stop'; approvals: Scope[] }
    | { kind: 'waiting'; seq: number; stalled: boolean };
  route?: Route;
  routeAnswer?: string;
  routeAnswerScope?: Scope[];
  stalled?: boolean;
  bound?: boolean;
};

export interface Message {
  topic?: AttentionFacts['topic'];
  attention?: Attention;
  text: string;
  seq: number;
  from: 'user' | 'loom';
  scope: Scope[];
  state: 'queued' | 'delivered' | 'withdrawn';
  corrects?: number;
}

export type Task =
  | { kind: 'route'; seq: number }
  | { kind: 'read_inference'; seq: number; scope: Scope[]; targeted: boolean };

export interface RequestObjectiveSummary {
  id: number;
  rev: number;
  watermark: number;
  source: Source;
  status: ObjectiveStatus;
  selected?: boolean;
  lines?: number;
}

export interface RequestRecord {
  task: Task;
  role: Question['role'];
  options: string[];
  at: number;
  policy?: string;
  attempt?: number;
  remaining?: number;
  total: number;
  omitted?: number;
  disclosedBytes?: number;
  objectives: RequestObjectiveSummary[];
}

export type Event =
  | { kind: 'received'; input: Input }
  | { kind: 'ambiguous'; seq: number }
  | { kind: 'trace'; id: string }
  | { kind: 'limited'; task: Task; at: number; limit: number }
  | {
      kind: 'asked';
      task: Task;
      role?: Question['role'];
      options?: string[];
      includedIds?: number[];
      omitted?: number;
      disclosedBytes?: number;
      question?: Question;
      at: number;
      policy?: string;
      attempt?: number;
      remaining?: number;
    }
  | {
      kind: 'decided';
      request: number;
      decision: Decision | null;
      elapsed: number;
      interrupted?: boolean;
      lowConfidence?: boolean;
    }
  | {
      kind: 'bound';
      seq: number;
      route: Route;
      packets: Packet[];
      queryScope?: { ids: number[]; targeted: boolean };
      answer?: string;
      answerScope?: Scope[];
      expected?: Scope;
    }
  | { kind: 'inspected'; scope: Scope | ReadScope; evidence: Evidence | null; problem?: ReadProblem }
  | { kind: 'dispatched'; scope: Scope }
  | { kind: 'settled'; scope: Scope; outcome: Settlement; stoppedBeforeWrite?: boolean }
  | { kind: 'delivered'; index: number; attention?: Attention };

export const statusQuestion = (text: string) =>
  /^(status|what (?:is|are) (?:you|we) (?:doing|working on)|what['’]s happening)\??$/i.test(text.trim());

const ordinals = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];

export function reportNumbers(text: string) {
  return [
    ...text.matchAll(
      /#([1-9]\d*)\b|\b([1-9]\d*)(?:st|nd|rd|th)\s+report\b|\b(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\b/gi,
    ),
  ].map((match) =>
    match[1] ? Number(match[1]) : match[2] ? Number(match[2]) : ordinals.indexOf(match[3]!.toLowerCase()) + 1,
  );
}

export function namedSources(text: string) {
  const names = [...text.matchAll(/\b(vision|architecture|glossary|repository)\b/gi)].map((m) =>
    sources.find((s) => s.toLowerCase() === m[0].toLowerCase())!,
  );
  return [...new Set(names)];
}

export function objectiveStatus(o: Objective): ObjectiveStatus {
  if (o.effect?.state === 'completed') return 'archived';
  if (o.effect && ['authorized', 'dispatched', 'uncertain_effect'].includes(o.effect.state))
    return o.effect.state as ObjectiveStatus;
  return o.phase;
}

export function active(o: Objective) {
  return !['saved', 'cancelled', 'archived', 'dispatched', 'uncertain_effect'].includes(objectiveStatus(o));
}

export function scope({ id, rev, watermark }: Scope): Scope {
  return { id, rev, watermark };
}

export function planArchive(o: Objective, seq: number): Pick<EffectRecord, 'operation' | 'key' | 'body'> {
  const body =
    JSON.stringify({
      report: o.id,
      source: o.source,
      evidence: o.evidence,
      entries: o.branches.map(({ source, branch_rev, evidence }) => ({ source, branch_rev, evidence })),
    }) + '\n';
  const digest = createHash('sha256').update(body).digest('hex');
  return { operation: 'report.archive', key: 'report-' + o.id + '-' + seq + '-' + digest, body };
}

export function recordBasis(packet: Packet, chat?: { text: string; role: Question['role'] }): Packet {
  const { source } = packet;
  const basis: NonNullable<Packet['basis']> = {
    origin: chat ? 'chat' : 'card',
    interpretation: packet.previous === null ? 'inspect' : 'redirect',
    authority: 'read',
    operation: 'source.inspect',
    reads: source === 'Repository' ? [...manifests] : [source],
    criteria: source === 'Repository' ? 'verified_manifest_dependencies' : 'lines_and_digest',
  };
  if (chat) {
    const match = new RegExp('\\b' + source + '\\b', 'i').exec(chat.text);
    if (match) basis.span = [match.index, match.index + source.length];
    basis.role = chat.role;
  }
  return { ...packet, basis };
}

export function packetsFor(state: State, input: Input): Packet[] | null {
  if (input.command.kind !== 'chat') return [];
  const text = input.command.text;
  const unique = namedSources(text);
  const targets = [...new Set(reportNumbers(text))];
  if (input.route === 'redirect') {
    if (unique.length !== 1 || !targets.length || targets.length > 4) return null;
    const packets: Packet[] = [];
    for (const id of targets) {
      const o = state.objectives[id - 1];
      if (!o || !active(o) || o.watermark >= input.seq) return null;
      packets.push({
        id,
        source: unique[0]!,
        watermark: input.seq,
        rev: o.rev + 1,
        previous: state.latestPacket(id).watermark,
      });
    }
    return packets;
  }
  if (input.route !== 'inspect') return [];
  if (targets.length) return null;
  return unique.slice(0, 4).map((source, i) => ({
    id: state.objectives.length + i + 1,
    source,
    watermark: input.seq,
    rev: 1,
    previous: null,
  }));
}

const phaseMoves = {
  reading: ['action', 'evidence', 'Inspect the registered source'],
  queued: ['runtime', 'delivery', 'Deliver current evidence'],
  ready: ['user', 'reply', 'Save this report locally or cancel'],
  failed: ['user', 'reply', 'Retry the failed inspection, redirect or cancel'],
  authorized: ['runtime', 'dispatch', 'Check approval before writing a local copy'],
  dispatched: ['action', 'receipt', 'Writing the approved local copy'],
  uncertain_effect: [
    'external',
    'reconciliation',
    'Archive unconfirmed. Check the local copy before taking further action.',
  ],
  archived: ['nobody', null, 'Archived locally'],
  saved: ['nobody', null, 'Saved locally'],
  cancelled: ['nobody', null, 'Cancelled'],
} as const;

export function nextMove(o: Objective) {
  const [responsible_party, wake, reason] = phaseMoves[objectiveStatus(o)];
  return {
    branch: 'inspection',
    responsible_party,
    reason: o.deferred ? 'Deferred until you reopen this report' : reason,
    blocker: responsible_party === 'user' ? reason : null,
    wake_condition: o.deferred ? 'reopen' : wake,
    last_progress: o.rev,
    next_review: null,
  };
}

function readAdvice(branch: Branch) {
  const problem = branch.problem;
  if (!problem) return 'Retry the failed inspection';
  const repeated = problem.count > 1 ? problem.count + ' consecutive failures. ' : '';
  return repeated + readProblems[problem.kind];
}

export function branchMove(o: Objective, branch: Branch) {
  const status = objectiveStatus(o);
  const pending = branch.status === 'pending';
  const failed = branch.status === 'failed';
  const activeRead = active(o) && pending && status === 'reading';
  const responsible_party =
    !active(o) || branch.status === 'completed' ? 'nobody' : failed ? 'user' : activeRead ? 'action' : 'runtime';
  return {
    branch: branch.source,
    responsible_party,
    reason: !active(o)
      ? nextMove(o).reason
      : failed
        ? readAdvice(branch)
        : pending
          ? nextMove(o).reason
          : 'Inspection complete',
    blocker: failed && active(o) ? 'Inspection failed' : null,
    wake_condition: responsible_party === 'nobody' ? null : failed ? 'reply' : activeRead ? 'evidence' : 'delivery',
    last_progress: branch.branch_rev,
    next_review: null,
  } as const;
}

export function cardActions(o: Objective, fenced: boolean, archiveEnabled = false, blocking?: Input) {
  const status = objectiveStatus(o);
  const alternatives =
    blocking?.stalled && blocking.route && blocking.command.kind === 'chat' && active(o) && !o.deferred
      ? namedSources(blocking.command.text).filter((name) => name !== o.source)
      : [];
  const review = !fenced && (status === 'ready' || status === 'failed');
  return {
    ...(alternatives.length ? { resolution: { seq: blocking!.seq, sources: alternatives } } : {}),
    canRefresh: review && !o.deferred && status === 'ready',
    canArchive: archiveEnabled && review && !o.deferred && status === 'ready',
    canReconcile: archiveEnabled && !fenced && status === 'uncertain_effect',
    canCancel: active(o),
    canRetry: review && !o.deferred && status === 'failed' && o.branches.some((b) => b.status === 'failed'),
    canSave: review && !o.deferred && status === 'ready',
    canDefer: review && !o.deferred,
    canReopen: review && !!o.deferred,
    canMarkSeen: review && !o.seen && !o.deferred,
    canRedirect: !fenced && active(o) && !o.deferred,
  };
}

function summarizeChanges(previous: DeliveredReport, current: DeliveredReport) {
  if (previous.entries.length !== current.entries.length) return;
  const details: string[] = [];
  for (const [index, { source, evidence }] of current.entries.entries()) {
    const before = previous.entries[index]!;
    if (source !== before.source) return;
    const old = before.evidence;
    if (old.digest === evidence.digest) continue;
    const parts = [
      source,
      evidence.lines === old.lines ? 'Content changed, same line count' : old.lines + ' → ' + evidence.lines + ' lines',
    ];
    if (old.dependencies && evidence.dependencies) {
      const added = evidence.dependencies.filter((name) => !old.dependencies!.includes(name));
      const removed = old.dependencies.filter((name) => !evidence.dependencies!.includes(name));
      if (added.length) parts.push('Added ' + added.join(', '));
      if (removed.length) parts.push('Removed ' + removed.join(', '));
    }
    details.push(parts.join(' · '));
  }
  return { since: previous.seq, details };
}

export interface PrefixCompactionConfig {
  maxDeltas?: number;
  maxBytes?: number;
}

export interface CanonicalObjective {
  id: number;
  rev: number;
  watermark: number;
  source: Source;
  status: ObjectiveStatus;
  lines?: number;
  digest?: string;
  changes?: { since: number; details: string[] };
  branches?: {
    source: ReadSource;
    status: Branch['status'];
    lines?: number;
    digest?: string;
    dependencies?: ReturnType<typeof dependencies>;
  }[];
}

export function canonicalObjective(o: Objective): CanonicalObjective {
  const status = objectiveStatus(o);
  const disclosed = status !== 'queued' && status !== 'cancelled';
  return {
    ...scope(o),
    source: o.source,
    status,
    ...(disclosed && o.evidence ? { lines: o.evidence.lines, digest: o.evidence.digest } : {}),
    ...(disclosed && o.changes ? { changes: o.changes } : {}),
    ...(disclosed && o.source === 'Repository'
      ? {
          branches: o.branches.map((b) => ({
            source: b.source,
            status: b.status,
            ...(b.evidence
              ? { lines: b.evidence.lines, digest: b.evidence.digest, dependencies: b.evidence.dependencies }
              : {}),
          })),
        }
      : {}),
  };
}

const DEFAULT_PREFIX_MAX_DELTAS = 24;
const DEFAULT_PREFIX_MAX_BYTES = 16_384;
const IMMUTABLE_STATUSES: ReadonlySet<ObjectiveStatus> = new Set(['saved', 'cancelled', 'archived']);

function resolvePrefixThreshold(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid ' + name);
  return value;
}

export class State {
  version = 0;
  attention: { mode: Mode; rev: number } = { mode: 'normal', rev: 1 };
  readonly outbox: Input[] = [];
  readonly outboxByKey = new Map<string, Input>();
  readonly objectives: Objective[] = [];
  readonly packets: Packet[] = [];
  readonly latestPacketById = new Map<number, Packet>();
  readonly deliveredEvidence: DeliveredReport[] = [];
  readonly deliveredByReport = new Map<number, DeliveredReport[]>();
  readonly messages: Message[] = [];
  readonly limits: Extract<Event, { kind: 'limited' }>[] = [];
  readonly requests: RequestRecord[] = [];
  readonly attemptCounts = new Map<string, number>();
  readonly results: (Extract<Event, { kind: 'decided' }> & { obsolete: boolean })[] = [];
  readonly unsettled = new Set<number>();
  readonly escalatedRoutes = new Set<number>();
  readonly pendingQueries = new Map<number, { ids: number[]; targeted: boolean; wait: number[] }>();
  readonly actionableObjectiveIds = new Set<number>();
  traceId?: string;
  classifiedThrough = 0;
  firstUnboundOutbox = 0;
  firstQueuedMessage = 0;
  prefixCheckpointVersion = 0;
  prefixCheckpoint = JSON.stringify({ kind: 'workspace_checkpoint', objectives: [], version: 0 });
  private prefixCheckpointBytes = Buffer.byteLength(this.prefixCheckpoint);
  readonly prefixDeltas: string[] = [];
  prefixDeltaBytes = 0;
  private readonly prefixLastById = new Map<number, string>();
  private readonly prefixImmutableIds: number[] = [];
  private readonly prefixImmutableCanonical: CanonicalObjective[] = [];
  private readonly prefixImmutableById = new Map<number, CanonicalObjective>();
  private readonly prefixImmutableSet = new Set<number>();
  private readonly prefixMaxDeltas: number;
  private readonly prefixMaxBytes: number;

  constructor(prefixCompaction?: PrefixCompactionConfig) {
    this.prefixMaxDeltas = resolvePrefixThreshold(
      prefixCompaction?.maxDeltas,
      DEFAULT_PREFIX_MAX_DELTAS,
      'prefixCompaction.maxDeltas',
    );
    this.prefixMaxBytes = resolvePrefixThreshold(
      prefixCompaction?.maxBytes,
      DEFAULT_PREFIX_MAX_BYTES,
      'prefixCompaction.maxBytes',
    );
  }

  canonicalFor(o: Objective): CanonicalObjective {
    return this.prefixImmutableById.get(o.id) ?? canonicalObjective(o);
  }

  prefixBlocks(): readonly string[] {
    return this.planPrefixUpdate(this.version).blocks;
  }

  prefixBlocksWithBytes(): { readonly blocks: readonly string[]; readonly bytes: number } {
    const plan = this.planPrefixUpdate(this.version);
    if (plan.kind === 'noop') {
      return {
        blocks: plan.blocks,
        bytes: this.prefixCheckpointBytes + this.prefixDeltaBytes + plan.blocks.length,
      };
    }
    if (plan.kind === 'compact') {
      return {
        blocks: plan.blocks,
        bytes: Buffer.byteLength(plan.checkpoint) + 1,
      };
    }
    return {
      blocks: plan.blocks,
      bytes: this.prefixCheckpointBytes + this.prefixDeltaBytes + plan.addedBytes + plan.blocks.length,
    };
  }

  private planPrefixUpdate(syncVersion: number) {
    const pending: { id: number; serialized: string; delta: string }[] = [];
    let addedBytes = 0;
    for (const o of this.objectives) {
      if (this.prefixImmutableSet.has(o.id)) continue;
      const projected = canonicalObjective(o);
      const serialized = JSON.stringify(projected);
      if (this.prefixLastById.get(o.id) !== serialized) {
        const delta = JSON.stringify({ kind: 'objective_delta', version: syncVersion, objective: projected });
        pending.push({ id: o.id, serialized, delta });
        addedBytes += Buffer.byteLength(delta);
      }
    }
    if (pending.length === 0) {
      return { kind: 'noop' as const, blocks: [this.prefixCheckpoint, ...this.prefixDeltas] as readonly string[] };
    }
    if (
      this.prefixDeltas.length + pending.length > this.prefixMaxDeltas ||
      this.prefixDeltaBytes + addedBytes > this.prefixMaxBytes
    ) {
      const nextImmutableIds = [...this.prefixImmutableIds];
      const nextImmutableCanonical = [...this.prefixImmutableCanonical];
      const nextImmutableSet = new Set(this.prefixImmutableSet);
      const mutableProjected: { id: number; projected: CanonicalObjective; serialized: string }[] = [];
      const nextLastById = new Map<number, string>();
      for (const id of this.prefixImmutableIds) {
        const cached = this.prefixLastById.get(id);
        if (cached !== undefined) nextLastById.set(id, cached);
      }
      for (const o of this.objectives) {
        if (nextImmutableSet.has(o.id)) continue;
        const projected = canonicalObjective(o);
        const serialized = JSON.stringify(projected);
        nextLastById.set(o.id, serialized);
        if (IMMUTABLE_STATUSES.has(projected.status)) {
          nextImmutableIds.push(o.id);
          nextImmutableCanonical.push(projected);
          nextImmutableSet.add(o.id);
        } else {
          mutableProjected.push({ id: o.id, projected, serialized });
        }
      }
      const ordered = [...nextImmutableCanonical, ...mutableProjected.map((item) => item.projected)];
      const checkpoint = JSON.stringify({ kind: 'workspace_checkpoint', objectives: ordered, version: syncVersion });
      return {
        kind: 'compact' as const,
        blocks: [checkpoint] as readonly string[],
        checkpoint,
        syncVersion,
        nextImmutableIds,
        nextImmutableCanonical,
        nextLastById,
      };
    }
    return {
      kind: 'append' as const,
      blocks: [this.prefixCheckpoint, ...this.prefixDeltas, ...pending.map((p) => p.delta)] as readonly string[],
      pending,
      addedBytes,
    };
  }

  private syncPrefix(syncVersion: number) {
    const plan = this.planPrefixUpdate(syncVersion);
    if (plan.kind === 'noop') return;
    if (plan.kind === 'compact') {
      this.prefixCheckpointVersion = plan.syncVersion;
      this.prefixCheckpoint = plan.checkpoint;
      this.prefixCheckpointBytes = Buffer.byteLength(plan.checkpoint);
      this.prefixDeltas.length = 0;
      this.prefixDeltaBytes = 0;
      this.prefixImmutableIds.length = 0;
      this.prefixImmutableIds.push(...plan.nextImmutableIds);
      this.prefixImmutableCanonical.length = 0;
      this.prefixImmutableCanonical.push(...plan.nextImmutableCanonical);
      this.prefixImmutableSet.clear();
      this.prefixImmutableById.clear();
      for (let i = 0; i < plan.nextImmutableIds.length; i += 1) {
        const id = plan.nextImmutableIds[i]!;
        this.prefixImmutableSet.add(id);
        this.prefixImmutableById.set(id, plan.nextImmutableCanonical[i]!);
      }
      this.prefixLastById.clear();
      for (const [id, serialized] of plan.nextLastById) this.prefixLastById.set(id, serialized);
      return;
    }
    for (const item of plan.pending) {
      this.prefixLastById.set(item.id, item.serialized);
      this.prefixDeltas.push(item.delta);
    }
    this.prefixDeltaBytes += plan.addedBytes;
  }

  current(s: Scope) {
    const o = this.objectives[s.id - 1];
    return o && o.rev === s.rev && o.watermark === s.watermark ? o : undefined;
  }
  get fenced() {
    return this.classifiedThrough < this.outbox.length;
  }
  latestPacket(id: number) {
    return this.latestPacketById.get(id)!;
  }
  attempts(task: Task) {
    return this.attemptCounts.get(task.kind + '-' + task.seq) ?? 0;
  }

  private say(seq: number, text: string, scope: Scope[] = [], corrects?: number, topic?: AttentionFacts['topic']) {
    const queued = scope.length > 0 || topic !== undefined;
    this.messages.push({
      seq,
      text,
      scope,
      from: 'loom',
      state: queued ? 'queued' : 'delivered',
      ...(topic ? { topic } : {}),
      ...(corrects === undefined ? {} : { corrects }),
    });
  }

  private invalidate(id: number, seq: number, correct = true) {
    const start = correct ? 0 : this.firstQueuedMessage;
    for (let i = start; i < this.messages.length; i++) {
      const m = this.messages[i]!;
      if (!m.scope.some((s) => s.id === id)) continue;
      if (m.state === 'queued') m.state = 'withdrawn';
      else if (correct && m.state === 'delivered' && !this.messages.some((other) => other.corrects === i))
        this.say(
          seq,
          'Correction · The earlier result for report #' + id + ' is superseded. Disregard that result.',
          [],
          i,
        );
    }
  }

  private syncActionable(o: Objective) {
    const status = objectiveStatus(o);
    if (status === 'reading' || status === 'authorized') this.actionableObjectiveIds.add(o.id);
    else this.actionableObjectiveIds.delete(o.id);
  }

  private assign(packet: Packet) {
    if (packet.previous !== null)
      this.invalidate(packet.id, packet.watermark, packet.basis?.interpretation !== 'inspect');
    this.packets.push(packet);
    this.latestPacketById.set(packet.id, packet);
    const created: Objective = {
      ...scope(packet),
      source: packet.source,
      phase: 'reading',
      branches: (packet.source === 'Repository' ? manifests : [packet.source]).map((source) => ({
        source,
        branch_rev: 1,
        status: 'pending',
      })),
    };
    this.objectives[packet.id - 1] = created;
    this.syncActionable(created);
  }

  private fail(o: Objective, reason: string) {
    o.phase = 'failed';
    o.failure = reason;
    o.rev++;
    this.syncActionable(o);
    this.say(o.watermark, 'Report #' + o.id + ' · ' + reason, [scope(o)], undefined, 'blocker');
  }

  private interact(seq: number, action: NonNullable<Input['interaction']>) {
    if (action.kind === 'waiting') {
      this.say(
        seq,
        'Routing message ' +
          action.seq +
          (action.stalled ? ' has stalled. Withdraw it in the Attention Deck to continue.' : ' is in progress.') +
          ' Results and new writes are paused.',
      );
      return;
    }
    if (action.kind === 'cancel') {
      const o = action.expected && this.current(action.expected);
      if (!o || !active(o)) {
        this.say(seq, 'Report #' + action.id + ' cannot be cancelled. Check the Attention Deck for its current state.');
        return;
      }
      this.invalidate(o.id, seq, false);
      o.phase = 'cancelled';
      o.deferred = false;
      delete o.effect;
      o.rev++;
      o.watermark = seq;
      this.syncActionable(o);
      this.say(seq, 'Report #' + o.id + ' cancelled.');
      return;
    }
    for (const expected of action.approvals) {
      const o = this.current(expected);
      if (o?.effect?.state !== 'authorized') continue;
      this.invalidate(o.id, seq, false);
      delete o.effect;
      o.phase = 'ready';
      o.rev++;
      o.watermark = seq;
      this.syncActionable(o);
    }
    const n = action.approvals.length;
    this.say(
      seq,
      (n
        ? 'Revoked ' + n + ' pending archive approval' + (n === 1 ? '' : 's') + '.'
        : 'No pending archive approvals.') +
        ' Writes already dispatched cannot be recalled. Use “Cancel #1” with the report number to stop a specific report.',
    );
  }

  private stall(seq: number) {
    this.outbox[seq - 1]!.stalled = true;
    const approvals = this.objectives.filter((o) => o.effect?.state === 'authorized').map(scope);
    if (approvals.length) this.interact(seq, { kind: 'stop', approvals });
  }

  private staleQuery(task: Extract<Task, { kind: 'read_inference' }>) {
    return (!task.targeted && task.scope.length !== this.objectives.length) || task.scope.some((s) => !this.current(s));
  }

  private settle(
    task: Task,
    decision: Decision | null,
    lowConfidence = false,
    askedObjectives?: readonly RequestObjectiveSummary[],
  ) {
    if (task.kind === 'route') {
      const input = this.outbox[task.seq - 1]!;
      if (lowConfidence) this.escalatedRoutes.add(task.seq);
      else if (decision?.choice) {
        input.route = decision.choice as Route;
        if (decision.answer && (decision.choice === 'read_inference' || decision.choice === 'clarify')) {
          input.routeAnswer = decision.answer;
          if (decision.choice === 'read_inference' && askedObjectives) {
            input.routeAnswerScope = askedObjectives.map(({ id, rev, watermark }) => ({ id, rev, watermark }));
          }
        }
      } else if (this.attempts(task) >= 3) this.stall(task.seq);
      return;
    }
    if (this.staleQuery(task)) {
      if (this.attempts(task) >= 2) {
        this.pendingQueries.delete(task.seq);
        this.say(task.seq, 'Reports changed while answering. Ask again for current results.');
      } else {
        this.pendingQueries.get(task.seq)!.wait = task.scope.filter((s) => !this.current(s)).map((s) => s.id);
      }
      return;
    }
    if (!decision?.answer) {
      if (this.attempts(task) < 2) return;
      this.pendingQueries.delete(task.seq);
      this.say(
        task.seq,
        'Could not answer right now. Ask again or review the Attention Deck.',
        [],
        undefined,
        'blocker',
      );
      return;
    }
    this.pendingQueries.delete(task.seq);
    this.say(task.seq, decision.answer, task.scope);
  }

  apply(event: Event) {
    this.version++;
    switch (event.kind) {
      case 'received': {
        const { input } = event;
        const { command: c, seq } = input;
        this.outbox.push(input);
        this.outboxByKey.set(input.command.key, input);
        if (!input.accepted) break;
        if (c.kind === 'chat') {
          this.messages.push({ seq, text: c.text, from: 'user', state: 'delivered', scope: [] });
          if (input.interaction?.kind === 'cancel' && !input.bound) input.route = 'cancel';
          else if (input.interaction) this.interact(seq, input.interaction);
          else if (statusQuestion(c.text)) input.route = 'status';
        } else if (c.kind === 'attention') {
          this.attention = { mode: c.mode, rev: c.rev + 1 };
        } else if (c.kind === 'withdraw') {
          const stalled = this.outbox[c.seq - 1]!;
          stalled.bound = true;
          stalled.stalled = false;
          this.say(seq, 'Unclassified request withdrawn.');
        } else {
          const o = this.objectives[c.id - 1]!;
          if (c.kind === 'refresh' || c.kind === 'redirect' || c.kind === 'resolve') {
            if (c.kind === 'resolve') {
              const stalled = this.outbox[c.seq - 1]!;
              stalled.bound = true;
              stalled.stalled = false;
            }
            this.assign(
              input.packet ?? {
                id: o.id,
                source: c.kind === 'refresh' ? o.source : c.source,
                rev: o.rev + 1,
                watermark: seq,
                previous: this.latestPacket(o.id).watermark,
              },
            );
            break;
          }
          if (c.kind === 'retry') {
            this.invalidate(o.id, seq, !o.branches.some((b) => b.problem));
            o.phase = 'reading';
            o.rev++;
            o.watermark = seq;
            o.seen = false;
            delete o.failure;
            for (const branch of o.branches) {
              if (branch.status === 'failed') {
                branch.branch_rev++;
                branch.status = 'pending';
              }
            }
            this.syncActionable(o);
            break;
          }
          this.invalidate(o.id, seq, false);
          o.rev++;
          o.watermark = seq;
          if (c.kind === 'seen' || c.kind === 'defer' || c.kind === 'reopen') {
            o.seen = true;
            o.deferred = c.kind === 'defer';
            break;
          }
          o.deferred = false;
          if (c.kind === 'archive') {
            o.effect = { ...input.effect!, state: 'authorized' };
            this.syncActionable(o);
            break;
          }
          if (c.kind === 'reconcile') {
            const effect = o.effect!;
            if (input.stoppedBeforeWrite) effect.stoppedBeforeWrite = true;
            if (input.check === 'not_committed') {
              delete o.effect;
              o.phase = 'ready';
            } else if (input.check === 'completed') {
              effect.state = 'completed';
            } else {
              effect.state = 'uncertain_effect';
            }
            const status = objectiveStatus(o);
            this.syncActionable(o);
            this.say(
              seq,
              'Report #' +
                o.id +
                (status === 'archived'
                  ? ' · Local archive verified.'
                  : status === 'ready'
                    ? ' · Fabric stopped before writing. A new archive requires fresh approval.'
                    : ' · Could not verify the local archive. No new copy was written.'),
              [scope(o)],
            );
            break;
          }
          if (c.kind !== 'save' && c.kind !== 'cancel') throw new Error('Unknown card action');
          if (c.kind === 'cancel') delete o.effect;
          o.phase = c.kind === 'save' ? 'saved' : 'cancelled';
          this.syncActionable(o);
          this.say(seq, 'Report #' + o.id + (c.kind === 'save' ? ' saved locally.' : ' cancelled.'));
        }
        break;
      }
      case 'ambiguous':
        this.stall(event.seq);
        this.say(
          event.seq,
          'I could not match the request to active reports. Choose a source on one card or withdraw this message and try again.',
        );
        break;
      case 'trace':
        this.traceId = event.id;
        break;
      case 'limited': {
        this.limits.push(event);
        const { task } = event;
        const reason = 'Workspace inference call limit reached.';
        if (task.kind === 'route') {
          this.stall(task.seq);
          this.say(task.seq, reason + ' Message ' + task.seq + ' is paused. Withdraw it to clear the fence.');
        } else {
          this.pendingQueries.delete(task.seq);
          this.say(task.seq, reason + ' Review the reported evidence in the Attention Deck.');
        }
        break;
      }
      case 'asked': {
        this.unsettled.add(this.requests.length);
        const key = event.task.kind + '-' + event.task.seq;
        this.attemptCounts.set(key, (this.attemptCounts.get(key) ?? 0) + 1);
        if (event.question) {
          const legacy = event.question.state as {
            total?: number;
            omitted?: number;
            objectives: (Pick<Objective, 'id' | 'rev' | 'watermark' | 'source'> & {
              status?: ObjectiveStatus;
              phase?: ObjectiveStatus;
              lines?: number;
              selected?: boolean;
            })[];
          };
          this.requests.push({
            task: event.task,
            role: event.question.role,
            options: event.question.options ? Object.keys(event.question.options) : [],
            at: event.at,
            ...(event.policy !== undefined ? { policy: event.policy } : {}),
            ...(event.attempt !== undefined ? { attempt: event.attempt } : {}),
            ...(event.remaining !== undefined ? { remaining: event.remaining } : {}),
            total: legacy.total ?? legacy.objectives.length,
            ...(legacy.omitted !== undefined ? { omitted: legacy.omitted } : {}),
            ...(event.disclosedBytes !== undefined ? { disclosedBytes: event.disclosedBytes } : {}),
            objectives: legacy.objectives.map(({ id, rev, watermark, source, status, phase, lines, selected }) => ({
              id,
              rev,
              watermark,
              source,
              status: (status ?? phase)!,
              ...(selected !== undefined ? { selected } : {}),
              ...(lines !== undefined ? { lines } : {}),
            })),
          });
        } else {
          const included = event.includedIds ? new Set(event.includedIds) : undefined;
          const selected =
            event.task.kind === 'read_inference' ? new Set(event.task.scope.map((s) => s.id)) : undefined;
          const pool = included ? this.objectives.filter((o) => included.has(o.id)) : this.objectives;
          this.requests.push({
            task: event.task,
            role: event.role!,
            options: event.options ?? [],
            at: event.at,
            ...(event.policy !== undefined ? { policy: event.policy } : {}),
            ...(event.attempt !== undefined ? { attempt: event.attempt } : {}),
            ...(event.remaining !== undefined ? { remaining: event.remaining } : {}),
            total: this.objectives.length,
            ...(event.omitted !== undefined ? { omitted: event.omitted } : {}),
            ...(event.disclosedBytes !== undefined ? { disclosedBytes: event.disclosedBytes } : {}),
            objectives: pool.map((o) => {
              const status = objectiveStatus(o);
              const disclosed = status !== 'queued' && status !== 'cancelled';
              return {
                ...scope(o),
                source: o.source,
                status,
                ...(selected ? { selected: selected.has(o.id) } : {}),
                ...(disclosed && o.evidence ? { lines: o.evidence.lines } : {}),
              };
            }),
          });
        }
        this.syncPrefix(this.version - 1);
        break;
      }
      case 'decided': {
        this.unsettled.delete(event.request);
        const req = this.requests[event.request]!;
        const { task } = req;
        const obsolete = (task.kind === 'read_inference' && this.staleQuery(task)) || !!event.lowConfidence;
        this.results.push({ ...event, obsolete });
        this.settle(task, event.decision, !!event.lowConfidence, req.objectives);
        break;
      }
      case 'bound': {
        const { seq, route, packets } = event;
        this.outbox[seq - 1]!.bound = true;
        const direct = this.outbox[seq - 1]!.interaction;
        if (route === 'cancel' && direct?.kind === 'cancel')
          this.interact(seq, { ...direct, ...(event.expected ? { expected: event.expected } : {}) });
        else if (route === 'read_inference') {
          if (event.answer && event.answerScope) {
            this.say(seq, event.answer, event.answerScope);
          } else {
            const queryScope = event.queryScope ?? { ids: this.objectives.map((o) => o.id), targeted: false };
            this.pendingQueries.set(seq, { ...queryScope, wait: [] });
          }
        } else if (route === 'status') {
          const status = this.objectives
            .map((o) => '#' + o.id + ' ' + o.source + ' · ' + nextMove(o).reason)
            .join('\n');
          this.say(seq, status || 'No reports yet.');
        } else if (route === 'implement') {
          this.say(seq, event.answer ?? 'Started implementation.');
        } else if (!packets.length)
          this.say(
            seq,
            event.answer ?? 'Try “Inspect Vision and Architecture” or “Use Glossary for #2 instead”.',
            [],
            undefined,
            'clarification',
          );
        for (const packet of packets) this.assign(packet);
        break;
      }
      case 'inspected': {
        const expected = event.scope;
        const o = this.current(expected);
        if (!o || objectiveStatus(o) !== 'reading') break;
        const branch =
          'branch_rev' in expected
            ? o.branches.find((b) => b.source === expected.source && b.branch_rev === expected.branch_rev)
            : o.branches.length === 1
              ? o.branches[0]
              : undefined;
        if (!branch || branch.status !== 'pending') break;
        branch.branch_rev++;
        branch.status = event.evidence ? 'completed' : 'failed';
        if (event.evidence) {
          branch.evidence = event.evidence;
          delete branch.problem;
        } else if (event.problem) {
          const count = branch.problem?.kind === event.problem ? branch.problem.count + 1 : 1;
          branch.problem = { kind: event.problem, count };
        }
        if (o.branches.some((b) => b.status === 'pending')) break;
        const failed = o.branches.filter((b) => b.status === 'failed');
        if (failed.length) {
          const summary = failed.some((b) => b.problem)
            ? failed.map((b) => b.source + ' · ' + readAdvice(b)).join('\n')
            : 'Inspection failed for ' + failed.map((b) => b.source).join(', ') + '.';
          this.fail(o, summary);
          break;
        }
        const evidence = o.branches.map((b) => b.evidence!);
        o.evidence =
          evidence.length === 1
            ? evidence[0]!
            : {
                lines: evidence.reduce((sum, item) => sum + item.lines, 0),
                digest: createHash('sha256')
                  .update(JSON.stringify(o.branches.map((b) => [b.source, b.evidence!.digest])))
                  .digest('hex')
                  .slice(0, 16),
              };
        o.phase = 'queued';
        o.rev++;
        this.syncActionable(o);
        this.say(
          o.watermark,
          'Report #' +
            o.id +
            ' · ' +
            o.source +
            ' has ' +
            o.evidence.lines +
            ' lines. Review it in the Attention Deck.',
          [scope(o)],
          undefined,
          'result',
        );
        break;
      }
      case 'dispatched': {
        const o = this.current(event.scope);
        if (o?.effect?.state === 'authorized') {
          o.effect.state = 'dispatched';
          o.rev++;
          this.syncActionable(o);
        }
        break;
      }
      case 'settled': {
        const o = this.current(event.scope);
        if (!o?.effect || (o.effect.state !== 'dispatched' && o.effect.state !== 'authorized')) break;
        if (event.stoppedBeforeWrite) o.effect.stoppedBeforeWrite = true;
        o.rev++;
        if (event.outcome === 'completed' || event.outcome === 'uncertain_effect') {
          o.effect.state = event.outcome;
        } else {
          delete o.effect;
          o.phase = 'ready';
        }
        this.syncActionable(o);
        const status = objectiveStatus(o);
        const detail =
          status === 'archived'
            ? 'Archived locally.'
            : status === 'uncertain_effect'
              ? 'Archive unconfirmed. Check the local copy.'
              : 'No archive was written. Review the report before approving again.';
        this.say(
          o.watermark,
          'Report #' + o.id + ' · ' + detail,
          [scope(o)],
          undefined,
          status === 'uncertain_effect' ? 'blocker' : undefined,
        );
        break;
      }
      case 'delivered': {
        const m = this.messages[event.index]!;
        m.state = 'delivered';
        if (event.attention) m.attention = event.attention;
        for (const s of m.scope) {
          const o = this.current(s);
          if (o?.phase === 'queued' && m.seq === o.watermark) {
            const byReport = this.deliveredByReport.get(o.id);
            const previous = byReport?.at(-1);
            const current: DeliveredReport = {
              report: o.id,
              packet: this.latestPacket(o.id).watermark,
              seq: m.seq,
              evidence: o.evidence!,
              entries: o.branches.map((b) => ({ source: b.source, evidence: b.evidence! })),
            };
            const changes = previous && summarizeChanges(previous, current);
            if (changes) o.changes = changes;
            this.deliveredEvidence.push(current);
            if (byReport) byReport.push(current);
            else this.deliveredByReport.set(o.id, [current]);
            o.phase = 'ready';
            o.rev++;
          }
        }
        break;
      }
    }
    while (this.outbox[this.classifiedThrough]?.bound) this.classifiedThrough++;
    while (this.outbox[this.firstUnboundOutbox]?.bound) this.firstUnboundOutbox++;
    while (this.firstQueuedMessage < this.messages.length && this.messages[this.firstQueuedMessage]!.state !== 'queued')
      this.firstQueuedMessage++;
  }
}
