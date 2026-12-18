import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AgentFabricHost, type WeftPort, type WeftRecordShape } from '@weave/agentfabric';
import { createGrantAuthority, type CapabilityContract, type Grant } from '@weave/agentsop';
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

export type Tau2DomainName = 'mock' | 'retail';

export interface Tau2ExpectedAction {
  readonly action_id: string;
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly info?: string | null;
}

export interface Tau2Task {
  readonly id: string;
  readonly domain: Tau2DomainName;
  readonly description: string;
  readonly user_instructions: string;
  readonly actions: readonly Tau2ExpectedAction[];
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
  const taskDigest = recordDigest({
    id,
    domain,
    user_instructions: sanitized.text,
    actions,
    communicate_info: communicateInfo,
  });
  return {
    id,
    domain,
    description: sanitizeUntrustedBenchmarkText(purpose).text,
    user_instructions: sanitized.text,
    actions,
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
  if (actionName === 'exchange_delivered_order_items' || actionName === 'return_delivered_order_items') {
    const oid = String(args['order_id'] ?? '');
    const order = orders[oid];
    if (!order) throw new Error(`Order not found: ${oid}`);
    if (order['status'] !== 'delivered') throw new Error(`Order ${oid} is not delivered`);
    order['status'] = actionName === 'exchange_delivered_order_items' ? 'exchange requested' : 'return requested';
    order['requested_item_ids'] = args['item_ids'] ?? [];
    if (actionName === 'exchange_delivered_order_items') {
      order['new_item_ids'] = args['new_item_ids'] ?? [];
    }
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

export async function runTau2TaskThroughFabric(
  suite: Tau2DomainSuite,
  task: Tau2Task,
  proposedCalls: readonly Tau2ProposedCall[],
): Promise<Tau2TaskEvalResult> {
  const actualDb = deepClone(suite.db);
  const expectedDb = deepClone(suite.db);
  for (const expectedAction of task.actions) {
    executeTau2ActionOnDb(suite.domain, expectedDb, expectedAction.name, expectedAction.arguments);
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
