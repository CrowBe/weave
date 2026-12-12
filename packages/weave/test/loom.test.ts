import test from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { createGrantAuthority, type InvocationOutcome } from '@weave/agentsop';
import { Loom, type Ports } from '../src/index.js';
import type { Decision, Gateway } from '@weave/gateway';

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { resolve, promise };
}
const decision = (choice: string): Decision => ({ choice, model: 'fixture', inputTokens: 1, outputTokens: 0 });
const chat = (key: string, text: string) => ({ kind: 'chat', key, text }) as const;
const success = (source: string): InvocationOutcome => ({
  outcome: 'succeeded',
  output: { source, line_count: 3, digest: 'a'.repeat(16) },
});
const route: Gateway = async (q) =>
  decision('redirect' in q.options && (q.state as { text: string }).text.includes('#') ? 'redirect' : 'inspect');
function runtime(overrides: Partial<Ports> = {}) {
  const authority = createGrantAuthority();
  return new Loom(':memory:', {
    authority,
    reads: { Vision: 'v', Architecture: 'a', Glossary: 'g' },
    now: () => 1,
    deadline: () => new AbortController().signal,
    gateway: route,
    host: {
      invoke(grant, operation, input) {
        const { source } = input as { source: string };
        assert.ok(grant && authority.markInvoked(grant));
        assert.equal(operation, 'source.inspect');
        assert.deepEqual(grant.permissions, [{ resource: source, mode: 'read' }]);
        return {
          kind: 'handle',
          action_id: grant.action_id,
          invocation_id: grant.action_id,
          implementation_id: 'test',
          result: Promise.resolve(success(source)),
          requestCancel() {},
        };
      },
    },
    ...overrides,
  });
}

test('late Action evidence cannot overwrite a redirect or block a sibling', async (t) => {
  const held = deferred<InvocationOutcome>();
  const both = deferred<void>();
  const reads: string[] = [];
  const loom = runtime({
    host: {
      invoke(grant, _op, inputs) {
        const { source } = inputs as { source: string };
        reads.push(source);
        if (reads.length === 2) both.resolve();
        return {
          kind: 'handle',
          action_id: grant!.action_id,
          invocation_id: grant!.action_id,
          implementation_id: 'test',
          result: source === 'a' ? held.promise : Promise.resolve(success(source)),
          requestCancel() {},
        };
      },
    },
  });
  t.after(() => loom.close());
  loom.submit(chat('one', 'Inspect Vision and Architecture'));
  const initial = loom.run();
  await both.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  const first = loom.snapshot().objectives[0]!;
  assert.equal(first.phase, 'ready');
  loom.submit(chat('two', 'Use Glossary for #2 instead'));
  const correction = loom.run();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(loom.snapshot().objectives[1]!.source, 'Glossary');
  assert.equal(loom.snapshot().objectives[1]!.phase, 'ready');
  assert.deepEqual(loom.snapshot().objectives[0], first);
  held.resolve(success('a'));
  await Promise.all([initial, correction]);
  assert.deepEqual(reads, ['v', 'a', 'g']);
  assert.equal(
    loom.snapshot().messages.some((m) => m.from === 'loom' && m.text.includes('Architecture')),
    false,
  );
});

test('later classification cannot release an earlier fence or allow a save', async (t) => {
  const slow = deferred<Decision>();
  const loom = runtime({
    gateway: async (q) => ((q.state as { text: string }).text === 'delayed' ? slow.promise : route(q)),
  });
  t.after(() => loom.close());
  loom.submit(chat('one', 'Inspect Vision'));
  await loom.run();
  const { id, rev, watermark } = loom.snapshot().objectives[0]!;
  loom.submit(chat('two', 'delayed'));
  loom.submit(chat('three', 'Inspect Architecture'));
  const running = loom.run();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(loom.snapshot().outbox[2]!.route, 'inspect');
  assert.equal(loom.snapshot().classifiedThrough, 1);
  assert.equal(loom.submit({ kind: 'save', key: 'held', id, rev, watermark }).accepted, false);
  slow.resolve(decision('clarify'));
  await running;
  assert.equal(loom.snapshot().classifiedThrough, 4);
  assert.equal(loom.submit({ kind: 'save', key: 'now', id, rev, watermark }).accepted, true);
});

test('withdraws queued output, explicitly corrects delivered output and rejects stale taps', async (t) => {
  const loom = runtime();
  t.after(() => loom.close());
  loom.submit(chat('a', 'Inspect Vision'));
  await loom.run(false);
  assert.equal(loom.snapshot().messages[1]?.state, 'queued');
  loom.submit(chat('b', 'Use Architecture for #1'));
  loom.deliver();
  assert.equal(loom.snapshot().messages[1]?.state, 'queued');
  await loom.run();
  const { id, rev, watermark } = loom.snapshot().objectives[0]!;
  assert.equal(loom.snapshot().messages[1]?.state, 'withdrawn');
  assert.equal(loom.snapshot().messages.filter((m) => m.corrects !== undefined).length, 0);
  loom.submit(chat('c', 'Use Glossary for #1'));
  await loom.run();
  const messages = loom.snapshot().messages;
  const correction = messages.find((m) => m.corrects !== undefined)!;
  assert.match(messages[correction.corrects!]!.text, /Architecture/);
  assert.equal(loom.submit({ kind: 'save', key: 'stale', id, rev, watermark }).accepted, false);
  const current = loom.snapshot().objectives[0]!;
  assert.equal(loom.submit({ kind: 'save', key: 'wrong-mark', id, rev: current.rev, watermark }).accepted, false);
  assert.equal(
    loom.submit({ kind: 'cancel', key: 'wrong-rev', id, rev, watermark: current.watermark }).accepted,
    false,
  );
});

test('route failure retries once, escalates, then stays fenced until explicit withdrawal', async (t) => {
  const roles: string[] = [];
  const loom = runtime({
    gateway: async (q) => {
      roles.push(q.role);
      throw new Error('offline');
    },
  });
  t.after(() => loom.close());
  loom.submit(chat('one', 'Inspect Vision'));
  await loom.run();
  await loom.run();
  assert.deepEqual(roles, ['fast_decision', 'fast_decision', 'orchestrator']);
  assert.equal(loom.snapshot().classifiedThrough, 0);
  assert.equal(loom.snapshot().outbox[0]!.stalled, true);
  assert.equal(loom.submit({ kind: 'withdraw', key: 'clear', seq: 1 }).accepted, true);
  assert.equal(loom.snapshot().classifiedThrough, 2);
  assert.deepEqual(loom.snapshot().objectives, []);
});

test('invalid model proposals and missing grants never invoke Fabric', async (t) => {
  let called = false;
  for (const gateway of [route, async () => decision('save')]) {
    const loom = runtime({
      gateway,
      reads: {},
      host: {
        invoke() {
          called = true;
          throw new Error();
        },
      },
    });
    t.after(() => loom.close());
    loom.submit(chat('one', 'Inspect Vision'));
    await loom.run();
    assert.ok(loom.snapshot().outbox[0]!.stalled || loom.snapshot().objectives[0]!.phase === 'failed');
  }
  assert.equal(called, false);
});

test('cancellation survives a delayed plan and duplicate command delivery', async (t) => {
  const slow = deferred<Decision>();
  const loom = runtime({ gateway: (q) => (q.role === 'orchestrator' ? slow.promise : route(q)) });
  t.after(() => loom.close());
  const command = chat('one', 'Inspect Vision');
  assert.deepEqual(loom.submit(command), loom.submit(command));
  assert.throws(() => loom.submit({ ...command, text: 'Inspect Glossary' }), /Conflicting/);
  const running = loom.run();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const { id, rev, watermark } = loom.snapshot().objectives[0]!;
  const cancel = { kind: 'cancel', key: 'cancel', id, rev, watermark } as const;
  assert.deepEqual(loom.submit(cancel), loom.submit(cancel));
  slow.resolve(decision('inspect'));
  await running;
  assert.equal(loom.snapshot().objectives[0]!.phase, 'cancelled');
  assert.equal(loom.snapshot().outbox.length, 2);
});

test('ambiguous redirect keeps publication fenced even if a provider proposes a new inspection', async (t) => {
  const loom = runtime({ gateway: async () => decision('inspect') });
  t.after(() => loom.close());
  loom.submit(chat('initial', 'Inspect Vision'));
  await loom.run();
  const { id, rev, watermark } = loom.snapshot().objectives[0]!;
  loom.submit(chat('ambiguous', 'Use Architecture or Glossary for #1 instead'));
  await loom.run();
  assert.equal(loom.snapshot().outbox[1]!.stalled, true);
  assert.equal(loom.submit({ kind: 'save', key: 'unsafe', id, rev, watermark }).accepted, false);
  assert.equal(loom.submit({ kind: 'withdraw', key: 'withdraw', seq: 2 }).accepted, true);
  assert.equal(loom.snapshot().objectives[0]!.source, 'Vision');
  assert.equal(loom.snapshot().objectives[0]!.phase, 'ready');
});

test('a comparison that races a redirect recomputes on the current report without new Action work', async (t) => {
  const held = deferred<Decision>();
  const started = deferred<void>();
  let questions = 0;
  const loom = runtime({
    gateway: async (q) => {
      if ('most' in q.options) {
        if (++questions === 1) {
          started.resolve();
          return held.promise;
        }
        return decision('most');
      }
      if ((q.state as { text: string }).text === 'Which has the most lines?') return decision('compare');
      return route(q);
    },
  });
  t.after(() => loom.close());
  loom.submit(chat('initial', 'Inspect Vision'));
  await loom.run();
  loom.submit(chat('query', 'Which has the most lines?'));
  const initial = loom.run();
  await started.promise;
  loom.submit(chat('change', 'Use Glossary for #1 instead'));
  const redirect = loom.run();
  await new Promise<void>((resolve) => setImmediate(resolve));
  held.resolve(decision('most'));
  await Promise.all([initial, redirect]);
  assert.equal(questions, 2);
  assert.equal(loom.snapshot().packets.length, 2);
  assert.match(loom.snapshot().messages.at(-1)!.text, /Glossary had the most/);
});

function manifestText(ref: string) {
  const name = ({ f: 'agentfabric', w: 'weft', g: 'gauge' } as Record<string, string>)[ref];
  return JSON.stringify({ name: '@weave/' + name }, null, 2);
}
function manifestRead(source: string, lines = 3): InvocationOutcome {
  const digest = createHash('sha256').update(manifestText(source)).digest('hex').slice(0, 16);
  return { outcome: 'succeeded', output: { source, line_count: lines, digest } };
}

for (const fault of ['missing', 'wrong count'] as const) {
  test('a manifest with ' + fault + ' evidence cannot be saved and only its branch needs retry', async (t) => {
    const reads: string[] = [];
    let broken = true;
    const loom = runtime({
      reads: { Fabric: 'f', Weft: 'w', Gauge: 'g' },
      manifestText: (ref) => (broken && ref === 'w' && fault === 'missing' ? undefined : manifestText(ref)),
      host: {
        invoke(grant, _operation, inputs) {
          const { source } = inputs as { source: string };
          reads.push(source);
          const lines = broken && source === 'w' && fault === 'wrong count' ? 30 : 3;
          return {
            kind: 'handle',
            action_id: grant!.action_id,
            invocation_id: grant!.action_id,
            implementation_id: 'test',
            result: Promise.resolve(manifestRead(source, lines)),
            requestCancel() {},
          };
        },
      },
    });
    t.after(() => loom.close());
    loom.submit(chat('start', 'Inspect Repository'));
    await loom.run();
    const failed = loom.snapshot().objectives[0]!;
    assert.equal(failed.phase, 'failed');
    assert.deepEqual(
      failed.branches.map((b) => b.status),
      ['completed', 'failed', 'completed'],
    );
    assert.equal(loom.submit({ ...failed, kind: 'save', key: 'save' }).accepted, false);
    broken = false;
    assert.ok(loom.submit({ ...failed, kind: 'retry', key: 'retry' }).accepted);
    await loom.run();
    const repaired = loom.snapshot().objectives[0]!;
    assert.equal(repaired.phase, 'ready');
    assert.equal(repaired.evidence?.lines, 9);
    assert.deepEqual(
      repaired.branches.map((b) => b.evidence?.dependencies),
      [[], [], []],
    );
    assert.deepEqual(reads, ['f', 'w', 'g', 'w']);
  });
}

test('one repository objective joins independently scoped reads, then retries only its failed branch', async (t) => {
  const held = deferred<InvocationOutcome>();
  const calls: string[] = [];
  const loom = runtime({
    manifestText,
    reads: { Fabric: 'f', Weft: 'w', Gauge: 'g' },
    host: {
      invoke(grant, _op, inputs) {
        const { source } = inputs as { source: string };
        calls.push(source);
        const result =
          source === 'w'
            ? held.promise
            : source === 'g' && calls.filter((s) => s === 'g').length === 1
              ? Promise.resolve({ outcome: 'failed', failure: 'unavailable' } as const)
              : Promise.resolve(manifestRead(source));
        return {
          kind: 'handle',
          action_id: grant!.action_id,
          invocation_id: grant!.action_id,
          implementation_id: 'test',
          result,
          requestCancel() {},
        };
      },
    },
  });
  t.after(() => loom.close());
  loom.submit(chat('initial', 'Inspect repository'));
  const running = loom.run();
  await new Promise<void>((r) => setImmediate(r));
  const partial = loom.snapshot().objectives[0]!;
  assert.equal(partial.phase, 'reading');
  assert.deepEqual(
    partial.branches.map((b) => [b.source, b.branch_rev, b.status]),
    [
      ['Fabric', 2, 'completed'],
      ['Weft', 1, 'pending'],
      ['Gauge', 2, 'failed'],
    ],
  );
  assert.equal(loom.snapshot().messages.length, 1);
  assert.equal(loom.submit({ ...partial, kind: 'save', key: 'early' }).accepted, false);
  held.resolve(manifestRead('w'));
  await running;
  const failed = loom.snapshot().objectives[0]!;
  assert.equal(failed.phase, 'failed');
  assert.equal(failed.evidence, undefined);
  assert.equal(loom.submit({ ...partial, kind: 'retry', key: 'old' }).accepted, false);
  assert.equal(loom.submit({ ...failed, kind: 'retry', key: 'again' }).accepted, true);
  await loom.run();
  const finished = loom.snapshot().objectives[0]!;
  assert.equal(finished.phase, 'ready');
  assert.equal(finished.evidence?.lines, 9);
  assert.deepEqual(
    finished.branches.map((b) => b.branch_rev),
    [2, 2, 4],
  );
  assert.deepEqual(calls, ['f', 'w', 'g', 'g']);
});

test('redirecting a repository inspection invalidates every late branch result', async (t) => {
  const held = deferred<InvocationOutcome>();
  const loom = runtime({
    reads: { Fabric: 'f', Weft: 'w', Gauge: 'g', Vision: 'v' },
    host: {
      invoke(grant, _op, inputs) {
        const { source } = inputs as { source: string };
        return {
          kind: 'handle',
          action_id: grant!.action_id,
          invocation_id: grant!.action_id,
          implementation_id: 'test',
          result: source === 'w' ? held.promise : Promise.resolve(success(source)),
          requestCancel() {},
        };
      },
    },
  });
  t.after(() => loom.close());
  loom.submit(chat('initial', 'Inspect repository'));
  const running = loom.run();
  await new Promise<void>((r) => setImmediate(r));
  const pending = loom.snapshot().objectives[0]!;
  assert.ok(loom.submit({ ...pending, kind: 'redirect', source: 'Vision', key: 'edit' }).accepted);
  held.resolve(success('w'));
  await running;
  const current = loom.snapshot().objectives[0]!;
  assert.equal(current.source, 'Vision');
  assert.equal(current.evidence?.lines, 3);
  assert.equal(current.branches.length, 1);
  assert.equal(loom.snapshot().messages.filter((m) => m.from === 'loom').length, 1);
});

test('lost Action wake releases its grant, asks for cancellation and cannot resurrect failed evidence', async (t) => {
  const authority = createGrantAuthority();
  const timeout = new AbortController();
  const held = deferred<InvocationOutcome>();
  const started = deferred<void>();
  let cancelled = 0;
  const loom = runtime({
    authority,
    deadline: (kind) => (kind === 'action' ? timeout.signal : new AbortController().signal),
    host: {
      invoke(grant) {
        assert.ok(grant && authority.markInvoked(grant));
        started.resolve();
        return {
          kind: 'handle',
          action_id: grant.action_id,
          invocation_id: grant.action_id,
          implementation_id: 'test',
          result: held.promise,
          requestCancel() {
            assert.equal(authority.isValid(grant), false);
            cancelled++;
          },
        };
      },
    },
  });
  t.after(() => loom.close());
  loom.submit(chat('initial', 'Inspect Vision'));
  const run = loom.run();
  await started.promise;
  timeout.abort();
  await run;
  assert.equal(cancelled, 1);
  assert.equal(loom.snapshot().objectives[0]!.phase, 'failed');
  assert.match(loom.snapshot().objectives[0]!.failure!, /timed out/i);
  held.resolve(success('v'));
  await loom.run();
  assert.equal(loom.snapshot().objectives[0]!.evidence, undefined);
});

test('a cancelled plan releases the scheduler even when a provider ignores abort', async (t) => {
  const started = deferred<void>();
  let signal: AbortSignal | undefined;
  const loom = runtime({
    gateway: async (q, abort) => {
      if (q.role === 'fast_decision') return route(q);
      signal = abort;
      started.resolve();
      return new Promise<Decision>(() => {});
    },
  });
  t.after(() => loom.close());
  loom.submit(chat('start', 'Inspect Vision'));
  const run = loom.run();
  await started.promise;
  assert.ok(loom.submit({ ...loom.snapshot().objectives[0]!, kind: 'cancel', key: 'cancel' }).accepted);
  await run;
  assert.equal(signal?.aborted, true);
  assert.equal(loom.snapshot().objectives[0]!.phase, 'cancelled');
});

test('aborted classification deadlines count against the bounded retry and escalation policy', async (t) => {
  let calls = 0;
  const loom = runtime({
    deadline: () => AbortSignal.abort(),
    gateway: async (q) => {
      calls++;
      return route(q);
    },
  });
  t.after(() => loom.close());
  loom.submit(chat('start', 'Inspect Vision'));
  await loom.run();
  assert.equal(calls, 0);
  assert.equal(loom.snapshot().outbox[0]?.stalled, true);
});

test('a revoked archive grant leaves the report ready for a fresh approval', async (t) => {
  const authority = createGrantAuthority();
  const issue = authority.issue.bind(authority);
  authority.issue = (fields) => {
    const grant = issue(fields);
    if (fields.operation === 'report.archive') authority.revoke(grant);
    return grant;
  };
  const loom = runtime({
    authority,
    archive: { destination: 'local', check: () => 'unknown' },
    host: {
      invoke(grant, operation) {
        assert.equal(operation, 'source.inspect');
        return {
          kind: 'handle',
          action_id: grant!.action_id,
          invocation_id: 'test',
          implementation_id: 'test',
          result: Promise.resolve(success('v')),
          requestCancel() {},
        };
      },
    },
  });
  t.after(() => loom.close());
  loom.submit(chat('ask', 'Inspect Vision'));
  await loom.run();
  const o = loom.snapshot().objectives[0]!;
  assert.ok(loom.submit({ ...o, kind: 'archive', key: 'approve' }).accepted);
  await loom.run();
  assert.equal(loom.snapshot().objectives[0]?.phase, 'ready');
  assert.match(loom.snapshot().messages.at(-1)!.text, /No archive was written/);
});

test('a lost write acknowledgement revokes the grant and waits for explicit reconciliation', async (t) => {
  const deadline = new AbortController();
  const started = deferred<void>();
  const held = deferred<InvocationOutcome>();
  const authority = createGrantAuthority();
  let cancelled = false;
  let checks = 0;
  let writes = 0;
  let key = '';
  const loom = runtime({
    authority,
    deadline: () => deadline.signal,
    archive: {
      destination: 'local',
      check: () => {
        checks++;
        return 'completed';
      },
    },
    host: {
      invoke(grant, operation, inputs, opts) {
        assert.ok(grant && authority.markInvoked(grant));
        const write = operation === 'report.archive';
        if (write) {
          writes++;
          key = (inputs as { key: string }).key;
          assert.deepEqual(grant.effects, [{ resource: 'local', mode: 'write' }]);
          assert.deepEqual(grant.permissions, grant.effects);
          assert.deepEqual(opts, { invocation_id: key, reject_existing: true });
          started.resolve();
        }
        return {
          kind: 'handle',
          action_id: grant.action_id,
          invocation_id: grant.action_id,
          implementation_id: 'test',
          result: write ? held.promise : Promise.resolve(success('v')),
          requestCancel() {
            cancelled = !authority.isValid(grant);
          },
        };
      },
    },
  });
  t.after(() => loom.close());
  loom.submit(chat('ask', 'Inspect Vision'));
  await loom.run();
  assert.ok(loom.submit({ ...loom.snapshot().objectives[0]!, kind: 'archive', key: 'approve' }).accepted);
  const work = loom.run();
  await started.promise;
  const pending = loom.snapshot().objectives[0]!;
  assert.equal(pending.phase, 'dispatched');
  assert.equal(loom.submit({ ...pending, kind: 'cancel', key: 'late' }).accepted, false);
  deadline.abort();
  await work;
  assert.ok(cancelled);
  held.resolve({ outcome: 'succeeded', output: { receipt: key } });
  await loom.run();
  const o = loom.snapshot().objectives[0]!;
  assert.equal(o.phase, 'uncertain_effect');
  assert.equal(checks, 0);
  assert.ok(loom.submit({ ...o, kind: 'reconcile', key: 'verify' }).accepted);
  await loom.run();
  assert.equal(loom.snapshot().objectives[0]?.phase, 'archived');
  assert.equal(checks, 1);
  assert.equal(writes, 1);
});

test('Status during a stalled fence responds immediately without publishing evidence or moving the cursor', async (t) => {
  let calls = 0;
  const loom = runtime({
    gateway: async (q) => {
      calls++;
      if ((q.state as { text: string }).text === 'unclear') throw Error('unavailable');
      return route(q);
    },
  });
  t.after(() => loom.close());
  loom.submit(chat('ask', 'Inspect Vision'));
  await loom.run(false);
  loom.submit(chat('delay', 'unclear'));
  await loom.run();
  const prior = calls;
  loom.submit(chat('status', 'Status'));
  const view = loom.snapshot();
  assert.equal(view.classifiedThrough, 1);
  assert.equal(view.messages.at(-1)!.from, 'loom');
  assert.match(view.messages.at(-1)!.text, /message 2.*stalled/i);
  assert.equal(view.messages.filter((m) => m.state === 'queued').length, 1);
  assert.equal(view.objectives[0]!.phase, 'queued');
  loom.submit({ kind: 'withdraw', key: 'release', seq: 2 });
  await loom.run();
  assert.equal(calls, prior);
  assert.equal(loom.snapshot().classifiedThrough, 4);
  assert.equal(loom.snapshot().messages.filter((m) => m.seq === 3 && m.from === 'loom').length, 1);
});

test('a pipelined cancellation binds only after earlier chat creates its report', async (t) => {
  const asked: string[] = [];
  const loom = runtime({
    gateway: async (q) => {
      asked.push((q.state as { text: string }).text);
      return route(q);
    },
  });
  t.after(() => loom.close());
  loom.submit(chat('a', 'Inspect Vision'));
  loom.submit(chat('b', 'Cancel #1'));
  loom.submit(chat('c', 'Inspect Glossary'));
  await loom.run();
  const view = loom.snapshot();
  assert.equal(view.classifiedThrough, 3);
  assert.deepEqual(
    view.objectives.map((o) => [o.phase, o.watermark]),
    [
      ['cancelled', 2],
      ['ready', 3],
    ],
  );
  assert.deepEqual(asked, ['Inspect Vision', 'Inspect Glossary', 'Inspect Glossary']);
});

test('the delivery gate uses elapsed time and latest focus, never the completion timestamp', async (t) => {
  for (const [elapsed, change, level] of [
    [29999, false, 'converse'],
    [30000, false, 'surface'],
    [1, true, 'surface'],
    [-1, false, 'surface'],
  ] as const) {
    let now = 100;
    const loom = runtime({ now: () => now });
    t.after(() => loom.close());
    loom.submit(chat('one', 'Inspect Vision'));
    await loom.run(false);
    now += elapsed;
    if (change) loom.submit(chat('two', 'Inspect Architecture'));
    await loom.run();
    const view = loom.snapshot();
    assert.equal(view.messages.find((m) => m.seq === 1 && m.from === 'loom')?.attention?.level, level);
    assert.equal(view.objectives[0]?.phase, 'ready');
    if (change) assert.equal(view.messages.at(-1)?.attention?.level, 'converse');
  }
});

test('clarifications share a prompt budget, hard failures stay prominent and no delivery repeats', async (t) => {
  const loom = runtime({ gateway: async (q) => decision('redirect' in q.options ? 'inspect' : 'clarify') });
  t.after(() => loom.close());
  loom.submit(chat('one', 'Inspect Vision and Architecture'));
  await loom.run();
  await loom.run();
  const prompts = loom.snapshot().messages.filter((m) => m.from === 'loom');
  assert.deepEqual(
    prompts.map((m) => m.attention?.level),
    ['converse', 'surface'],
  );
  assert.ok(loom.snapshot().objectives.every((o) => o.phase === 'failed'));
  const blocked = runtime({ reads: {} });
  t.after(() => blocked.close());
  blocked.submit(chat('fail', 'Inspect Vision'));
  await blocked.run();
  assert.equal(blocked.snapshot().messages.at(-1)?.attention?.level, 'interrupt');
});

test('numbered comparison ignores cancellation and creation of unrelated reports while the Orchestrator is busy', async (t) => {
  const started = deferred<void>();
  const answer = deferred<Decision>();
  let calls = 0;
  const loom = runtime({
    gateway: async (q) => {
      if ('most' in q.options) {
        calls++;
        started.resolve();
        return answer.promise;
      }
      const { text } = q.state as { text: string };
      return text.includes('most') ? decision('compare') : route(q);
    },
  });
  t.after(() => loom.close());
  loom.submit(chat('begin', 'Inspect Vision and Architecture and Glossary'));
  await loom.run();
  loom.submit(chat('q', 'Which has the most lines, #1 or #3?'));
  const work = loom.run();
  await started.promise;
  const other = loom.snapshot().objectives[1]!;
  assert.ok(loom.submit({ ...other, key: 'close', kind: 'cancel' }).accepted);
  loom.submit(chat('new', 'Inspect Architecture'));
  const concurrent = loom.run();
  await new Promise<void>((resolve) => setImmediate(resolve));
  answer.resolve(decision('most'));
  await Promise.all([work, concurrent]);
  assert.equal(calls, 1);
  const reply = loom.snapshot().messages.find((m) => m.seq === 2 && m.from === 'loom')!;
  assert.deepEqual(
    reply.scope.map((s) => s.id),
    [1, 3],
  );
  assert.doesNotMatch(reply.text, /Architecture/);
  assert.equal(reply.state, 'delivered');
});

test('routing and planning have independent limits across simultaneous wakes, and a cancelled queued plan never starts', async (t) => {
  const routes = deferred<void>();
  const plans = deferred<void>();
  const active = { route: 0, plan: 0 };
  const peak = { route: 0, plan: 0 };
  const planned: string[] = [];
  const loom = runtime({
    gateway: async (q) => {
      const kind = 'redirect' in q.options ? 'route' : 'plan';
      if (kind === 'plan') planned.push((q.state as { text: string }).text);
      peak[kind] = Math.max(peak[kind], ++active[kind]);
      await (kind === 'route' ? routes : plans).promise;
      active[kind]--;
      return decision('inspect');
    },
  });
  t.after(() => loom.close());
  for (let i = 1; i <= 12; i++) loom.submit(chat('ask' + i, 'Inspect Vision request ' + i));
  const work = Promise.all([loom.run(), loom.run(), loom.run()]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(active.route, 4);
  routes.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const pending = loom.snapshot();
  assert.equal(pending.classifiedThrough, 12);
  assert.equal(active.plan, 4);
  assert.equal(pending.objectives.length, 12);
  loom.submit(chat('cancel', 'Cancel #11'));
  loom.submit(chat('next', 'Inspect Architecture'));
  const more = loom.run();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(loom.snapshot().classifiedThrough, 14);
  assert.equal(active.plan, 4);
  plans.resolve();
  await Promise.all([work, more]);
  assert.deepEqual(peak, { route: 4, plan: 4 });
  assert.equal(planned.includes('Inspect Vision request 11'), false);
  assert.equal(planned.length, 12);
  assert.equal(loom.snapshot().objectives.filter((o) => o.phase === 'ready').length, 12);
});

test('bounded Action execution releases capacity after cancellation even if the host ignores abort', async (t) => {
  const held = deferred<InvocationOutcome>();
  const started: string[] = [];
  let cancelled = 0;
  const loom = runtime({
    host: {
      invoke(grant) {
        started.push(grant!.action_id);
        return {
          kind: 'handle',
          action_id: grant!.action_id,
          invocation_id: grant!.action_id,
          implementation_id: 'slow-host',
          result: held.promise,
          requestCancel() {
            cancelled++;
          },
        };
      },
    },
  });
  t.after(() => loom.close());
  for (let i = 1; i <= 9; i++) loom.submit(chat('read' + i, 'Inspect Vision'));
  const work = loom.run();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(started.length, 6);
  loom.submit(chat('stop', 'Cancel #1'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(cancelled, 1);
  assert.equal(started.length, 7);
  loom.submit(chat('queued', 'Cancel #9'));
  held.resolve(success('v'));
  await work;
  assert.equal(started.length, 8);
  assert.equal(loom.snapshot().objectives.filter((o) => o.phase === 'ready').length, 7);
});

test('read-only comparison slots stay bounded and a new report cannot invalidate an unqualified comparison', async (t) => {
  const held = deferred<void>();
  let running = 0,
    peak = 0,
    calls = 0;
  const loom = runtime({
    gateway: async (q) => {
      if ('most' in q.options) {
        calls++;
        peak = Math.max(peak, ++running);
        await held.promise;
        running--;
        return decision('most');
      }
      if ((q.state as { text: string }).text.includes('most')) return decision('compare');
      return route(q);
    },
  });
  t.after(() => loom.close());
  loom.submit(chat('first', 'Inspect Vision and Architecture'));
  await loom.run();
  for (let i = 0; i < 4; i++) loom.submit(chat('question' + i, 'Which has the most lines?'));
  const comparing = loom.run();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(running, 2);
  loom.submit(chat('added', 'Inspect Glossary'));
  const planning = loom.run();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(loom.snapshot().objectives[2]?.phase, 'ready');
  held.resolve();
  await Promise.all([planning, comparing]);
  assert.equal(peak, 2);
  assert.equal(calls, 4);
  const answers = loom.snapshot().messages.filter((m) => m.from === 'loom' && m.text.includes('had the most'));
  assert.equal(answers.length, 4);
  for (const answer of answers)
    assert.deepEqual(
      answer.scope.map((s) => s.id),
      [1, 2],
    );
});

test('an abort inside host invocation revokes before handle return and tolerates a broken cancel hook', async (t) => {
  const authority = createGrantAuthority();
  const deadline = new AbortController();
  const events: string[] = [];
  const loom = runtime({
    authority,
    deadline: (kind) => (kind === 'action' ? deadline.signal : new AbortController().signal),
    host: {
      invoke(grant) {
        assert.ok(grant && authority.markInvoked(grant));
        deadline.abort();
        events.push(authority.isValid(grant) ? 'valid' : 'revoked');
        return {
          kind: 'handle',
          action_id: grant.action_id,
          invocation_id: grant.action_id,
          implementation_id: 'test',
          result: Promise.resolve(success('v')),
          requestCancel() {
            events.push('cancel');
            throw Error('broken cancel hook');
          },
        };
      },
    },
  });
  t.after(() => loom.close());
  loom.submit(chat('initial', 'Inspect Vision'));
  await loom.run();
  assert.deepEqual(events, ['revoked', 'cancel']);
  assert.equal(loom.snapshot().objectives[0]?.phase, 'failed');
});

test('a later cancellation during group routing prevents every replacement in the older correction', async (t) => {
  const held = deferred<Decision>();
  const started = deferred<void>();
  const loom = runtime({
    gateway: async (q, signal) => {
      if ('redirect' in q.options && (q.state as { text: string }).text.includes('#')) {
        started.resolve();
        return held.promise;
      }
      return route(q, signal);
    },
  });
  t.after(() => loom.close());
  loom.submit(chat('start', 'Inspect Vision and Architecture'));
  await loom.run();
  loom.submit(chat('edit', 'Use Glossary for #1 and #2 instead'));
  const work = loom.run();
  await started.promise;
  loom.submit(chat('cancel', 'Cancel #2'));
  held.resolve(decision('redirect'));
  await work;
  const state = loom.snapshot();
  assert.equal(state.outbox[1]?.stalled, true);
  assert.deepEqual(
    state.objectives.map((o) => [o.source, o.phase]),
    [
      ['Vision', 'ready'],
      ['Architecture', 'cancelled'],
    ],
  );
  assert.equal(state.packets.length, 2);
});

test('a blocked plan after a three-report correction leaves both siblings free to finish', async (t) => {
  const held = deferred<Decision>();
  let assigned = 0;
  const loom = runtime({
    gateway: async (q, signal) => {
      if (!('redirect' in q.options) && (q.state as { text: string }).text.includes('#')) {
        assigned++;
        if (assigned === 2) return held.promise;
        if (assigned === 3) return decision('clarify');
      }
      return route(q, signal);
    },
  });
  t.after(() => loom.close());
  loom.submit(chat('start', 'Inspect Vision and Architecture and Repository'));
  await loom.run();
  loom.submit(chat('edit', 'Please use Glossary for reports #1, #2, and #3 instead'));
  const work = loom.run();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(
    loom.snapshot().objectives.map((o) => o.phase),
    ['ready', 'planning', 'failed'],
  );
  loom.submit(chat('cancel', 'Cancel #2'));
  await work;
  held.resolve(decision('inspect'));
  await loom.run();
  assert.deepEqual(
    loom.snapshot().objectives.map((o) => [o.source, o.phase]),
    [
      ['Glossary', 'ready'],
      ['Glossary', 'cancelled'],
      ['Glossary', 'failed'],
    ],
  );
});

test('contradictory checks cannot clear uncertainty or mint a new approval', async (t) => {
  let stopped = false;
  const loom = runtime({
    archive: {
      destination: 'local',
      confirmedStop: () => stopped,
      check: () => (stopped ? 'completed' : 'not_committed'),
    },
    host: {
      invoke(grant, operation) {
        const result: InvocationOutcome =
          operation === 'source.inspect' ? success('v') : { outcome: 'uncertain', reason: 'lost reply' };
        return {
          kind: 'handle',
          action_id: grant!.action_id,
          invocation_id: grant!.action_id,
          implementation_id: 'test',
          result: Promise.resolve(result),
          requestCancel() {},
        };
      },
    },
  });
  t.after(() => loom.close());
  loom.submit(chat('start', 'Inspect Vision'));
  await loom.run();
  const report = () => loom.snapshot().objectives[0]!;
  assert.ok(loom.submit({ ...report(), kind: 'archive', key: 'archive' }).accepted);
  await loom.run();
  for (const key of ['without-proof', 'conflicting-proof']) {
    stopped = key === 'conflicting-proof';
    assert.ok(loom.submit({ ...report(), kind: 'reconcile', key }).accepted);
    await loom.run();
    assert.equal(report().phase, 'uncertain_effect');
    assert.equal(loom.submit({ ...report(), kind: 'archive', key: 'again-' + key }).accepted, false);
  }
});

test('read grant issuance faults are branch-local and protected host errors stay outside the log', async (t) => {
  const authority = createGrantAuthority();
  const issue = authority.issue.bind(authority);
  authority.issue = (fields) => {
    if (fields.action_id.endsWith('Vision')) throw Error('private grant material');
    return issue(fields);
  };
  const loom = runtime({
    authority,
    host: {
      invoke(grant, operation, inputs) {
        assert.ok(grant && authority.markInvoked(grant));
        const { source } = inputs as { source: string };
        if (source === 'a') return { kind: 'rejected', code: 'DENIED', reason: 'private rejection reason' };
        return {
          kind: 'handle',
          action_id: grant.action_id,
          invocation_id: grant.action_id,
          implementation_id: 'test',
          result: Promise.resolve(success(source)),
          requestCancel() {},
        };
      },
    },
  });
  t.after(() => loom.close());
  loom.submit(chat('inspect', 'Inspect Vision and Architecture and Glossary'));
  await loom.run();
  const state = loom.snapshot();
  assert.deepEqual(
    state.objectives.map((o) => o.phase),
    ['failed', 'failed', 'ready'],
  );
  assert.match(state.objectives[0]!.failure!, /grant/i);
  assert.match(state.objectives[1]!.failure!, /denied/i);
  assert.doesNotMatch(JSON.stringify([state, loom.decisions()]), /private/);
});

for (const fault of ['issue', 'validation', 'broaden', 'identity', 'stop', 'fence'] as const) {
  test('archive preflight prevents dispatch when grant handling encounters ' + fault, async (t) => {
    const authority = createGrantAuthority();
    const issue = authority.issue.bind(authority);
    const valid = authority.isValid.bind(authority);
    let attempts = 0;
    let writes = 0;
    let candidate: ReturnType<typeof issue> | undefined;
    const loom = runtime({
      authority,
      archive: { destination: 'local', check: () => 'completed' },
      host: {
        invoke(grant, operation, input) {
          if (operation === 'report.archive') writes++;
          assert.ok(grant && authority.markInvoked(grant));
          return {
            kind: 'handle',
            action_id: grant.action_id,
            invocation_id: grant.action_id,
            implementation_id: 'test',
            result: Promise.resolve(success((input as { source: string }).source)),
            requestCancel() {},
          };
        },
      },
    });
    t.after(() => loom.close());
    authority.issue = (fields) => {
      if (fields.operation !== 'report.archive') return issue(fields);
      attempts++;
      if (fault === 'issue') throw Error('secret failure');
      if (fault === 'broaden')
        return (candidate = issue({
          ...fields,
          permissions: [...fields.permissions, { resource: 'other', mode: 'write' }],
        }));
      if (fault === 'identity') return (candidate = issue({ ...fields, action_id: 'other' }));
      return (candidate = issue(fields));
    };
    authority.isValid = (grant) => {
      if (grant?.operation === 'report.archive') {
        if (fault === 'validation') throw Error('secret failure');
        if (fault === 'stop') loom.submit(chat('stop', 'Stop'));
        if (fault === 'fence' && attempts === 1) loom.submit(chat('change', 'Use Glossary for #1 instead'));
      }
      return valid(grant);
    };
    loom.submit(chat('initial', 'Inspect Vision and Architecture'));
    await loom.run();
    loom.submit({ ...loom.snapshot().objectives[0]!, kind: 'archive', key: 'approval' });
    await loom.run();
    const state = loom.snapshot();
    assert.equal(writes, 0);
    assert.equal(attempts, 1);
    if (candidate) assert.equal(valid(candidate), false);
    assert.deepEqual(
      state.objectives.map((o) => o.phase),
      ['ready', 'ready'],
    );
    assert.equal(state.objectives[0]!.source, fault === 'fence' ? 'Glossary' : 'Vision');
    assert.doesNotMatch(JSON.stringify(state), /secret failure/);
  });
}

test('a read authority cannot substitute a write effect in the requested scope', async (t) => {
  const authority = createGrantAuthority();
  const issue = authority.issue.bind(authority);
  authority.issue = (fields) => {
    const changed = issue(fields);
    Object.assign(changed.effects[0]!, { mode: 'write' });
    return changed;
  };
  let invocations = 0;
  const loom = runtime({
    authority,
    host: {
      invoke() {
        invocations++;
        throw Error('unexpected host call');
      },
    },
  });
  t.after(() => loom.close());
  loom.submit(chat('inspect', 'Inspect Vision'));
  await loom.run();
  assert.equal(invocations, 0);
  assert.equal(loom.snapshot().objectives[0]?.phase, 'failed');
  assert.match(loom.snapshot().objectives[0]!.failure!, /grant/i);
});

test('a suppressed first failure or a different failure cause still warrants a new interruption', async (t) => {
  const reads: { Vision?: string } = {};
  const loom = runtime({
    reads: {
      Vision: () => {
        if (!reads.Vision) throw Error('file missing');
        return reads.Vision;
      },
    },
    host: {
      invoke() {
        return { kind: 'rejected', code: 'DENIED', reason: 'private' };
      },
    },
  });
  t.after(() => loom.close());
  loom.submit(chat('ask', 'Inspect Vision'));
  await loom.run(false);
  const retry = async (key: string) => {
    assert.ok(loom.submit({ ...loom.snapshot().objectives[0]!, kind: 'retry', key }).accepted);
    await loom.run();
    return loom.decisions().attention.at(-1)?.level;
  };
  assert.equal(await retry('first-visible'), 'interrupt');
  assert.equal(await retry('same'), 'surface');
  reads.Vision = 'v';
  assert.equal(await retry('different'), 'interrupt');
  assert.equal(await retry('same-denial'), 'surface');
});
