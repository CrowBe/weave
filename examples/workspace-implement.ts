import type { Gateway } from '@weave/gateway';
import { ImplementationManager, type ImplementationManagerConfig } from './implement/manager.ts';
import { SandboxImplementationBackend } from './implement/sandbox-backend.ts';
import type { ImplementationBackend } from './implement/types.ts';

export type {
  ImplementationActionResult,
  ImplementationBackend,
  ImplementationBackendHandle,
  ImplementationBackendHooks,
  ImplementationBackendOutcome,
  ImplementationCheck,
  ImplementationDiff,
  ImplementationDispatchRequest,
  ImplementationExternalRef,
  ImplementationInterruptOutcome,
  ImplementationLifecycleEvent,
  ImplementationPendingQuestion,
  ImplementationProgressPatch,
  ImplementationQuestionOption,
  ImplementationReconcileOutcome,
  ImplementationResponsibleParty,
  ImplementationRunView,
  ImplementationStatus,
} from './implement/types.ts';
export { buildCompactDiff, buildUnifiedPreviewDiff } from './implement/diff.ts';
export { ImplementationManager, type ImplementationManagerConfig } from './implement/manager.ts';
export { SandboxImplementationBackend, type SandboxBackendOptions } from './implement/sandbox-backend.ts';
export {
  MemoryImplementationRunStore,
  SqliteImplementationRunStore,
  type ImplementationRunStore,
  type PersistedImplementationRun,
} from './implement/store.ts';

export interface LegacyImplementationManagerOptions {
  readonly repoRoot: string;
  readonly gateway: Gateway;
  readonly actionModel: string;
  readonly maxSteps?: number;
}

export function createImplementationManager(
  options: LegacyImplementationManagerOptions | ImplementationManagerConfig,
): ImplementationManager {
  if ('backend' in options) {
    return new ImplementationManager(options);
  }
  const backend: ImplementationBackend = new SandboxImplementationBackend(options);
  return new ImplementationManager({ backend });
}
