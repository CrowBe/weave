import { changeTarget, summarizeChanges, type DeliveredReport } from './changes.js';
import type { Attention, Mode, AttentionFacts } from './attention.js';
import { createHash } from 'node:crypto';
import { dependencyQuestion, type dependencies } from './manifest.js';
import type { Decision, Question } from '@weave/gateway';

export const documents = ['Vision', 'Architecture', 'Glossary'] as const;
export const manifests = ['Fabric', 'Weft', 'Gauge'] as const;
export const sources = [...documents, 'Repository'] as const;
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
interface Branch {
  problem?: { kind: ReadProblem; count: number };
  source: ReadSource;
  branch_rev: number;
  status: 'pending' | 'completed' | 'failed';
  evidence?: Evidence;
}
export interface ReadScope extends Scope {
  source: ReadSource;
  branch_rev: number;
}
export type Source = (typeof sources)[number];
export type Command =
  | { kind: 'attention'; key: string; rev: number; mode: Mode }
  | { kind: 'chat'; key: string; text: string }
  | (Scope & { kind: 'refresh'; key: string })
  | (Scope & { kind: 'save' | 'cancel' | 'seen' | 'defer' | 'reopen' | 'retry' | 'archive' | 'reconcile'; key: string })
  | (Scope & { kind: 'resolve'; seq: number; source: Source; key: string })
  | (Scope & { kind: 'redirect'; source: Source; key: string })
  | { kind: 'withdraw'; key: string; seq: number };
export type Receipt = { seq: number; accepted: boolean };
export const statusQuestion = (text: string) =>
  /^(status|what (?:is|are) (?:you|we) (?:doing|working on)|what['’]s happening)\??$/i.test(text.trim());
type Route =
  | 'rebind'
  | 'restore'
  | 'changes'
  | 'cancel'
  | 'inspect'
  | 'redirect'
  | 'compare'
  | 'clarify'
  | 'status'
  | 'dependencies';
export interface Evidence {
  dependencies?: ReturnType<typeof dependencies>;
  lines: number;
  digest: string;
}
export interface Scope {
  id: number;
  rev: number;
  watermark: number;
}
export type ArchiveCheck = 'completed' | 'not_committed' | 'unknown';
export type Settlement = 'completed' | 'failed' | 'cancelled_before_effect' | 'uncertain_effect';
export interface Archive {
  key: string;
  body: string;
}
export interface Objective extends Scope {
  stoppedBeforeWrite?: boolean;
  changes?: { since: number; details: string[] };
  archive?: Archive;
  branches: Branch[];
  source: Source;
  phase:
    | 'planning'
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
  seen?: boolean;
  deferred?: boolean;
  evidence?: Evidence;
  failure?: string;
}
export interface Packet extends Scope {
  basis?: {
    origin: 'chat' | 'card';
    resolves?: number;
    restores?: number;
    rebinds?: number;
    span?: [number, number];
    role?: Question['role'];
    reads: ReadSource[];
    authority: 'read';
    operation: 'source.inspect';
    criteria: 'lines_and_digest' | 'verified_manifest_dependencies';
    interpretation: 'inspect' | 'redirect' | 'refresh';
  };
  source: Source;
  previous: number | null;
}
export type Input = Receipt & {
  command: Command;
  packet?: Packet;
  at?: number;
  archive?: Archive;
  check?: ArchiveCheck;
  stoppedBeforeWrite?: true;
  interaction?:
    | { kind: 'cancel'; id: number; expected?: Scope }
    | { kind: 'stop'; approvals: Scope[] }
    | { kind: 'waiting'; seq: number; stalled: boolean };
  route?: Route;
  stalled?: boolean;
  bound?: boolean;
};
export interface Message {
  query?:
    | { kind: 'changes' }
    | { kind: 'dependencies' }
    | { kind: 'compare'; selection: Comparison['selection']; choice: 'most' | 'fewest' };
  recomputed?: boolean;
  topic?: AttentionFacts['topic'];
  attention?: Attention;
  text: string;
  seq: number;
  from: 'user' | 'loom';
  scope: Scope[];
  state: 'queued' | 'delivered' | 'withdrawn';
  corrects?: number;
}
interface Comparison {
  selection: 'numbered' | 'finished';
  ids: number[];
}

export function comparable(o: Objective) {
  return !!o.evidence && o.phase !== 'cancelled' && o.phase !== 'queued';
}

export type Task =
  | { kind: 'route'; seq: number }
  | { kind: 'plan'; scope: Scope }
  | { kind: 'compare'; seq: number; scope: Scope[]; selection?: Comparison['selection'] };
export type Event =
  | { kind: 'received'; input: Input }
  | { kind: 'ambiguous'; seq: number }
  | { kind: 'trace'; id: string }
  | { kind: 'limited'; task: Task; at: number; limit: number }
  | { kind: 'asked'; task: Task; question: Question; at: number; policy?: string; attempt?: number; remaining?: number }
  | { kind: 'decided'; request: number; decision: Decision | null; elapsed: number; interrupted?: boolean }
  | {
      kind: 'bound';
      seq: number;
      route: Route;
      packets: Packet[];
      comparison?: Comparison;
      dependency?: Scope | null;
      expected?: Scope;
    }
  | { kind: 'inspected'; scope: Scope | ReadScope; evidence: Evidence | null; problem?: ReadProblem }
  | { kind: 'dispatched'; scope: Scope }
  | { kind: 'settled'; scope: Scope; outcome: Settlement; stoppedBeforeWrite?: boolean }
  | { kind: 'recomputed'; index: number; scope: Scope[] }
  | { kind: 'delivered'; index: number; attention?: Attention };

export function planArchive(o: Objective, seq: number): Archive {
  const body =
    JSON.stringify({
      report: o.id,
      source: o.source,
      evidence: o.evidence,
      entries: o.branches.map(({ source, branch_rev, evidence }) => ({ source, branch_rev, evidence })),
    }) + '\n';
  const digest = createHash('sha256').update(body).digest('hex');
  return { key: 'report-' + o.id + '-' + seq + '-' + digest, body };
}

export function scope({ id, rev, watermark }: Scope): Scope {
  return { id, rev, watermark };
}

export function nextMove(o: Objective) {
  const [responsible_party, reason] = (
    {
      planning: ['orchestrator', 'Choose a bounded assignment'],
      reading: ['action', 'Inspect the registered source'],
      queued: ['runtime', 'Deliver current evidence'],
      ready: ['user', 'Save this report locally or cancel'],
      failed: [
        'user',
        o.branches.every((b) => b.status === 'pending')
          ? 'Inspect the proposed source, redirect or cancel'
          : 'Retry the failed inspection, redirect or cancel',
      ],
      authorized: ['runtime', 'Check approval before writing a local copy'],
      dispatched: ['action', 'Writing the approved local copy'],
      uncertain_effect: ['external', 'Archive unconfirmed. Check the local copy before taking further action.'],
      archived: ['nobody', 'Archived locally'],
      saved: ['nobody', 'Saved locally'],
      cancelled: ['nobody', 'Cancelled'],
    } as const
  )[o.phase];
  return {
    branch: 'inspection',
    responsible_party,
    reason: o.deferred ? 'Deferred until you reopen this report' : reason,
    blocker: responsible_party === 'user' ? reason : null,
    wake_condition: o.deferred
      ? 'reopen'
      : (
          {
            planning: 'proposal',
            reading: 'evidence',
            queued: 'delivery',
            ready: 'reply',
            failed: 'reply',
            authorized: 'dispatch',
            dispatched: 'receipt',
            uncertain_effect: 'reconciliation',
            archived: null,
            saved: null,
            cancelled: null,
          } as const
        )[o.phase],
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
  const pending = branch.status === 'pending';
  const failed = branch.status === 'failed';
  if (pending && o.phase === 'failed') {
    // Planning stopped before any assignment ran. Only a user decision can resume it.
    return { ...nextMove(o), branch: branch.source, last_progress: branch.branch_rev };
  }
  const activeRead = active(o) && pending && o.phase === 'reading';
  const responsible_party =
    !active(o) || branch.status === 'completed' ? 'nobody' : failed ? 'user' : activeRead ? 'action' : 'orchestrator';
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
    wake_condition: responsible_party === 'nobody' ? null : failed ? 'reply' : activeRead ? 'evidence' : 'proposal',
    last_progress: branch.branch_rev,
    next_review: null,
  } as const;
}

export function active(o: Objective) {
  return !['saved', 'cancelled', 'archived', 'dispatched', 'uncertain_effect'].includes(o.phase);
}

export function namedSources(text: string) {
  const names = [...text.matchAll(/\b(vision|architecture|glossary|repository)\b/gi)].map((m) =>
    sources.find((s) => s.toLowerCase() === m[0].toLowerCase())!,
  );
  return [...new Set(names)];
}

export function cardActions(o: Objective, fenced: boolean, archiveEnabled = false, blocking?: Input) {
  const alternatives =
    blocking?.stalled && blocking.route && blocking.command.kind === 'chat' && active(o) && !o.deferred
      ? namedSources(blocking.command.text).filter((name) => name !== o.source)
      : [];
  const review = !fenced && (o.phase === 'ready' || o.phase === 'failed');
  return {
    ...(alternatives.length ? { resolution: { seq: blocking!.seq, sources: alternatives } } : {}),
    canRefresh: review && !o.deferred && (o.phase === 'ready' || o.branches.every((b) => b.status === 'pending')),
    canArchive: archiveEnabled && review && !o.deferred && o.phase === 'ready',
    canReconcile: archiveEnabled && !fenced && o.phase === 'uncertain_effect',
    canCancel: active(o),
    canRetry: review && !o.deferred && o.phase === 'failed' && o.branches.some((b) => b.status === 'failed'),
    canSave: review && !o.deferred && o.phase === 'ready',
    canDefer: review && !o.deferred,
    canReopen: review && !!o.deferred,
    canMarkSeen: review && !o.seen && !o.deferred,
    canRedirect: !fenced && active(o) && !o.deferred,
  };
}

export class State {
  attention: { mode: Mode; rev: number } = { mode: 'normal', rev: 1 };
  readonly outbox: Input[] = [];
  readonly objectives: Objective[] = [];
  readonly packets: Packet[] = [];
  readonly deliveredEvidence: DeliveredReport[] = [];
  readonly messages: Message[] = [];
  readonly limits: Extract<Event, { kind: 'limited' }>[] = [];
  readonly requests: Extract<Event, { kind: 'asked' }>[] = [];
  traceId?: string;
  readonly results: (Extract<Event, { kind: 'decided' }> & { obsolete: boolean })[] = [];
  readonly unsettled = new Set<number>();
  readonly pendingComparisons = new Map<number, { wait: number[]; comparison?: Comparison }>();
  classifiedThrough = 0;

  current(s: Scope) {
    const o = this.objectives[s.id - 1];
    return o && o.rev === s.rev && o.watermark === s.watermark ? o : undefined;
  }
  get fenced() {
    return this.classifiedThrough < this.outbox.length;
  }

  private say(seq: number, text: string, scope: Scope[] = [], corrects?: number, topic?: AttentionFacts['topic']) {
    this.messages.push({
      seq,
      text,
      scope,
      from: 'loom',
      state: scope.length ? 'queued' : 'delivered',
      ...(topic ? { topic } : {}),
      ...(corrects === undefined ? {} : { corrects }),
    });
    return this.messages[this.messages.length - 1]!;
  }

  private invalidate(id: number, seq: number, correct = true) {
    for (const [i, m] of this.messages.entries()) {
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

  private assign(packet: Packet, prescribed = false) {
    if (packet.previous !== null)
      this.invalidate(packet.id, packet.watermark, packet.basis?.interpretation !== 'inspect');
    this.packets.push(packet);
    this.objectives[packet.id - 1] = {
      ...scope(packet),
      branches: (packet.source === 'Repository' ? manifests : [packet.source]).map((source) => ({
        source,
        branch_rev: 1,
        status: 'pending',
      })),
      source: packet.source,
      phase: prescribed ? 'reading' : 'planning',
    };
  }

  latestPacket(id: number) {
    return this.packets.filter((p) => p.id === id).at(-1)!;
  }

  private fail(o: Objective, reason: string, topic: 'clarification' | 'blocker' = 'blocker') {
    o.phase = 'failed';
    o.failure = reason;
    o.rev++;
    this.say(o.watermark, 'Report #' + o.id + ' · ' + reason, [scope(o)], undefined, topic);
  }

  private answerChanges(seq: number) {
    const c = this.outbox[seq - 1]!.command;
    if (c.kind !== 'chat') return;
    const id = changeTarget(c.text);
    const o = id ? this.objectives[id - 1] : undefined;
    if (!o || !comparable(o) || !o.changes) {
      this.say(seq, 'Use Recheck source on a ready report to compare two delivered inspections of the same source.');
      return;
    }
    const { since, details } = o.changes;
    const summary = details.length ? details.join('\n') : 'No changes detected in the inspected files.';
    this.say(seq, 'Report #' + id + ' since inspection ' + since + ' · ' + summary, [scope(o)]).query = {
      kind: 'changes',
    };
  }

  private answerDependencies(seq: number, target?: Scope | null) {
    const c = this.outbox[seq - 1]!.command;
    if (c.kind !== 'chat') return;
    const query = dependencyQuestion(c.text);
    if (!query) return;
    // Older events recorded only a route. New questions pin the exact disclosed report.
    const report =
      target === undefined
        ? this.objectives
            .filter((o) => o.source === 'Repository' && ['ready', 'saved', 'archived'].includes(o.phase))
            .at(-1)
        : target && this.current(target);
    if (
      !report ||
      (query.report !== undefined && query.report !== report.id) ||
      report.source !== 'Repository' ||
      !comparable(report) ||
      !report.branches.every((b) => b.evidence?.dependencies)
    ) {
      this.say(
        seq,
        query.report === undefined
          ? 'Send “Inspect repository” to check package dependencies, then ask again once the report is ready.'
          : 'Report #' + query.report + ' has no current Repository evidence. Choose a finished Repository report.',
      );
      return;
    }
    const matches = query.reverse
      ? report.branches.filter((b) => b.evidence!.dependencies!.includes(query.name)).map((b) => b.source)
      : report.branches.find((b) => b.source === query.name)!.evidence!.dependencies!;
    const subject = query.reverse ? 'Packages that depend on ' + query.name : 'Dependencies of ' + query.name;
    const answer = this.say(
      seq,
      subject +
        ' in report #' +
        report.id +
        ' · ' +
        (matches.join(', ') || 'none among the inspected Weave packages') +
        '.',
      [scope(report)],
    );
    if (target) answer.query = { kind: 'dependencies' };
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
      o.rev++;
      o.watermark = seq;
      this.say(seq, 'Report #' + o.id + ' cancelled.');
      return;
    }
    for (const expected of action.approvals) {
      const o = this.current(expected);
      if (o?.phase !== 'authorized') continue;
      this.invalidate(o.id, seq, false);
      o.phase = 'ready';
      o.rev++;
      o.watermark = seq;
      delete o.archive;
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
    const input = this.outbox[seq - 1]!;
    input.stalled = true;
    // Releasing a stalled fence must never dispatch a previously queued write.
    const approvals = this.objectives.filter((o) => o.phase === 'authorized').map(scope);
    if (approvals.length) this.interact(seq, { kind: 'stop', approvals });
  }

  private staleComparison(task: Extract<Task, { kind: 'compare' }>) {
    // Earlier logs scoped comparisons to the entire workspace, including its size.
    return (
      (!task.selection && task.scope.length !== this.objectives.length) || task.scope.some((s) => !this.current(s))
    );
  }

  private settle(task: Task, choice: string | undefined) {
    if (task.kind === 'route') {
      const input = this.outbox[task.seq - 1]!;
      if (choice) input.route = choice as Route;
      else if (this.attempts(task) >= 3) this.stall(task.seq);
      return;
    }
    if (task.kind === 'plan') {
      const o = this.current(task.scope);
      if (!o) return;
      if (choice !== 'inspect')
        this.fail(
          o,
          choice ? 'Please clarify the inspection.' : 'Planning failed. Try a new request.',
          choice ? 'clarification' : 'blocker',
        );
      else {
        o.phase = 'reading';
        o.rev++;
      }
      return;
    }
    if (this.staleComparison(task)) {
      if (this.attempts(task) >= 2) {
        this.pendingComparisons.delete(task.seq);
        this.say(task.seq, 'Reports changed during comparison. Ask again for current counts.');
      } else {
        // Wait only for the changed reports before consuming the single retry.
        this.pendingComparisons.get(task.seq)!.wait = task.scope.filter((s) => !this.current(s)).map((s) => s.id);
      }
      return;
    }
    this.pendingComparisons.delete(task.seq);
    const reports = task.scope.map((s) => this.current(s)!).filter((o) => o.evidence && o.phase !== 'cancelled');
    if (task.selection === 'numbered' && reports.length !== task.scope.length) {
      this.say(task.seq, 'A selected report is no longer available. Choose two or more finished reports.');
      return;
    }
    if (!reports.length || !choice || choice === 'clarify') {
      this.say(
        task.seq,
        !reports.length ? 'No inspections finished yet.' : 'Ask which inspected document has the most or fewest lines.',
      );
      return;
    }
    const best = reports.reduce(
      (best, o) => (choice === 'most' ? Math.max(best, o.evidence!.lines) : Math.min(best, o.evidence!.lines)),
      reports[0]!.evidence!.lines,
    );
    const names = reports
      .filter((o) => o.evidence!.lines === best)
      .map((o) => (task.selection === 'numbered' ? '#' + o.id + ' ' + o.source : o.source));
    const answer = this.say(
      task.seq,
      (task.selection === 'numbered' ? 'Among selected reports, ' : 'Among finished reports, ') +
        names.join(' and ') +
        ' had the ' +
        choice +
        ' lines (' +
        best +
        ').',
      task.scope,
    );
    if (task.selection && (choice === 'most' || choice === 'fewest'))
      answer.query = { kind: 'compare', selection: task.selection, choice };
  }

  attempts(task: Task) {
    return this.requests.filter(({ task: prior }) =>
      task.kind === 'plan'
        ? prior.kind === 'plan' && prior.scope.id === task.scope.id && prior.scope.watermark === task.scope.watermark
        : prior.kind === task.kind && prior.seq === task.seq,
    ).length;
  }

  // Pure replay of committed events. This never invokes a model, a capability or a delivery adapter.
  apply(event: Event) {
    switch (event.kind) {
      case 'received': {
        const { input } = event;
        const { command: c, seq } = input;
        this.outbox.push(input);
        if (!input.accepted) break;
        if (c.kind === 'chat') {
          this.messages.push({ seq, text: c.text, from: 'user', state: 'delivered', scope: [] });
          if (input.interaction?.kind === 'cancel' && !input.bound) input.route = 'cancel';
          else if (input.interaction) this.interact(seq, input.interaction);
          else if (statusQuestion(c.text)) input.route = 'status';
          else if (dependencyQuestion(c.text)) input.route = 'dependencies';
        } else if (c.kind === 'attention') {
          this.attention = { mode: c.mode, rev: c.rev + 1 };
        } else if (c.kind === 'withdraw') {
          const stalled = this.outbox[c.seq - 1]!;
          stalled.bound = true;
          stalled.stalled = false;
          this.say(seq, 'Unclassified request withdrawn.');
        } else {
          const o = this.objectives[c.id - 1]!;
          if (c.kind === 'refresh') {
            this.assign(input.packet!, true);
            break;
          }
          if (c.kind === 'redirect' || c.kind === 'resolve') {
            if (c.kind === 'resolve') {
              const stalled = this.outbox[c.seq - 1]!;
              stalled.bound = true;
              stalled.stalled = false;
            }
            this.assign(
              input.packet ?? {
                id: o.id,
                source: c.source,
                rev: o.rev + 1,
                watermark: seq,
                previous: this.latestPacket(o.id).watermark,
              },
              true,
            );
            break;
          }
          if (c.kind === 'retry') {
            // A failed attempt is a historical observation, not a claim about the next read.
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
            break;
          }
          this.invalidate(o.id, seq, false);
          if (c.kind === 'seen' || c.kind === 'defer' || c.kind === 'reopen') {
            o.seen = true;
            o.deferred = c.kind === 'defer';
            o.rev++;
            o.watermark = seq;
            break;
          }
          o.deferred = false;
          o.rev++;
          o.watermark = seq;
          if (c.kind === 'archive') {
            delete o.stoppedBeforeWrite;
            o.archive = input.archive!;
            o.phase = 'authorized';
            break;
          }
          if (c.kind === 'reconcile') {
            if (input.stoppedBeforeWrite) o.stoppedBeforeWrite = true;
            o.phase =
              input.check === 'not_committed' ? 'ready' : input.check === 'completed' ? 'archived' : 'uncertain_effect';
            if (o.phase === 'ready') {
              delete o.archive;
              delete o.stoppedBeforeWrite;
            }
            this.say(
              seq,
              'Report #' +
                o.id +
                (o.phase === 'archived'
                  ? ' · Local archive verified.'
                  : o.phase === 'ready'
                    ? ' · Fabric stopped before writing. A new archive requires fresh approval.'
                    : ' · Could not verify the local archive. No new copy was written.'),
              [scope(o)],
            );
            break;
          }
          if (c.kind !== 'save' && c.kind !== 'cancel') throw new Error('Unknown card action');
          o.phase = c.kind === 'save' ? 'saved' : 'cancelled';
          this.say(seq, 'Report #' + o.id + (c.kind === 'save' ? ' saved locally.' : ' cancelled.'));
        }
        break;
      }
      case 'ambiguous':
        this.stall(event.seq);
        this.say(
          event.seq,
          this.outbox[event.seq - 1]!.route === 'rebind'
            ? 'Only a current single-report correction can move to another active report. Withdraw this message and check both source histories.'
            : this.outbox[event.seq - 1]!.route === 'restore'
              ? 'There is no different source to restore on that active report. Withdraw this message and check the source history.'
              : 'I could not match the correction to active reports. Choose a source on one card to change only that report, or withdraw this message and try again.',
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
        } else if (task.kind === 'plan') {
          const o = this.current(task.scope);
          if (o) this.fail(o, reason + ' Choose a source on the card or cancel.');
        } else {
          this.pendingComparisons.delete(task.seq);
          this.say(
            task.seq,
            reason + ' Comparison unavailable. Review the reported line counts in the Attention Deck.',
          );
        }
        break;
      }
      case 'asked':
        this.unsettled.add(this.requests.length);
        this.requests.push(event);
        break;
      case 'decided': {
        this.unsettled.delete(event.request);
        const { task } = this.requests[event.request]!;
        const obsolete =
          task.kind === 'plan' ? !this.current(task.scope) : task.kind === 'compare' && this.staleComparison(task);
        this.results.push({ ...event, obsolete });
        this.settle(task, event.decision?.choice);
        break;
      }
      case 'bound': {
        const { seq, route, packets } = event;
        this.outbox[seq - 1]!.bound = true;
        const direct = this.outbox[seq - 1]!.interaction;
        if (route === 'cancel' && direct?.kind === 'cancel')
          this.interact(seq, { ...direct, ...(event.expected ? { expected: event.expected } : {}) });
        else if (route === 'compare') {
          const comparison = event.comparison;
          if (comparison && !comparison.ids.length) {
            this.say(
              seq,
              comparison.selection === 'numbered'
                ? 'Choose two or more distinct finished reports by number.'
                : 'No inspections finished yet.',
            );
          } else this.pendingComparisons.set(seq, { wait: [], ...(comparison ? { comparison } : {}) });
        } else if (route === 'changes') this.answerChanges(seq);
        else if (route === 'dependencies') this.answerDependencies(seq, event.dependency);
        else if (route === 'status') {
          const status = this.objectives
            .map((o) => '#' + o.id + ' ' + o.source + ' · ' + nextMove(o).reason)
            .join('\n');
          this.say(seq, status || 'No reports yet.');
        } else if (!packets.length)
          this.say(seq, 'Try “Inspect Vision and Architecture” or “Use Glossary for #2 instead”.');
        for (const packet of packets) this.assign(packet, route === 'restore' || route === 'rebind');
        break;
      }
      case 'inspected': {
        const expected = event.scope;
        const o = this.current(expected);
        if (!o || o.phase !== 'reading') break;
        // Single-source logs predating branch revisions have exactly one pending read.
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
        // A sibling's evidence never advances control_rev. Only the join does.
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
        if (o?.phase === 'authorized') {
          o.phase = 'dispatched';
          o.rev++;
        }
        break;
      }
      case 'settled': {
        const o = this.current(event.scope);
        if (!o || (o.phase !== 'dispatched' && o.phase !== 'authorized')) break;
        if (event.stoppedBeforeWrite) o.stoppedBeforeWrite = true;
        o.rev++;
        o.phase =
          event.outcome === 'completed'
            ? 'archived'
            : event.outcome === 'uncertain_effect'
              ? 'uncertain_effect'
              : 'ready';
        const detail =
          o.phase === 'archived'
            ? 'Archived locally.'
            : o.phase === 'uncertain_effect'
              ? 'Archive unconfirmed. Check the local copy.'
              : 'No archive was written. Review the report before approving again.';
        this.say(
          o.watermark,
          'Report #' + o.id + ' · ' + detail,
          [scope(o)],
          undefined,
          o.phase === 'uncertain_effect' ? 'blocker' : undefined,
        );
        break;
      }
      case 'recomputed': {
        const previous = this.messages[event.index]!;
        const query = previous.query;
        if (
          !query ||
          previous.recomputed ||
          previous.state === 'delivered' ||
          this.fenced ||
          previous.scope.length !== event.scope.length ||
          !event.scope.every((s, i) => s.id === previous.scope[i]!.id && this.current(s))
        )
          break;
        previous.state = 'withdrawn';
        previous.recomputed = true;
        if (query.kind === 'changes') this.answerChanges(previous.seq);
        else if (query.kind === 'dependencies') this.answerDependencies(previous.seq, event.scope[0]!);
        else
          this.settle(
            { kind: 'compare', seq: previous.seq, scope: event.scope, selection: query.selection },
            query.choice,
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
            const previous = this.deliveredEvidence.filter((item) => item.report === o.id).at(-1);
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
            o.phase = 'ready';
            o.rev++;
          }
        }
        break;
      }
    }
    while (this.outbox[this.classifiedThrough]?.bound) this.classifiedThrough++;
  }
}
