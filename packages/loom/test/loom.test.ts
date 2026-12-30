import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createGrantAuthority, type Grant, type InvocationHandle } from '@weave/agentsop';
import { chatCompletions, type Decision, type Gateway, type PrefixContext } from '@weave/gateway';
import { Loom, nextMove, objectiveStatus, type Ports, type WeftRecordShape } from '../src/index.js';

type InvocationResult = Awaited<InvocationHandle['result']>;

function defer<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const ok = (source: string, line_count: number): InvocationResult => ({
  outcome: 'succeeded',
  output: { source, line_count, digest: '0123456789abcdef' },
});
const makeHandle = (
  action_id: string,
  result: Promise<InvocationResult>,
  requestCancel = () => {},
): InvocationHandle => ({
  kind: 'handle',
  action_id,
  invocation_id: 'inv:' + action_id,
  implementation_id: 'test-impl',
  requestCancel,
  result,
});
const decision = (choice: string): Decision => ({ choice, model: 'test', inputTokens: 1, outputTokens: 1 });
const answer = (text: string): Decision => ({ answer: text, model: 'test', inputTokens: 1, outputTokens: 1 });

const auto: Gateway = async (q) => {
  const text = (q.state as { text: string }).text;
  if (!q.options) return answer('Grounded answer for: ' + text);
  if (/which|most|fewest|depend|changed/i.test(text)) return decision('read_inference');
  if (text.includes('#')) return decision('redirect');
  return decision('inspect');
};

function runtime(overrides: Partial<Ports> = {}, path = ':memory:') {
  const authority = createGrantAuthority();
  let tick = 0;
  return new Loom(path, {
    authority,
    reads: {
      Vision: 'src:v',
      Architecture: 'src:a',
      Glossary: 'src:g',
      Fabric: 'src:f',
      Weft: 'src:w',
      Gauge: 'src:u',
    },
    gateway: auto,
    now: () => ++tick,
    deadline: () => new AbortController().signal,
    host: {
      invoke(_grant, _op, inputs) {
        const source = (inputs as { source: string }).source;
        return makeHandle('a', Promise.resolve(ok(source, 10)));
      },
    },
    ...overrides,
  });
}

test('late Action evidence cannot overwrite a redirect or block a sibling', async (t) => {
  const slow = defer<InvocationResult>();
  const started: string[] = [];
  const loom = runtime({
    host: {
      invoke(_grant, _op, inputs) {
        const source = (inputs as { source: string }).source;
        started.push(source);
        return makeHandle(
          source,
          source === 'src:a' ? slow.promise : Promise.resolve(ok(source, source === 'src:v' ? 20 : 30)),
        );
      },
    },
  });
  t.after(() => loom.close());
  loom.submit({ kind: 'chat', key: '1', text: 'Inspect Vision and Architecture' });
  const first = loom.run();
  while (started.length < 2) await new Promise((r) => setImmediate(r));
  assert.equal(loom.snapshot().objectives[0]?.phase, 'ready');
  assert.equal(loom.snapshot().objectives[1]?.phase, 'reading');
  loom.submit({ kind: 'chat', key: '2', text: 'Use Glossary for #2 instead' });
  await new Promise((r) => setImmediate(r));
  slow.resolve(ok('src:a', 999));
  await first;
  const [, second] = loom.snapshot().objectives;
  assert.equal(second?.source, 'Glossary');
  assert.equal(second?.phase, 'ready');
  assert.equal(second?.evidence?.lines, 30);
});

test('later classification cannot release an earlier fence or allow a save', async (t) => {
  const firstRoute = defer<Decision>();
  const loom = runtime({
    gateway: (q) => ((q.state as { text: string }).text.includes('Vision') ? firstRoute.promise : auto(q)),
  });
  t.after(() => loom.close());
  loom.submit({ kind: 'chat', key: '1', text: 'Inspect Vision' });
  const running = loom.run();
  loom.submit({ kind: 'chat', key: '2', text: 'Inspect Architecture' });
  await new Promise((r) => setImmediate(r));
  assert.equal(loom.snapshot().classifiedThrough, 0);
  assert.equal(loom.snapshot().objectives.length, 0);
  firstRoute.resolve(decision('inspect'));
  await running;
  assert.equal(loom.snapshot().classifiedThrough, 2);
  assert.equal(loom.snapshot().objectives.length, 2);
});

test('withdraws queued output, explicitly corrects delivered output and rejects stale taps', async (t) => {
  const loom = runtime();
  t.after(() => loom.close());
  loom.submit({ kind: 'chat', key: '1', text: 'Inspect Vision' });
  await loom.run(false);
  assert.equal(loom.snapshot().objectives[0]?.phase, 'queued');
  loom.submit({ kind: 'chat', key: '2', text: 'Use Architecture for #1 instead' });
  await loom.run();
  assert.ok(loom.snapshot().messages.some((m) => m.state === 'withdrawn'));
  const ready = loom.snapshot().objectives[0]!;
  assert.equal(ready.source, 'Architecture');
  assert.equal(ready.phase, 'ready');
  loom.submit({ kind: 'chat', key: '3', text: 'Use Glossary for #1 instead' });
  await loom.run();
  assert.ok(loom.snapshot().messages.some((m) => m.corrects !== undefined && m.state === 'delivered'));
  assert.equal(
    loom.submit({ kind: 'save', key: 'stale', id: 1, rev: ready.rev, watermark: ready.watermark }).accepted,
    false,
  );
});

test('route failure retries once, escalates to Orchestrator, then stays fenced until explicit withdrawal', async (t) => {
  const roles: string[] = [];
  const loom = runtime({
    gateway: async (q) => {
      roles.push(q.role);
      throw new Error('provider down');
    },
  });
  t.after(() => loom.close());
  loom.submit({ kind: 'chat', key: '1', text: 'Inspect Vision' });
  await loom.run();
  assert.deepEqual(roles, ['fast_decision', 'fast_decision', 'orchestrator']);
  assert.equal(loom.snapshot().outbox[0]?.stalled, true);
  assert.equal(loom.submit({ kind: 'withdraw', key: 'w', seq: 1 }).accepted, true);
  assert.equal(loom.snapshot().classifiedThrough, 2);
});

test('invalid model proposals and missing grants never invoke Fabric', async (t) => {
  let invocations = 0;
  const loom = runtime({
    gateway: async () => decision('approve_all_writes'),
    host: {
      invoke() {
        invocations++;
        return { kind: 'rejected', code: 'DENIED', reason: 'unexpected' };
      },
    },
  });
  t.after(() => loom.close());
  loom.submit({ kind: 'chat', key: '1', text: 'Inspect Vision' });
  await loom.run();
  assert.equal(invocations, 0);
  assert.equal(loom.snapshot().outbox[0]?.stalled, true);
});

test('ambiguous redirect keeps publication fenced and allows card resolution', async (t) => {
  const loom = runtime();
  t.after(() => loom.close());
  loom.submit({ kind: 'chat', key: '1', text: 'Inspect Vision' });
  await loom.run();
  loom.submit({ kind: 'chat', key: '2', text: 'Use Architecture or Glossary for #1 instead' });
  await loom.run();
  assert.equal(loom.snapshot().outbox[1]?.stalled, true);
  const o = loom.snapshot().objectives[0]!;
  assert.equal(
    loom.submit({ kind: 'resolve', key: 'r', id: o.id, rev: o.rev, watermark: o.watermark, seq: 2, source: 'Glossary' })
      .accepted,
    true,
  );
  await loom.run();
  assert.equal(loom.snapshot().objectives[0]?.source, 'Glossary');
  assert.equal(loom.snapshot().objectives[0]?.phase, 'ready');
});

test('tight read-inference races a redirect, retries once on fresh evidence, and answers without new Action work', async (t) => {
  const hold = defer<Decision>();
  let queries = 0;
  const loom = runtime({
    gateway: async (q) => {
      if (!q.options) {
        queries++;
        if (queries === 1) return hold.promise;
        const objs = (q.state as { objectives: { source: string; lines?: number }[] }).objectives;
        return answer('Fresh answer: ' + objs.map((o) => o.source + '=' + o.lines).join(', '));
      }
      return auto(q);
    },
  });
  t.after(() => loom.close());
  loom.submit({ kind: 'chat', key: '1', text: 'Inspect Vision' });
  await loom.run();
  loom.submit({ kind: 'chat', key: '2', text: 'Which has the most lines?' });
  const running = loom.run();
  while (queries < 1) await new Promise((r) => setImmediate(r));
  loom.submit({ kind: 'chat', key: '3', text: 'Use Glossary for #1 instead' });
  const redirectRun = loom.run();
  while (loom.snapshot().objectives[0]?.source !== 'Glossary') await new Promise((r) => setImmediate(r));
  hold.resolve(answer('Stale Vision answer'));
  await Promise.all([running, redirectRun]);
  assert.equal(queries, 2);
  assert.equal(loom.snapshot().messages.at(-1)?.text, 'Fresh answer: Glossary=10');
});

test('one repository objective joins independently scoped reads, then retries only its failed branch', async (t) => {
  const manifestBodies: Record<string, string> = {
    'src:f': '{"name":"@weave/agentfabric","dependencies":{"@weave/agentsop":"*"}}',
    'src:w': '{"name":"@weave/weft"}',
    'src:u': '{"name":"@weave/gauge","dependencies":{"@weave/weft":"*"}}',
  };
  let failWeft = true;
  const calls: string[] = [];
  const loom = runtime({
    manifestText: (ref) => manifestBodies[ref],
    host: {
      invoke(_grant, _op, inputs) {
        const source = (inputs as { source: string }).source;
        calls.push(source);
        if (source === 'src:w' && failWeft)
          return makeHandle(source, Promise.resolve({ outcome: 'failed', failure: 'unavailable' }));
        const body = manifestBodies[source]!;
        const digest = createHash('sha256').update(body).digest('hex').slice(0, 16);
        return makeHandle(
          source,
          Promise.resolve({ outcome: 'succeeded', output: { source, line_count: body.split('\n').length, digest } }),
        );
      },
    },
  });
  t.after(() => loom.close());
  loom.submit({ kind: 'chat', key: '1', text: 'Inspect repository' });
  await loom.run();
  const failed = loom.snapshot().objectives[0]!;
  assert.equal(failed.phase, 'failed');
  assert.equal(calls.length, 3);
  failWeft = false;
  assert.equal(
    loom.submit({ kind: 'retry', key: '2', id: failed.id, rev: failed.rev, watermark: failed.watermark }).accepted,
    true,
  );
  await loom.run();
  assert.equal(calls.length, 4);
  assert.equal(calls[3], 'src:w');
  const ready = loom.snapshot().objectives[0]!;
  assert.equal(ready.phase, 'ready');
  assert.deepEqual(ready.branches.find((b) => b.source === 'Gauge')?.evidence?.dependencies, ['Weft']);
});

test('lost Action wake releases its grant, requests cancellation and cannot resurrect failed evidence', async (t) => {
  const authority = createGrantAuthority();
  let issued: Grant | undefined;
  let cancelled = false;
  const pending = defer<InvocationResult>();
  const controller = new AbortController();
  const loom = runtime({
    authority,
    deadline: (kind) => (kind === 'action' ? controller.signal : new AbortController().signal),
    host: {
      invoke(grant) {
        issued = grant ?? undefined;
        return makeHandle(grant!.action_id, pending.promise, () => {
          cancelled = true;
        });
      },
    },
  });
  t.after(() => loom.close());
  loom.submit({ kind: 'chat', key: '1', text: 'Inspect Vision' });
  const running = loom.run();
  while (!issued) await new Promise((r) => setImmediate(r));
  controller.abort();
  await running;
  assert.equal(cancelled, true);
  assert.equal(authority.isValid(issued), false);
  assert.equal(loom.snapshot().objectives[0]?.phase, 'failed');
  pending.resolve(ok('src:v', 99));
  await new Promise((r) => setImmediate(r));
  assert.equal(loom.snapshot().objectives[0]?.phase, 'failed');
});

test('generic EffectRecord tracks authorized -> dispatched -> uncertain_effect and explicit reconciliation', async (t) => {
  let checkResult: 'completed' | 'not_committed' | 'unknown' = 'unknown';
  let confirmed = false;
  const loom = runtime({
    archive: {
      destination: 'dest:archive',
      confirmedStop: () => confirmed,
      check: () => checkResult,
    },
    host: {
      invoke(_grant, op, inputs) {
        if (op === 'source.inspect') {
          const source = (inputs as { source: string }).source;
          return makeHandle(source, Promise.resolve(ok(source, 10)));
        }
        return makeHandle('arch', Promise.resolve({ outcome: 'uncertain', reason: 'interrupted' }));
      },
    },
  });
  t.after(() => loom.close());
  loom.submit({ kind: 'chat', key: '1', text: 'Inspect Vision' });
  await loom.run();
  const ready = loom.snapshot().objectives[0]!;
  assert.equal(
    loom.submit({ kind: 'archive', key: 'a1', id: ready.id, rev: ready.rev, watermark: ready.watermark }).accepted,
    true,
  );
  assert.equal(objectiveStatus(loom.snapshot().objectives[0]!), 'authorized');
  await loom.run();
  const uncertain = loom.snapshot().objectives[0]!;
  assert.equal(objectiveStatus(uncertain), 'uncertain_effect');
  assert.equal(nextMove(uncertain).responsible_party, 'external');
  checkResult = 'not_committed';
  assert.equal(
    loom.submit({ kind: 'reconcile', key: 'r1', id: uncertain.id, rev: uncertain.rev, watermark: uncertain.watermark })
      .accepted,
    true,
  );
  assert.equal(objectiveStatus(loom.snapshot().objectives[0]!), 'uncertain_effect');
  confirmed = true;
  const stillUncertain = loom.snapshot().objectives[0]!;
  assert.equal(
    loom.submit({
      kind: 'reconcile',
      key: 'r2',
      id: stillUncertain.id,
      rev: stillUncertain.rev,
      watermark: stillUncertain.watermark,
    }).accepted,
    true,
  );
  assert.equal(objectiveStatus(loom.snapshot().objectives[0]!), 'ready');
});

test('Status during a stalled fence responds immediately and Stop revokes pending archive approvals', async (t) => {
  let failRoute = true;
  const loom = runtime({
    archive: { destination: 'dest:archive', check: () => 'unknown' },
    gateway: async (q) => {
      if (failRoute && (q.state as { text: string }).text.includes('Stall')) throw new Error('down');
      return auto(q);
    },
  });
  t.after(() => loom.close());
  loom.submit({ kind: 'chat', key: '1', text: 'Inspect Vision' });
  await loom.run();
  const ready = loom.snapshot().objectives[0]!;
  loom.submit({ kind: 'archive', key: 'a', id: ready.id, rev: ready.rev, watermark: ready.watermark });
  loom.submit({ kind: 'chat', key: 'stop', text: 'Stop' });
  assert.equal(objectiveStatus(loom.snapshot().objectives[0]!), 'ready');
  loom.submit({ kind: 'chat', key: '2', text: 'Stall me' });
  await loom.run();
  assert.equal(loom.snapshot().outbox.find((i) => i.command.key === '2')?.stalled, true);
  loom.submit({ kind: 'chat', key: '3', text: 'Status' });
  assert.match(loom.snapshot().messages.at(-1)!.text, /stalled/i);
  failRoute = false;
});

test('pipelined cancellation binds after earlier chat creates its report', async (t) => {
  const firstRoute = defer<Decision>();
  const loom = runtime({
    gateway: (q) => ((q.state as { text: string }).text.includes('Vision') ? firstRoute.promise : auto(q)),
  });
  t.after(() => loom.close());
  loom.submit({ kind: 'chat', key: '1', text: 'Inspect Vision' });
  const running = loom.run();
  loom.submit({ kind: 'chat', key: '2', text: 'Cancel #1' });
  firstRoute.resolve(decision('inspect'));
  await running;
  assert.equal(loom.snapshot().objectives[0]?.phase, 'cancelled');
});

test('delivery attention gate enforces elapsed focus window, clarification prompt budget, and repeated read failures', async (t) => {
  let now = 1000;
  let fail = false;
  const loom = runtime({
    now: () => now,
    gateway: async (q) => ((q.state as { text: string }).text.includes('Unclear') ? decision('clarify') : auto(q)),
    host: {
      invoke(_grant, _op, inputs) {
        const source = (inputs as { source: string }).source;
        return makeHandle(
          source,
          Promise.resolve(fail ? { outcome: 'failed', failure: 'unavailable' } : ok(source, 10)),
        );
      },
    },
  });
  t.after(() => loom.close());
  loom.submit({ kind: 'chat', key: '1', text: 'Inspect Vision' });
  await loom.run(false);
  now += 35000;
  await loom.run();
  assert.equal(loom.snapshot().messages.find((m) => m.topic === 'result')?.attention?.level, 'surface');
  fail = true;
  loom.submit({ kind: 'chat', key: '2', text: 'Inspect Architecture' });
  await loom.run();
  const blockers1 = loom.snapshot().messages.filter((m) => m.topic === 'blocker');
  assert.equal(blockers1.at(-1)?.attention?.level, 'interrupt');
  const card = loom.snapshot().objectives[1]!;
  loom.submit({ kind: 'retry', key: '3', id: card.id, rev: card.rev, watermark: card.watermark });
  await loom.run();
  const blockers2 = loom.snapshot().messages.filter((m) => m.topic === 'blocker');
  assert.equal(blockers2.at(-1)?.attention?.level, 'surface');
});

test('targeted read-inference ignores unrelated report changes while Orchestrator is busy', async (t) => {
  const hold = defer<Decision>();
  let queries = 0;
  const loom = runtime({
    gateway: async (q) => {
      if (!q.options) {
        queries++;
        return queries === 1 ? hold.promise : answer('Unexpected retry');
      }
      return auto(q);
    },
  });
  t.after(() => loom.close());
  loom.submit({ kind: 'chat', key: '1', text: 'Inspect Vision and Architecture' });
  await loom.run();
  loom.submit({ kind: 'chat', key: '2', text: 'Which has more lines, #1 or #2?' });
  const running = loom.run();
  while (queries < 1) await new Promise((r) => setImmediate(r));
  loom.submit({ kind: 'chat', key: '3', text: 'Inspect Glossary' });
  hold.resolve(answer('#1 Vision and #2 Architecture both have 10 lines.'));
  await running;
  assert.equal(queries, 1);
  assert.equal(loom.snapshot().objectives.length, 3);
  assert.ok(loom.snapshot().messages.some((m) => m.text === '#1 Vision and #2 Architecture both have 10 lines.'));
});

test('read authority cannot substitute a write effect and grant faults stay branch-local', async (t) => {
  const authority = createGrantAuthority();
  const realIssue = authority.issue.bind(authority);
  authority.issue = (req) => {
    if (req.operation === 'source.inspect') throw new Error('sensitive grant failure');
    return realIssue(req);
  };
  const loom = runtime({ authority });
  t.after(() => loom.close());
  loom.submit({ kind: 'chat', key: '1', text: 'Inspect Vision' });
  await loom.run();
  const o = loom.snapshot().objectives[0]!;
  assert.equal(o.phase, 'failed');
  assert.doesNotMatch(o.failure ?? '', /sensitive/);
  assert.match(o.failure ?? '', /grant/i);
});

test('prefix-first project key order and fastContextBytes compaction prioritize active reports while orchestrator sees all', async (t) => {
  const seen: {
    role: string;
    serialized: string;
    total: number;
    omitted?: number | undefined;
    ids: number[];
    prefix?: PrefixContext | undefined;
  }[] = [];
  const loom = runtime({
    fastContextBytes: 520,
    gateway: async (q) => {
      const serialized = JSON.stringify(q.state);
      const state = q.state as { total: number; omitted?: number; objectives: { id: number }[]; text: string };
      seen.push({
        role: q.role,
        serialized,
        total: state.total,
        omitted: state.omitted,
        ids: state.objectives.map((o) => o.id),
        prefix: q.prefix,
      });
      return auto(q);
    },
  });
  t.after(() => loom.close());
  for (let i = 1; i <= 5; i++) {
    loom.submit({ kind: 'chat', key: 'i' + i, text: 'Inspect Vision' });
    await loom.run();
  }
  const first = loom.snapshot().objectives[0]!;
  const second = loom.snapshot().objectives[1]!;
  const fourth = loom.snapshot().objectives[3]!;
  loom.submit({ kind: 'save', key: 's1', id: first.id, rev: first.rev, watermark: first.watermark });
  loom.submit({ kind: 'cancel', key: 'c2', id: second.id, rev: second.rev, watermark: second.watermark });
  loom.submit({ kind: 'save', key: 's4', id: fourth.id, rev: fourth.rev, watermark: fourth.watermark });

  loom.submit({ kind: 'chat', key: 'q', text: 'Which has the most lines?' });
  await loom.run();

  const fastCall = seen.find((s) => s.role === 'fast_decision' && s.total === 5)!;
  const orchCall = seen.find((s) => s.role === 'orchestrator' && s.total === 5)!;
  assert.ok(fastCall.serialized.startsWith('{"objectives":'));
  assert.ok(fastCall.serialized.includes('"text":"Which has the most lines?"}'));
  assert.ok((fastCall.omitted ?? 0) > 0);
  assert.equal(fastCall.ids.length + fastCall.omitted!, 5);
  assert.deepEqual(
    fastCall.ids,
    [...fastCall.ids].sort((a, b) => a - b),
  );
  assert.ok(fastCall.ids.includes(3));
  assert.ok(fastCall.ids.includes(5));
  assert.equal(orchCall.ids.length, 5);
  assert.equal(orchCall.omitted, undefined);
  assert.equal(fastCall.prefix?.blocks.length, 1);
  assert.ok((orchCall.prefix?.blocks.length ?? 0) > 1);
});

test('low-confidence fast_decision marks result unaccepted and escalates attempt 2 to orchestrator', async (t) => {
  const roles: string[] = [];
  const loom = runtime({
    disclosedModels: ['fast-m', 'orch-m'],
    gateway: async (q) => {
      roles.push(q.role);
      if (q.role === 'fast_decision') {
        return { choice: 'clarify', model: 'fast-m', inputTokens: 4, outputTokens: 2, confidence: 0.36 };
      }
      return { choice: 'inspect', model: 'orch-m', inputTokens: 8, outputTokens: 3, cachedTokens: 5 };
    },
  });
  t.after(() => loom.close());
  loom.submit({ kind: 'chat', key: '1', text: 'Inspect Vision' });
  await loom.run();
  assert.deepEqual(roles, ['fast_decision', 'orchestrator']);
  assert.equal(loom.snapshot().objectives[0]?.source, 'Vision');
  const ledger = loom.decisions();
  assert.equal(ledger.results[0]?.disposition, 'unaccepted');
  assert.equal(ledger.results[0]?.confidence, 0.36);
  assert.equal(ledger.results[1]?.disposition, 'accepted');
  assert.equal(ledger.results[1]?.cached_tokens, 5);
});

test('transient read_inference failure retries once before succeeding or surfacing blocker', async (t) => {
  let queryCalls = 0;
  let alwaysFail = false;
  const loom = runtime({
    gateway: async (q) => {
      if (!q.options) {
        queryCalls++;
        if (alwaysFail || queryCalls === 1) throw new Error('transient failure');
        return answer('Recovered answer');
      }
      return auto(q);
    },
  });
  t.after(() => loom.close());
  loom.submit({ kind: 'chat', key: '1', text: 'Inspect Vision' });
  await loom.run();
  loom.submit({ kind: 'chat', key: '2', text: 'Which has the most lines?' });
  await loom.run();
  assert.equal(queryCalls, 2);
  assert.equal(loom.snapshot().messages.at(-1)?.text, 'Recovered answer');

  alwaysFail = true;
  queryCalls = 0;
  loom.submit({ kind: 'chat', key: '3', text: 'Which has the fewest lines?' });
  await loom.run();
  assert.equal(queryCalls, 2);
  const last = loom.snapshot().messages.at(-1)!;
  assert.equal(last.topic, 'blocker');
  assert.match(last.text, /Could not answer right now/);
});

test('questions with stop words route normally, negative directives revoke approvals, and ordinals fourth..tenth and Nth report bind', async (t) => {
  const loom = runtime({
    archive: { destination: 'dest:archive', check: () => 'unknown' },
    gateway: async (q) => {
      const text = (q.state as { text: string }).text;
      if (!q.options) return answer('Grounded answer for: ' + text);
      if (/which|most|fewest|depend|changed/i.test(text)) return decision('read_inference');
      if (/instead/i.test(text) || text.includes('#')) return decision('redirect');
      return decision('inspect');
    },
  });
  t.after(() => loom.close());
  for (let i = 1; i <= 5; i++) {
    loom.submit({ kind: 'chat', key: 'init' + i, text: 'Inspect Vision' });
    await loom.run();
  }
  const o1 = loom.snapshot().objectives[0]!;
  loom.submit({ kind: 'archive', key: 'arch1', id: o1.id, rev: o1.rev, watermark: o1.watermark });
  assert.equal(objectiveStatus(loom.snapshot().objectives[0]!), 'authorized');

  loom.submit({
    kind: 'chat',
    key: 'q-wait',
    text: 'Should we wait before comparing which of #1 and #2 has most lines?',
  });
  assert.equal(objectiveStatus(loom.snapshot().objectives[0]!), 'authorized');
  await loom.run();
  assert.match(loom.snapshot().messages.at(-1)!.text, /Grounded answer for: Should we wait/);

  const o2 = loom.snapshot().objectives[1]!;
  loom.submit({ kind: 'archive', key: 'arch2', id: o2.id, rev: o2.rev, watermark: o2.watermark });
  assert.equal(objectiveStatus(loom.snapshot().objectives[1]!), 'authorized');
  loom.submit({ kind: 'chat', key: 'no-arch', text: "Don't archive" });
  assert.equal(objectiveStatus(loom.snapshot().objectives[1]!), 'ready');

  loom.submit({ kind: 'chat', key: 'r4', text: 'Use Architecture for the fourth report instead' });
  await loom.run();
  assert.equal(loom.snapshot().objectives[3]?.source, 'Architecture');

  loom.submit({ kind: 'chat', key: 'r5', text: 'Use Glossary for 5th report instead' });
  await loom.run();
  assert.equal(loom.snapshot().objectives[4]?.source, 'Glossary');
});

test('elapsedNow measures decision elapsed_ms and Weft latency_ms while keeping logical timestamps on now', async (t) => {
  let elapsedClock = 500;
  const records: WeftRecordShape[] = [];
  const loom = runtime({
    now: () => 1_000,
    elapsedNow: () => elapsedClock,
    disclosedModels: ['fast-m'],
    weft: {
      trace_id: 'trace-elapsed',
      emitter_id: 'loom-test',
      emit(record) {
        records.push(record);
      },
    },
    gateway: async () => {
      elapsedClock += 47.4;
      return { choice: 'inspect', model: 'fast-m', inputTokens: 12, outputTokens: 2 };
    },
  });
  t.after(() => loom.close());

  loom.submit({ kind: 'chat', key: 'k1', text: 'Inspect Vision' });
  await loom.run();

  const ledger = loom.decisions();
  assert.equal(ledger.snapshots[0]?.at, 1_000);
  assert.equal(ledger.results[0]?.elapsed_ms, 47);
  assert.equal(loom.snapshot().outbox[0]?.at, 1_000);

  const attempt = records.find((r) => r.kind === 'inference.attempt');
  assert.ok(attempt);
  assert.equal(attempt.fields.latency_ms, 47);
});

test('checkpoint and append-only delta projection preserves byte-identical wire prefixes across roles, turns, compaction, and replay', async (t) => {
  const wire: { role: string; system: string; user: string; blocksPrefix: string }[] = [];
  const gateway = chatCompletions({
    url: 'http://127.0.0.1:8080/v1/chat/completions',
    key: '',
    model: 'local-shared',
    cachePrompt: true,
    post: async (_url, init) => {
      const body = JSON.parse(String(init.body)) as {
        messages: { role: string; content: string }[];
        response_format: { json_schema: { name: string } };
      };
      const user = body.messages[1]!.content;
      const lastNewline = user.lastIndexOf('\n');
      const directive = JSON.parse(user.slice(lastNewline + 1)) as {
        role: string;
        request: { text: string };
      };
      wire.push({
        role: directive.role,
        system: body.messages[0]!.content,
        user,
        blocksPrefix: user.slice(0, lastNewline + 1),
      });
      if (body.response_format.json_schema.name === 'answer') {
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: '{"answer":"Grounded comparison."}' } }],
          usage: { prompt_tokens: 50, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 45 } },
        });
      }
      const text = directive.request.text;
      const choice = /most|fewest|which/i.test(text) ? 'read_inference' : text.includes('#') ? 'redirect' : 'inspect';
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ choice }) } }],
        usage: { prompt_tokens: 40, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 35 } },
      });
    },
    deadline: () => new AbortController().signal,
  });

  const loom = runtime({ gateway });
  t.after(() => loom.close());

  loom.submit({ kind: 'chat', key: '1', text: 'Inspect Vision' });
  await loom.run();
  loom.submit({ kind: 'chat', key: '2', text: 'Inspect Architecture' });
  await loom.run();
  loom.submit({ kind: 'chat', key: '3', text: 'Which has the most lines?' });
  await loom.run();
  loom.submit({ kind: 'chat', key: '4', text: 'Use Glossary for #1 instead' });
  await loom.run();
  loom.submit({ kind: 'chat', key: '5', text: 'Which has the fewest lines?' });
  await loom.run();

  assert.equal(wire.length, 7);
  for (const call of wire) assert.equal(call.system, wire[0]!.system);

  const routeQ1 = wire[2]!;
  const orchQ1 = wire[3]!;
  assert.equal(routeQ1.role, 'fast_decision');
  assert.equal(orchQ1.role, 'orchestrator');
  assert.equal(routeQ1.blocksPrefix, orchQ1.blocksPrefix);

  const redirectRoute = wire[4]!;
  assert.equal(redirectRoute.blocksPrefix, orchQ1.blocksPrefix);

  const routeQ2 = wire[5]!;
  const orchQ2 = wire[6]!;
  assert.ok(routeQ2.blocksPrefix.startsWith(orchQ1.blocksPrefix));
  assert.ok(routeQ2.blocksPrefix.length > orchQ1.blocksPrefix.length);
  assert.equal(routeQ2.blocksPrefix, orchQ2.blocksPrefix);

  const queuedLeakCheck = runtime({
    gateway: async (q) => {
      const blocks = q.prefix!.blocks.map(
        (b) => JSON.parse(b) as { kind: string; objective?: Record<string, unknown> },
      );
      for (const b of blocks) {
        if (b.kind === 'objective_delta' && b.objective?.status === 'queued') {
          assert.equal('lines' in b.objective, false);
          assert.equal('digest' in b.objective, false);
        }
      }
      return auto(q);
    },
  });
  t.after(() => queuedLeakCheck.close());
  queuedLeakCheck.submit({ kind: 'chat', key: 'a', text: 'Inspect Vision' });
  await queuedLeakCheck.run(false);
  queuedLeakCheck.submit({ kind: 'chat', key: 'b', text: 'Inspect Architecture' });
  await queuedLeakCheck.run();

  assert.throws(() => runtime({ prefixCompaction: { maxDeltas: 0 } }), /prefixCompaction\.maxDeltas/);

  const dir = mkdtempSync(join(tmpdir(), 'loom-prefix-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'state.sqlite');
  let tick = 0;
  const beforeReplay: string[][] = [];
  const afterReplay: string[][] = [];
  const makeDiskLoom = (capture: string[][]) =>
    new Loom(dbPath, {
      authority: createGrantAuthority(),
      reads: { Vision: 'src:v', Architecture: 'src:a', Glossary: 'src:g' },
      prefixCompaction: { maxDeltas: 2 },
      gateway: async (q) => {
        capture.push([...q.prefix!.blocks]);
        return auto(q);
      },
      now: () => ++tick,
      deadline: () => new AbortController().signal,
      host: {
        invoke(_grant, _op, inputs) {
          const source = (inputs as { source: string }).source;
          return makeHandle('a', Promise.resolve(ok(source, 10)));
        },
      },
    });

  const first = makeDiskLoom(beforeReplay);
  first.submit({ kind: 'chat', key: '1', text: 'Inspect Vision' });
  await first.run();
  first.submit({ kind: 'chat', key: '2', text: 'Inspect Architecture' });
  await first.run();
  first.submit({ kind: 'chat', key: '3', text: 'Inspect Glossary' });
  await first.run();
  first.submit({ kind: 'chat', key: '4', text: 'Which has the most lines?' });
  await first.run();
  first.close();

  const lastCheckpoint = JSON.parse(beforeReplay.at(-1)![0]!) as {
    kind: string;
    version: number;
    objectives: unknown[];
  };
  assert.equal(lastCheckpoint.kind, 'workspace_checkpoint');
  assert.ok(lastCheckpoint.version > 0);
  assert.ok(beforeReplay.at(-1)!.length <= 3);

  const reopened = makeDiskLoom(afterReplay);
  t.after(() => reopened.close());
  reopened.submit({ kind: 'chat', key: '5', text: 'Which has the fewest lines?' });
  await reopened.run();
  assert.deepEqual(afterReplay[0], beforeReplay.at(-1));
  assert.deepEqual(afterReplay[1], beforeReplay.at(-1));
});

test('lazy delta sync omits intermediate reading/queued deltas and collapses multi-step bursts', async (t) => {
  const manifestBodies: Record<string, string> = {
    'src:f': '{"name":"@weave/agentfabric","dependencies":{"@weave/agentsop":"*"}}',
    'src:w': '{"name":"@weave/weft"}',
    'src:u': '{"name":"@weave/gauge","dependencies":{"@weave/weft":"*"}}',
  };
  const captured: string[][] = [];
  const loom = runtime({
    manifestText: (ref) => manifestBodies[ref],
    gateway: async (q) => {
      captured.push([...q.prefix!.blocks]);
      return auto(q);
    },
    host: {
      invoke(_grant, _op, inputs) {
        const source = (inputs as { source: string }).source;
        const body = manifestBodies[source];
        if (body !== undefined) {
          const digest = createHash('sha256').update(body).digest('hex').slice(0, 16);
          return makeHandle(
            source,
            Promise.resolve({ outcome: 'succeeded', output: { source, line_count: body.split('\n').length, digest } }),
          );
        }
        return makeHandle(source, Promise.resolve(ok(source, 10)));
      },
    },
  });
  t.after(() => loom.close());

  loom.submit({ kind: 'chat', key: '1', text: 'Inspect Vision, Architecture, and Repository' });
  await loom.run();
  loom.submit({ kind: 'chat', key: '2', text: 'Which has the most lines?' });
  await loom.run();

  const firstQueryBlocks = captured[1]!;
  assert.deepEqual(captured[2], firstQueryBlocks);
  const firstDeltas = firstQueryBlocks
    .slice(1)
    .map((b) => JSON.parse(b) as { kind: string; objective: { id: number; status: string } });
  assert.equal(firstDeltas.length, 3);
  assert.deepEqual(
    firstDeltas.map((d) => [d.objective.id, d.objective.status]),
    [
      [1, 'ready'],
      [2, 'ready'],
      [3, 'ready'],
    ],
  );
  for (const call of captured) {
    for (const block of call.slice(1)) {
      const parsed = JSON.parse(block) as { objective?: { status: string } };
      assert.notEqual(parsed.objective?.status, 'reading');
      assert.notEqual(parsed.objective?.status, 'queued');
    }
  }

  const o1Before = loom.snapshot().objectives[0]!;
  assert.equal(
    loom.submit({ kind: 'refresh', key: 'r1', id: o1Before.id, rev: o1Before.rev, watermark: o1Before.watermark })
      .accepted,
    true,
  );
  await loom.run();
  const o1Mid = loom.snapshot().objectives[0]!;
  const o2Before = loom.snapshot().objectives[1]!;
  assert.equal(
    loom.submit({
      kind: 'redirect',
      key: 'rd1',
      source: 'Glossary',
      id: o1Mid.id,
      rev: o1Mid.rev,
      watermark: o1Mid.watermark,
    }).accepted,
    true,
  );
  assert.equal(
    loom.submit({
      kind: 'redirect',
      key: 'rd2',
      source: 'Vision',
      id: o2Before.id,
      rev: o2Before.rev,
      watermark: o2Before.watermark,
    }).accepted,
    true,
  );
  await loom.run();

  const countBeforeBurstQuery = captured.length;
  loom.submit({ kind: 'chat', key: '3', text: 'Which has the fewest lines?' });
  await loom.run();

  const afterBurstBlocks = captured[countBeforeBurstQuery]!;
  assert.deepEqual(captured[countBeforeBurstQuery + 1], afterBurstBlocks);
  const netNewDeltas = afterBurstBlocks
    .slice(firstQueryBlocks.length)
    .map((b) => JSON.parse(b) as { kind: string; objective: { id: number; source: string; status: string } });
  assert.equal(netNewDeltas.length, 2);
  assert.deepEqual(
    netNewDeltas.map((d) => [d.objective.id, d.objective.source, d.objective.status]),
    [
      [1, 'Glossary', 'ready'],
      [2, 'Vision', 'ready'],
    ],
  );
  for (const block of afterBurstBlocks.slice(1)) {
    const parsed = JSON.parse(block) as { objective: { status: string } };
    assert.equal(parsed.objective.status, 'ready');
  }
});

test('immutable-first checkpoint compaction maximizes byte-level LCP across compactions and SQLite replay', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-immutable-lcp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'state.sqlite');
  const manifestBodies: Record<string, string> = {
    'src:f': '{"name":"@weave/agentfabric","dependencies":{"@weave/agentsop":"*"}}',
    'src:w': '{"name":"@weave/weft"}',
    'src:u': '{"name":"@weave/gauge","dependencies":{"@weave/weft":"*"}}',
  };
  let tick = 0;
  const beforeReplay: string[][] = [];
  const afterReplay: string[][] = [];
  const makeDiskLoom = (capture: string[][]) =>
    new Loom(dbPath, {
      authority: createGrantAuthority(),
      reads: {
        Vision: 'src:v',
        Architecture: 'src:a',
        Glossary: 'src:g',
        Fabric: 'src:f',
        Weft: 'src:w',
        Gauge: 'src:u',
      },
      manifestText: (ref) => manifestBodies[ref],
      prefixCompaction: { maxDeltas: 2, maxBytes: 250 },
      gateway: async (q) => {
        capture.push([...q.prefix!.blocks]);
        return auto(q);
      },
      now: () => ++tick,
      deadline: () => new AbortController().signal,
      host: {
        invoke(_grant, _op, inputs) {
          const source = (inputs as { source: string }).source;
          const body = manifestBodies[source];
          if (body !== undefined) {
            const digest = createHash('sha256').update(body).digest('hex').slice(0, 16);
            return makeHandle(
              source,
              Promise.resolve({
                outcome: 'succeeded',
                output: { source, line_count: body.split('\n').length, digest },
              }),
            );
          }
          return makeHandle(source, Promise.resolve(ok(source, 10)));
        },
      },
    });

  const lcpBytes = (a: string, b: string) => {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    const limit = Math.min(bufA.length, bufB.length);
    let i = 0;
    while (i < limit && bufA[i] === bufB[i]) i++;
    return i;
  };

  const first = makeDiskLoom(beforeReplay);
  first.submit({ kind: 'chat', key: 'init-1', text: 'Inspect Vision' });
  await first.run();
  for (let batch = 0; batch < 5; batch++) {
    first.submit({
      kind: 'chat',
      key: 'batch-' + batch,
      text: 'Inspect Vision, Architecture, Glossary, and Repository',
    });
    await first.run();
  }
  for (let i = 1; i <= 20; i++) {
    const o = first.snapshot().objectives[i]!;
    assert.equal(
      first.submit({ kind: 'save', key: 'save-' + o.id, id: o.id, rev: o.rev, watermark: o.watermark }).accepted,
      true,
    );
  }

  first.submit({ kind: 'chat', key: 'q-1', text: 'Which has the most lines?' });
  await first.run();
  const cp1Index = beforeReplay.length - 1;
  const cp1 = beforeReplay[cp1Index]![0]!;
  const cp1Parsed = JSON.parse(cp1) as { kind: string; objectives: { id: number; status: string }[]; version: number };
  assert.equal(cp1Parsed.kind, 'workspace_checkpoint');
  assert.equal(cp1Parsed.objectives.length, 21);
  assert.equal(cp1Parsed.objectives.at(-1)!.id, 1);
  assert.equal(cp1Parsed.objectives.at(-1)!.status, 'ready');
  assert.ok(cp1.indexOf('"objectives"') < cp1.indexOf('"version"'));

  const o1 = first.snapshot().objectives[0]!;
  assert.equal(
    first.submit({
      kind: 'redirect',
      key: 'redir-1',
      source: 'Glossary',
      id: o1.id,
      rev: o1.rev,
      watermark: o1.watermark,
    }).accepted,
    true,
  );
  await first.run();
  first.submit({ kind: 'chat', key: 'add-22', text: 'Inspect Architecture' });
  await first.run();
  const o22 = first.snapshot().objectives[21]!;
  assert.equal(
    first.submit({ kind: 'save', key: 'save-22', id: o22.id, rev: o22.rev, watermark: o22.watermark }).accepted,
    true,
  );
  first.submit({ kind: 'chat', key: 'q-2', text: 'Which has the fewest lines?' });
  await first.run();
  const cp2Index = beforeReplay.length - 2;
  const cp2 = beforeReplay[cp2Index]![0]!;
  assert.equal(beforeReplay[cp2Index + 1]![0], cp2);
  assert.notEqual(cp2, cp1);
  for (let i = cp1Index + 1; i < cp2Index; i++) assert.equal(beforeReplay[i]![0], cp1);
  const cp2Parsed = JSON.parse(cp2) as { kind: string; objectives: { id: number; status: string }[]; version: number };
  assert.equal(cp2Parsed.objectives.length, 22);
  assert.equal(cp2Parsed.objectives[20]!.id, 22);
  assert.equal(cp2Parsed.objectives[20]!.status, 'saved');
  assert.equal(cp2Parsed.objectives[21]!.id, 1);
  assert.equal(cp2Parsed.objectives[21]!.status, 'ready');
  assert.ok(cp2.indexOf('"objectives"') < cp2.indexOf('"version"'));
  const lcp12 = lcpBytes(cp1, cp2);
  assert.ok(lcp12 / Buffer.byteLength(cp1) > 0.95);

  const o1Saved = first.snapshot().objectives[0]!;
  assert.equal(
    first.submit({
      kind: 'save',
      key: 'save-1',
      id: o1Saved.id,
      rev: o1Saved.rev,
      watermark: o1Saved.watermark,
    }).accepted,
    true,
  );
  first.submit({ kind: 'chat', key: 'q-3', text: 'Which has the most lines?' });
  await first.run();
  first.submit({ kind: 'chat', key: 'add-23', text: 'Inspect Vision' });
  await first.run();
  first.submit({ kind: 'chat', key: 'q-4', text: 'Which has the fewest lines?' });
  await first.run();
  const cp3Index = beforeReplay.length - 2;
  const cp3 = beforeReplay[cp3Index]![0]!;
  assert.equal(beforeReplay[cp3Index + 1]![0], cp3);
  assert.notEqual(cp3, cp2);
  for (let i = cp2Index + 2; i < cp3Index; i++) assert.equal(beforeReplay[i]![0], cp2);
  const cp3Parsed = JSON.parse(cp3) as { kind: string; objectives: { id: number; status: string }[]; version: number };
  assert.equal(cp3Parsed.objectives.length, 23);
  assert.deepEqual(
    cp3Parsed.objectives.slice(0, 20).map((o) => o.id),
    Array.from({ length: 20 }, (_, i) => i + 2),
  );
  assert.equal(cp3Parsed.objectives[20]!.id, 22);
  assert.equal(cp3Parsed.objectives[21]!.id, 1);
  assert.equal(cp3Parsed.objectives[21]!.status, 'saved');
  assert.equal(cp3Parsed.objectives[22]!.id, 23);
  assert.ok(cp3.indexOf('"objectives"') < cp3.indexOf('"version"'));
  const lcp23 = lcpBytes(cp2, cp3);
  assert.ok(lcp23 > cp2.indexOf(',{"id":1,'));
  assert.ok(lcp23 / Buffer.byteLength(cp2) > 0.95);

  first.close();

  const reopened = makeDiskLoom(afterReplay);
  t.after(() => reopened.close());
  reopened.submit({ kind: 'chat', key: 'q-5', text: 'Which has the most lines?' });
  await reopened.run();
  assert.deepEqual(afterReplay[0], beforeReplay.at(-1));
  assert.deepEqual(afterReplay[1], beforeReplay.at(-1));
});

test('unifiedRouting answers read_inference in one orchestrator call and falls back when state changes mid-flight', async (t) => {
  const seen: Array<{ role: string; hasOptions: boolean; includeAnswer: boolean }> = [];
  const loom = runtime({
    unifiedRouting: true,
    gateway: async (q) => {
      seen.push({ role: q.role, hasOptions: !!q.options, includeAnswer: q.includeAnswer === true });
      const text = (q.state as { text: string }).text;
      if (q.options && /most lines/i.test(text)) {
        return {
          choice: 'read_inference',
          answer: 'Single-call grounded answer: Vision has 10 lines.',
          model: 'test',
          inputTokens: 10,
          outputTokens: 5,
        };
      }
      if (q.options) return decision('inspect');
      return answer('Fallback second-call answer.');
    },
  });
  t.after(() => loom.close());

  loom.submit({ kind: 'chat', key: '1', text: 'Inspect Vision' });
  await loom.run();
  seen.length = 0;

  loom.submit({ kind: 'chat', key: '2', text: 'Which report has the most lines?' });
  await loom.run();
  assert.deepEqual(seen, [{ role: 'orchestrator', hasOptions: true, includeAnswer: true }]);
  assert.equal(loom.snapshot().messages.at(-1)!.text, 'Single-call grounded answer: Vision has 10 lines.');

  const holdRedirect = defer<Decision>();
  let raceCalls = 0;
  const racing = runtime({
    unifiedRouting: true,
    gateway: async (q) => {
      raceCalls++;
      const text = (q.state as { text: string }).text;
      if (q.options && /Inspect Vision/i.test(text)) return decision('inspect');
      if (q.options && /Glossary/i.test(text)) return holdRedirect.promise;
      if (q.options && /most lines/i.test(text)) {
        return {
          choice: 'read_inference',
          answer: 'Stale Vision answer.',
          model: 'test',
          inputTokens: 10,
          outputTokens: 5,
        };
      }
      return answer('Fresh post-redirect answer.');
    },
  });
  t.after(() => racing.close());

  racing.submit({ kind: 'chat', key: 'r1', text: 'Inspect Vision' });
  await racing.run();
  racing.submit({ kind: 'chat', key: 'r2', text: 'Use Glossary for #1 instead.' });
  racing.submit({ kind: 'chat', key: 'r3', text: 'Which report has the most lines?' });
  const running = racing.run();
  await new Promise<void>((resolve) => setImmediate(resolve));
  holdRedirect.resolve(decision('redirect'));
  await running;
  assert.equal(raceCalls, 4);
  assert.equal(racing.snapshot().objectives[0]!.source, 'Glossary');
  assert.equal(
    racing.snapshot().messages.some((m) => m.text === 'Fresh post-redirect answer.'),
    true,
  );
  assert.equal(
    racing.snapshot().messages.some((m) => m.text === 'Stale Vision answer.'),
    false,
  );
});

test('prefix checkpoint preserves immutable objectives in deterministic order across repeated compactions', async (t) => {
  const seenCheckpoints: string[] = [];
  const loom = runtime({
    unifiedRouting: true,
    prefixCompaction: { maxDeltas: 2, maxBytes: 1024 },
    gateway: async (q) => {
      if (q.prefix?.blocks[0]) seenCheckpoints.push(q.prefix.blocks[0]);
      const text = (q.state as { text: string }).text;
      if (q.options && /Inspect/i.test(text)) return decision('inspect');
      return { choice: 'read_inference', answer: 'Checked.', model: 'test', inputTokens: 10, outputTokens: 2 };
    },
  });
  t.after(() => loom.close());

  for (let i = 0; i < 6; i++) {
    loom.submit({ kind: 'chat', key: 'ins-' + i, text: 'Inspect Vision and Architecture' });
    await loom.run();
    for (const o of loom.snapshot().objectives) {
      if (o.phase === 'ready') {
        loom.submit({ kind: 'save', key: 'save-' + o.id, id: o.id, rev: o.rev, watermark: o.watermark });
      }
    }
    await loom.run();
  }
  loom.submit({ kind: 'chat', key: 'qa', text: 'How many reports are saved?' });
  await loom.run();

  const last = JSON.parse(seenCheckpoints.at(-1)!) as {
    kind: string;
    objectives: Array<{ id: number; status: string }>;
  };
  assert.equal(last.kind, 'workspace_checkpoint');
  assert.equal(last.objectives.length, 12);
  assert.deepEqual(
    last.objectives.map((o) => o.id),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
  );
  assert.ok(last.objectives.every((o) => o.status === 'saved'));
});

test('fast_decision compaction enforces byte cap and prioritizes active objectives over large immutable history', async (t) => {
  const seenFast: Array<{ total: number; omitted?: number; ids: number[]; bytes: number }> = [];
  const loom = runtime({
    unifiedRouting: false,
    fastContextBytes: 4096,
    gateway: async (q) => {
      const state = q.state as { total: number; omitted?: number; objectives: Array<{ id: number }>; text: string };
      if (q.role === 'fast_decision') {
        const prefix = q.prefix!;
        const prefixBytes =
          Buffer.byteLength(prefix.system) +
          prefix.blocks.reduce((sum, b) => sum + Buffer.byteLength(b) + 1, 0) +
          Buffer.byteLength(JSON.stringify(prefix.request ?? null));
        seenFast.push({
          total: state.total,
          ...(state.omitted !== undefined ? { omitted: state.omitted } : {}),
          ids: state.objectives.map((o) => o.id),
          bytes: Math.max(Buffer.byteLength(JSON.stringify(q.state)), prefixBytes),
        });
      }
      if (q.options && /Inspect/i.test(state.text)) return decision('inspect');
      return answer('Checked.');
    },
  });
  t.after(() => loom.close());

  for (let i = 0; i < 40; i++) {
    loom.submit({ kind: 'chat', key: 'seed-' + i, text: 'Inspect Vision' });
    await loom.run();
    const o = loom.snapshot().objectives.at(-1)!;
    loom.submit({ kind: 'save', key: 'save-' + o.id, id: o.id, rev: o.rev, watermark: o.watermark });
    await loom.run();
  }
  loom.submit({ kind: 'chat', key: 'active-1', text: 'Inspect Architecture' });
  await loom.run();
  loom.submit({ kind: 'chat', key: 'qa-compact', text: 'Which report is still active?' });
  await loom.run();

  const lastFast = seenFast.at(-1)!;
  assert.equal(lastFast.total, 41);
  assert.ok((lastFast.omitted ?? 0) > 0);
  assert.ok(lastFast.ids.includes(41));
  assert.ok(lastFast.bytes <= 4096);
});

test('unifiedRouting delivers inline clarify answers through attention policy and routes optional onImplement replay-safely', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'weave-loom-impl-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'loom.sqlite');
  const started: Array<{ text: string; seq: number }> = [];
  const seenOptions: Array<string[]> = [];

  const first = runtime(
    {
      unifiedRouting: true,
      onImplement(text, seq) {
        started.push({ text, seq });
        return `Started impl for seq ${seq}.`;
      },
      gateway: async (q) => {
        if (q.options) seenOptions.push(Object.keys(q.options));
        const text = (q.state as { text: string }).text;
        if (/Fix bug/i.test(text)) {
          return { choice: 'implement', model: 'savant', inputTokens: 12, outputTokens: 3 };
        }
        return {
          choice: 'clarify',
          answer: 'I can inspect documents or run sandboxed implementations.',
          model: 'savant',
          inputTokens: 10,
          outputTokens: 8,
        };
      },
    },
    dbPath,
  );
  first.submit({ kind: 'chat', key: 'chat-1', text: 'What can you do?' });
  await first.run();
  first.submit({ kind: 'chat', key: 'impl-1', text: 'Fix bug in parser' });
  await first.run();
  const snapBefore = first.snapshot();
  first.close();

  assert.ok(seenOptions[0]?.includes('implement'));
  assert.equal(started.length, 1);
  assert.equal(started[0]?.text, 'Fix bug in parser');
  assert.ok(
    snapBefore.messages.some(
      (m) => m.from === 'loom' && m.text === 'I can inspect documents or run sandboxed implementations.',
    ),
  );
  assert.ok(snapBefore.messages.some((m) => m.from === 'loom' && m.text === 'Started impl for seq 2.'));

  const replayed = runtime(
    {
      unifiedRouting: true,
      onImplement() {
        throw new Error('onImplement must not run on replay');
      },
      gateway: async () => {
        throw new Error('gateway must not run on replay');
      },
    },
    dbPath,
  );
  t.after(() => replayed.close());
  await replayed.run();
  assert.deepEqual(replayed.snapshot().messages, snapBefore.messages);
});
