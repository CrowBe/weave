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

export interface ImplementationQuestionOption {
  readonly label: string;
  readonly description?: string;
}

export interface ImplementationPendingQuestion {
  readonly requestId: string;
  readonly prompt: string;
  readonly options?: readonly ImplementationQuestionOption[];
}

export interface ImplementationExternalRef {
  readonly backend: string;
  readonly threadId?: string;
  readonly link?: string;
  readonly worktreePath?: string;
  readonly branch?: string;
}

export type ImplementationStatus = 'implementing' | 'waiting_for_user' | 'ready' | 'failed' | 'cancelled' | 'uncertain';

export type ImplementationResponsibleParty = 'action' | 'user' | 'external' | 'nobody';

export interface ImplementationRunView {
  readonly id: number;
  readonly prompt: string;
  readonly backend: string;
  readonly status: ImplementationStatus;
  readonly responsible_party: ImplementationResponsibleParty;
  readonly actionModel: string;
  readonly steps: number;
  readonly maxSteps: number;
  readonly editedFiles: readonly string[];
  readonly diffs: readonly ImplementationDiff[];
  readonly checks: readonly ImplementationCheck[];
  readonly summary?: string;
  readonly error?: string;
  readonly uncertainReason?: string;
  readonly externalRef?: ImplementationExternalRef;
  readonly pendingQuestion?: ImplementationPendingQuestion;
  readonly canCancel: boolean;
  readonly canSteer: boolean;
  readonly canReconcile: boolean;
}

export interface ImplementationDispatchRequest {
  readonly runId: number;
  readonly prompt: string;
  readonly clientRequestId: string;
  readonly profile?: string;
}

export interface ImplementationProgressPatch {
  readonly status?: 'implementing' | 'waiting_for_user';
  readonly actionModel?: string;
  readonly steps?: number;
  readonly maxSteps?: number;
  readonly editedFiles?: readonly string[];
  readonly diffs?: readonly ImplementationDiff[];
  readonly checks?: readonly ImplementationCheck[];
  readonly summary?: string;
  readonly externalRef?: ImplementationExternalRef;
  readonly pendingQuestion?: ImplementationPendingQuestion | null;
}

export interface ImplementationBackendHandle {
  readonly runId: number;
  readonly clientRequestId: string;
  readonly externalRef?: ImplementationExternalRef;
  readonly data?: Readonly<Record<string, unknown>>;
}

export interface ImplementationBackendHooks {
  readonly setHandle: (handle: ImplementationBackendHandle) => void;
  readonly update: (patch: ImplementationProgressPatch) => void;
}

export type ImplementationBackendOutcome =
  | {
      readonly status: 'ready';
      readonly summary: string;
      readonly editedFiles?: readonly string[];
      readonly diffs?: readonly ImplementationDiff[];
      readonly checks?: readonly ImplementationCheck[];
      readonly externalRef?: ImplementationExternalRef;
    }
  | {
      readonly status: 'failed';
      readonly error: string;
      readonly editedFiles?: readonly string[];
      readonly diffs?: readonly ImplementationDiff[];
      readonly checks?: readonly ImplementationCheck[];
      readonly externalRef?: ImplementationExternalRef;
    }
  | {
      readonly status: 'cancelled';
      readonly summary?: string;
      readonly externalRef?: ImplementationExternalRef;
    }
  | {
      readonly status: 'uncertain';
      readonly reason: string;
      readonly summary?: string;
      readonly editedFiles?: readonly string[];
      readonly diffs?: readonly ImplementationDiff[];
      readonly externalRef?: ImplementationExternalRef;
    };

export type ImplementationInterruptOutcome =
  | {
      readonly settled: 'cancelled';
      readonly summary?: string;
    }
  | {
      readonly settled: 'uncertain';
      readonly reason: string;
      readonly editedFiles?: readonly string[];
      readonly diffs?: readonly ImplementationDiff[];
    };

export type ImplementationReconcileOutcome =
  | {
      readonly settled: 'ready';
      readonly summary: string;
      readonly editedFiles?: readonly string[];
      readonly diffs?: readonly ImplementationDiff[];
    }
  | {
      readonly settled: 'cancelled';
      readonly summary: string;
    }
  | {
      readonly settled: 'uncertain';
      readonly reason: string;
      readonly editedFiles?: readonly string[];
      readonly diffs?: readonly ImplementationDiff[];
    };

export interface ImplementationBackend {
  readonly name: string;
  readonly defaultModelLabel: string;
  readonly maxSteps: number;
  readonly supportsSteer?: boolean;
  start(
    request: ImplementationDispatchRequest,
    hooks: ImplementationBackendHooks,
    signal: AbortSignal,
  ): Promise<ImplementationBackendOutcome>;
  resume?(
    handle: ImplementationBackendHandle,
    hooks: ImplementationBackendHooks,
    signal: AbortSignal,
  ): Promise<ImplementationBackendOutcome>;
  steer?(handle: ImplementationBackendHandle, message: string, clientRequestId: string): Promise<boolean>;
  answerQuestion?(
    handle: ImplementationBackendHandle,
    requestId: string,
    answers: Readonly<Record<string, unknown>>,
  ): Promise<boolean>;
  interrupt?(
    handle: ImplementationBackendHandle,
    reason: string,
    clientRequestId: string,
  ): Promise<ImplementationInterruptOutcome>;
  reconcile?(handle: ImplementationBackendHandle): Promise<ImplementationReconcileOutcome>;
  cleanup?(handle: ImplementationBackendHandle): Promise<void>;
}

export interface ImplementationLifecycleEvent {
  readonly kind:
    | 'started'
    | 'recovered'
    | 'updated'
    | 'steered'
    | 'answered'
    | 'interrupt_requested'
    | 'reconciled'
    | 'settled'
    | 'dismissed';
  readonly runId: number;
  readonly backend: string;
  readonly status: ImplementationStatus;
  readonly atMs: number;
  readonly detail?: string;
  readonly externalRef?: ImplementationExternalRef;
}

export interface ImplementationActionResult {
  readonly accepted: boolean;
  readonly reason?: string;
  readonly view?: ImplementationRunView;
}
