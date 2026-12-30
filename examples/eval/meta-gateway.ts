import { chatCompletions, routeRoles, subq, type Gateway, type Question, type Role } from '@weave/gateway';
import type { CallTelemetry, ContentClass } from './schema.ts';

export const META_CHAT_COMPLETIONS_URL = 'https://api.meta.ai/v1/chat/completions';
export const SUBQ_CHAT_COMPLETIONS_URL = 'https://api.subq.ai/v1/chat/completions';
export const DEFAULT_META_FAST_MODEL = 'muse-ember-1.1';
export const DEFAULT_META_ORCHESTRATOR_MODEL = 'muse-ember-1.1';
export const DEFAULT_META_ACTION_MODEL = 'muse-ember-1.1';
export const SUBQ_FAST_MODEL = 'subq-snap-1.3';
export const SUBQ_ORCHESTRATOR_MODEL = 'subq-savant-1.5';

interface BaseGatewayOptions {
  readonly sessionId?: string;
  readonly secretsToBlock?: readonly string[];
  readonly maxRateLimitRetries?: number;
  readonly maxResponseBytes?: number;
  readonly post?: (url: string, init: RequestInit) => Promise<Response>;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly deadline?: (question: Question) => AbortSignal;
  readonly now?: () => number;
}

export interface SubqSavantGatewayOptions extends BaseGatewayOptions {
  readonly subqApiKey: string;
  readonly model?: string;
  readonly reasoningEffort?: 'low' | 'medium' | 'high' | 'max';
  readonly url?: string;
}

export interface SubqMetaGatewayOptions extends BaseGatewayOptions {
  readonly subqApiKey: string;
  readonly metaApiKey: string;
  readonly contentClass: ContentClass;
  readonly actionModel?: string;
  readonly actionReasoningEffort?: 'low' | 'medium' | 'high' | 'max';
  readonly metaUrl?: string;
}

export interface SubqSavantMetaGatewayOptions extends BaseGatewayOptions {
  readonly subqApiKey: string;
  readonly metaApiKey: string;
  readonly contentClass: ContentClass;
  readonly savantModel?: string;
  readonly savantReasoningEffort?: 'low' | 'medium' | 'high' | 'max';
  readonly actionModel?: string;
  readonly actionReasoningEffort?: 'low' | 'medium' | 'high' | 'max';
  readonly subqUrl?: string;
  readonly metaUrl?: string;
}

export interface MetaGatewayOptions extends BaseGatewayOptions {
  readonly apiKey: string;
  readonly contentClass: ContentClass;
  readonly fastModel?: string;
  readonly orchestratorModel?: string;
  readonly fastReasoningEffort?: 'low' | 'medium' | 'high' | 'max';
  readonly orchestratorReasoningEffort?: 'low' | 'medium' | 'high' | 'max';
  readonly url?: string;
}

export interface InstrumentedGateway {
  readonly gateway: Gateway;
  readonly telemetry: CallTelemetry[];
  readonly models: Readonly<Record<Role, string>>;
}

function defaultUnrefTimeout(ms: number): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
    ms,
  );
  timer.unref();
  return controller.signal;
}

export function serializeQuestionPayload(question: Question): string {
  if (question.prefix) {
    const parts: string[] = [question.prefix.system];
    for (const block of question.prefix.blocks) {
      if (block.length > 0) parts.push(block);
    }
    parts.push(
      JSON.stringify(question.prefix.request !== undefined ? question.prefix.request : question.state) ?? 'null',
    );
    if (question.messages && question.messages.length > 0) {
      parts.push(JSON.stringify(question.messages));
    }
    return parts.join('\n');
  }
  return [
    JSON.stringify(question.state) ?? 'null',
    ...(question.messages && question.messages.length > 0 ? [JSON.stringify(question.messages)] : []),
  ].join('\n');
}

function defaultDeadline(question: Question): AbortSignal {
  const bytes = Buffer.byteLength(serializeQuestionPayload(question));
  const base = question.role === 'fast_decision' ? 45_000 : 120_000;
  const ms = Math.min(300_000, Math.max(base, base + Math.ceil(bytes / 65_536) * 15_000));
  return defaultUnrefTimeout(ms);
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function requireToken(raw: string, label: string): string {
  const token = raw.trim();
  if (!token || /[\r\n]/.test(token)) {
    throw new Error(`${label} must be a non-empty single-line token`);
  }
  return token;
}

function assertContributorContentClass(models: readonly string[], contentClass: ContentClass): void {
  if (models.some((m) => m.includes('contributor')) && contentClass !== 'public' && contentClass !== 'non_sensitive') {
    throw new Error('Meta contributor models require content_class public or non_sensitive');
  }
}

function assertNoLeakedSecrets(payload: string, secrets: readonly string[]): void {
  for (const secret of secrets) {
    if (secret.length >= 8 && payload.includes(secret)) {
      throw new Error('Blocked outbound inference call containing a secret credential');
    }
  }
}

function wrapInstrumented(
  inner: Gateway,
  fallbackModel: (role: Role) => string,
  blockedSecrets: readonly string[] = [],
  now: () => number = () => performance.now(),
): { readonly gateway: Gateway; readonly telemetry: CallTelemetry[] } {
  const blocked = blockedSecrets.filter((s) => s.length >= 8);
  const telemetry: CallTelemetry[] = [];
  let nextCallIndex = 0;
  const gateway: Gateway = async (question, signal) => {
    const serialized = serializeQuestionPayload(question);
    const disclosedBytes = Buffer.byteLength(serialized);
    if (blocked.length > 0) {
      assertNoLeakedSecrets(
        question.instructions +
          '\n' +
          serialized +
          (question.prefix ? '\n' + (JSON.stringify(question.state) ?? 'null') : ''),
        blocked,
      );
    }
    const start = now();
    const callIndex = nextCallIndex++;
    try {
      const decision = await inner(question, signal);
      telemetry.push({
        call_index: callIndex,
        role: question.role,
        model: decision.model,
        latency_ms: Math.max(0, Math.round(now() - start)),
        disclosed_bytes: disclosedBytes,
        input_tokens: decision.inputTokens,
        output_tokens: decision.outputTokens,
        cached_tokens: decision.cachedTokens ?? 0,
        reasoning_tokens: decision.reasoningTokens ?? 0,
        ok: true,
      });
      return decision;
    } catch (error) {
      telemetry.push({
        call_index: callIndex,
        role: question.role,
        model: fallbackModel(question.role),
        latency_ms: Math.max(0, Math.round(now() - start)),
        disclosed_bytes: disclosedBytes,
        input_tokens: 0,
        output_tokens: 0,
        cached_tokens: 0,
        reasoning_tokens: 0,
        ok: false,
        error: error instanceof Error ? error.message : 'Inference call failed',
      });
      throw error;
    }
  };
  return { gateway, telemetry };
}

function transportDefaults(options: BaseGatewayOptions) {
  return {
    post: options.post ?? fetch,
    sleep: options.sleep ?? defaultSleep,
    deadline: options.deadline ?? defaultDeadline,
    maxRateLimitRetries: options.maxRateLimitRetries ?? 3,
    now: options.now ?? (() => performance.now()),
    sessionId: options.sessionId?.trim(),
    maxBytesOption: options.maxResponseBytes !== undefined ? { maxResponseBytes: options.maxResponseBytes } : {},
  };
}

export function createSubqMetaGateway(options: SubqMetaGatewayOptions): InstrumentedGateway {
  const subqApiKey = requireToken(options.subqApiKey, 'SUBQ_API_KEY');
  const metaApiKey = requireToken(options.metaApiKey, 'META_API_KEY');
  const actionModel = (options.actionModel ?? DEFAULT_META_ACTION_MODEL).trim();
  if (!actionModel) throw new Error('Meta action model must be non-empty');
  assertContributorContentClass([actionModel], options.contentClass);
  const models: Record<Role, string> = {
    interaction: actionModel,
    fast_decision: SUBQ_FAST_MODEL,
    orchestrator: SUBQ_ORCHESTRATOR_MODEL,
    action: actionModel,
  };
  const { post, sleep, deadline, maxRateLimitRetries, now, sessionId, maxBytesOption } = transportDefaults(options);
  const subqGateway = subq(subqApiKey, post, deadline, {
    ...(sessionId ? { sessionId } : {}),
    sleep,
    maxRateLimitRetries,
    ...maxBytesOption,
  });
  const metaActionGateway = chatCompletions({
    url: options.metaUrl ?? META_CHAT_COMPLETIONS_URL,
    key: metaApiKey,
    model: actionModel,
    reasoningEffort: options.actionReasoningEffort ?? 'low',
    ...(sessionId ? { promptCacheKey: sessionId, headers: { 'x-session-id': sessionId } } : {}),
    ...maxBytesOption,
    post,
    deadline,
    sleep,
    maxRateLimitRetries,
    allowJsonObjectFallback: true,
  });
  const routed = routeRoles({
    interaction: metaActionGateway,
    fast_decision: subqGateway,
    orchestrator: subqGateway,
    action: metaActionGateway,
  });
  const wrapped = wrapInstrumented(
    routed,
    (role) => models[role],
    [subqApiKey, metaApiKey, ...(options.secretsToBlock ?? [])],
    now,
  );
  return { ...wrapped, models };
}

export function createSubqSavantGateway(options: SubqSavantGatewayOptions): InstrumentedGateway {
  const subqApiKey = requireToken(options.subqApiKey, 'SUBQ_API_KEY');
  const model = (options.model ?? SUBQ_ORCHESTRATOR_MODEL).trim();
  if (!model) throw new Error('SubQ Savant model must be non-empty');
  const models: Record<Role, string> = {
    interaction: model,
    fast_decision: model,
    orchestrator: model,
    action: model,
  };
  const { post, sleep, deadline, maxRateLimitRetries, now, sessionId, maxBytesOption } = transportDefaults(options);
  const savantGateway = chatCompletions({
    url: options.url ?? SUBQ_CHAT_COMPLETIONS_URL,
    key: subqApiKey,
    model,
    reasoningEffort: options.reasoningEffort ?? 'low',
    ...(sessionId ? { headers: { 'x-session-id': sessionId } } : {}),
    ...maxBytesOption,
    post,
    deadline,
    sleep,
    maxRateLimitRetries,
  });
  const wrapped = wrapInstrumented(savantGateway, () => model, [subqApiKey, ...(options.secretsToBlock ?? [])], now);
  return { ...wrapped, models };
}

export function createSubqSavantMetaGateway(options: SubqSavantMetaGatewayOptions): InstrumentedGateway {
  const subqApiKey = requireToken(options.subqApiKey, 'SUBQ_API_KEY');
  const metaApiKey = requireToken(options.metaApiKey, 'META_API_KEY');
  const savantModel = (options.savantModel ?? SUBQ_ORCHESTRATOR_MODEL).trim();
  const actionModel = (options.actionModel ?? DEFAULT_META_ACTION_MODEL).trim();
  if (!savantModel || !actionModel) throw new Error('SubQ Savant and Meta action models must be non-empty');
  assertContributorContentClass([actionModel], options.contentClass);
  const models: Record<Role, string> = {
    interaction: savantModel,
    fast_decision: savantModel,
    orchestrator: savantModel,
    action: actionModel,
  };
  const { post, sleep, deadline, maxRateLimitRetries, now, sessionId, maxBytesOption } = transportDefaults(options);
  const savantGateway = chatCompletions({
    url: options.subqUrl ?? SUBQ_CHAT_COMPLETIONS_URL,
    key: subqApiKey,
    model: savantModel,
    reasoningEffort: options.savantReasoningEffort ?? 'low',
    ...(sessionId ? { headers: { 'x-session-id': sessionId } } : {}),
    ...maxBytesOption,
    post,
    deadline,
    sleep,
    maxRateLimitRetries,
  });
  const metaActionGateway = chatCompletions({
    url: options.metaUrl ?? META_CHAT_COMPLETIONS_URL,
    key: metaApiKey,
    model: actionModel,
    reasoningEffort: options.actionReasoningEffort ?? 'low',
    ...(sessionId ? { promptCacheKey: sessionId, headers: { 'x-session-id': sessionId } } : {}),
    ...maxBytesOption,
    post,
    deadline,
    sleep,
    maxRateLimitRetries,
    allowJsonObjectFallback: true,
  });
  const routed = routeRoles({
    interaction: savantGateway,
    fast_decision: savantGateway,
    orchestrator: savantGateway,
    action: metaActionGateway,
  });
  const wrapped = wrapInstrumented(
    routed,
    (role) => models[role],
    [subqApiKey, metaApiKey, ...(options.secretsToBlock ?? [])],
    now,
  );
  return { ...wrapped, models };
}

export function createMetaGateway(options: MetaGatewayOptions): InstrumentedGateway {
  const apiKey = requireToken(options.apiKey, 'META_API_KEY');
  const fastModel = (options.fastModel ?? DEFAULT_META_FAST_MODEL).trim();
  const orchestratorModel = (options.orchestratorModel ?? DEFAULT_META_ORCHESTRATOR_MODEL).trim();
  if (!fastModel || !orchestratorModel) throw new Error('Meta fast and orchestrator models must be non-empty');
  const models: Record<Role, string> = {
    interaction: fastModel,
    fast_decision: fastModel,
    orchestrator: orchestratorModel,
    action: orchestratorModel,
  };
  assertContributorContentClass(Object.values(models), options.contentClass);
  const { post, sleep, deadline, maxRateLimitRetries, now, sessionId, maxBytesOption } = transportDefaults(options);
  const url = options.url ?? META_CHAT_COMPLETIONS_URL;
  const sessionConfig = sessionId ? { promptCacheKey: sessionId, headers: { 'x-session-id': sessionId } } : {};
  const fastGateway = chatCompletions({
    url,
    key: apiKey,
    model: fastModel,
    reasoningEffort: options.fastReasoningEffort ?? 'low',
    ...sessionConfig,
    ...maxBytesOption,
    post,
    deadline,
    sleep,
    maxRateLimitRetries,
    allowJsonObjectFallback: true,
  });
  const orchestratorGateway = chatCompletions({
    url,
    key: apiKey,
    model: orchestratorModel,
    reasoningEffort: options.orchestratorReasoningEffort ?? 'low',
    ...sessionConfig,
    ...maxBytesOption,
    post,
    deadline,
    sleep,
    maxRateLimitRetries,
    allowJsonObjectFallback: true,
  });
  const routed = routeRoles({
    interaction: fastGateway,
    fast_decision: fastGateway,
    orchestrator: orchestratorGateway,
    action: orchestratorGateway,
  });
  const wrapped = wrapInstrumented(routed, (role) => models[role], [apiKey, ...(options.secretsToBlock ?? [])], now);
  return { ...wrapped, models };
}

export function instrumentGateway(
  inner: Gateway,
  now: () => number = () => performance.now(),
): {
  readonly gateway: Gateway;
  readonly telemetry: CallTelemetry[];
} {
  return wrapInstrumented(inner, (role) => role, [], now);
}
