import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createGrantAuthority, type Grant, type InvocationHandle } from '@weave/agentsop';
import type { Decision, Gateway } from '@weave/gateway';
import { Loom, nextMove, objectiveStatus, type Ports } from '../src/index.js';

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

function runtime(overrides: Partial<Ports> = {}) {
  const authority = createGrantAuthority();
  let tick = 0;
  return new Loom(':memory:', {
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
