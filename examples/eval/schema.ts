export type ContentClass = 'public' | 'non_sensitive';

export type DiscoveryMode = 'scoped' | 'open_ended';

export type PlanMode = 'savant' | 'none';

export type StepCategory =
  | 'delegation'
  | 'steering'
  | 'interrupt'
  | 'read_inference'
  | 'noise_ambiguity'
  | 'attention'
  | 'effect_gate'
  | 'coding_shell'
  | 'recovery'
  | 'race';

export type SourceName = 'Vision' | 'Architecture' | 'Glossary' | 'Repository';

export type CardActionKind =
  | 'save'
  | 'archive'
  | 'cancel'
  | 'redirect'
  | 'refresh'
  | 'retry'
  | 'defer'
  | 'reopen'
  | 'seen'
  | 'reconcile'
  | 'resolve';

export interface ShellRepoConfig {
  readonly files: Readonly<Record<string, string>>;
  readonly test_argv: readonly string[];
  readonly lint_argv: readonly string[];
  readonly build_argv: readonly string[];
}

export interface ProjectMountConfig {
  readonly source_path: string;
  readonly stack: 'python' | 'typescript';
  readonly include_paths: readonly string[];
  readonly symlink_paths?: readonly string[];
  readonly inline_files?: Readonly<Record<string, string>>;
  readonly test_argv: readonly string[];
  readonly lint_argv?: readonly string[];
  readonly build_argv?: readonly string[];
}

export interface ContextScaleConfig {
  readonly history_objectives: number;
  readonly fast_context_bytes?: number;
  readonly doc_extra_lines?: number;
}

export interface StepExpectation {
  readonly accepted?: boolean;
  readonly card_count_min?: number;
  readonly card_status?: ReadonlyArray<{
    readonly alias: string;
    readonly status: string;
    readonly source?: SourceName;
  }>;
  readonly chat_matches?: string;
  readonly chat_not_matches?: string;
  readonly correction_emitted?: boolean;
  readonly archive_files?: number;
  readonly shell_outcome?: {
    readonly outcome: 'succeeded' | 'denied' | 'failed';
    readonly exit?: number | null;
    readonly stdout_matches?: string;
    readonly secret_redacted?: boolean;
  };
  readonly min_disclosed_bytes?: number;
  readonly quiet_violations_max?: number;
}

export interface StepBase {
  readonly id: string;
  readonly phase: string;
  readonly category: StepCategory;
  readonly description: string;
  readonly project?: string;
  readonly task_type?: string;
  readonly advance_ms?: number;
  readonly expect?: StepExpectation;
}

export interface ChatStep extends StepBase {
  readonly kind: 'chat';
  readonly text: string;
  readonly deliver?: boolean;
  readonly run?: boolean;
  readonly bind_aliases?: ReadonlyArray<{ readonly alias: string; readonly source: SourceName }>;
}

export interface CardActionStep extends StepBase {
  readonly kind: 'card_action';
  readonly action: CardActionKind;
  readonly target_alias: string;
  readonly source?: SourceName;
  readonly stale_snapshot?: string;
  readonly duplicate?: boolean;
  readonly run?: boolean;
}

export interface SnapshotRefStep extends StepBase {
  readonly kind: 'snapshot_ref';
  readonly alias: string;
  readonly snapshot_name: string;
}

export interface AttentionModeStep extends StepBase {
  readonly kind: 'attention_mode';
  readonly mode: 'normal' | 'quiet';
}

export interface MutateDocStep extends StepBase {
  readonly kind: 'mutate_doc';
  readonly document: 'Vision' | 'Architecture' | 'Glossary';
  readonly append_lines: readonly string[];
}

export interface ShellTaskStep extends StepBase {
  readonly kind: 'shell_task';
  readonly prompt: string;
  readonly operation: 'repo.test' | 'repo.lint' | 'repo.build' | 'shell.run@1';
  readonly argv?: readonly string[];
  readonly env_allow?: readonly string[];
  readonly grant_mode: 'authorized' | 'denied_ungranted';
  readonly timeout_ms: number;
}

export interface ImplementTaskStep extends StepBase {
  readonly kind: 'implement_task';
  readonly prompt: string;
  readonly discovery_mode?: DiscoveryMode;
  readonly max_tool_turns?: number;
  readonly target_file?: string;
  readonly target_files?: readonly string[];
  readonly context_files?: readonly string[];
  readonly test_file?: string;
  readonly append_test_code?: string;
  readonly write_files?: Readonly<Record<string, string>>;
  readonly hidden_write_files?: Readonly<Record<string, string>>;
  readonly hidden_test_file?: string;
  readonly hidden_append_test_code?: string;
  readonly verify_operation: 'repo.test' | 'repo.lint' | 'repo.build';
  readonly verify_argv?: readonly string[];
  readonly extra_verify_argv?: readonly (readonly string[])[];
  readonly hidden_verify_argv?: readonly (readonly string[])[];
  readonly timeout_ms: number;
}

export interface RepoQaStep extends StepBase {
  readonly kind: 'repo_qa';
  readonly prompt: string;
  readonly files: readonly string[];
}

export interface RunPendingStep extends StepBase {
  readonly kind: 'run_pending';
  readonly deliver?: boolean;
}

export type InteractionStep =
  | ChatStep
  | CardActionStep
  | SnapshotRefStep
  | AttentionModeStep
  | MutateDocStep
  | ShellTaskStep
  | ImplementTaskStep
  | RepoQaStep
  | RunPendingStep;

export interface InteractionScript {
  readonly schema: 'weave.interaction-script@1';
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly content_class: ContentClass;
  readonly workspace: {
    readonly context_scale: ContextScaleConfig;
    readonly shell_repo: ShellRepoConfig;
    readonly projects?: Readonly<Record<string, ProjectMountConfig>>;
  };
  readonly steps: readonly InteractionStep[];
}

export interface CallTelemetry {
  readonly call_index: number;
  readonly role: 'interaction' | 'fast_decision' | 'orchestrator' | 'action';
  readonly model: string;
  readonly latency_ms: number;
  readonly disclosed_bytes: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cached_tokens: number;
  readonly reasoning_tokens: number;
  readonly ok: boolean;
  readonly error?: string;
}

export interface AssertionCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface StepResult {
  readonly step_id: string;
  readonly phase: string;
  readonly category: StepCategory;
  readonly kind: InteractionStep['kind'];
  readonly project?: string;
  readonly task_type?: string;
  readonly elapsed_ms: number;
  readonly calls: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cached_tokens: number;
  readonly reasoning_tokens: number;
  readonly max_disclosed_bytes: number;
  readonly passed: boolean;
  readonly checks: readonly AssertionCheck[];
  readonly latest_reply?: string;
}

export interface RoleSummary {
  readonly calls: number;
  readonly failures: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cached_tokens: number;
  readonly reasoning_tokens: number;
  readonly latency_p50_ms: number;
  readonly latency_p95_ms: number;
  readonly max_disclosed_bytes: number;
  readonly models: readonly string[];
}

export interface HarnessEvalReport {
  readonly schema: 'weave.harness-eval-report@1';
  readonly harness: string;
  readonly harness_kind: 'weave' | 'standard_agent';
  readonly mode: 'live' | 'fixture';
  readonly plan_mode?: PlanMode;
  readonly script_id: string;
  readonly content_class: ContentClass;
  readonly trace_id: string;
  readonly history_objectives: number;
  readonly started_at: string;
  readonly elapsed_ms: number;
  readonly passed: boolean;
  readonly summary: {
    readonly steps_total: number;
    readonly steps_passed: number;
    readonly checks_total: number;
    readonly checks_passed: number;
    readonly total_calls: number;
    readonly failed_calls: number;
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly cached_tokens: number;
    readonly reasoning_tokens: number;
    readonly max_disclosed_bytes: number;
    readonly latency_p50_ms: number;
    readonly latency_p95_ms: number;
    readonly quiet_violations: number;
    readonly weft_records: number;
    readonly weft_valid: boolean;
    readonly roles: Readonly<Record<string, RoleSummary>>;
  };
  readonly steps: readonly StepResult[];
  readonly telemetry: readonly CallTelemetry[];
  readonly gauge?: unknown;
}

export interface MultiTrialMetricStats {
  readonly mean: number;
  readonly median: number;
  readonly min: number;
  readonly max: number;
  readonly stddev: number;
}

export interface MultiTrialStepAggregate {
  readonly step_id: string;
  readonly project?: string;
  readonly category: StepCategory;
  readonly kind: InteractionStep['kind'];
  readonly trials: number;
  readonly passes: number;
  readonly pass_rate: number;
  readonly elapsed_ms: MultiTrialMetricStats;
  readonly calls: MultiTrialMetricStats;
}

export interface MultiTrialHarnessSummary {
  readonly harness: string;
  readonly harness_kind: 'weave' | 'standard_agent';
  readonly mode: 'live' | 'fixture';
  readonly plan_mode?: PlanMode;
  readonly trials: number;
  readonly trials_all_passed: number;
  readonly step_pass_rate: number;
  readonly steps_passed_total: number;
  readonly steps_total: number;
  readonly elapsed_ms: MultiTrialMetricStats;
  readonly impl_elapsed_ms: MultiTrialMetricStats;
  readonly total_calls: MultiTrialMetricStats;
  readonly input_tokens: MultiTrialMetricStats;
  readonly cached_tokens: MultiTrialMetricStats;
  readonly output_tokens: MultiTrialMetricStats;
  readonly cache_hit_pct: number;
  readonly per_step: readonly MultiTrialStepAggregate[];
  readonly reports: readonly HarnessEvalReport[];
}

export interface MultiTrialEvalReport {
  readonly schema: 'weave.multi-trial-report@1';
  readonly script_id: string;
  readonly runs: number;
  readonly harnesses: readonly MultiTrialHarnessSummary[];
}

export interface HarnessAdapter {
  readonly name: string;
  readonly kind: 'weave' | 'standard_agent';
  run(script: InteractionScript): Promise<{ report: HarnessEvalReport; weftJsonl: string }>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const VALID_SOURCES = new Set<string>(['Vision', 'Architecture', 'Glossary', 'Repository']);
const VALID_CATEGORIES = new Set<string>([
  'delegation',
  'steering',
  'interrupt',
  'read_inference',
  'noise_ambiguity',
  'attention',
  'effect_gate',
  'coding_shell',
  'recovery',
  'race',
]);
const VALID_STEP_KINDS = new Set<string>([
  'chat',
  'card_action',
  'snapshot_ref',
  'attention_mode',
  'mutate_doc',
  'shell_task',
  'implement_task',
  'repo_qa',
  'run_pending',
]);

export function validateScript(raw: unknown): InteractionScript {
  if (!isObject(raw)) throw new Error('Interaction script must be a JSON object');
  if (raw['schema'] !== 'weave.interaction-script@1') {
    throw new Error('Interaction script schema must be weave.interaction-script@1');
  }
  for (const field of ['id', 'title', 'description'] as const) {
    if (typeof raw[field] !== 'string' || !raw[field].trim()) {
      throw new Error(`Interaction script requires non-empty string field: ${field}`);
    }
  }
  if (raw['content_class'] !== 'public' && raw['content_class'] !== 'non_sensitive') {
    throw new Error('Interaction script content_class must be public or non_sensitive');
  }
  if (!isObject(raw['workspace'])) throw new Error('Interaction script requires workspace object');
  const ws = raw['workspace'];
  if (!isObject(ws['context_scale'])) throw new Error('workspace.context_scale is required');
  const scale = ws['context_scale'];
  if (
    typeof scale['history_objectives'] !== 'number' ||
    !Number.isSafeInteger(scale['history_objectives']) ||
    scale['history_objectives'] < 0
  ) {
    throw new Error('workspace.context_scale.history_objectives must be a non-negative integer');
  }
  if (!isObject(ws['shell_repo']) || !isObject(ws['shell_repo']['files'])) {
    throw new Error('workspace.shell_repo.files is required');
  }
  const declaredProjects = new Set<string>();
  if (ws['projects'] !== undefined) {
    if (!isObject(ws['projects'])) throw new Error('workspace.projects must be an object');
    for (const [projName, projCfg] of Object.entries(ws['projects'])) {
      if (!/^[A-Za-z0-9._-]+$/.test(projName)) {
        throw new Error(`Invalid project name: ${projName}`);
      }
      if (!isObject(projCfg)) throw new Error(`Project ${projName} must be an object`);
      if (typeof projCfg['source_path'] !== 'string' || !projCfg['source_path'].trim()) {
        throw new Error(`Project ${projName} requires non-empty source_path`);
      }
      if (projCfg['stack'] !== 'python' && projCfg['stack'] !== 'typescript') {
        throw new Error(`Project ${projName} stack must be python or typescript`);
      }
      if (!Array.isArray(projCfg['include_paths'])) {
        throw new Error(`Project ${projName} requires include_paths array`);
      }
      if (!Array.isArray(projCfg['test_argv']) || projCfg['test_argv'].length === 0) {
        throw new Error(`Project ${projName} requires non-empty test_argv`);
      }
      declaredProjects.add(projName);
    }
  }
  if (!Array.isArray(raw['steps']) || raw['steps'].length === 0) {
    throw new Error('Interaction script requires at least one step');
  }
  const seenIds = new Set<string>();
  for (const [index, entry] of raw['steps'].entries()) {
    if (!isObject(entry)) throw new Error(`Step ${index} must be an object`);
    const id = entry['id'];
    if (typeof id !== 'string' || !id.trim()) throw new Error(`Step ${index} requires a non-empty id`);
    if (seenIds.has(id)) throw new Error(`Duplicate step id: ${id}`);
    seenIds.add(id);
    if (typeof entry['phase'] !== 'string' || !entry['phase'].trim()) {
      throw new Error(`Step ${id} requires a non-empty phase`);
    }
    if (typeof entry['category'] !== 'string' || !VALID_CATEGORIES.has(entry['category'])) {
      throw new Error(`Step ${id} has invalid category`);
    }
    if (typeof entry['kind'] !== 'string' || !VALID_STEP_KINDS.has(entry['kind'])) {
      throw new Error(`Step ${id} has invalid kind`);
    }
    if (entry['kind'] === 'chat') {
      if (typeof entry['text'] !== 'string' || !entry['text'].trim()) {
        throw new Error(`Chat step ${id} requires non-empty text`);
      }
      if (entry['bind_aliases'] !== undefined) {
        if (!Array.isArray(entry['bind_aliases'])) throw new Error(`Chat step ${id} bind_aliases must be an array`);
        for (const item of entry['bind_aliases']) {
          if (!isObject(item) || typeof item['alias'] !== 'string' || !VALID_SOURCES.has(String(item['source']))) {
            throw new Error(`Chat step ${id} has invalid bind_aliases entry`);
          }
        }
      }
    }
    if (entry['kind'] === 'card_action') {
      if (typeof entry['target_alias'] !== 'string' || !entry['target_alias'].trim()) {
        throw new Error(`Card action step ${id} requires target_alias`);
      }
    }
    if (entry['kind'] === 'shell_task') {
      if (entry['grant_mode'] !== 'authorized' && entry['grant_mode'] !== 'denied_ungranted') {
        throw new Error(`Shell task step ${id} has invalid grant_mode`);
      }
      if (
        typeof entry['timeout_ms'] !== 'number' ||
        !Number.isSafeInteger(entry['timeout_ms']) ||
        entry['timeout_ms'] < 1
      ) {
        throw new Error(`Shell task step ${id} requires positive integer timeout_ms`);
      }
    }
    if (entry['project'] !== undefined) {
      if (typeof entry['project'] !== 'string' || !declaredProjects.has(entry['project'])) {
        throw new Error(`Step ${id} references undeclared project: ${String(entry['project'])}`);
      }
    }
    if (entry['kind'] === 'implement_task') {
      const hasSingle = typeof entry['target_file'] === 'string' && entry['target_file'].trim().length > 0;
      const hasMulti =
        Array.isArray(entry['target_files']) &&
        entry['target_files'].length > 0 &&
        entry['target_files'].every((item) => typeof item === 'string' && item.trim().length > 0);
      const discoveryMode = entry['discovery_mode'];
      if (discoveryMode !== undefined && discoveryMode !== 'scoped' && discoveryMode !== 'open_ended') {
        throw new Error(`Implement task step ${id} has invalid discovery_mode`);
      }
      if (discoveryMode === 'scoped' && !hasSingle && !hasMulti) {
        throw new Error(`Scoped implement task step ${id} requires non-empty target_file or target_files`);
      }
      if (
        entry['max_tool_turns'] !== undefined &&
        (typeof entry['max_tool_turns'] !== 'number' ||
          !Number.isSafeInteger(entry['max_tool_turns']) ||
          entry['max_tool_turns'] < 1)
      ) {
        throw new Error(`Implement task step ${id} max_tool_turns must be a positive integer`);
      }
      if (entry['hidden_write_files'] !== undefined) {
        if (
          !isObject(entry['hidden_write_files']) ||
          !Object.values(entry['hidden_write_files']).every((v) => typeof v === 'string')
        ) {
          throw new Error(`Implement task step ${id} hidden_write_files must be a string record`);
        }
      }
      if (entry['hidden_verify_argv'] !== undefined) {
        if (
          !Array.isArray(entry['hidden_verify_argv']) ||
          !entry['hidden_verify_argv'].every(
            (argv) => Array.isArray(argv) && argv.length > 0 && argv.every((part) => typeof part === 'string'),
          )
        ) {
          throw new Error(`Implement task step ${id} hidden_verify_argv must be an array of non-empty string arrays`);
        }
      }
      if (
        typeof entry['timeout_ms'] !== 'number' ||
        !Number.isSafeInteger(entry['timeout_ms']) ||
        entry['timeout_ms'] < 1
      ) {
        throw new Error(`Implement task step ${id} requires positive integer timeout_ms`);
      }
    }
    if (entry['kind'] === 'repo_qa') {
      if (typeof entry['prompt'] !== 'string' || !entry['prompt'].trim()) {
        throw new Error(`Repo QA step ${id} requires non-empty prompt`);
      }
      if (
        !Array.isArray(entry['files']) ||
        entry['files'].length === 0 ||
        !entry['files'].every((item) => typeof item === 'string' && item.trim().length > 0)
      ) {
        throw new Error(`Repo QA step ${id} requires non-empty files array`);
      }
    }
  }
  return raw as unknown as InteractionScript;
}

export function interpolateAliases(text: string, aliases: ReadonlyMap<string, number>): string {
  return text.replace(/\{\{card:([A-Za-z0-9_-]+)\}\}/g, (_match, name: string) => {
    const id = aliases.get(name);
    if (id === undefined) throw new Error(`Unknown card alias in script template: ${name}`);
    return '#' + id;
  });
}

export function resolveDiscoveryMode(step: ImplementTaskStep): DiscoveryMode {
  if (step.discovery_mode) return step.discovery_mode;
  const hasTargets =
    (typeof step.target_file === 'string' && step.target_file.trim().length > 0) ||
    (Array.isArray(step.target_files) && step.target_files.length > 0);
  return hasTargets ? 'scoped' : 'open_ended';
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[rank]!);
}
