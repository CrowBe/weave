import { MemoryImplementationRunStore, type ImplementationRunStore, type PersistedImplementationRun } from './store.ts';
import type {
  ImplementationActionResult,
  ImplementationBackend,
  ImplementationBackendHandle,
  ImplementationBackendOutcome,
  ImplementationLifecycleEvent,
  ImplementationProgressPatch,
  ImplementationResponsibleParty,
  ImplementationRunView,
  ImplementationStatus,
} from './types.ts';

export interface ImplementationManagerConfig {
  readonly backend: ImplementationBackend;
  readonly store?: ImplementationRunStore;
  readonly now?: () => number;
  readonly nextKey?: (prefix: string, runId: number, seq: number) => string;
  readonly onEvent?: (event: ImplementationLifecycleEvent) => void;
}

interface InternalRun {
  view: ImplementationRunView;
  clientRequestId: string;
  profile: string | undefined;
  controller: AbortController;
  handle: ImplementationBackendHandle | undefined;
  settling: Promise<void> | undefined;
  interrupting: boolean;
  closing: boolean;
  needsRecovery: boolean;
  seq: number;
}

function responsiblePartyFor(status: ImplementationStatus): ImplementationResponsibleParty {
  switch (status) {
    case 'implementing':
      return 'action';
    case 'waiting_for_user':
    case 'ready':
    case 'failed':
      return 'user';
    case 'uncertain':
      return 'external';
    case 'cancelled':
      return 'nobody';
  }
}

function isInFlightStatus(status: ImplementationStatus): boolean {
  return status === 'implementing' || status === 'waiting_for_user';
}

export class ImplementationManager {
  private nextId = 1;
  private readonly runs = new Map<number, InternalRun>();
  private readonly backend: ImplementationBackend;
  private readonly store: ImplementationRunStore;
  private readonly now: () => number;
  private readonly nextKey: (prefix: string, runId: number, seq: number) => string;
  private readonly onEvent: ((event: ImplementationLifecycleEvent) => void) | undefined;

  constructor(config: ImplementationManagerConfig) {
    this.backend = config.backend;
    this.store = config.store ?? new MemoryImplementationRunStore();
    this.now = config.now ?? (() => Date.now());
    this.nextKey = config.nextKey ?? ((prefix, runId, seq) => `weave-impl:${prefix}:${runId}:${seq}`);
    this.onEvent = config.onEvent;
    this.restoreFromStore();
  }

  get backendName(): string {
    return this.backend.name;
  }

  get defaultModelLabel(): string {
    return this.backend.defaultModelLabel;
  }

  list(): ImplementationRunView[] {
    return [...this.runs.values()].map((entry) => entry.view);
  }

  get(id: number): ImplementationRunView | undefined {
    return this.runs.get(id)?.view;
  }

  recover(): number {
    let recovered = 0;
    for (const entry of this.runs.values()) {
      if (!entry.needsRecovery) continue;
      entry.needsRecovery = false;
      if (!isInFlightStatus(entry.view.status)) continue;
      recovered += 1;
      const canResume =
        Boolean(entry.handle) && Boolean(this.backend.resume) && entry.view.backend === this.backend.name;
      if (canResume && entry.handle) {
        this.emit('recovered', entry, 'resumed');
        entry.settling = this.runBackend(entry, (hooks, signal) => this.backend.resume!(entry.handle!, hooks, signal));
      } else {
        const canReconcile = Boolean(
          entry.handle && this.backend.reconcile && entry.view.backend === this.backend.name,
        );
        const reason = entry.handle
          ? `Process restarted while ${entry.view.backend} run was in flight`
          : `Process restarted before ${entry.view.backend} dispatch handle was recorded`;
        const { pendingQuestion: _pq, ...base } = entry.view;
        entry.view = {
          ...base,
          status: 'uncertain',
          responsible_party: 'external',
          canCancel: false,
          canSteer: false,
          canReconcile,
          uncertainReason: reason,
          summary: entry.view.summary ?? `Interrupted by restart: ${reason}`,
        };
        this.persist(entry);
        this.emit('recovered', entry, reason);
      }
    }
    return recovered;
  }

  start(
    prompt: string,
    options?: { readonly profile?: string; readonly clientRequestId?: string },
  ): ImplementationRunView {
    const id = this.nextId++;
    const controller = new AbortController();
    const clientRequestId = options?.clientRequestId ?? this.nextKey('start', id, 1);
    const initial: ImplementationRunView = {
      id,
      prompt,
      backend: this.backend.name,
      status: 'implementing',
      responsible_party: 'action',
      actionModel: this.backend.defaultModelLabel,
      steps: 0,
      maxSteps: this.backend.maxSteps,
      editedFiles: [],
      diffs: [],
      checks: [],
      canCancel: true,
      canSteer: Boolean(this.backend.supportsSteer && this.backend.steer),
      canReconcile: false,
    };
    const internal: InternalRun = {
      view: initial,
      clientRequestId,
      profile: options?.profile,
      controller,
      handle: undefined,
      settling: undefined,
      interrupting: false,
      closing: false,
      needsRecovery: false,
      seq: 1,
    };
    this.runs.set(id, internal);
    this.persist(internal);
    this.emit('started', internal);
    internal.settling = this.runBackend(internal, (hooks, signal) =>
      this.backend.start(
        {
          runId: id,
          prompt,
          clientRequestId,
          ...(options?.profile ? { profile: options.profile } : {}),
        },
        hooks,
        signal,
      ),
    );
    return initial;
  }

  async waitFor(id: number): Promise<ImplementationRunView | undefined> {
    const entry = this.runs.get(id);
    if (!entry) return undefined;
    await entry.settling;
    return this.runs.get(id)?.view;
  }

  async cancel(id: number, reason = 'Cancelled by user'): Promise<ImplementationActionResult> {
    const entry = this.runs.get(id);
    if (!entry || !entry.view.canCancel) {
      return { accepted: false, reason: 'Not cancellable' };
    }
    entry.interrupting = true;
    entry.needsRecovery = false;
    entry.controller.abort(new Error(reason));
    this.emit('interrupt_requested', entry, reason);
    if (this.backend.interrupt && entry.handle && entry.view.backend === this.backend.name) {
      entry.seq += 1;
      const key = this.nextKey('interrupt', id, entry.seq);
      try {
        const result = await this.backend.interrupt(entry.handle, reason, key);
        if (result.settled === 'cancelled') {
          const { pendingQuestion: _pq, uncertainReason: _ur, ...base } = entry.view;
          entry.view = {
            ...base,
            status: 'cancelled',
            responsible_party: 'nobody',
            canCancel: false,
            canSteer: false,
            canReconcile: false,
            summary: result.summary ?? entry.view.summary ?? 'Cancelled by user.',
          };
        } else {
          const { pendingQuestion: _pq, ...base } = entry.view;
          entry.view = {
            ...base,
            status: 'uncertain',
            responsible_party: 'external',
            canCancel: false,
            canSteer: false,
            canReconcile: Boolean(this.backend.reconcile),
            uncertainReason: result.reason,
            ...(result.editedFiles ? { editedFiles: result.editedFiles } : {}),
            ...(result.diffs ? { diffs: result.diffs } : {}),
            summary: entry.view.summary ?? `Interrupted with unverified state: ${result.reason}`,
          };
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const { pendingQuestion: _pq, ...base } = entry.view;
        entry.view = {
          ...base,
          status: 'uncertain',
          responsible_party: 'external',
          canCancel: false,
          canSteer: false,
          canReconcile: Boolean(this.backend.reconcile),
          uncertainReason: message,
          summary: `Interrupt outcome uncertain: ${message}`,
        };
      }
      this.persist(entry);
      this.emit('settled', entry, entry.view.uncertainReason ?? entry.view.summary);
      return { accepted: true, view: entry.view };
    }

    const { pendingQuestion: _pq, uncertainReason: _ur, ...base } = entry.view;
    entry.view = {
      ...base,
      status: 'cancelled',
      responsible_party: 'nobody',
      canCancel: false,
      canSteer: false,
      canReconcile: false,
      summary: entry.view.summary ?? 'Cancelled by user.',
    };
    this.persist(entry);
    this.emit('settled', entry, entry.view.summary);
    return { accepted: true, view: entry.view };
  }

  async steer(id: number, message: string, clientRequestId?: string): Promise<ImplementationActionResult> {
    const entry = this.runs.get(id);
    const trimmed = message.trim();
    if (
      !entry ||
      !entry.view.canSteer ||
      !this.backend.steer ||
      !entry.handle ||
      entry.view.backend !== this.backend.name
    ) {
      return { accepted: false, reason: 'Run cannot be steered right now' };
    }
    if (!trimmed) {
      return { accepted: false, reason: 'Empty steering message' };
    }
    entry.seq += 1;
    const key = clientRequestId ?? this.nextKey('steer', id, entry.seq);
    const ok = await this.backend.steer(entry.handle, trimmed, key);
    if (!ok) return { accepted: false, reason: 'Backend rejected steering request' };
    this.persist(entry);
    this.emit('steered', entry, trimmed);
    return { accepted: true, view: entry.view };
  }

  async answerQuestion(
    id: number,
    requestId: string,
    answers: Readonly<Record<string, unknown>>,
  ): Promise<ImplementationActionResult> {
    const entry = this.runs.get(id);
    if (
      !entry ||
      entry.view.status !== 'waiting_for_user' ||
      !entry.view.pendingQuestion ||
      entry.view.pendingQuestion.requestId !== requestId ||
      !this.backend.answerQuestion ||
      !entry.handle ||
      entry.view.backend !== this.backend.name
    ) {
      return { accepted: false, reason: 'No matching pending question' };
    }
    const ok = await this.backend.answerQuestion(entry.handle, requestId, answers);
    if (!ok) return { accepted: false, reason: 'Backend rejected answer' };
    const { pendingQuestion: _pq, ...base } = entry.view;
    entry.view = {
      ...base,
      status: 'implementing',
      responsible_party: 'action',
    };
    this.persist(entry);
    this.emit('answered', entry, requestId);
    return { accepted: true, view: entry.view };
  }

  async reconcile(id: number): Promise<ImplementationActionResult> {
    const entry = this.runs.get(id);
    if (
      !entry ||
      entry.view.status !== 'uncertain' ||
      !this.backend.reconcile ||
      !entry.handle ||
      entry.view.backend !== this.backend.name
    ) {
      return { accepted: false, reason: 'Run is not reconcilable' };
    }
    const outcome = await this.backend.reconcile(entry.handle);
    if (outcome.settled === 'ready') {
      const { uncertainReason: _ur, ...base } = entry.view;
      entry.view = {
        ...base,
        status: 'ready',
        responsible_party: 'user',
        canCancel: false,
        canSteer: false,
        canReconcile: false,
        summary: outcome.summary,
        ...(outcome.editedFiles ? { editedFiles: outcome.editedFiles } : {}),
        ...(outcome.diffs ? { diffs: outcome.diffs } : {}),
      };
    } else if (outcome.settled === 'cancelled') {
      const { uncertainReason: _ur, ...base } = entry.view;
      entry.view = {
        ...base,
        status: 'cancelled',
        responsible_party: 'nobody',
        canCancel: false,
        canSteer: false,
        canReconcile: false,
        summary: outcome.summary,
      };
    } else {
      entry.view = {
        ...entry.view,
        status: 'uncertain',
        responsible_party: 'external',
        canCancel: false,
        canSteer: false,
        canReconcile: true,
        uncertainReason: outcome.reason,
        ...(outcome.editedFiles ? { editedFiles: outcome.editedFiles } : {}),
        ...(outcome.diffs ? { diffs: outcome.diffs } : {}),
      };
    }
    this.persist(entry);
    this.emit('reconciled', entry, outcome.settled);
    return { accepted: true, view: entry.view };
  }

  async dismiss(id: number): Promise<boolean> {
    const entry = this.runs.get(id);
    if (!entry) return false;
    if (entry.view.canCancel) {
      entry.interrupting = true;
      entry.controller.abort(new Error('Dismissed by user'));
    }
    if (this.backend.cleanup && entry.handle && entry.view.backend === this.backend.name) {
      try {
        await this.backend.cleanup(entry.handle);
      } catch (error) {
        this.emit('dismissed', entry, error instanceof Error ? error.message : String(error));
      }
    }
    this.runs.delete(id);
    this.store.remove(id);
    this.emit('dismissed', entry);
    return true;
  }

  close(): void {
    for (const entry of this.runs.values()) {
      entry.closing = true;
      entry.controller.abort(new Error('Server closing'));
    }
    this.runs.clear();
    this.store.close?.();
  }

  private restoreFromStore(): void {
    const saved = this.store.list();
    let maxId = 0;
    for (const record of saved) {
      if (record.id > maxId) maxId = record.id;
      const sameBackend = record.view.backend === this.backend.name;
      const view: ImplementationRunView =
        record.view.status === 'uncertain'
          ? {
              ...record.view,
              canReconcile: Boolean(sameBackend && record.handle && this.backend.reconcile),
            }
          : record.view;
      this.runs.set(record.id, {
        view,
        clientRequestId: record.clientRequestId,
        profile: record.profile,
        controller: new AbortController(),
        handle: record.handle,
        settling: undefined,
        interrupting: false,
        closing: false,
        needsRecovery: isInFlightStatus(record.view.status),
        seq: record.seq,
      });
    }
    this.nextId = maxId + 1;
  }

  private persist(entry: InternalRun): void {
    const record: PersistedImplementationRun = {
      id: entry.view.id,
      seq: entry.seq,
      clientRequestId: entry.clientRequestId,
      ...(entry.profile ? { profile: entry.profile } : {}),
      view: entry.view,
      ...(entry.handle ? { handle: entry.handle } : {}),
      updatedAtMs: this.now(),
    };
    this.store.save(record);
  }

  private emit(kind: ImplementationLifecycleEvent['kind'], entry: InternalRun, detail?: string): void {
    if (!this.onEvent) return;
    this.onEvent({
      kind,
      runId: entry.view.id,
      backend: entry.view.backend,
      status: entry.view.status,
      atMs: this.now(),
      ...(detail ? { detail } : {}),
      ...(entry.view.externalRef ? { externalRef: entry.view.externalRef } : {}),
    });
  }

  private applyPatch(entry: InternalRun, patch: ImplementationProgressPatch): void {
    if (entry.interrupting || entry.closing || entry.controller.signal.aborted) return;
    const status = patch.status ?? entry.view.status;
    const { pendingQuestion: currentQuestion, ...rest } = entry.view;
    const nextQuestion = patch.pendingQuestion === null ? undefined : (patch.pendingQuestion ?? currentQuestion);
    entry.view = {
      ...rest,
      status,
      responsible_party: responsiblePartyFor(status),
      ...(patch.actionModel !== undefined ? { actionModel: patch.actionModel } : {}),
      ...(patch.steps !== undefined ? { steps: patch.steps } : {}),
      ...(patch.maxSteps !== undefined ? { maxSteps: patch.maxSteps } : {}),
      ...(patch.editedFiles !== undefined ? { editedFiles: patch.editedFiles } : {}),
      ...(patch.diffs !== undefined ? { diffs: patch.diffs } : {}),
      ...(patch.checks !== undefined ? { checks: patch.checks } : {}),
      ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
      ...(patch.externalRef !== undefined ? { externalRef: patch.externalRef } : {}),
      ...(nextQuestion !== undefined ? { pendingQuestion: nextQuestion } : {}),
      canSteer:
        Boolean(this.backend.supportsSteer && this.backend.steer && entry.handle) &&
        (status === 'implementing' || status === 'waiting_for_user'),
    };
    this.persist(entry);
    this.emit('updated', entry);
  }

  private async runBackend(
    entry: InternalRun,
    invoke: (
      hooks: {
        readonly setHandle: (handle: ImplementationBackendHandle) => void;
        readonly update: (patch: ImplementationProgressPatch) => void;
      },
      signal: AbortSignal,
    ) => Promise<ImplementationBackendOutcome>,
  ): Promise<void> {
    const { signal } = entry.controller;
    try {
      const outcome = await invoke(
        {
          setHandle: (handle) => {
            if (entry.interrupting || entry.closing || signal.aborted) return;
            entry.handle = handle;
            if (handle.externalRef) {
              this.applyPatch(entry, { externalRef: handle.externalRef });
            } else {
              if (this.backend.supportsSteer && this.backend.steer) {
                entry.view = { ...entry.view, canSteer: true };
              }
              this.persist(entry);
            }
          },
          update: (patch) => this.applyPatch(entry, patch),
        },
        signal,
      );
      if (entry.interrupting || entry.closing || signal.aborted) return;
      const { pendingQuestion: _pq, uncertainReason: _ur, ...base } = entry.view;
      if (outcome.status === 'ready') {
        entry.view = {
          ...base,
          status: 'ready',
          responsible_party: 'user',
          canCancel: false,
          canSteer: false,
          canReconcile: false,
          summary: outcome.summary,
          ...(outcome.editedFiles ? { editedFiles: outcome.editedFiles } : {}),
          ...(outcome.diffs ? { diffs: outcome.diffs } : {}),
          ...(outcome.checks ? { checks: outcome.checks } : {}),
          ...(outcome.externalRef ? { externalRef: outcome.externalRef } : {}),
        };
      } else if (outcome.status === 'failed') {
        entry.view = {
          ...base,
          status: 'failed',
          responsible_party: 'user',
          canCancel: false,
          canSteer: false,
          canReconcile: false,
          error: outcome.error,
          ...(outcome.editedFiles ? { editedFiles: outcome.editedFiles } : {}),
          ...(outcome.diffs ? { diffs: outcome.diffs } : {}),
          ...(outcome.checks ? { checks: outcome.checks } : {}),
          ...(outcome.externalRef ? { externalRef: outcome.externalRef } : {}),
        };
      } else if (outcome.status === 'cancelled') {
        entry.view = {
          ...base,
          status: 'cancelled',
          responsible_party: 'nobody',
          canCancel: false,
          canSteer: false,
          canReconcile: false,
          summary: outcome.summary ?? entry.view.summary ?? 'Cancelled.',
          ...(outcome.externalRef ? { externalRef: outcome.externalRef } : {}),
        };
      } else {
        entry.view = {
          ...base,
          status: 'uncertain',
          responsible_party: 'external',
          canCancel: false,
          canSteer: false,
          canReconcile: Boolean(this.backend.reconcile),
          uncertainReason: outcome.reason,
          ...(outcome.summary ? { summary: outcome.summary } : {}),
          ...(outcome.editedFiles ? { editedFiles: outcome.editedFiles } : {}),
          ...(outcome.diffs ? { diffs: outcome.diffs } : {}),
          ...(outcome.externalRef ? { externalRef: outcome.externalRef } : {}),
        };
      }
      this.persist(entry);
      this.emit('settled', entry, entry.view.summary ?? entry.view.error ?? entry.view.uncertainReason);
    } catch (error) {
      if (entry.interrupting || entry.closing || signal.aborted) return;
      const { pendingQuestion: _pq, ...base } = entry.view;
      entry.view = {
        ...base,
        status: 'failed',
        responsible_party: 'user',
        canCancel: false,
        canSteer: false,
        canReconcile: false,
        error: error instanceof Error ? error.message : String(error),
      };
      this.persist(entry);
      this.emit('settled', entry, entry.view.error);
    }
  }
}
