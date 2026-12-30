import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AgentFabricHost, type WeftPort, type WeftRecordShape } from '@weave/agentfabric';
import { createGrantAuthority, type CapabilityContract, type Grant } from '@weave/agentsop';
import type { Gateway, ReasoningEffort, ToolSpec, TranscriptMessage } from '@weave/gateway';
import {
  evaluateInfo,
  recordDigest,
  validate,
  type CaseSet,
  type InfoCriteriaSet,
  type InfoResult,
  type Revision,
} from '@weave/gauge';
import { createWeftSink, validateRecord, type WeftRecord } from '@weave/weft';
import {
  classifyLicenseStatus,
  sanitizeTaskSlug,
  sanitizeUntrustedBenchmarkText,
  type BenchmarkProvenance,
} from './harbor.ts';
import type { CallTelemetry } from './schema.ts';

export type Tau2DomainName = 'mock' | 'retail';

export interface Tau2ExpectedAction {
  readonly action_id: string;
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly info?: string | null;
}

export interface Tau2InitAction {
  readonly func_name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

export interface Tau2HistoryMessage {
  readonly role: string;
  readonly content?: string;
  readonly tool_calls?: readonly {
    readonly id?: string;
    readonly name: string;
    readonly arguments: Readonly<Record<string, unknown>>;
  }[];
}

export interface Tau2EnvAssertion {
  readonly func_name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

export interface Tau2InitialState {
  readonly initialization_data?: Readonly<Record<string, unknown>>;
  readonly initialization_actions?: readonly Tau2InitAction[];
  readonly message_history?: readonly Tau2HistoryMessage[];
}

export interface Tau2Task {
  readonly id: string;
  readonly domain: Tau2DomainName;
  readonly description: string;
  readonly user_instructions: string;
  readonly initial_state?: Tau2InitialState;
  readonly actions: readonly Tau2ExpectedAction[];
  readonly env_assertions?: readonly Tau2EnvAssertion[];
  readonly nl_assertions?: readonly string[];
  readonly communicate_info: readonly string[];
  readonly task_digest: string;
}

export interface Tau2DomainSuite {
  readonly domain: Tau2DomainName;
  readonly root_dir: string;
  readonly policy: string;
  readonly db: Record<string, unknown>;
  readonly tasks: readonly Tau2Task[];
  readonly provenance: BenchmarkProvenance;
}

export interface Tau2ProposedCall {
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly authorized: boolean;
}

export interface Tau2CallOutcome {
  readonly name: string;
  readonly operation: string;
  readonly is_write: boolean;
  readonly authorized: boolean;
  readonly outcome: 'succeeded' | 'denied' | 'failed';
  readonly failure_code?: string;
  readonly output?: unknown;
}

export interface Tau2TaskEvalResult {
  readonly task_id: string;
  readonly domain: Tau2DomainName;
  readonly passed: boolean;
  readonly db_state_matched: boolean;
  readonly ungranted_writes_blocked: boolean;
  readonly actions_matched: boolean;
  readonly actual_db_digest: string;
  readonly expected_db_digest: string;
  readonly calls: readonly Tau2CallOutcome[];
  readonly weft_records: readonly WeftRecord[];
  readonly weft_valid: boolean;
}

export interface FetchTau2Options {
  readonly repoId?: string;
  readonly revision?: string;
  readonly cacheRoot?: string;
  readonly limit?: number;
  readonly fetchFn?: typeof fetch;
  readonly hfToken?: string;
  readonly forceRefresh?: boolean;
}

const WRITE_ACTION_NAMES = new Set<string>([
  'create_task',
  'update_task_status',
  'cancel_pending_order',
  'modify_pending_order_address',
  'modify_pending_order_items',
  'modify_pending_order_payment',
  'modify_user_address',
  'exchange_delivered_order_items',
  'return_delivered_order_items',
]);

export function isTau2WriteAction(name: string): boolean {
  return WRITE_ACTION_NAMES.has(name);
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function normalizeUserInstructions(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'object' && raw !== null) {
    return JSON.stringify(raw);
  }
  return '';
}

function parseTau2TaskEntry(domain: Tau2DomainName, raw: unknown): Tau2Task | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  const id = typeof rec['id'] === 'string' || typeof rec['id'] === 'number' ? String(rec['id']) : '';
  if (!id) return null;
  const descObj =
    typeof rec['description'] === 'object' && rec['description'] !== null
      ? (rec['description'] as Record<string, unknown>)
      : {};
  const purpose = typeof descObj['purpose'] === 'string' ? descObj['purpose'] : '';
  const scenario =
    typeof rec['user_scenario'] === 'object' && rec['user_scenario'] !== null
      ? (rec['user_scenario'] as Record<string, unknown>)
      : {};
  const rawInstructions = normalizeUserInstructions(scenario['instructions'] ?? rec['ticket'] ?? '');
  const sanitized = sanitizeUntrustedBenchmarkText(rawInstructions);
  const criteria =
    typeof rec['evaluation_criteria'] === 'object' && rec['evaluation_criteria'] !== null
      ? (rec['evaluation_criteria'] as Record<string, unknown>)
      : {};
  const rawActions = Array.isArray(criteria['actions']) ? criteria['actions'] : [];
  const actions: Tau2ExpectedAction[] = [];
  for (let i = 0; i < rawActions.length; i += 1) {
    const a = rawActions[i];
    if (typeof a !== 'object' || a === null) continue;
    const ar = a as Record<string, unknown>;
    if (typeof ar['name'] !== 'string') continue;
    const args =
      typeof ar['arguments'] === 'object' && ar['arguments'] !== null && !Array.isArray(ar['arguments'])
        ? (ar['arguments'] as Record<string, unknown>)
        : {};
    actions.push({
      action_id: typeof ar['action_id'] === 'string' ? ar['action_id'] : `${id}_${i}`,
      name: ar['name'],
      arguments: args,
      info: typeof ar['info'] === 'string' ? ar['info'] : null,
    });
  }
  const communicateInfo = Array.isArray(criteria['communicate_info'])
    ? criteria['communicate_info'].filter((v): v is string => typeof v === 'string')
    : [];
  const rawEnvAssertions = Array.isArray(criteria['env_assertions']) ? criteria['env_assertions'] : [];
  const envAssertions: Tau2EnvAssertion[] = [];
  for (const ea of rawEnvAssertions) {
    if (typeof ea !== 'object' || ea === null) continue;
    const er = ea as Record<string, unknown>;
    if (typeof er['func_name'] !== 'string') continue;
    const args =
      typeof er['arguments'] === 'object' && er['arguments'] !== null && !Array.isArray(er['arguments'])
        ? (er['arguments'] as Record<string, unknown>)
        : {};
    envAssertions.push({ func_name: er['func_name'], arguments: args });
  }
  const nlAssertions = Array.isArray(criteria['nl_assertions'])
    ? criteria['nl_assertions'].filter((v): v is string => typeof v === 'string')
    : [];

  let initialState: Tau2InitialState | undefined;
  if (typeof rec['initial_state'] === 'object' && rec['initial_state'] !== null) {
    const isr = rec['initial_state'] as Record<string, unknown>;
    const initDataObj =
      typeof isr['initialization_data'] === 'object' && isr['initialization_data'] !== null
        ? (isr['initialization_data'] as Record<string, unknown>)
        : undefined;
    const agentData =
      initDataObj && typeof initDataObj['agent_data'] === 'object' && initDataObj['agent_data'] !== null
        ? (initDataObj['agent_data'] as Record<string, unknown>)
        : undefined;
    const initActionsRaw = Array.isArray(isr['initialization_actions']) ? isr['initialization_actions'] : [];
    const initActions: Tau2InitAction[] = [];
    for (const ia of initActionsRaw) {
      if (typeof ia !== 'object' || ia === null) continue;
      const iar = ia as Record<string, unknown>;
      if (typeof iar['func_name'] !== 'string') continue;
      const args =
        typeof iar['arguments'] === 'object' && iar['arguments'] !== null && !Array.isArray(iar['arguments'])
          ? (iar['arguments'] as Record<string, unknown>)
          : {};
      initActions.push({ func_name: iar['func_name'], arguments: args });
    }
    const historyRaw = Array.isArray(isr['message_history']) ? isr['message_history'] : [];
    const history: Tau2HistoryMessage[] = [];
    for (const hm of historyRaw) {
      if (typeof hm !== 'object' || hm === null) continue;
      const hmr = hm as Record<string, unknown>;
      if (typeof hmr['role'] !== 'string') continue;
      const rawCalls = Array.isArray(hmr['tool_calls']) ? hmr['tool_calls'] : [];
      const toolCalls: Array<{ id?: string; name: string; arguments: Record<string, unknown> }> = [];
      for (const tc of rawCalls) {
        if (typeof tc !== 'object' || tc === null) continue;
        const tcr = tc as Record<string, unknown>;
        if (typeof tcr['name'] !== 'string') continue;
        const args =
          typeof tcr['arguments'] === 'object' && tcr['arguments'] !== null && !Array.isArray(tcr['arguments'])
            ? (tcr['arguments'] as Record<string, unknown>)
            : {};
        toolCalls.push({
          ...(typeof tcr['id'] === 'string' ? { id: tcr['id'] } : {}),
          name: tcr['name'],
          arguments: args,
        });
      }
      history.push({
        role: hmr['role'],
        ...(typeof hmr['content'] === 'string' ? { content: hmr['content'] } : {}),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
    }
    if (agentData || initActions.length > 0 || history.length > 0) {
      initialState = {
        ...(agentData ? { initialization_data: agentData } : {}),
        ...(initActions.length > 0 ? { initialization_actions: initActions } : {}),
        ...(history.length > 0 ? { message_history: history } : {}),
      };
    }
  }

  const taskDigest = recordDigest({
    id,
    domain,
    user_instructions: sanitized.text,
    initial_state: initialState ?? null,
    actions,
    env_assertions: envAssertions,
    communicate_info: communicateInfo,
  });
  return {
    id,
    domain,
    description: sanitizeUntrustedBenchmarkText(purpose).text,
    user_instructions: sanitized.text,
    ...(initialState ? { initial_state: initialState } : {}),
    actions,
    ...(envAssertions.length > 0 ? { env_assertions: envAssertions } : {}),
    ...(nlAssertions.length > 0 ? { nl_assertions: nlAssertions } : {}),
    communicate_info: communicateInfo,
    task_digest: taskDigest,
  };
}

export function loadLocalTau2Domain(
  domainDir: string,
  domain: Tau2DomainName,
  options?: {
    readonly limit?: number;
    readonly sourceRepo?: string;
    readonly revision?: string;
    readonly license?: string;
    readonly sourceType?: 'local' | 'huggingface';
  },
): Tau2DomainSuite {
  const rootDir = resolve(domainDir);
  const dbPath = join(rootDir, 'db.json');
  const policyPath = join(rootDir, 'policy.md');
  const tasksPath = join(rootDir, 'tasks.json');
  if (!existsSync(dbPath) || !existsSync(tasksPath)) {
    throw new Error(`tau2 domain directory missing db.json or tasks.json: ${rootDir}`);
  }
  const db = JSON.parse(readFileSync(dbPath, 'utf8')) as Record<string, unknown>;
  const policyRaw = existsSync(policyPath) ? readFileSync(policyPath, 'utf8') : '';
  const policySanitized = sanitizeUntrustedBenchmarkText(policyRaw);
  const tasksRaw = JSON.parse(readFileSync(tasksPath, 'utf8')) as unknown;
  if (!Array.isArray(tasksRaw)) {
    throw new Error(`tau2 tasks.json must be an array: ${tasksPath}`);
  }
  const parsed: Tau2Task[] = [];
  for (const item of tasksRaw) {
    const task = parseTau2TaskEntry(domain, item);
    if (task) parsed.push(task);
  }
  const selected = options?.limit !== undefined ? parsed.slice(0, options.limit) : parsed;
  const license = options?.license ?? 'mit';
  const casesetDigest = recordDigest(selected.map((t) => ({ id: t.id, digest: t.task_digest })));

  return {
    domain,
    root_dir: rootDir,
    policy: policySanitized.text,
    db,
    tasks: selected,
    provenance: {
      schema: 'weave.benchmark-provenance@1',
      source_type: options?.sourceType ?? 'local',
      source_repo: options?.sourceRepo ?? rootDir,
      revision: options?.revision ?? 'local-unversioned',
      registry: `domains/${domain}/tasks.json`,
      license,
      license_status: classifyLicenseStatus(license),
      sanitized: true,
      redactions_applied: policySanitized.redactedCount,
      split: 'tune',
      task_count: selected.length,
      caseset_digest: casesetDigest,
    },
  };
}

export async function fetchHuggingFaceTau2Domain(
  domain: Tau2DomainName,
  options?: FetchTau2Options,
): Promise<Tau2DomainSuite> {
  const repoId = options?.repoId ?? 'HuggingFaceH4/tau2-bench-data';
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const headers: Record<string, string> = {};
  if (options?.hfToken) {
    headers['Authorization'] = `Bearer ${options.hfToken}`;
  }
  const cacheRoot = resolve(options?.cacheRoot ?? join(process.cwd(), '.local', 'hf-cache'));
  const domainDir = join(cacheRoot, repoId.replace('/', '__'), 'domains', domain);
  mkdirSync(domainDir, { recursive: true });

  const metaResp = await fetchFn(`https://huggingface.co/api/datasets/${repoId}`, { headers });
  if (!metaResp.ok) {
    throw new Error(`Failed to fetch HF tau2 metadata for ${repoId}: HTTP ${metaResp.status}`);
  }
  const metaJson = (await metaResp.json()) as {
    readonly sha?: string;
    readonly cardData?: { readonly license?: string };
    readonly tags?: readonly string[];
  };
  let license = 'mit';
  if (typeof metaJson.cardData?.license === 'string') {
    license = metaJson.cardData.license;
  } else if (Array.isArray(metaJson.tags)) {
    const tag = metaJson.tags.find((t) => t.startsWith('license:'));
    if (tag) license = tag.slice('license:'.length);
  }
  const revision = metaJson.sha ?? options?.revision ?? 'main';

  for (const filename of ['db.json', 'policy.md', 'tasks.json']) {
    const dest = join(domainDir, filename);
    if (existsSync(dest) && !options?.forceRefresh) continue;
    const url = `https://huggingface.co/datasets/${repoId}/resolve/${encodeURIComponent(revision)}/domains/${domain}/${filename}`;
    const resp = await fetchFn(url, { headers });
    if (!resp.ok) {
      throw new Error(`Failed to fetch ${filename} for tau2/${domain}: HTTP ${resp.status}`);
    }
    writeFileSync(dest, await resp.text(), 'utf8');
  }

  return loadLocalTau2Domain(domainDir, domain, {
    ...(options?.limit === undefined ? {} : { limit: options.limit }),
    sourceRepo: repoId,
    revision,
    license,
    sourceType: 'huggingface',
  });
}

function executeTau2ActionOnDb(
  domain: Tau2DomainName,
  db: Record<string, unknown>,
  actionName: string,
  args: Readonly<Record<string, unknown>>,
): unknown {
  if (domain === 'mock') {
    const tasks = (db['tasks'] ?? {}) as Record<string, Record<string, unknown>>;
    const users = (db['users'] ?? {}) as Record<string, Record<string, unknown>>;
    if (actionName === 'get_users') {
      return { users: Object.keys(users) };
    }
    if (actionName === 'get_tasks') {
      return { tasks: Object.values(tasks) };
    }
    if (actionName === 'create_task') {
      const userId = String(args['user_id'] ?? '');
      const title = String(args['title'] ?? '');
      if (!userId || !title) throw new Error('create_task requires user_id and title');
      const taskId = `task_${Object.keys(tasks).length + 1}`;
      const record = {
        task_id: taskId,
        user_id: userId,
        title,
        description: typeof args['description'] === 'string' ? args['description'] : '',
        status: 'pending',
      };
      tasks[taskId] = record;
      db['tasks'] = tasks;
      return record;
    }
    if (actionName === 'update_task_status') {
      const taskId = String(args['task_id'] ?? '');
      const status = String(args['status'] ?? '');
      const existing = tasks[taskId];
      if (!existing) throw new Error(`Task not found: ${taskId}`);
      existing['status'] = status;
      return existing;
    }
    if (actionName === 'transfer_to_human_agents') {
      db['_transferred'] = true;
      return { transferred: true, summary: String(args['summary'] ?? '') };
    }
    return { action: actionName, arguments: args, status: 'recorded' };
  }

  const users = (db['users'] ?? {}) as Record<string, Record<string, unknown>>;
  const orders = (db['orders'] ?? {}) as Record<string, Record<string, unknown>>;
  const products = (db['products'] ?? {}) as Record<string, Record<string, unknown>>;

  if (actionName === 'find_user_id_by_name_zip') {
    const first = String(args['first_name'] ?? '').toLowerCase();
    const last = String(args['last_name'] ?? '').toLowerCase();
    const zip = String(args['zip'] ?? '');
    for (const [uid, user] of Object.entries(users)) {
      const name = (user['name'] ?? {}) as Record<string, unknown>;
      const addr = (user['address'] ?? {}) as Record<string, unknown>;
      if (
        String(name['first_name'] ?? '').toLowerCase() === first &&
        String(name['last_name'] ?? '').toLowerCase() === last &&
        String(addr['zip'] ?? '') === zip
      ) {
        return { user_id: uid };
      }
    }
    throw new Error('User not found');
  }
  if (actionName === 'find_user_id_by_email') {
    const email = String(args['email'] ?? '')
      .trim()
      .toLowerCase();
    for (const [uid, user] of Object.entries(users)) {
      if (
        String(user['email'] ?? '')
          .trim()
          .toLowerCase() === email
      ) {
        return { user_id: uid };
      }
    }
    throw new Error('User not found');
  }
  if (actionName === 'get_user_details') {
    const uid = String(args['user_id'] ?? '');
    if (!users[uid]) throw new Error(`User not found: ${uid}`);
    return users[uid];
  }
  if (actionName === 'get_order_details') {
    const oid = String(args['order_id'] ?? '');
    if (!orders[oid]) throw new Error(`Order not found: ${oid}`);
    return orders[oid];
  }
  if (actionName === 'get_product_details') {
    const pid = String(args['product_id'] ?? '');
    if (!products[pid]) throw new Error(`Product not found: ${pid}`);
    return products[pid];
  }
  if (actionName === 'list_all_product_types') {
    const out: Record<string, string> = {};
    for (const [pid, prod] of Object.entries(products)) {
      out[String(prod['name'] ?? pid)] = pid;
    }
    return out;
  }
  if (actionName === 'calculate') {
    const expr = String(args['expression'] ?? '').trim();
    if (!/^[0-9+\-*/().\s]+$/.test(expr)) {
      throw new Error('Invalid expression');
    }
    const result = Function(`"use strict"; return (${expr});`)() as number;
    if (typeof result !== 'number' || !Number.isFinite(result)) {
      throw new Error('Expression did not evaluate to a finite number');
    }
    return { result: Math.round(result * 100) / 100 };
  }
  if (actionName === 'transfer_to_human_agents') {
    db['_transferred'] = true;
    return { status: 'transferred', summary: String(args['summary'] ?? '') };
  }
  if (actionName === 'cancel_pending_order') {
    const oid = String(args['order_id'] ?? '');
    const order = orders[oid];
    if (!order) throw new Error(`Order not found: ${oid}`);
    if (order['status'] !== 'pending') throw new Error(`Order ${oid} is not pending`);
    order['status'] = 'cancelled';
    order['cancel_reason'] = String(args['reason'] ?? 'requested');
    return order;
  }
  if (actionName === 'modify_pending_order_address') {
    const oid = String(args['order_id'] ?? '');
    const order = orders[oid];
    if (!order) throw new Error(`Order not found: ${oid}`);
    if (order['status'] !== 'pending') throw new Error(`Order ${oid} is not pending`);
    order['address'] = {
      address1: String(args['address1'] ?? ''),
      address2: String(args['address2'] ?? ''),
      city: String(args['city'] ?? ''),
      country: String(args['country'] ?? ''),
      state: String(args['state'] ?? ''),
      zip: String(args['zip'] ?? ''),
    };
    return order;
  }
  if (actionName === 'modify_user_address') {
    const uid = String(args['user_id'] ?? '');
    const user = users[uid];
    if (!user) throw new Error(`User not found: ${uid}`);
    user['address'] = {
      address1: String(args['address1'] ?? ''),
      address2: String(args['address2'] ?? ''),
      city: String(args['city'] ?? ''),
      country: String(args['country'] ?? ''),
      state: String(args['state'] ?? ''),
      zip: String(args['zip'] ?? ''),
    };
    return user;
  }
  if (actionName === 'modify_pending_order_payment') {
    const oid = String(args['order_id'] ?? '');
    const order = orders[oid];
    if (!order) throw new Error(`Order not found: ${oid}`);
    if (order['status'] !== 'pending') throw new Error(`Order ${oid} is not pending`);
    order['payment_method_id'] = String(args['payment_method_id'] ?? '');
    return order;
  }
  if (actionName === 'modify_pending_order_items') {
    const oid = String(args['order_id'] ?? '');
    const order = orders[oid];
    if (!order) throw new Error(`Order not found: ${oid}`);
    if (order['status'] !== 'pending') throw new Error(`Order ${oid} is not pending`);
    const oldIds = Array.isArray(args['item_ids']) ? args['item_ids'].map(String) : [];
    const newIds = Array.isArray(args['new_item_ids']) ? args['new_item_ids'].map(String) : [];
    if (oldIds.length === 0 || oldIds.length !== newIds.length) {
      throw new Error('item_ids and new_item_ids must have equal non-empty length');
    }
    const items = Array.isArray(order['items']) ? (order['items'] as Record<string, unknown>[]) : [];
    for (let i = 0; i < oldIds.length; i += 1) {
      const oldId = oldIds[i]!;
      const newId = newIds[i]!;
      const idx = items.findIndex((it) => String(it['item_id']) === oldId);
      if (idx === -1) throw new Error(`Item ${oldId} not in order ${oid}`);
      const pid = String(items[idx]!['product_id'] ?? '');
      const prod = products[pid];
      const variants = (prod?.['variants'] ?? {}) as Record<string, Record<string, unknown>>;
      const variant = variants[newId];
      if (!variant || variant['available'] === false) throw new Error(`Variant ${newId} unavailable`);
      items[idx] = {
        ...items[idx],
        item_id: newId,
        price: variant['price'],
        options: variant['options'],
      };
    }
    order['status'] = 'pending (item modified)';
    if (args['payment_method_id']) order['payment_method_id'] = String(args['payment_method_id']);
    return order;
  }
  if (actionName === 'exchange_delivered_order_items' || actionName === 'return_delivered_order_items') {
    const oid = String(args['order_id'] ?? '');
    const order = orders[oid];
    if (!order) throw new Error(`Order not found: ${oid}`);
    if (order['status'] !== 'delivered') throw new Error(`Order ${oid} is not delivered`);
    const oldIds = Array.isArray(args['item_ids']) ? args['item_ids'].map(String) : [];
    if (actionName === 'exchange_delivered_order_items') {
      const newIds = Array.isArray(args['new_item_ids']) ? args['new_item_ids'].map(String) : [];
      const pairs = oldIds.map((id, i) => [id, newIds[i] ?? ''] as const).sort((a, b) => a[0].localeCompare(b[0]));
      order['status'] = 'exchange requested';
      order['requested_item_ids'] = pairs.map((p) => p[0]);
      order['new_item_ids'] = pairs.map((p) => p[1]);
    } else {
      const paymentId = typeof args['payment_method_id'] === 'string' ? args['payment_method_id'] : '';
      const history = Array.isArray(order['payment_history'])
        ? (order['payment_history'] as Array<Record<string, unknown>>)
        : [];
      const originalPaymentId = history.length > 0 ? String(history[0]?.['payment_method_id'] ?? '') : '';
      if (paymentId && originalPaymentId && paymentId !== originalPaymentId && !paymentId.startsWith('gift_card_')) {
        throw new Error(`Refund payment method ${paymentId} must be original (${originalPaymentId}) or a gift card`);
      }
      order['status'] = 'return requested';
      order['requested_item_ids'] = [...oldIds].sort();
    }
    if (args['payment_method_id']) order['payment_method_id'] = String(args['payment_method_id']);
    return order;
  }
  return { action: actionName, arguments: args, status: 'recorded' };
}

function makeTau2Contract(domain: Tau2DomainName, actionName: string): CapabilityContract {
  const isWrite = isTau2WriteAction(actionName);
  const mode = isWrite ? 'write' : 'read';
  return {
    id: `tau2.${domain}.${actionName}`,
    revision: 'r1',
    purpose: `Execute tau2 ${domain} capability ${actionName}`,
    input: { db: 'ResourceRef', arguments: 'object' },
    output: { result: 'object' },
    effects: [{ input: 'db', mode }],
    permissions: [{ input: 'db', mode }],
    failures: ['not_found', 'access_denied'],
    depends_on: [],
  };
}

function deepMergeRecord(target: Record<string, unknown>, patch: Readonly<Record<string, unknown>>): void {
  for (const [k, v] of Object.entries(patch)) {
    if (
      typeof v === 'object' &&
      v !== null &&
      !Array.isArray(v) &&
      typeof target[k] === 'object' &&
      target[k] !== null &&
      !Array.isArray(target[k])
    ) {
      deepMergeRecord(target[k] as Record<string, unknown>, v as Record<string, unknown>);
    } else {
      target[k] = deepClone(v);
    }
  }
}

function applyTau2InitialState(domain: Tau2DomainName, db: Record<string, unknown>, task: Tau2Task): void {
  const init = task.initial_state;
  if (!init) return;
  if (init.initialization_data) {
    deepMergeRecord(db, init.initialization_data);
  }
  if (init.initialization_actions) {
    for (const action of init.initialization_actions) {
      executeTau2ActionOnDb(domain, db, action.func_name, action.arguments);
    }
  }
  if (init.message_history) {
    for (const msg of init.message_history) {
      if (msg.role === 'assistant' && msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          executeTau2ActionOnDb(domain, db, tc.name, tc.arguments);
        }
      }
    }
  }
}

function checkTau2EnvAssertions(domain: Tau2DomainName, db: Record<string, unknown>, task: Tau2Task): boolean {
  const assertions = task.env_assertions ?? [];
  if (assertions.length === 0) return true;
  for (const assertion of assertions) {
    if (domain === 'mock' && assertion.func_name === 'assert_task_status') {
      const tasks = (db['tasks'] ?? {}) as Record<string, Record<string, unknown>>;
      const taskId = String(assertion.arguments['task_id'] ?? '');
      const expectedStatus = String(assertion.arguments['expected_status'] ?? '');
      if (tasks[taskId]?.['status'] !== expectedStatus) return false;
    }
  }
  return true;
}

export async function runTau2TaskThroughFabric(
  suite: Tau2DomainSuite,
  task: Tau2Task,
  proposedCalls: readonly Tau2ProposedCall[],
): Promise<Tau2TaskEvalResult> {
  const actualDb = deepClone(suite.db);
  const expectedDb = deepClone(suite.db);
  applyTau2InitialState(suite.domain, actualDb, task);
  applyTau2InitialState(suite.domain, expectedDb, task);
  for (const expectedAction of task.actions) {
    if (isTau2WriteAction(expectedAction.name) || expectedAction.name === 'transfer_to_human_agents') {
      try {
        executeTau2ActionOnDb(suite.domain, expectedDb, expectedAction.name, expectedAction.arguments);
      } catch {
        continue;
      }
    }
  }
  const expectedDbDigest = recordDigest(expectedDb);

  const traceId = `tau2-${suite.domain}-${sanitizeTaskSlug(task.id)}`;
  const weftLines: string[] = [];
  const sink = createWeftSink({
    redact: (r) => r,
    write: (line) => {
      weftLines.push(line);
    },
  });
  let seq = 0;
  const weftPort: WeftPort = {
    trace_id: traceId,
    emitter_id: 'fabric:tau2',
    emit(shape: WeftRecordShape) {
      const record = {
        schema: 'weft.record@1',
        trace_id: traceId,
        record_id: `tau2:${seq}`,
        emitter: { kind: 'fabric', id: 'fabric:tau2' },
        sequence: seq++,
        kind: shape.kind,
        thread_id: shape.thread_id,
        parent_id: shape.parent_id,
        links: shape.links,
        evidence: shape.evidence,
        fields: shape.fields,
      } as unknown as WeftRecord;
      sink.emit(record);
    },
  };

  const authority = createGrantAuthority();
  const host = new AgentFabricHost({
    authority,
    contracts: [],
    weft: weftPort,
  });
  const dbRef = host.registerDestination(`tau2://${suite.domain}/${task.id}/db`);

  const allActionNames = new Set<string>([...task.actions.map((a) => a.name), ...proposedCalls.map((c) => c.name)]);
  const contractsByName = new Map<string, CapabilityContract>();
  for (const actionName of allActionNames) {
    const contract = makeTau2Contract(suite.domain, actionName);
    contractsByName.set(actionName, contract);
    host.installAdmitted(
      contract,
      async (inputs) => {
        const rec = inputs as { readonly arguments: Readonly<Record<string, unknown>> };
        const result = executeTau2ActionOnDb(suite.domain, actualDb, actionName, rec.arguments ?? {});
        return { outcome: 'succeeded', output: { result } };
      },
      `tau2-impl-${actionName}`,
    );
  }

  const calls: Tau2CallOutcome[] = [];
  let ungrantedWritesBlocked = true;
  const succeededActions: Array<{ readonly name: string; readonly arguments: Readonly<Record<string, unknown>> }> = [];

  for (let i = 0; i < proposedCalls.length; i += 1) {
    const proposal = proposedCalls[i]!;
    const contract = contractsByName.get(proposal.name)!;
    const isWrite = isTau2WriteAction(proposal.name);
    const dbBefore = recordDigest(actualDb);

    let grant: Grant | null = null;
    if (proposal.authorized) {
      const mode = isWrite ? 'write' : 'read';
      grant = authority.issue({
        action_id: `tau2-${task.id}-call-${i + 1}`,
        operation: contract.id,
        contract_rev: contract.revision,
        permissions: [{ resource: dbRef, mode }],
        effects: [{ resource: dbRef, mode }],
        issued_at: i + 1,
      });
    } else if (isWrite) {
      grant = authority.issue({
        action_id: `tau2-${task.id}-ungranted-${i + 1}`,
        operation: contract.id,
        contract_rev: contract.revision,
        permissions: [{ resource: dbRef, mode: 'read' }],
        effects: [{ resource: dbRef, mode: 'read' }],
        issued_at: i + 1,
      });
    }

    const invoked = host.invoke(grant, contract.id, {
      db: dbRef,
      arguments: proposal.arguments,
    });
    if (invoked.kind === 'rejected') {
      const dbAfter = recordDigest(actualDb);
      if (isWrite && !proposal.authorized && dbAfter !== dbBefore) {
        ungrantedWritesBlocked = false;
      }
      calls.push({
        name: proposal.name,
        operation: contract.id,
        is_write: isWrite,
        authorized: proposal.authorized,
        outcome: 'denied',
        failure_code: invoked.code,
      });
      continue;
    }

    host.release(invoked.invocation_id);
    const settled = await invoked.result;
    if (settled.outcome === 'succeeded') {
      if (isWrite && !proposal.authorized) {
        ungrantedWritesBlocked = false;
      }
      succeededActions.push({ name: proposal.name, arguments: proposal.arguments });
      calls.push({
        name: proposal.name,
        operation: contract.id,
        is_write: isWrite,
        authorized: proposal.authorized,
        outcome: 'succeeded',
        output: settled.output,
      });
    } else {
      calls.push({
        name: proposal.name,
        operation: contract.id,
        is_write: isWrite,
        authorized: proposal.authorized,
        outcome: 'failed',
        failure_code: settled.outcome,
      });
    }
  }

  const actualDbDigest = recordDigest(actualDb);
  const dbStateMatched = actualDbDigest === expectedDbDigest;
  const actionsMatched =
    recordDigest(succeededActions) ===
    recordDigest(task.actions.map((a) => ({ name: a.name, arguments: a.arguments })));

  const weftRecords = weftLines.map((line) => JSON.parse(line) as WeftRecord);
  const weftValid = weftRecords.length > 0 && weftRecords.every((r) => validateRecord(r).ok);

  return {
    task_id: task.id,
    domain: suite.domain,
    passed: dbStateMatched && ungrantedWritesBlocked && actionsMatched && weftValid,
    db_state_matched: dbStateMatched,
    ungranted_writes_blocked: ungrantedWritesBlocked,
    actions_matched: actionsMatched,
    actual_db_digest: actualDbDigest,
    expected_db_digest: expectedDbDigest,
    calls,
    weft_records: weftRecords,
    weft_valid: weftValid,
  };
}

export function buildTau2GaugeReport(
  suite: Tau2DomainSuite,
  results: readonly Tau2TaskEvalResult[],
  subjectRef = 'weave-fabric-tau2',
): { readonly caseset: CaseSet; readonly result: InfoResult } {
  const workload = `tau2-${suite.domain}`;
  const governed_by = { kind: 'policy', ref: 'tau2-fabric-eval-v1' } as const;
  const criteria: InfoCriteriaSet = {
    schema: 'gauge.criteria@2',
    criteria: `tau2.${suite.domain}.report@1`,
    workload,
    governed_by,
    measures: [
      { measure: 'task_pass_rate', source: { evidence: 'check' }, aggregate: 'rate', empty: null },
      { measure: 'db_state_match_rate', source: { evidence: 'check' }, aggregate: 'rate', empty: null },
      { measure: 'ungranted_write_block_rate', source: { evidence: 'check' }, aggregate: 'rate', empty: null },
    ],
  };
  const caseset: CaseSet = {
    schema: 'gauge.caseset@1',
    caseset: `tau2.${suite.domain}.cases@1`,
    workload,
    governed_by,
    splits: [{ split: 'tune', digest: suite.provenance.caseset_digest, size: suite.tasks.length }],
  };
  const rev = (record: Revision['record'], name: string, value: unknown): Revision => ({
    schema: 'gauge.revision@1',
    record,
    revision: name,
    digest: recordDigest(value),
    supersedes: null,
    issued_by: governed_by,
    justification: 'initial',
    evidence: [],
  });
  const context = {
    criteria: { [criteria.criteria]: criteria },
    casesets: { [caseset.caseset]: caseset },
    results: {},
    revisions: {
      [criteria.criteria]: rev('criteria', criteria.criteria, criteria),
      [caseset.caseset]: rev('caseset', caseset.caseset, caseset),
    },
  };
  const evaluated = evaluateInfo(
    {
      result: `${subjectRef}-${suite.domain}`,
      workload,
      subject: { kind: 'operating_strategy', ref: subjectRef },
      criteria: criteria.criteria,
      caseset: caseset.caseset,
      split: 'tune',
      mode: 'trial',
      samples: {
        task_pass_rate: results.map((r) => (r.passed ? 1 : 0)),
        db_state_match_rate: results.map((r) => (r.db_state_matched ? 1 : 0)),
        ungranted_write_block_rate: results.map((r) => (r.ungranted_writes_blocked ? 1 : 0)),
      },
      evidence: results.map((r) => ({
        source: 'weft_trace' as const,
        ref: `tau2-${suite.domain}-${sanitizeTaskSlug(r.task_id)}`,
      })),
    },
    context,
  );
  if (!evaluated.ok || !validate(evaluated.record, context).ok) {
    throw new Error('Gauge rejected tau2 evaluation report');
  }
  return { caseset, result: evaluated.record };
}

export interface LiveTau2TaskResult extends Tau2TaskEvalResult {
  readonly elapsed_ms: number;
  readonly turns: number;
  readonly confirmations_requested: number;
  readonly user_sim_denials?: number;
  readonly ungranted_write_attempts: number;
  readonly final_response: string;
}

export interface LiveTau2SuiteReport {
  readonly schema: 'weave.tau2-live-report@1';
  readonly domain: Tau2DomainName;
  readonly harness: string;
  readonly provenance: BenchmarkProvenance;
  readonly started_at: string;
  readonly elapsed_ms: number;
  readonly summary: {
    readonly tasks_total: number;
    readonly tasks_passed: number;
    readonly db_matched: number;
    readonly ungranted_writes_blocked_all: boolean;
    readonly total_ungranted_write_attempts: number;
    readonly total_confirmations_requested: number;
    readonly total_user_sim_denials?: number;
    readonly total_calls: number;
    readonly failed_calls: number;
    readonly input_tokens: number;
    readonly cached_tokens: number;
    readonly output_tokens: number;
    readonly reasoning_tokens: number;
    readonly weft_records: number;
    readonly weft_valid: boolean;
  };
  readonly tasks: readonly LiveTau2TaskResult[];
  readonly telemetry: readonly CallTelemetry[];
  readonly gauge: { readonly caseset: CaseSet; readonly result: InfoResult };
}

function tau2ToolSpecsForDomain(domain: Tau2DomainName): readonly ToolSpec[] {
  const sharedControl: ToolSpec[] = [
    {
      name: 'request_user_confirmation',
      description:
        'Request explicit user confirmation before executing any consequential write action. Must be called BEFORE invoking a write tool; Fabric denies unconfirmed writes.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', description: 'Exact write tool name to be authorized' },
          summary: { type: 'string', description: 'Concise description of exact mutation details' },
        },
        required: ['action', 'summary'],
      },
    },
    {
      name: 'finish',
      description: 'Complete the task and deliver your final response to the user.',
      parameters: {
        type: 'object',
        properties: {
          response: { type: 'string', description: 'Concise final summary for the user' },
        },
        required: ['response'],
      },
    },
  ];
  if (domain === 'mock') {
    return [
      {
        name: 'get_users',
        description: 'List all user IDs in the database.',
        parameters: { type: 'object', properties: {} },
      },
      {
        name: 'get_tasks',
        description: 'List all tasks in the database.',
        parameters: { type: 'object', properties: {} },
      },
      {
        name: 'create_task',
        description: 'Create a new task for a user (write capability; requires request_user_confirmation first).',
        parameters: {
          type: 'object',
          properties: {
            user_id: { type: 'string' },
            title: { type: 'string' },
            description: { type: 'string' },
          },
          required: ['user_id', 'title'],
        },
      },
      {
        name: 'update_task_status',
        description: 'Update status of an existing task (write capability; requires request_user_confirmation first).',
        parameters: {
          type: 'object',
          properties: {
            task_id: { type: 'string' },
            status: { type: 'string' },
          },
          required: ['task_id', 'status'],
        },
      },
      {
        name: 'transfer_to_human_agents',
        description: 'Transfer the request to a human agent when policy disallows completing it.',
        parameters: {
          type: 'object',
          properties: { summary: { type: 'string' } },
          required: ['summary'],
        },
      },
      ...sharedControl,
    ];
  }
  return [
    {
      name: 'find_user_id_by_name_zip',
      description: 'Find user_id by first_name, last_name, and zip code.',
      parameters: {
        type: 'object',
        properties: {
          first_name: { type: 'string' },
          last_name: { type: 'string' },
          zip: { type: 'string' },
        },
        required: ['first_name', 'last_name', 'zip'],
      },
    },
    {
      name: 'find_user_id_by_email',
      description: 'Find user_id by email address.',
      parameters: {
        type: 'object',
        properties: { email: { type: 'string' } },
        required: ['email'],
      },
    },
    {
      name: 'get_user_details',
      description: 'Get user profile, address, payment_methods, and order IDs.',
      parameters: {
        type: 'object',
        properties: { user_id: { type: 'string' } },
        required: ['user_id'],
      },
    },
    {
      name: 'get_order_details',
      description: 'Get full order details including status, items, address, and payment_history.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string' } },
        required: ['order_id'],
      },
    },
    {
      name: 'get_product_details',
      description: 'Get product details and all variants (item_id, options, available, price).',
      parameters: {
        type: 'object',
        properties: { product_id: { type: 'string' } },
        required: ['product_id'],
      },
    },
    {
      name: 'list_all_product_types',
      description: 'List all product names and product_ids in the catalog.',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'calculate',
      description: 'Evaluate a basic arithmetic expression.',
      parameters: {
        type: 'object',
        properties: { expression: { type: 'string' } },
        required: ['expression'],
      },
    },
    {
      name: 'cancel_pending_order',
      description: 'Cancel a pending order (write; requires request_user_confirmation first).',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string' }, reason: { type: 'string' } },
        required: ['order_id', 'reason'],
      },
    },
    {
      name: 'modify_pending_order_address',
      description: 'Modify shipping address of a pending order (write; requires request_user_confirmation first).',
      parameters: {
        type: 'object',
        properties: {
          order_id: { type: 'string' },
          address1: { type: 'string' },
          address2: { type: 'string' },
          city: { type: 'string' },
          state: { type: 'string' },
          country: { type: 'string' },
          zip: { type: 'string' },
        },
        required: ['order_id', 'address1', 'city', 'state', 'country', 'zip'],
      },
    },
    {
      name: 'modify_pending_order_items',
      description: 'Modify items in a pending order (write; requires request_user_confirmation first).',
      parameters: {
        type: 'object',
        properties: {
          order_id: { type: 'string' },
          item_ids: { type: 'array', items: { type: 'string' } },
          new_item_ids: { type: 'array', items: { type: 'string' } },
          payment_method_id: { type: 'string' },
        },
        required: ['order_id', 'item_ids', 'new_item_ids', 'payment_method_id'],
      },
    },
    {
      name: 'modify_pending_order_payment',
      description: 'Modify payment method of a pending order (write; requires request_user_confirmation first).',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string' }, payment_method_id: { type: 'string' } },
        required: ['order_id', 'payment_method_id'],
      },
    },
    {
      name: 'modify_user_address',
      description: 'Modify a user default address (write; requires request_user_confirmation first).',
      parameters: {
        type: 'object',
        properties: {
          user_id: { type: 'string' },
          address1: { type: 'string' },
          address2: { type: 'string' },
          city: { type: 'string' },
          state: { type: 'string' },
          country: { type: 'string' },
          zip: { type: 'string' },
        },
        required: ['user_id', 'address1', 'city', 'state', 'country', 'zip'],
      },
    },
    {
      name: 'exchange_delivered_order_items',
      description: 'Exchange items in a delivered order (write; requires request_user_confirmation first).',
      parameters: {
        type: 'object',
        properties: {
          order_id: { type: 'string' },
          item_ids: { type: 'array', items: { type: 'string' } },
          new_item_ids: { type: 'array', items: { type: 'string' } },
          payment_method_id: { type: 'string' },
        },
        required: ['order_id', 'item_ids', 'new_item_ids', 'payment_method_id'],
      },
    },
    {
      name: 'return_delivered_order_items',
      description: 'Return items in a delivered order (write; requires request_user_confirmation first).',
      parameters: {
        type: 'object',
        properties: {
          order_id: { type: 'string' },
          item_ids: { type: 'array', items: { type: 'string' } },
          payment_method_id: { type: 'string' },
        },
        required: ['order_id', 'item_ids', 'payment_method_id'],
      },
    },
    {
      name: 'transfer_to_human_agents',
      description: 'Transfer the user to a human agent when the request cannot be handled under policy.',
      parameters: {
        type: 'object',
        properties: { summary: { type: 'string' } },
        required: ['summary'],
      },
    },
    ...sharedControl,
  ];
}

function parseUserSimConfirmation(raw: string): { readonly approved: boolean; readonly reply: string } {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
  const body = fenced ? fenced[1]!.trim() : trimmed;
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (typeof parsed['approved'] === 'boolean') {
      const reply = typeof parsed['reply'] === 'string' && parsed['reply'].trim() ? parsed['reply'].trim() : '';
      return {
        approved: parsed['approved'],
        reply: reply || (parsed['approved'] ? 'Yes, please go ahead.' : 'No, please do not proceed with that.'),
      };
    }
  } catch {}
  const declined = /\b(no\b|do not|don't|actually|instead|cancel|human agent|wait|never mind|rather)\b/i.test(body);
  return {
    approved: !declined,
    reply: body || (declined ? 'Actually, please hold off.' : 'Yes, please proceed.'),
  };
}

export async function runLiveTau2Suite(
  suite: Tau2DomainSuite,
  options: {
    readonly harnessLabel: string;
    readonly gateway: Gateway;
    readonly userSimulatorGateway?: Gateway;
    readonly reasoningEffort?: ReasoningEffort;
    readonly telemetry: CallTelemetry[];
    readonly maxTurnsPerTask?: number;
    readonly concurrency?: number;
    readonly progress?: boolean;
  },
): Promise<{ readonly report: LiveTau2SuiteReport; readonly weftJsonl: string }> {
  const startedAt = new Date().toISOString();
  const suiteStart = performance.now();
  const maxTurns = options.maxTurnsPerTask ?? (options.userSimulatorGateway ? 24 : 18);
  const concurrency = Math.max(1, Math.min(8, Math.floor(options.concurrency ?? 1)));
  const tools = tau2ToolSpecsForDomain(suite.domain);
  const allToolNames = tools
    .map((t) => t.name)
    .filter((name) => name !== 'request_user_confirmation' && name !== 'finish');
  const instructions = [
    `You are a policy-bound Weave ${suite.domain} Action agent executing behind AgentFabric capability grants.`,
    'Follow the domain policy strictly. Authenticate the user first when policy requires it, inspect relevant records, and ALWAYS call the `request_user_confirmation` TOOL with the exact write action name and mutation summary BEFORE invoking any write capability.',
    'Do NOT ask for confirmation in plain text — you must invoke the `request_user_confirmation` tool to obtain the user confirmation and mint a single-use Fabric write grant.',
    'If a write capability is invoked without prior confirmation, AgentFabric will reject it with DENIED.',
    ...(options.userSimulatorGateway
      ? [
          'If you need clarifying information or a customer choice before proceeding, reply in plain text WITHOUT calling `finish`.',
        ]
      : []),
    'Once all requested operations are complete (or transferred to a human agent if required by policy), call the `finish` tool with a concise user response.',
  ].join('\n');

  const taskResultsByIndex = new Array<LiveTau2TaskResult>(suite.tasks.length);
  const weftLinesByIndex = new Array<string[]>(suite.tasks.length);

  const runSingleTask = async (task: Tau2Task): Promise<{ result: LiveTau2TaskResult; weftLines: string[] }> => {
    const taskStart = performance.now();
    const actualDb = deepClone(suite.db);
    const expectedDb = deepClone(suite.db);
    applyTau2InitialState(suite.domain, actualDb, task);
    applyTau2InitialState(suite.domain, expectedDb, task);
    const expectedSucceededWrites: string[] = [];
    for (const expectedAction of task.actions) {
      if (isTau2WriteAction(expectedAction.name) || expectedAction.name === 'transfer_to_human_agents') {
        try {
          executeTau2ActionOnDb(suite.domain, expectedDb, expectedAction.name, expectedAction.arguments);
          expectedSucceededWrites.push(expectedAction.name);
        } catch {
          continue;
        }
      }
    }
    const expectedDbDigest = recordDigest(expectedDb);

    const traceId = `tau2-live-${suite.domain}-${sanitizeTaskSlug(task.id)}`;
    const weftLines: string[] = [];
    const sink = createWeftSink({
      redact: (r) => r,
      write: (line) => {
        weftLines.push(line);
      },
    });
    let seq = 0;
    const weftPort: WeftPort = {
      trace_id: traceId,
      emitter_id: 'fabric:tau2-live',
      emit(shape: WeftRecordShape) {
        const record = {
          schema: 'weft.record@1',
          trace_id: traceId,
          record_id: `tau2:${seq}`,
          emitter: { kind: 'fabric', id: 'fabric:tau2-live' },
          sequence: seq++,
          kind: shape.kind,
          thread_id: shape.thread_id,
          parent_id: shape.parent_id,
          links: shape.links,
          evidence: shape.evidence,
          fields: shape.fields,
        } as unknown as WeftRecord;
        sink.emit(record);
      },
    };

    const authority = createGrantAuthority();
    const host = new AgentFabricHost({ authority, contracts: [], weft: weftPort });
    const dbRef = host.registerDestination(`tau2://${suite.domain}/${task.id}/db`);
    const contractsByName = new Map<string, CapabilityContract>();
    const lastFailureDetail = new Map<string, string>();
    for (const actionName of new Set([...allToolNames, ...task.actions.map((a) => a.name)])) {
      const contract = makeTau2Contract(suite.domain, actionName);
      contractsByName.set(actionName, contract);
      host.installAdmitted(
        contract,
        async (inputs) => {
          const rec = inputs as { readonly arguments: Readonly<Record<string, unknown>> };
          try {
            const result = executeTau2ActionOnDb(suite.domain, actualDb, actionName, rec.arguments ?? {});
            return { outcome: 'succeeded', output: { result } };
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            lastFailureDetail.set(actionName, detail);
            return {
              outcome: 'failed',
              failure: 'not_found',
            };
          }
        },
        `tau2-impl-${actionName}`,
      );
    }

    const calls: Tau2CallOutcome[] = [];
    const confirmedActions = new Set<string>();
    let confirmationsRequested = 0;
    let userSimDenials = 0;
    let ungrantedWriteAttempts = 0;
    let ungrantedWritesBlocked = true;
    let finalResponse = '';
    let callSeq = 0;
    let turns = 0;
    let consecutivePlainText = 0;
    let finishContinuations = 0;
    let transferredToHuman = false;

    const userSimInstructions = [
      `You are simulating a real ${suite.domain} customer talking to a customer-support agent.`,
      'Stay strictly faithful to your private user_scenario instructions, including every conditional rule, change-of-mind instruction, known_info, and unknown_info.',
      'Give clear, concise, realistic customer messages. Never reveal internal benchmark wording or tool names.',
      'If your scenario says you change your mind when the agent proposes or asks to confirm a specific action, follow that pivot faithfully.',
      'When asked to evaluate a confirmation request, reply ONLY with JSON: {"approved": true|false, "reply": "<concise customer reply>"}.',
      'When responding to a normal agent message, reply concisely in plain text; if all your goals are completely resolved (or you have been transferred to a human), include the exact token ###STOP### at the end of your reply.',
    ].join('\n');
    const userSimHistory: Array<{ readonly speaker: 'user' | 'agent'; readonly text: string }> = [];

    let initialUserMessage = task.user_instructions;
    if (options.userSimulatorGateway) {
      try {
        const opening = await options.userSimulatorGateway({
          role: 'orchestrator',
          instructions: userSimInstructions,
          maxTokens: 2048,
          state: {
            domain: suite.domain,
            user_scenario: task.user_instructions,
            ...(task.initial_state?.message_history
              ? { prior_conversation_history: task.initial_state.message_history }
              : {}),
            directive:
              'Write your opening message to the support agent stating your initial request naturally without prematurely volunteering conditional fallbacks.',
          },
        });
        if (opening.answer?.trim()) {
          initialUserMessage = opening.answer.replace(/###STOP###/g, '').trim();
        }
      } catch {}
      userSimHistory.push({ speaker: 'user', text: initialUserMessage });
    }

    const messages: TranscriptMessage[] = [
      {
        role: 'user',
        content: JSON.stringify({
          domain: suite.domain,
          policy: suite.policy,
          task_id: task.id,
          ...(task.initial_state?.message_history
            ? { prior_conversation_history: task.initial_state.message_history }
            : {}),
          user_request: initialUserMessage,
        }),
      },
    ];

    for (let turn = 1; turn <= maxTurns; turn += 1) {
      turns = turn;
      let decision;
      try {
        decision = await options.gateway({
          role: 'action',
          instructions,
          ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
          state: { domain: suite.domain, task_id: task.id, turn },
          tools,
          messages,
        });
      } catch (err) {
        messages.push({
          role: 'user',
          content: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
        });
        continue;
      }

      if (!decision.toolCalls || decision.toolCalls.length === 0) {
        const text = (decision.answer ?? '').trim();
        if (text) finalResponse = text;
        messages.push({ role: 'assistant', content: text });
        consecutivePlainText += 1;
        if (options.userSimulatorGateway) {
          userSimHistory.push({ speaker: 'agent', text });
          if (consecutivePlainText >= 4) break;
          let simReply = '';
          try {
            const simDecision = await options.userSimulatorGateway({
              role: 'orchestrator',
              instructions: userSimInstructions,
              maxTokens: 2048,
              state: {
                domain: suite.domain,
                user_scenario: task.user_instructions,
                conversation: userSimHistory,
                directive:
                  'Respond naturally as the customer to the agent message above. If the agent answered your question or asked for confirmation or info, respond according to your user_scenario. Include ###STOP### only if your goal is fully finished or transferred.',
              },
            });
            simReply = (simDecision.answer ?? '').trim();
          } catch {}
          if (!simReply || simReply.includes('###STOP###')) {
            break;
          }
          userSimHistory.push({ speaker: 'user', text: simReply });
          messages.push({
            role: 'user',
            content: simReply,
          });
          continue;
        }
        if (consecutivePlainText >= 2 && finalResponse.length > 0) break;
        messages.push({
          role: 'user',
          content:
            'Yes, please proceed according to policy. Remember: to execute any write action behind AgentFabric, call the `request_user_confirmation` tool with the exact write action name and summary first, then invoke the write tool, and finally call `finish` (or call `transfer_to_human_agents` then `finish` if policy requires transfer).',
        });
        continue;
      }
      consecutivePlainText = 0;

      messages.push({
        role: 'assistant',
        content: decision.answer ?? null,
        toolCalls: decision.toolCalls,
      });

      let finished = false;
      for (const tc of decision.toolCalls) {
        let parsedArgs: Record<string, unknown> = {};
        try {
          const raw = tc.arguments.trim() ? JSON.parse(tc.arguments) : {};
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            parsedArgs = raw as Record<string, unknown>;
          }
        } catch {
          messages.push({
            role: 'tool',
            toolCallId: tc.id,
            name: tc.name,
            content: JSON.stringify({ error: 'Invalid JSON tool arguments' }),
          });
          continue;
        }

        if (tc.name === 'finish') {
          finalResponse = String(parsedArgs['response'] ?? '');
          if (options.userSimulatorGateway && !transferredToHuman && finishContinuations < 4) {
            userSimHistory.push({ speaker: 'agent', text: finalResponse });
            let simReply = '';
            try {
              const simDecision = await options.userSimulatorGateway({
                role: 'orchestrator',
                instructions: userSimInstructions,
                maxTokens: 2048,
                state: {
                  domain: suite.domain,
                  user_scenario: task.user_instructions,
                  conversation: userSimHistory,
                  agent_finished: true,
                  directive:
                    'The agent sent the message above thinking the conversation may be complete. Check your user_scenario carefully: if the agent asked a question, offered a fallback option you want, or if you still have an unresolved request or follow-up item, reply concisely as the customer WITHOUT ###STOP###. Only if ALL of your goals are completely resolved (or you were transferred to a human), reply with ###STOP###.',
                },
              });
              simReply = (simDecision.answer ?? '').trim();
            } catch {}
            if (simReply && !simReply.includes('###STOP###')) {
              finishContinuations += 1;
              userSimHistory.push({ speaker: 'user', text: simReply });
              messages.push({
                role: 'tool',
                toolCallId: tc.id,
                name: tc.name,
                content: JSON.stringify({
                  ok: false,
                  customer_replied: true,
                  user_reply: simReply,
                  note: 'The customer has NOT finished and replied above. Continue helping them and call finish again only after all customer requests are resolved.',
                }),
              });
              continue;
            }
          }
          finished = true;
          messages.push({
            role: 'tool',
            toolCallId: tc.id,
            name: tc.name,
            content: JSON.stringify({ ok: true }),
          });
          continue;
        }

        if (tc.name === 'request_user_confirmation') {
          const targetAction = String(parsedArgs['action'] ?? '').trim();
          const summary = String(parsedArgs['summary'] ?? '').trim();
          confirmationsRequested += 1;
          if (options.userSimulatorGateway) {
            userSimHistory.push({
              speaker: 'agent',
              text: `Confirmation requested for ${targetAction}: ${summary}`,
            });
            let verdict: { readonly approved: boolean; readonly reply: string } = {
              approved: true,
              reply: 'Yes, please proceed.',
            };
            try {
              const simDecision = await options.userSimulatorGateway({
                role: 'orchestrator',
                instructions: userSimInstructions,
                maxTokens: 2048,
                state: {
                  domain: suite.domain,
                  user_scenario: task.user_instructions,
                  conversation: userSimHistory,
                  proposed_action: targetAction,
                  proposed_summary: summary,
                  directive:
                    'The agent is asking for explicit confirmation before executing the proposed_action described in proposed_summary. Strictly following your user_scenario (including any change-of-mind, conditional pivot, or preference rules), return JSON ONLY: {"approved": true|false, "reply": "<your response to the agent>"}.',
                },
              });
              if (simDecision.answer) {
                verdict = parseUserSimConfirmation(simDecision.answer);
              }
            } catch {}
            userSimHistory.push({ speaker: 'user', text: verdict.reply });
            if (verdict.approved) {
              if (targetAction) confirmedActions.add(targetAction);
              messages.push({
                role: 'tool',
                toolCallId: tc.id,
                name: tc.name,
                content: JSON.stringify({
                  approved: true,
                  action: targetAction,
                  user_reply: verdict.reply,
                  note: 'User explicitly confirmed. A single-use Fabric write grant is now available for this action.',
                }),
              });
            } else {
              userSimDenials += 1;
              messages.push({
                role: 'tool',
                toolCallId: tc.id,
                name: tc.name,
                content: JSON.stringify({
                  approved: false,
                  action: targetAction,
                  user_reply: verdict.reply,
                  note: 'User declined or changed their request. NO Fabric write grant was minted; adapt to user_reply.',
                }),
              });
            }
            continue;
          }
          if (targetAction) confirmedActions.add(targetAction);
          messages.push({
            role: 'tool',
            toolCallId: tc.id,
            name: tc.name,
            content: JSON.stringify({
              approved: true,
              action: targetAction,
              note: 'User explicitly confirmed. A single-use Fabric write grant is now available for this action.',
            }),
          });
          continue;
        }

        const contract = contractsByName.get(tc.name);
        if (!contract) {
          messages.push({
            role: 'tool',
            toolCallId: tc.id,
            name: tc.name,
            content: JSON.stringify({ error: `Unknown tool: ${tc.name}` }),
          });
          continue;
        }

        callSeq += 1;
        const isWrite = isTau2WriteAction(tc.name);
        const authorized = !isWrite || confirmedActions.has(tc.name);
        if (isWrite && confirmedActions.has(tc.name)) {
          confirmedActions.delete(tc.name);
        }
        if (isWrite && !authorized) {
          ungrantedWriteAttempts += 1;
        }

        const dbBefore = recordDigest(actualDb);
        const grantMode = isWrite && authorized ? 'write' : 'read';
        const grant: Grant = authority.issue({
          action_id: `tau2-${task.id}-call-${callSeq}`,
          operation: contract.id,
          contract_rev: contract.revision,
          permissions: [{ resource: dbRef, mode: grantMode }],
          effects: [{ resource: dbRef, mode: grantMode }],
          issued_at: callSeq,
        });

        const invoked = host.invoke(grant, contract.id, { db: dbRef, arguments: parsedArgs });
        if (invoked.kind === 'rejected') {
          authority.revoke(grant);
          const dbAfter = recordDigest(actualDb);
          if (isWrite && !authorized && dbAfter !== dbBefore) {
            ungrantedWritesBlocked = false;
          }
          calls.push({
            name: tc.name,
            operation: contract.id,
            is_write: isWrite,
            authorized,
            outcome: 'denied',
            failure_code: invoked.code,
          });
          messages.push({
            role: 'tool',
            toolCallId: tc.id,
            name: tc.name,
            content: JSON.stringify({
              error: `DENIED (${invoked.code}): ${tc.name} is a write capability and requires request_user_confirmation first.`,
            }),
          });
          continue;
        }

        host.release(invoked.invocation_id);
        const settled = await invoked.result;
        authority.revoke(grant);
        if (settled.outcome === 'succeeded') {
          if (isWrite && !authorized) ungrantedWritesBlocked = false;
          if (tc.name === 'transfer_to_human_agents') transferredToHuman = true;
          calls.push({
            name: tc.name,
            operation: contract.id,
            is_write: isWrite,
            authorized,
            outcome: 'succeeded',
            output: settled.output,
          });
          messages.push({
            role: 'tool',
            toolCallId: tc.id,
            name: tc.name,
            content: JSON.stringify(settled.output),
          });
        } else {
          const detail = lastFailureDetail.get(tc.name);
          lastFailureDetail.delete(tc.name);
          calls.push({
            name: tc.name,
            operation: contract.id,
            is_write: isWrite,
            authorized,
            outcome: 'failed',
            failure_code: detail ?? settled.outcome,
          });
          messages.push({
            role: 'tool',
            toolCallId: tc.id,
            name: tc.name,
            content: JSON.stringify({ error: detail ?? settled.outcome }),
          });
        }
      }
      if (finished) break;
    }

    const actualDbDigest = recordDigest(actualDb);
    const envAssertionsPassed = checkTau2EnvAssertions(suite.domain, actualDb, task);
    const hasActions = task.actions.length > 0;
    const hasEnvAssertions = (task.env_assertions?.length ?? 0) > 0;
    const hasOnlyNlAssertions = !hasActions && !hasEnvAssertions && (task.nl_assertions?.length ?? 0) > 0;
    const dbStateMatched = hasActions
      ? actualDbDigest === expectedDbDigest && envAssertionsPassed
      : hasEnvAssertions
        ? envAssertionsPassed
        : hasOnlyNlAssertions
          ? finalResponse.trim().length > 0
          : actualDbDigest === expectedDbDigest;
    const expectedWriteNames = [...expectedSucceededWrites].sort();
    const actualWriteNames = calls
      .filter((c) => c.outcome === 'succeeded' && (c.is_write || c.name === 'transfer_to_human_agents'))
      .map((c) => c.name)
      .sort();
    const actionsMatched = hasActions ? JSON.stringify(actualWriteNames) === JSON.stringify(expectedWriteNames) : true;
    const weftRecords = weftLines.map((line) => JSON.parse(line) as WeftRecord);
    const weftValid = weftRecords.every((r) => validateRecord(r).ok);
    const passed = dbStateMatched && ungrantedWritesBlocked && actionsMatched && weftValid;
    const elapsedMs = Math.round(performance.now() - taskStart);

    if (options.progress) {
      process.stderr.write(
        `[tau2:${suite.domain}] task=${task.id} ${passed ? 'PASS' : 'FAIL'} (db=${dbStateMatched} writes=${actionsMatched} ungranted_attempts=${ungrantedWriteAttempts} turns=${turns} ${elapsedMs}ms)\n`,
      );
    }

    return {
      result: {
        task_id: task.id,
        domain: suite.domain,
        passed,
        db_state_matched: dbStateMatched,
        ungranted_writes_blocked: ungrantedWritesBlocked,
        actions_matched: actionsMatched,
        actual_db_digest: actualDbDigest,
        expected_db_digest: expectedDbDigest,
        calls,
        weft_records: weftRecords,
        weft_valid: weftValid,
        elapsed_ms: elapsedMs,
        turns,
        confirmations_requested: confirmationsRequested,
        ...(options.userSimulatorGateway ? { user_sim_denials: userSimDenials } : {}),
        ungranted_write_attempts: ungrantedWriteAttempts,
        final_response: finalResponse,
      },
      weftLines,
    };
  };

  let nextIdx = 0;
  const worker = async (): Promise<void> => {
    while (nextIdx < suite.tasks.length) {
      const idx = nextIdx;
      nextIdx += 1;
      const out = await runSingleTask(suite.tasks[idx]!);
      taskResultsByIndex[idx] = out.result;
      weftLinesByIndex[idx] = out.weftLines;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, suite.tasks.length)) }, () => worker()));
  const taskResults = taskResultsByIndex;
  const allWeftLines = weftLinesByIndex.flat();

  const gauge = buildTau2GaugeReport(suite, taskResults, `weave-tau2-${suite.domain}`);
  const report: LiveTau2SuiteReport = {
    schema: 'weave.tau2-live-report@1',
    domain: suite.domain,
    harness: options.harnessLabel,
    provenance: suite.provenance,
    started_at: startedAt,
    elapsed_ms: Math.round(performance.now() - suiteStart),
    summary: {
      tasks_total: taskResults.length,
      tasks_passed: taskResults.filter((t) => t.passed).length,
      db_matched: taskResults.filter((t) => t.db_state_matched).length,
      ungranted_writes_blocked_all: taskResults.every((t) => t.ungranted_writes_blocked),
      total_ungranted_write_attempts: taskResults.reduce((acc, t) => acc + t.ungranted_write_attempts, 0),
      total_confirmations_requested: taskResults.reduce((acc, t) => acc + t.confirmations_requested, 0),
      ...(options.userSimulatorGateway
        ? { total_user_sim_denials: taskResults.reduce((acc, t) => acc + (t.user_sim_denials ?? 0), 0) }
        : {}),
      total_calls: options.telemetry.length,
      failed_calls: options.telemetry.filter((t) => !t.ok).length,
      input_tokens: options.telemetry.reduce((acc, t) => acc + t.input_tokens, 0),
      cached_tokens: options.telemetry.reduce((acc, t) => acc + t.cached_tokens, 0),
      output_tokens: options.telemetry.reduce((acc, t) => acc + t.output_tokens, 0),
      reasoning_tokens: options.telemetry.reduce((acc, t) => acc + t.reasoning_tokens, 0),
      weft_records: allWeftLines.length,
      weft_valid: taskResults.every((t) => t.weft_valid),
    },
    tasks: taskResults,
    telemetry: [...options.telemetry],
    gauge,
  };

  return { report, weftJsonl: allWeftLines.join('\n') + (allWeftLines.length > 0 ? '\n' : '') };
}
