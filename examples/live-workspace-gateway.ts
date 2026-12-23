import { execFile } from 'node:child_process';
import {
  chatCompletions,
  routeRoles,
  subq,
  type Decision,
  type Gateway,
  type Question,
  type Role,
} from '@weave/gateway';
import {
  DEFAULT_META_ACTION_MODEL,
  META_CHAT_COMPLETIONS_URL,
  SUBQ_CHAT_COMPLETIONS_URL,
  SUBQ_FAST_MODEL,
  SUBQ_ORCHESTRATOR_MODEL,
} from './eval/meta-gateway.ts';
import { adaptiveDeadline } from './inspection.ts';

export const DEFAULT_CF_CHAT_MODEL = '@cf/meta/llama-3.2-3b-instruct';

export interface OnlineModelMap {
  readonly interaction: string;
  readonly fast_decision: string;
  readonly orchestrator: string;
  readonly action: string;
}

export type CfExec = (
  file: string,
  args: readonly string[],
  options: { readonly signal: AbortSignal; readonly maxBuffer: number },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

function defaultCfExec(
  file: string,
  args: readonly string[],
  options: { readonly signal: AbortSignal; readonly maxBuffer: number },
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { signal: options.signal, maxBuffer: options.maxBuffer, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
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
    timer.unref();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function parseCfResponse(stdout: string, fallbackModel: string): Decision {
  const start = stdout.indexOf('{');
  if (start < 0) throw new Error('Invalid Cloudflare Workers AI response');
  const parsed = JSON.parse(stdout.slice(start)) as Record<string, unknown>;
  const choices = Array.isArray(parsed.choices) ? parsed.choices : undefined;
  const first =
    choices && choices[0] && typeof choices[0] === 'object' ? (choices[0] as Record<string, unknown>) : undefined;
  const message =
    first && first.message && typeof first.message === 'object'
      ? (first.message as Record<string, unknown>)
      : undefined;
  const content =
    typeof message?.content === 'string'
      ? message.content.trim()
      : typeof parsed.response === 'string'
        ? parsed.response.trim()
        : '';
  if (!content) throw new Error('Empty Cloudflare Workers AI response');
  const usage =
    parsed.usage && typeof parsed.usage === 'object' ? (parsed.usage as Record<string, unknown>) : undefined;
  const inputTokens =
    typeof usage?.prompt_tokens === 'number' && Number.isSafeInteger(usage.prompt_tokens) && usage.prompt_tokens >= 0
      ? usage.prompt_tokens
      : 0;
  const outputTokens =
    typeof usage?.completion_tokens === 'number' &&
    Number.isSafeInteger(usage.completion_tokens) &&
    usage.completion_tokens >= 0
      ? usage.completion_tokens
      : 0;
  const model = typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model.trim() : fallbackModel;
  return { answer: content, model, inputTokens, outputTokens };
}

export interface CloudflareCfGatewayOptions {
  readonly model?: string;
  readonly cfBin?: string;
  readonly maxTokens?: number;
  readonly exec?: CfExec;
  readonly deadline?: (question: Question) => AbortSignal;
}

export function cloudflareCfGateway(options: CloudflareCfGatewayOptions = {}): Gateway {
  const model = (options.model ?? DEFAULT_CF_CHAT_MODEL).trim();
  if (!model) throw new Error('Missing Cloudflare Workers AI model');
  const cfBin = (options.cfBin ?? 'cf').trim() || 'cf';
  const maxTokens = options.maxTokens ?? 320;
  const exec = options.exec ?? defaultCfExec;
  const deadline =
    options.deadline ?? ((q: Question) => adaptiveDeadline(Buffer.byteLength(JSON.stringify(q.state ?? null))));

  return async (question, signal) => {
    const messages: Array<{ role: string; content: string }> = [{ role: 'system', content: question.instructions }];
    if (question.messages && question.messages.length > 0) {
      for (const m of question.messages) {
        if (m.role === 'user' || m.role === 'assistant') {
          if (m.content) messages.push({ role: m.role, content: m.content });
        }
      }
    } else {
      const userPayload = typeof question.state === 'string' ? question.state : JSON.stringify(question.state ?? {});
      messages.push({ role: 'user', content: userPayload });
    }
    const body = JSON.stringify({ messages, max_tokens: maxTokens });
    const transport = signal ? AbortSignal.any([signal, deadline(question)]) : deadline(question);
    const { stdout } = await exec(cfBin, ['--quiet', 'ai', 'run', model, '--body', body], {
      signal: transport,
      maxBuffer: 1_048_576,
    });
    const decision = parseCfResponse(stdout, model);
    if (question.options) {
      const keys = Object.keys(question.options);
      const answer = (decision.answer ?? '').toLowerCase();
      const matched = keys.find((k) => answer === k.toLowerCase() || answer.includes(k.toLowerCase()));
      if (!matched) throw new Error('Cloudflare Workers AI returned unknown choice');
      return {
        choice: matched,
        model: decision.model,
        inputTokens: decision.inputTokens,
        outputTokens: decision.outputTokens,
      };
    }
    return decision;
  };
}

export interface OnlineWorkspaceGatewayOptions {
  readonly subqApiKey: string;
  readonly metaApiKey: string;
  readonly savantModel?: string;
  readonly cfModel?: string;
  readonly cfBin?: string;
  readonly useSnapFastDecision?: boolean;
  readonly actionModel?: string;
  readonly sessionId?: string;
  readonly post?: (url: string, init: RequestInit) => Promise<Response>;
  readonly exec?: CfExec;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly deadline?: (question: Question) => AbortSignal;
}

export interface OnlineWorkspaceGateway {
  readonly gateway: Gateway;
  readonly models: OnlineModelMap;
  readonly disclosedModels: readonly string[];
}

export function createOnlineWorkspaceGateway(options: OnlineWorkspaceGatewayOptions): OnlineWorkspaceGateway {
  const subqApiKey = options.subqApiKey.trim();
  const metaApiKey = options.metaApiKey.trim();
  if (!subqApiKey) throw new Error('Missing SUBQ_API_KEY');
  if (!metaApiKey) throw new Error('Missing META_API_KEY');

  const savantModel = (options.savantModel ?? SUBQ_ORCHESTRATOR_MODEL).trim();
  if (!savantModel) throw new Error('Missing SubQ Savant model');
  const cfModel = options.cfModel?.trim();
  const actionModel = (options.actionModel ?? DEFAULT_META_ACTION_MODEL).trim();
  const post = options.post ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const deadline =
    options.deadline ?? ((q: Question) => adaptiveDeadline(Buffer.byteLength(JSON.stringify(q.state ?? null))));
  const sessionId = options.sessionId?.trim();

  const savantGateway = chatCompletions({
    url: SUBQ_CHAT_COMPLETIONS_URL,
    key: subqApiKey,
    model: savantModel,
    reasoningEffort: 'low',
    ...(sessionId ? { headers: { 'x-session-id': sessionId } } : {}),
    post,
    deadline,
    sleep,
  });
  const snapGateway = options.useSnapFastDecision
    ? subq(subqApiKey, post, deadline, {
        ...(sessionId ? { sessionId } : {}),
        sleep,
      })
    : undefined;
  const cfGateway = cfModel
    ? cloudflareCfGateway({
        model: cfModel,
        ...(options.cfBin ? { cfBin: options.cfBin } : {}),
        ...(options.exec ? { exec: options.exec } : {}),
        deadline,
      })
    : undefined;
  const metaActionGateway = chatCompletions({
    url: META_CHAT_COMPLETIONS_URL,
    key: metaApiKey,
    model: actionModel,
    post,
    deadline,
    reasoningEffort: 'low',
    allowJsonObjectFallback: true,
    sleep,
  });

  const routes: Partial<Record<Role, Gateway>> = {
    interaction: cfGateway ?? savantGateway,
    fast_decision: snapGateway ?? savantGateway,
    orchestrator: savantGateway,
    action: metaActionGateway,
  };

  const models: OnlineModelMap = {
    interaction: cfModel ?? savantModel,
    fast_decision: options.useSnapFastDecision ? SUBQ_FAST_MODEL : savantModel,
    orchestrator: savantModel,
    action: actionModel,
  };

  return {
    gateway: routeRoles(routes),
    models,
    disclosedModels: [
      ...new Set([
        'fixture',
        savantModel,
        actionModel,
        ...(options.useSnapFastDecision ? [SUBQ_FAST_MODEL] : []),
        ...(cfModel ? [cfModel] : []),
      ]),
    ],
  };
}
