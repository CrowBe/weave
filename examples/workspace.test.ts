import { subq } from '@weave/gateway';
import { evaluateAttention } from './attention-eval.ts';
import { validate as validateGauge } from '@weave/gauge';
import { weftLines } from './decisions.ts';
import type { DecisionLedger } from '@weave/weave';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { validateRecord, type WeftRecord } from '@weave/weft';
import type { Workspace } from '@weave/tapestry';
import { workspace, fixture } from './inspection.ts';
import { serve, liveCallLimit } from './workspace.ts';

test('HTTP → Outbox → two Fabric inspections → redirect → grounded answer → revisioned save/cancel → restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-http-'));
  const db = join(dir, 'workspace.sqlite');
  let server = serve(db);
  const stop = async () => {
    const closed = once(server, 'close');
    server.close();
    await closed;
  };
  t.after(async () => {
    if (server.listening) await stop();
    rmSync(dir, { recursive: true, force: true });
  });
  async function start() {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    return 'http://127.0.0.1:' + address.port;
  }
  let origin = await start();
  const post = (data: unknown) =>
    fetch(origin + '/outbox', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
  const read = async () => (await (await fetch(origin + '/state')).json()) as Workspace;
  assert.match(await (await fetch(origin)).text(), /Attention Deck/);
  for (const url of ['/client.js', '/app.js', '/style.css']) assert.equal((await fetch(origin + url)).status, 200);
  assert.equal((await fetch(origin + '/state', { headers: { Origin: 'https://example.org' } })).status, 403);
  assert.equal((await post({ kind: 'save', key: 'forged' })).status, 400);
  const input = { key: 'one', kind: 'chat', text: 'Inspect Vision and Architecture' };
  const receipts = await Promise.all([post(input), post(input)]);
  for (const res of receipts) assert.deepEqual(await res.json(), { seq: 1, accepted: true });
  const before = await read();
  const ledger = async () => {
    const response = await fetch(origin + '/decisions.json');
    assert.equal(response.status, 200);
    return (await response.json()) as DecisionLedger;
  };
  const original = await ledger();
  assert.equal(original.snapshots.length, 3);
  assert.equal(original.snapshots[0]!.role, 'fast_decision');
  assert.deepEqual(original.snapshots[0]!.objectives, []);
  assert.equal(original.snapshots[2]!.assignment, 'Architecture');
  assert.equal(original.corrections.length, 0);
  assert.doesNotMatch(
    JSON.stringify(original),
    /Inspect Vision|ref_\d|invocation_id|instructions|inputTokens|outputTokens/,
  );
  assert.deepEqual(
    before.cards.map((c) => c.source),
    ['Vision', 'Architecture'],
  );
  assert.ok(before.cards.every((c) => c.canSave && c.evidence?.digest.length === 16));
  assert.doesNotMatch(JSON.stringify(before), /ref_\d|action_id|invocation_id/);
  assert.equal((await fetch(origin + '/reports/1')).status, 404);
  const [{ id, rev, watermark }, old] = [before.cards[0]!, before.cards[1]!] as const;
  await post({ kind: 'chat', key: 'two', text: 'Use Glossary for #2 instead' });
  assert.equal(
    (await post({ kind: 'save', key: 'stale', id: old.id, rev: old.rev, watermark: old.watermark })).status,
    409,
  );
  await post({ kind: 'chat', key: 'question', text: 'Which has the most lines?' });
  const current = await read();
  const second = current.cards[1]!;
  assert.deepEqual(
    second.history.map((p) => p.source),
    ['Architecture', 'Glossary'],
  );
  assert.ok(current.chat.some((m) => m.corrects === 1));
  assert.ok(current.chat.at(-1)?.text.includes('(' + Math.max(...current.cards.map((c) => c.evidence!.lines)) + ')'));
  const save = { kind: 'save', key: 'save', id, rev, watermark };
  const outcomes = await Promise.all([post(save), post({ ...save, key: 'other-device' })]);
  assert.deepEqual(outcomes.map((r) => r.status).sort(), [202, 409]);
  assert.equal(
    (await post({ kind: 'cancel', key: 'cancel', id: 2, rev: second.rev, watermark: second.watermark })).status,
    202,
  );
  const end = await read();
  assert.deepEqual(
    end.cards.map((c) => c.status),
    ['saved', 'cancelled'],
  );
  assert.equal((await fetch(origin + '/reports/2')).status, 404);
  const edited = await ledger();
  assert.deepEqual(edited.snapshots.slice(0, 3), original.snapshots);
  assert.equal(edited.corrections[0]!.supersedes, 1);
  assert.equal(edited.corrections[0]!.report, 2);
  assert.doesNotMatch(JSON.stringify(edited.snapshots), /Glossary for|Which has|correction|choice|elapsed|outcome/);
  const lines = async () => await (await fetch(origin + '/decisions.jsonl')).text();
  const trace = await lines();
  const records = trace
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as WeftRecord);
  assert.equal(records.filter((r) => r.kind === 'inference.attempt').length, edited.results.length);
  for (const [index, r] of records.entries()) {
    assert.deepEqual(validateRecord(r), { ok: true });
    assert.equal(r.trace_id, edited.trace_id);

    assert.equal(r.sequence, index);
    if (r.kind === 'inference.attempt') assert.equal(r.fields.spent_micros, 0);
  }
  await stop();
  server = serve(db);
  origin = await start();
  assert.deepEqual(await read(), end);
  assert.deepEqual(await ledger(), edited);
  assert.equal(await lines(), trace);
  assert.deepEqual(await (await fetch(origin + '/reports/1')).json(), {
    report: 1,
    source: 'Vision',
    evidence: before.cards[0]!.evidence,
    history: before.cards[0]!.history,
  });
  assert.equal((await post(input)).status, 202);
  assert.deepEqual(await read(), end);
});

test('exclusive writer, capture before acknowledgement, recover pending input and replay without inference or execution', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-restart-'));
  const path = join(dir, 'log.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = workspace(path);
  assert.throws(() => workspace(path), /locked/);
  first.port.write({ kind: 'chat', key: 'first', text: 'Inspect Vision and Glossary' });
  assert.equal(first.host.invocations.length, 0);
  first.loom.close();
  const second = workspace(path, fixture, () => 10);
  await second.loom.run(false);
  assert.deepEqual(
    second.host.invocations.map((i) => i.operation),
    ['source.inspect', 'source.inspect'],
  );
  assert.ok(second.port.read().cards.every((c) => !c.evidence && !c.canSave));
  second.loom.close();
  let called = false;
  const third = workspace(path, async () => {
    called = true;
    throw new Error();
  });
  await third.loom.run();
  assert.equal(called, false);
  assert.deepEqual(third.host.invocations, []);
  assert.ok(third.port.read().cards.every((c) => c.canSave));
  third.loom.close();
});

test('interrupted orchestration consumes its reservation and surfaces a failure on recovery', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-interrupted-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'events.sqlite');
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let signal!: () => void;
  const started = new Promise<void>((resolve) => {
    signal = resolve;
  });
  const first = workspace(
    path,
    async (q) => {
      if (q.role === 'orchestrator') {
        signal();
        await hold;
      }
      return fixture(q);
    },
    () => 1,
  );
  first.port.write({ kind: 'chat', key: 'request', text: 'Inspect Vision' });
  const run = first.loom.run();
  await started;
  first.loom.close();
  release();
  await run;
  let calls = 0;
  const second = workspace(
    path,
    async (q) => {
      calls++;
      return fixture(q);
    },
    () => 2,
  );
  await second.loom.run();
  assert.equal(calls, 0);
  assert.equal(second.port.read().cards[0]?.status, 'failed');
  const after = second.port.decisions();
  assert.equal(after.results.at(-1)?.disposition, 'uncertain');
  assert.equal(after.results.at(-1)?.elapsed_ms, null);
  const last = JSON.parse(weftLines(after).trim().split('\n').at(-1)!);
  assert.equal(last.fields.disposition, 'uncertain');
  assert.equal('latency_ms' in last.fields, false);
  assert.equal('spent_micros' in last.fields, false);
  assert.equal(second.host.invocations.length, 0);
  second.loom.close();
});

test('defer and reopen survive restart without saving or granting any capability', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-cards-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'workspace.sqlite');
  const first = workspace(path, fixture, () => 1);
  first.port.write({ kind: 'chat', key: 'initial', text: 'Inspect Vision and Glossary' });
  await first.loom.run();
  const [report, sibling] = first.port.read().cards;
  assert.ok(report?.canSave && sibling);
  const seen = { ...report, kind: 'seen', key: 'seen' } as const;
  assert.equal(first.port.write(seen).accepted, true);
  const reviewed = first.port.read().cards[0]!;
  assert.ok(reviewed.seen && reviewed.canSave);
  assert.equal(first.port.write({ ...report, kind: 'save', key: 'old' }).accepted, false);
  const defer = { ...reviewed, kind: 'defer', key: 'later' } as const;
  assert.equal(first.port.write(defer).accepted, true);
  const later = first.port.read().cards[0]!;
  assert.ok(later.deferred && !later.canSave);
  assert.equal(later.responsible_party, 'user');
  assert.equal(first.port.write({ ...later, kind: 'save', key: 'premature' }).accepted, false);
  assert.deepEqual(first.port.read().cards[1], sibling);
  first.loom.close();
  const second = workspace(path, fixture, () => 2);
  t.after(() => second.loom.close());
  assert.deepEqual(second.port.read().cards[0], later);
  assert.equal(second.port.write(defer).seq, later.watermark);
  assert.equal(second.port.write({ ...later, kind: 'reopen', key: 'review' }).accepted, true);
  const current = second.port.read().cards[0]!;
  assert.ok(!current.deferred && current.canSave);
  assert.deepEqual(current.evidence, report.evidence);
  assert.equal(second.port.write({ ...current, kind: 'save', key: 'approved' }).accepted, true);
  assert.equal(second.port.write({ ...current, kind: 'cancel', key: 'late' }).accepted, false);
  await second.loom.run();
  assert.equal(second.host.invocations.length, 0);
});

test('card redirects and undo append lineage, reject forged sources and supersede delivered evidence', async (t) => {
  const { port, loom, host } = workspace(':memory:', fixture, () => 1);
  t.after(() => loom.close());
  port.write({ kind: 'chat', key: 'one', text: 'Inspect Vision' });
  await loom.run();
  const card = () => port.read().cards[0]!;
  const original = card();
  const change = { ...original, kind: 'redirect', source: 'Glossary', key: 'redirect' } as const;
  assert.throws(() => port.write({ ...change, source: '../../secret' } as unknown as typeof change), /Invalid/);
  assert.equal(port.write(change).accepted, true);
  assert.equal(port.write({ ...original, kind: 'save', key: 'stale' }).accepted, false);
  assert.throws(() => port.write({ ...change, source: 'Architecture' }), /Conflicting/);
  await loom.run();
  assert.equal(card().source, 'Glossary');
  assert.equal(card().undoSource, 'Vision');
  assert.ok(port.read().chat.some((line) => line.corrects === 1));
  const undo = card().undoSource;
  assert.ok(undo === 'Vision');
  assert.equal(port.write({ ...card(), kind: 'redirect', source: undo, key: 'undo' }).accepted, true);
  await loom.run();
  assert.deepEqual(
    card().history.map((p) => p.source),
    ['Vision', 'Glossary', 'Vision'],
  );
  assert.equal(card().status, 'ready');
  assert.ok(host.invocations.every((i) => i.operation === 'source.inspect'));
});

test('repository report reads three registered package manifests and replays only unfinished branches', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-branches-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'workspace.sqlite');
  const first = workspace(path, fixture, () => 1);
  const release = first.host.release.bind(first.host);
  let resume!: () => void;
  first.host.release = (id) => {
    if (first.host.invocations.length === 2) resume = () => release(id);
    else release(id);
  };
  first.port.write({ kind: 'chat', key: 'start', text: 'Inspect repository' });
  const running = first.loom.run();
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(first.host.invocations.length, 3);
  const partial = first.port.read().cards[0]!;
  assert.equal(partial.canSave, false);
  assert.equal(partial.branches.filter((b) => b.status === 'completed').length, 2);
  assert.equal(partial.branches.find((b) => b.source === 'Weft')!.responsible_party, 'action');
  first.loom.close();
  resume();
  await running;
  const second = workspace(path, fixture, () => 2);
  t.after(() => second.loom.close());
  await second.loom.run();
  assert.equal(second.host.invocations.length, 1);
  const report = second.port.read().cards[0]!;
  assert.ok(report.canSave);
  assert.equal(
    report.evidence!.lines,
    report.branches.reduce((sum, b) => sum + b.evidence!.lines, 0),
  );
  assert.ok(report.branches.every((b) => b.status === 'completed' && b.evidence));
  assert.doesNotMatch(JSON.stringify(report), /ref_\d|action_id|invocation_id/);
});

test('direct dependency Q&A is scoped to delivered, digest-bound repository evidence', async (t) => {
  let calls = 0;
  const { loom, port, host } = workspace(
    ':memory:',
    async (q) => {
      calls++;
      return fixture(q);
    },
    () => 1,
  );
  t.after(() => loom.close());
  const ask = async (key: string, text: string) => {
    port.write({ kind: 'chat', key, text });
    await loom.run();
    return port.read().chat.at(-1)!;
  };
  assert.match((await ask('empty', 'Which packages depend on Weft?')).text, /Inspect repository/);
  assert.equal(calls, 0);
  await ask('repo', 'Inspect repository');
  const before = calls;
  const report = port.read().cards[0]!;
  assert.deepEqual(
    report.branches.map((b) => b.evidence?.dependencies),
    [['AgentSOP'], [], ['Weft']],
  );
  const answer = await ask('who', 'Which packages depend on Weft?');
  assert.match(answer.text, /Gauge/);
  assert.deepEqual(answer.reports, [1]);
  assert.match((await ask('what', 'What does Fabric depend on?')).text, /AgentSOP/);
  assert.equal(before, calls);
  assert.equal(host.invocations.length, 3);
  await ask('redirect', 'Use Vision for #1 instead');
  assert.ok(port.read().chat.some((m) => m.corrects === answer.seq));
  assert.match((await ask('gone', 'Which packages depend on Weft?')).text, /Inspect repository/);
});

test('only a current, explicit approval creates one byte-matched Fabric archive', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-archive-'));
  const db = join(dir, 'workspace.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { loom, port, host } = workspace(db, fixture, () => 1);
  t.after(() => loom.close());
  port.write({ kind: 'chat', key: 'ask', text: 'Inspect repository' });
  await loom.run();
  const initial = port.read().cards[0]!;
  assert.ok(initial.canArchive);
  const approve = { ...initial, kind: 'archive', key: 'approve' } as const;
  assert.ok(port.write(approve).accepted);
  assert.equal(port.write({ ...approve, key: 'other-device' }).accepted, false);
  assert.equal(host.invocations.filter((i) => i.operation === 'report.archive').length, 0);
  await loom.run();
  assert.equal(port.read().cards[0]!.status, 'archived');
  assert.ok(port.write(approve).accepted);
  await loom.run();
  assert.equal(host.invocations.filter((i) => i.operation === 'report.archive').length, 1);
  const files = readdirSync(db + '.reports');
  assert.equal(files.length, 1);
  const data = JSON.parse(readFileSync(join(db + '.reports', files[0]!), 'utf8'));
  assert.deepEqual(data.evidence, initial.evidence);
  assert.equal(data.entries.length, 3);
  assert.doesNotMatch(JSON.stringify(data), /ref_\d|invocation_id|Inspect repository/);
});

for (const interrupt of ['before dispatch', 'after write', 'changed file'] as const) {
  test('archive recovery · ' + interrupt, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'archive-recovery-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const db = join(dir, 'workspace.sqlite');
    const first = workspace(db, fixture, () => 1);
    first.port.write({ kind: 'chat', key: 'ask', text: 'Inspect Vision' });
    await first.loom.run();
    const approval = { ...first.port.read().cards[0]!, kind: 'archive', key: 'yes' } as const;
    assert.ok(first.port.write(approval).accepted);
    if (interrupt === 'before dispatch') first.loom.close();
    else {
      const release = first.host.release.bind(first.host);
      first.host.release = (id) => {
        release(id);
        first.loom.close();
      };
      await first.loom.run();
      const [file] = readdirSync(db + '.reports');
      assert.ok(file);
      if (interrupt === 'changed file') writeFileSync(join(db + '.reports', file), 'unrelated bytes');
    }
    const { port, loom, host } = workspace(db, fixture, () => 1);
    t.after(() => loom.close());
    assert.deepEqual(port.write(approval), { seq: 2, accepted: true });
    await loom.run();
    const o = port.read().cards[0]!;
    if (interrupt === 'before dispatch') {
      assert.equal(o.status, 'ready');
      assert.ok(o.canArchive);
      assert.equal(existsSync(db + '.reports'), false);
    } else {
      assert.equal(o.status, 'uncertain_effect');
      assert.ok(o.canReconcile);
      assert.equal(o.responsible_party, 'external');
      for (const kind of ['archive', 'cancel', 'redirect', 'defer', 'save'] as const)
        assert.equal(port.write({ ...o, kind, source: 'Glossary', key: kind }).accepted, false);
      const check = { ...o, kind: 'reconcile', key: 'check' } as const;
      assert.ok(port.write(check).accepted);
      await loom.run();
      assert.equal(port.read().cards[0]?.status, interrupt === 'after write' ? 'archived' : 'uncertain_effect');
      assert.ok(port.write(check).accepted);
      if (interrupt === 'changed file') {
        assert.equal(readFileSync(join(db + '.reports', readdirSync(db + '.reports')[0]!), 'utf8'), 'unrelated bytes');
      }
    }
    assert.equal(host.invocations.length, 0);
  });
}

test('a new input fence, redirect or cancellation before dispatch prevents an approved write', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'archive-fence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'workspace.sqlite');
  const { port, loom, host } = workspace(db, fixture, () => 1);
  t.after(() => loom.close());
  port.write({ kind: 'chat', key: 'ask', text: 'Inspect Vision and Glossary' });
  await loom.run();
  const [first, second] = port.read().cards;
  for (const o of [first!, second!]) assert.ok(port.write({ ...o, kind: 'archive', key: 'approve' + o.id }).accepted);
  const work = loom.run();
  port.write({ kind: 'chat', key: 'change', text: 'Use Architecture for #1 instead' });
  assert.ok(port.write({ ...port.read().cards[1]!, kind: 'cancel', key: 'stop' }).accepted);
  await work;
  assert.equal(port.read().cards[0]?.source, 'Architecture');
  assert.equal(port.read().cards[1]?.status, 'cancelled');
  assert.equal(
    host.invocations.some((i) => i.operation === 'report.archive'),
    false,
  );
  assert.equal(existsSync(db + '.reports'), false);
});

test('an archive directory symlink cannot redirect a write or verification', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'archive-link-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'workspace.sqlite');
  symlinkSync(dir, db + '.reports', 'dir');
  const { port, loom } = workspace(db, fixture, () => 1);
  t.after(() => loom.close());
  port.write({ kind: 'chat', key: 'ask', text: 'Inspect Vision' });
  await loom.run();
  assert.ok(port.write({ ...port.read().cards[0]!, kind: 'archive', key: 'approve' }).accepted);
  await loom.run();
  assert.ok(port.read().cards[0]!.canReconcile);
  assert.ok(port.write({ ...port.read().cards[0]!, kind: 'reconcile', key: 'check' }).accepted);
  await loom.run();
  assert.equal(port.read().cards[0]!.status, 'uncertain_effect');
  assert.equal(
    readdirSync(dir).some((file) => file.endsWith('.json')),
    false,
  );
});

test('stop releases undelivered approvals without cancelling inspections or granting new writes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'archive-stop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'workspace.sqlite');
  const first = workspace(db, fixture, () => 1);
  const { port, loom } = first;
  port.write({ kind: 'chat', key: 'start', text: 'Inspect Vision and Architecture' });
  await loom.run();
  for (const card of port.read().cards) port.write({ ...card, kind: 'archive', key: 'yes' + card.id });
  const write = loom.run();
  const stop = { kind: 'chat', key: 'stop', text: 'Stop!' } as const;
  port.write(stop);
  await write;
  assert.ok(port.read().cards.every((c) => c.status === 'ready' && c.canArchive));
  assert.match(port.read().chat.at(-1)!.text, /2 pending archive approvals/);
  assert.equal(existsSync(db + '.reports'), false);
  const snapshot = port.read();
  loom.close();
  const second = workspace(
    db,
    async () => {
      throw Error('unexpected inference');
    },
    () => 2,
  );
  t.after(() => second.loom.close());
  second.port.write(stop);
  await second.loom.run();
  assert.deepEqual(second.port.read(), snapshot);
  assert.equal(second.host.invocations.length, 0);
});

test('a numbered chat cancellation removes only the named pending approval', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'archive-number-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'workspace.sqlite');
  let calls = 0;
  const { port, loom } = workspace(
    db,
    async (q) => {
      calls++;
      return fixture(q);
    },
    () => 1,
  );
  t.after(() => loom.close());
  port.write({ kind: 'chat', key: 'start', text: 'Inspect Vision and Architecture' });
  await loom.run();
  for (const card of port.read().cards) port.write({ ...card, kind: 'archive', key: 'yes' + card.id });
  const prior = calls;
  port.write({ kind: 'chat', key: 'stop', text: 'Cancel report #2' });
  await loom.run();
  assert.equal(calls, prior);
  assert.deepEqual(
    port.read().cards.map((c) => c.status),
    ['archived', 'cancelled'],
  );
  assert.equal(readdirSync(db + '.reports').length, 1);
  port.write({ kind: 'chat', key: 'late', text: 'Cancel #1' });
  await loom.run();
  assert.match(port.read().chat.at(-1)!.text, /cannot be cancelled/);
  assert.equal(port.read().cards[0]!.status, 'archived');
});

test('decision snapshots redact chat, unrecognized provider labels and errors while preserving retry lineage', async (t) => {
  let attempts = 0;
  const { loom, port } = workspace(
    ':memory:',
    async (q) => {
      if (++attempts < 3) throw Error('private error body');
      return { ...(await fixture(q)), model: 'private arbitrary string' };
    },
    () => 10,
    { traceId: 'test-trace' },
  );
  t.after(() => loom.close());
  port.write({ kind: 'chat', key: 'secret-key', text: 'Inspect Vision with private input' });
  await loom.run();
  const log = port.decisions();
  assert.deepEqual(
    log.snapshots.map((s) => s.attempt),
    [1, 2, 3, 1],
  );
  assert.deepEqual(
    log.snapshots.map((s) => s.previous),
    [null, 0, 1, null],
  );
  const lines = weftLines(log);
  assert.doesNotMatch(JSON.stringify(log) + lines, /private|secret-key|Inspect Vision|spent_micros/);
  const records = lines
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as WeftRecord);
  assert.equal(records.filter((r) => r.kind === 'error').length, 2);
  assert.deepEqual(records.find((r) => r.record_id === 'attempt-2')!.links, [
    { rel: 'retry_of', record_id: 'attempt-1' },
  ]);
  assert.deepEqual(records.find((r) => r.record_id === 'route-2')!.links, [
    { rel: 'supersedes', record_id: 'route-0' },
    { rel: 'caused_by', record_id: 'attempt-1' },
  ]);
  log.snapshots[0]!.options.length = 0;
  assert.ok(port.decisions().snapshots[0]!.options.length);
});

test('quiet review is revisioned and durable, and direct answers and corrections still reach chat', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'attention-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'workspace.sqlite');
  const first = workspace(db, fixture, () => 10);
  const mode = { kind: 'attention', key: 'quiet', mode: 'quiet', rev: 1 } as const;
  assert.ok(first.port.write(mode).accepted);
  assert.ok(first.port.write(mode).accepted);
  assert.equal(first.port.write({ ...mode, key: 'stale', mode: 'normal' }).accepted, false);
  first.port.write({ kind: 'chat', key: 'inspect', text: 'Inspect repository' });
  await first.loom.run();
  const view = first.port.read();
  assert.deepEqual(view.attention, { mode: 'quiet', rev: 2 });
  assert.equal(view.cards[0]?.attention, 'surface');
  assert.equal(view.cards[0]?.status, 'ready');
  assert.ok(view.cards[0]?.canSave);
  assert.equal(view.chat.length, 1);
  first.loom.close();
  const second = workspace(db, fixture, () => 200000);
  t.after(() => second.loom.close());
  await second.loom.run();
  assert.deepEqual(second.port.read(), view);
  const answer = second.port.write({ kind: 'chat', key: 'query', text: 'Which packages depend on Weft?' });
  await second.loom.run();
  assert.match(second.port.read().chat.at(-1)!.text, /Gauge/);
  second.port.write({ kind: 'chat', key: 'redirect', text: 'Use Architecture for #1 instead' });
  await second.loom.run();
  assert.ok(second.port.read().chat.some((m) => m.corrects === answer.seq));
  assert.ok(second.port.write({ kind: 'attention', key: 'normal', mode: 'normal', rev: 2 }).accepted);
  await second.loom.run();
  assert.equal(second.port.read().cards[0]?.attention, 'surface');
});

test('synthetic attention replay is deterministic, informative only, and counts every blocker and prompt', async () => {
  const report = await evaluateAttention();
  assert.deepEqual(await evaluateAttention(), report);
  assert.equal(report.cases.length, 8);
  assert.equal(report.captures.flatMap((c) => c.decisions).length, 10);
  assert.deepEqual(
    report.captures.at(-1)!.decisions.map((d) => d.level),
    ['interrupt', 'surface'],
  );
  for (const result of report.results) {
    assert.deepEqual(validateGauge(result, report.context), { ok: true });
    assert.equal(result.verdict, 'info_only');
    assert.equal(result.split, 'tune');
    const measure = (key: string) => result.measures.find((m) => m.measure === key)!;
    assert.deepEqual(measure('blockers_visible'), { measure: 'blockers_visible', value: 1, n: 4 });
    assert.deepEqual(measure('quiet_violations'), { measure: 'quiet_violations', value: 0, n: 2 });
    assert.equal(measure('chat_prompts').value, result.subject.ref === 'attention-v2' ? 2 : 5);
    assert.equal(measure('interruptions').value, result.subject.ref === 'attention-v2' ? 2 : 3);
    assert.equal(measure('input_tokens').value, 0);
  }
});

test('inspectable Packets preserve source spans, authority and superseded evidence across restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'packet-history-'));
  const db = join(dir, 'workspace.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = workspace(db, fixture, () => 1);
  const { port, loom } = first;
  const text = '🧵 Inspect Vision and Repository for private-project';
  port.write({ kind: 'chat', text, key: 'inspect' });
  await loom.run(false);
  const pending = port.decisions();
  const original = pending.packets[1]!;
  assert.equal(original.id, 2);
  assert.deepEqual(original.basis?.reads, ['Fabric', 'Weft', 'Gauge']);
  assert.equal(original.basis?.authority, 'read');
  assert.equal(original.basis?.origin, 'chat');
  assert.equal(original.basis?.role, 'fast_decision');
  assert.equal(text.slice(...original.basis!.span!), 'Repository');
  assert.equal(pending.evidence.length, 0);
  assert.doesNotMatch(JSON.stringify(pending), /private-project/);
  loom.deliver();
  const before = port.read().cards[1]!;
  assert.equal(before.history[0]?.digest, before.evidence?.digest);
  assert.equal(before.history[0]?.basis?.origin, 'chat');
  assert.ok(port.write({ ...before, kind: 'redirect', key: 'change', source: 'Architecture' }).accepted);
  await loom.run();
  const ledger = port.decisions();
  assert.deepEqual(ledger.packets[1], original);
  assert.equal(ledger.packets[2]?.previous, 1);
  assert.equal(ledger.packets[2]?.basis?.origin, 'card');
  assert.equal(ledger.packets[2]?.basis?.span, undefined);
  assert.deepEqual(
    ledger.evidence.filter((e) => e.report === 2).map((e) => e.packet),
    [1, 2],
  );
  assert.deepEqual(
    port.read().cards[1]?.history.map((h) => h.digest),
    [before.evidence?.digest, port.read().cards[1]?.evidence?.digest],
  );
  assert.doesNotMatch(JSON.stringify(ledger), /private-project|ref_\d|invocation_id/);
  loom.close();
  const restarted = workspace(db, fixture, () => 2);
  t.after(() => restarted.loom.close());
  await restarted.loom.run();
  assert.deepEqual(restarted.port.decisions(), ledger);
  assert.equal(restarted.host.invocations.length, 0);
});

test('a stalled redirect can be resolved once against the current card with a named source', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'resolve-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'workspace.sqlite');
  const first = workspace(db, fixture, () => 1);
  first.port.write({ kind: 'chat', key: 'ask', text: 'Inspect Vision' });
  await first.loom.run();
  const old = first.port.read().cards[0]!;
  first.port.write({ ...old, kind: 'archive', key: 'approve' });
  first.port.write({ kind: 'chat', key: 'unclear', text: 'Use Architecture or Glossary for #1 instead' });
  await first.loom.run();
  const current = first.port.read().cards[0]!;
  assert.deepEqual(current.resolution, { seq: 3, sources: ['Architecture', 'Glossary'] });
  assert.equal(current.status, 'ready');
  assert.equal(current.canArchive, false);
  assert.equal(current.canSave, false);
  const resolve = { ...current, kind: 'resolve', seq: 3, source: 'Glossary', key: 'pick' } as const;
  assert.equal(first.port.write({ ...resolve, key: 'wrong', source: 'Repository' }).accepted, false);
  assert.equal(first.port.write({ ...resolve, key: 'stale', rev: old.rev }).accepted, false);
  assert.ok(first.port.write(resolve).accepted);
  assert.equal(first.port.write({ ...resolve, key: 'second', source: 'Architecture' }).accepted, false);
  first.loom.close();
  const second = workspace(
    db,
    async () => {
      throw Error('unexpected model');
    },
    () => 2,
  );
  t.after(() => second.loom.close());
  assert.ok(second.port.write(resolve).accepted);
  await second.loom.run();
  const view = second.port.read();
  assert.equal(view.pending, 0);
  assert.deepEqual(view.stalled, []);
  assert.equal(view.cards[0]?.source, 'Glossary');
  assert.equal(view.cards[0]?.history.at(-1)?.basis?.resolves, 3);
  assert.deepEqual(view.chat.find((m) => m.from === 'user' && m.seq === 3)?.reports, [1]);
  assert.ok(view.cards[0]?.canArchive);
  assert.deepEqual(
    second.host.invocations.map((i) => i.operation),
    ['source.inspect'],
  );
  assert.equal(existsSync(db + '.reports'), false);
});

test('withdrawal after classification exhaustion cannot silently resume an archive', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stall-expired-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'workspace.sqlite');
  const { loom, port, host } = workspace(
    db,
    async (q) => {
      if ((q.state as { text: string }).text === 'unknown') throw Error('offline');
      return fixture(q);
    },
    () => 1,
  );
  t.after(() => loom.close());
  port.write({ kind: 'chat', key: 'start', text: 'Inspect Vision' });
  await loom.run();
  const card = port.read().cards[0]!;
  port.write({ ...card, kind: 'archive', key: 'yes' });
  port.write({ kind: 'chat', key: 'unknown', text: 'unknown' });
  await loom.run();
  assert.deepEqual(port.read().stalled, [3]);
  assert.equal(port.read().cards[0]?.resolution, undefined);
  assert.ok(port.write({ kind: 'withdraw', key: 'withdraw', seq: 3 }).accepted);
  await loom.run();
  assert.ok(port.read().cards[0]?.canArchive);
  assert.equal(
    host.invocations.some((i) => i.operation === 'report.archive'),
    false,
  );
  assert.equal(existsSync(db + '.reports'), false);
});

test('resolving one fence cannot release later messages or roll back an objective watermark', async (t) => {
  const { loom, port } = workspace(':memory:', fixture, () => 1);
  t.after(() => loom.close());
  port.write({ kind: 'chat', key: 'start', text: 'Inspect Vision' });
  await loom.run();
  port.write({ kind: 'chat', key: 'first', text: 'Use Glossary or Architecture for #1 instead' });
  port.write({ kind: 'chat', key: 'second', text: 'Use Architecture for #1 instead' });
  await loom.run();
  const card = port.read().cards[0]!;
  assert.equal(card.resolution?.seq, 2);
  assert.equal(port.write({ ...card, kind: 'resolve', seq: 3, key: 'jump', source: 'Architecture' }).accepted, false);
  const chosen = port.write({ ...card, kind: 'resolve', seq: 2, key: 'choose', source: 'Glossary' });
  await loom.run();
  assert.equal(port.read().cards[0]?.watermark, chosen.seq);
  assert.equal(port.read().cards[0]?.source, 'Glossary');
  assert.deepEqual(port.read().stalled, [3]);
  assert.equal(port.read().cards[0]?.canSave, false);
  assert.ok(port.write({ kind: 'withdraw', key: 'release', seq: 3 }).accepted);
  await loom.run();
  assert.equal(port.read().cards[0]?.canSave, true);
});

test('rechecking takes a fresh bounded snapshot while preserving the delivered evidence and read policy', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fresh-source-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'VISION.md');
  writeFileSync(file, 'original\n');
  const { loom, port, host } = workspace(':memory:', fixture, () => 1, { traceId: 'fresh', root: dir });
  t.after(() => loom.close());
  port.write({ kind: 'chat', key: 'ask', text: 'Inspect Vision and Glossary' });
  await loom.run();
  const [report, missing] = port.read().cards;
  assert.equal(report?.status, 'ready');
  assert.equal(missing?.status, 'failed');
  assert.ok(report?.canRefresh);
  const old = report.evidence!;
  const requested = port.decisions().snapshots.length;
  writeFileSync(file, 'changed\nsecond line\n');
  assert.deepEqual(port.read().cards[0]?.evidence, old);
  const refresh = { ...report, kind: 'refresh', key: 'fresh' } as const;
  assert.ok(port.write(refresh).accepted);
  assert.equal(port.write({ ...refresh, key: 'stale' }).accepted, false);
  await loom.run();
  const current = port.read().cards[0]!;
  assert.equal(current.evidence!.lines, old.lines + 1);
  assert.notEqual(current.evidence?.digest, old.digest);
  assert.deepEqual(
    current.history.map((p) => p.digest),
    [old.digest, current.evidence?.digest],
  );
  assert.equal(current.history.at(-1)?.basis?.interpretation, 'refresh');
  assert.equal(port.decisions().snapshots.length, requested);
  assert.equal(host.invocations.length, 2);
  assert.ok(port.read().chat.some((m) => m.corrects === 1));
  rmSync(file);
  symlinkSync(join(dir, 'unapproved.txt'), file);
  writeFileSync(join(dir, 'unapproved.txt'), 'do not read');
  assert.ok(port.write({ ...current, kind: 'refresh', key: 'denied' }).accepted);
  await loom.run();
  assert.equal(port.read().cards[0]?.status, 'failed');
  assert.equal(host.invocations.length, 2);
  assert.doesNotMatch(JSON.stringify(port.decisions()), /do not read/);
  rmSync(file);
  writeFileSync(file, 'back\n');
  assert.ok(port.write({ ...port.read().cards[0]!, kind: 'retry', key: 'retry' }).accepted);
  await loom.run();
  assert.equal(port.read().cards[0]?.status, 'ready');
  assert.equal(host.invocations.length, 3);
});

test('a repository refresh updates dependency answers and isolates oversized or malformed sources', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fresh-manifests-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function manifest(name: string, dependencies: Record<string, string>) {
    const folder = join(dir, 'packages', name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'package.json'), JSON.stringify({ name: '@weave/' + name, dependencies }));
  }
  manifest('agentfabric', {});
  manifest('weft', {});
  manifest('gauge', { '@weave/weft': '*' });
  const { loom, port, host } = workspace(':memory:', fixture, () => 1, { traceId: 'fresh-repo', root: dir });
  t.after(() => loom.close());
  const invoke = host.invoke.bind(host);
  let calls = 0;
  host.invoke = (...args) => {
    calls++;
    return invoke(...args);
  };
  port.write({ kind: 'chat', key: 'start', text: 'Inspect repository' });
  await loom.run();
  async function query(key: string) {
    port.write({ kind: 'chat', key, text: 'Which packages depend on Weft?' });
    await loom.run();
    return port.read().chat.at(-1)!.text;
  }
  assert.match(await query('before'), /Gauge/);
  const gauge = join(dir, 'packages', 'gauge', 'package.json');
  writeFileSync(gauge, 'x'.repeat(65537));
  const card = () => port.read().cards[0]!;
  assert.ok(port.write({ ...card(), kind: 'refresh', key: 'reset' }).accepted);
  await loom.run();
  assert.equal(card().status, 'failed');
  assert.equal(calls, 5);
  assert.equal(host.invocations.length, 3); // The two unchanged sources used Fabric's read cache.
  assert.match(await query('unavailable'), /Inspect repository/);
  writeFileSync(gauge, Buffer.from([0xff]));
  port.write({ ...card(), kind: 'retry', key: 'bad' });
  await loom.run();
  assert.equal(card().status, 'failed');
  assert.equal(calls, 5);
  assert.equal(host.invocations.length, 3); // The two unchanged sources used Fabric's read cache.
  manifest('gauge', { '@weave/agentsop': 'untrusted-version' });
  port.write({ ...card(), kind: 'retry', key: 'fixed' });
  await loom.run();
  assert.equal(calls, 6);
  assert.equal(host.invocations.length, 4);
  assert.match(await query('after'), /none among/);
  assert.equal(card().changes?.details.length, 1);
  const attempts = port.decisions().snapshots.length;
  port.write({ kind: 'chat', key: 'changes', text: 'What changed in #1?' });
  await loom.run();
  const result = port.read().chat.at(-1)!;
  assert.match(result.text, /Gauge.*added AgentSOP.*removed Weft/i);
  assert.doesNotMatch(result.text, /untrusted-version|Fabric/);
  assert.equal(port.decisions().snapshots.length, attempts);
  assert.equal(port.decisions().evidence.length, 2);
});

test('HTTP repository walkthrough resolves ambiguity, rechecks evidence, archives once and exports a redacted trace', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'http-repository-'));
  const db = join(dir, 'demo.sqlite');
  const server = serve(db);
  t.after(async () => {
    if (server.listening) {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const origin = 'http://127.0.0.1:' + address.port;
  const get = (path: string) => fetch(origin + path);
  async function write(command: object) {
    const response = await fetch(origin + '/outbox', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(command),
    });
    assert.equal(response.status, 202);
    return (await (await get('/state')).json()) as Workspace;
  }
  function scope(card: Workspace['cards'][number]) {
    const { id, rev, watermark } = card;
    return { id, rev, watermark };
  }
  await write({ kind: 'attention', key: 'pref', rev: 1, mode: 'quiet' });
  const initial = await write({ kind: 'chat', key: 'start', text: 'Inspect Vision for private-work' });
  assert.equal(initial.chat.length, 1);
  const blocked = await write({ kind: 'chat', key: 'fix', text: 'Use Repository or Architecture for #1 instead' });
  const candidate = blocked.cards[0]!;
  assert.ok(candidate.resolution);
  const resolved = await write({
    kind: 'resolve',
    ...scope(candidate),
    seq: candidate.resolution.seq,
    source: 'Repository',
    key: 'select',
  });
  assert.equal(resolved.cards[0]?.branches.length, 3);
  const checked = await write({ kind: 'refresh', ...scope(resolved.cards[0]!), key: 'refresh' });
  const answer = await write({ kind: 'chat', key: 'question', text: 'Which packages depend on Weft?' });
  assert.match(answer.chat.at(-1)!.text, /Gauge/);
  const approval = { kind: 'archive', ...scope(checked.cards[0]!), key: 'write' };
  const final = await write(approval);
  assert.equal(final.cards[0]?.status, 'archived');
  assert.deepEqual(await write(approval), final);
  const files = readdirSync(db + '.reports');
  assert.equal(files.length, 1);
  const receipt = JSON.parse(readFileSync(join(db + '.reports', files[0]!), 'utf8'));
  const report = (await (await get('/reports/1')).json()) as { evidence: unknown };
  assert.deepEqual(report.evidence, receipt.evidence);
  for (const path of ['/decisions.json', '/decisions.jsonl', '/reports/1']) {
    const response = await get(path);
    assert.equal(response.status, 200);
    assert.doesNotMatch(await response.text(), /private-work|ref_\d|invocation_id/);
  }
});

test('a large workspace keeps older targets in bounded Snap and Savant requests and compares all delivered evidence', async (t) => {
  const sent: {
    role: string;
    bytes: number;
    text: string;
    ids: number[];
    total: number;
    omitted: number;
    assignment?: string;
  }[] = [];
  const gateway = subq(
    'offline-test',
    async (url, init) => {
      const raw = String(init.body);
      const body = JSON.parse(raw);
      const fast = url.endsWith('/systemone');
      const state = fast ? body.state : JSON.parse(body.messages[1].content);
      const route = fast || body.response_format?.json_schema.schema.properties.choice.enum.includes('redirect');
      sent.push({
        role: fast ? 'fast_decision' : 'orchestrator',
        bytes: Buffer.byteLength(raw),
        text: state.text,
        ids: state.objectives.map((o: { id: number }) => o.id),
        total: state.total,
        omitted: state.omitted,
        assignment: state.assignment,
      });
      const choice = state.text.includes('instead')
        ? route
          ? 'redirect'
          : 'inspect'
        : state.text.includes('most')
          ? route
            ? 'compare'
            : 'most'
          : 'inspect';
      return Response.json(
        fast
          ? { answers: { route: { type: 'choice', choice } }, usage: { input_tokens: 3, output_tokens: 0 } }
          : {
              choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ choice }) } }],
              usage: { prompt_tokens: 3, completion_tokens: 1 },
            },
      );
    },
    () => new AbortController().signal,
  );
  const { loom, port, host } = workspace(':memory:', gateway, () => 1, { traceId: 'large' });
  t.after(() => loom.close());
  for (let n = 0; n < 70; n++)
    port.write({ kind: 'chat', text: n === 0 ? 'Inspect Architecture' : 'Inspect Vision', key: 'ask' + n });
  await loom.run();
  assert.ok(port.read().cards.every((c) => c.status === 'ready'));
  assert.equal(port.read().cards.length, 70);
  const firstPlan = sent.find((q) => q.assignment === 'Architecture')!;
  assert.ok(firstPlan.ids.includes(1));
  assert.ok(firstPlan.ids.length <= 48);
  assert.equal(firstPlan.omitted, firstPlan.total - firstPlan.ids.length);
  const finalPlan = sent.filter((q) => q.assignment).at(-1)!;
  assert.ok(finalPlan.ids.includes(70));
  assert.equal(finalPlan.total, 70);
  assert.equal(finalPlan.ids.length, 48);
  assert.equal(finalPlan.omitted, 70 - finalPlan.ids.length);
  const reads = host.invocations.length;
  port.write({ kind: 'chat', key: 'compare', text: 'Which has the most lines?' + String.fromCharCode(1).repeat(465) });
  await loom.run();
  const cards = port.read().cards;
  const evidence = cards.map((c) => c.evidence!.lines);
  assert.deepEqual(port.decisions().snapshots.at(-1)?.comparison, {
    selected: 70,
    finished: 70,
    min: Math.min(...evidence),
    max: Math.max(...evidence),
  });
  assert.match(
    port.read().chat.at(-1)!.text,
    new RegExp('\\(' + Math.max(...cards.map((c) => c.evidence!.lines)) + '\\)'),
  );
  assert.equal(host.invocations.length, reads);
  port.write({ kind: 'chat', key: 'redirect', text: 'Use Glossary for #1 instead' });
  await loom.run();
  const redirect = sent.filter((q) => q.text.includes('instead'));
  assert.equal(redirect.length, 2);
  assert.ok(redirect.every((q) => q.ids.includes(1)));
  assert.equal(port.read().cards[0]?.source, 'Glossary');
  assert.ok(sent.every((q) => q.ids.length <= (q.role === 'fast_decision' ? 12 : 48) && q.bytes <= 16384));
  const last = port.decisions().snapshots.at(-1)!;
  assert.equal(last.omitted, 70 - last.objectives.length);
});

test('numbered comparisons bind only the specified delivered reports and never guess a missing target', async (t) => {
  const { loom, port, host } = workspace(':memory:', fixture, () => 1, { traceId: 'scoped' });
  t.after(() => loom.close());
  port.write({ kind: 'chat', key: 'ask', text: 'Inspect Vision and Glossary and Architecture' });
  await loom.run();
  const reads = host.invocations.length;
  const compare = async (key: string, text: string) => {
    port.write({ kind: 'chat', key, text });
    await loom.run();
    return port.read().chat.at(-1)!;
  };
  const reply = await compare('pair', 'Which has more lines, #1 or #2?');
  assert.deepEqual(reply.reports, [1, 2]);
  assert.deepEqual(
    port
      .decisions()
      .snapshots.at(-1)
      ?.objectives.map((o) => o.selected),
    [true, true, false],
  );
  const lines = port
    .read()
    .cards.slice(0, 2)
    .map((c) => c.evidence!.lines);
  assert.ok(reply.text.includes('(' + Math.max(...lines) + ')'));
  assert.equal(host.invocations.length, reads);
  const missing = await compare('missing', 'Which has the most lines, #1 or #909?');
  assert.match(missing.text, /two.*finished reports/i);
  const repeated = await compare('same', 'Which has the most lines, #1 or #1?');
  assert.match(repeated.text, /two.*finished reports/i);
  assert.equal(port.decisions().snapshots.filter((s) => s.task.kind === 'compare').length, 1);
  const other = port.read().cards[2]!;
  port.write({ ...other, kind: 'redirect', key: 'other', source: 'Vision' });
  await loom.run();
  assert.equal(
    port.read().chat.some((m) => m.corrects === reply.seq),
    false,
  );
  port.write({ ...port.read().cards[1]!, kind: 'redirect', key: 'relevant', source: 'Architecture' });
  await loom.run();
  assert.ok(port.read().chat.some((m) => m.corrects === reply.seq));
});

test('a call ceiling is reserved before dispatch, survives restart and leaves direct controls usable', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inference-limit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'workspace.sqlite');
  let calls = 0;
  const open = (maxCalls: number) =>
    workspace(
      db,
      async (q) => {
        calls++;
        return fixture(q);
      },
      () => 1,
      { traceId: 'limited', maxCalls },
    );
  const first = open(2);
  first.port.write({ kind: 'chat', key: 'one', text: 'Inspect Vision and Glossary' });
  await Promise.all([first.loom.run(), first.loom.run()]);
  const initial = first.port.read();
  assert.equal(calls, 2);
  assert.deepEqual(initial.budget, { limit: 2, reserved: 2, remaining: 0 });
  assert.deepEqual(
    initial.cards.map((c) => c.status),
    ['ready', 'failed'],
  );
  assert.match(initial.cards[1]!.reason, /call limit/i);
  assert.equal(first.host.invocations.length, 1);
  const log = first.port.decisions();
  assert.deepEqual(
    log.snapshots.map((s) => s.remaining),
    [1, 0],
  );
  assert.equal(log.limits.length, 1);
  first.loom.close();

  const second = open(2);
  await second.loom.run();
  assert.deepEqual(second.port.read(), initial);
  const receipt = second.port.write({ kind: 'chat', key: 'two', text: 'Inspect Architecture' });
  await second.loom.run();
  assert.equal(calls, 2);
  assert.deepEqual(second.port.read().stalled, [receipt.seq]);
  assert.equal(second.port.read().cards[0]?.canSave, false);
  assert.ok(second.port.write({ kind: 'withdraw', key: 'withdraw', seq: receipt.seq }).accepted);
  second.port.write({ kind: 'chat', key: 'status', text: 'Status' });
  await second.loom.run();
  assert.ok(second.port.write({ ...second.port.read().cards[0]!, kind: 'refresh', key: 'fresh' }).accepted);
  await second.loom.run();
  assert.equal(second.port.read().cards[0]?.status, 'ready');
  assert.equal(second.port.decisions().results.length, 2);
  assert.equal(second.port.decisions().limits.length, 2);
  assert.equal(calls, 2);
  second.loom.close();

  const third = open(4);
  t.after(() => third.loom.close());
  assert.equal(third.port.read().budget?.remaining, 2);
  third.port.write({ kind: 'chat', key: 'again', text: 'Inspect Architecture' });
  await third.loom.run();
  assert.equal(third.port.read().cards.at(-1)?.status, 'ready');
  assert.equal(calls, 4);
  assert.equal(third.port.read().budget?.remaining, 0);
});

test('failed calls consume their reservations and invalid limits never open the database', async (t) => {
  for (const maxCalls of [-1, 0.5, NaN, Infinity])
    assert.throws(() => workspace(':memory:', fixture, () => 1, { maxCalls }), /limit/i);
  let calls = 0;
  const { loom, port } = workspace(
    ':memory:',
    async () => {
      calls++;
      throw Error('unavailable');
    },
    () => 10,
    { maxCalls: 1 },
  );
  t.after(() => loom.close());
  port.write({ kind: 'chat', key: 'fail', text: 'Inspect Vision' });
  await loom.run();
  assert.equal(calls, 1);
  assert.deepEqual(port.read().stalled, [1]);
  assert.equal(port.decisions().snapshots.length, 1);
  assert.equal(port.decisions().limits.length, 1);
});

test('a zero-call workspace exposes the budget over HTTP and refuses to manufacture provider attempts', async (t) => {
  assert.equal(liveCallLimit(undefined), 32);
  for (const value of ['', '-1', '3.5', '2e3', 'Infinity', '9007199254740992', ' '])
    assert.throws(() => liveCallLimit(value), /WEAVE_MAX_CALLS/);
  const server = serve(':memory:', undefined, liveCallLimit('0'));
  t.after(async () => {
    if (!server.listening) return;
    const closed = once(server, 'close');
    server.close();
    await closed;
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const origin = 'http://127.0.0.1:' + address.port;
  const response = await fetch(origin + '/outbox', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'chat', key: 'query', text: 'Inspect Vision', maxCalls: 99 }),
  });
  assert.equal(response.status, 202);
  const state = (await (await fetch(origin + '/state')).json()) as Workspace;
  assert.deepEqual(state.budget, { limit: 0, reserved: 0, remaining: 0 });
  assert.deepEqual(state.stalled, [1]);
  assert.match(state.chat.at(-1)!.text, /limit reached/);
  const log = (await (await fetch(origin + '/decisions.json')).json()) as DecisionLedger;
  assert.equal(log.snapshots.length, 0);
  assert.equal(log.limits.length, 1);
  assert.equal(await (await fetch(origin + '/decisions.jsonl')).text(), '');
});

test('a comparison queued before a redirect gets a current answer on restart without repeating inference', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'queue-repair-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'workspace.sqlite');
  const first = workspace(db, fixture, () => 1);
  first.port.write({ kind: 'chat', key: 'start', text: 'Inspect Vision and Architecture' });
  await first.loom.run();
  first.port.write({ kind: 'chat', key: 'compare', text: 'Which has the most lines, #1 or #2?' });
  await first.loom.run(false);
  const requests = first.port.decisions().snapshots.length;
  assert.equal(first.loom.snapshot().messages.at(-1)!.state, 'queued');
  assert.ok(
    first.port.write({ ...first.port.read().cards[1]!, kind: 'redirect', key: 'replace', source: 'Glossary' }).accepted,
  );
  await first.loom.run(false);
  first.loom.close();
  let calls = 0;
  const next = workspace(
    db,
    async (q) => {
      calls++;
      return fixture(q);
    },
    () => 2,
  );
  await next.loom.run();
  const view = next.port.read();
  const answers = view.chat.filter((m) => m.seq === 2 && m.from === 'loom');
  assert.equal(answers.length, 1);
  assert.deepEqual(answers[0]!.reports, [1, 2]);
  assert.doesNotMatch(answers[0]!.text, /Architecture/);
  const best = Math.max(...view.cards.map((c) => c.evidence!.lines));
  assert.ok(answers[0]!.text.includes('(' + best + ')'));
  assert.equal(next.port.decisions().snapshots.length, requests);
  assert.equal(next.host.invocations.length, 0);
  assert.equal(calls, 0);
  assert.equal(
    view.chat.some((m) => m.corrects === 2),
    false,
  );
  next.loom.close();
  const again = workspace(db, fixture, () => 3);
  t.after(() => again.loom.close());
  await again.loom.run();
  assert.deepEqual(again.port.read(), view);
});

test('a queued dependency answer cannot disappear or switch reports after a card changes', async (t) => {
  const { loom, port } = workspace(':memory:', fixture, () => 1);
  t.after(() => loom.close());
  for (const key of ['a', 'b']) port.write({ kind: 'chat', key, text: 'Inspect repository' });
  await loom.run();
  port.write({ kind: 'chat', key: 'q', text: 'Which packages depend on Weft?' });
  await loom.run(false);
  assert.match(loom.snapshot().messages.at(-1)!.text, /report #2/);
  port.write({ ...port.read().cards[1]!, kind: 'redirect', key: 'change', source: 'Vision' });
  await loom.run();
  const answers = port.read().chat.filter((m) => m.seq === 3 && m.from === 'loom');
  assert.equal(answers.length, 1);
  assert.match(answers[0]!.text, /Inspect repository/);
  assert.doesNotMatch(answers[0]!.text, /report #1/);
});

test('a malformed transport fails closed through the full retry budget and never exposes provider text', async (t) => {
  let requests = 0;
  const gateway = subq(
    'fixture-key',
    async () => {
      requests++;
      return new Response(requests === 1 ? ' '.repeat(65537) : 'private provider error text');
    },
    () => new AbortController().signal,
  );
  const { port, loom, host } = workspace(':memory:', gateway, () => 1, { maxCalls: 3, traceId: 'bounded-response' });
  t.after(() => loom.close());
  port.write({ kind: 'chat', text: 'Inspect Vision', key: 'inspect' });
  await loom.run();
  const state = port.read();
  assert.deepEqual(state.stalled, [1]);
  assert.equal(state.cards.length, 0);
  assert.equal(state.budget?.remaining, 0);
  assert.equal(requests, 3);
  assert.equal(host.invocations.length, 0);
  const ledger = port.decisions();
  assert.deepEqual(
    ledger.snapshots.map((s) => s.role),
    ['fast_decision', 'fast_decision', 'orchestrator'],
  );
  assert.ok(ledger.results.every((r) => r.disposition === 'failed'));
  assert.doesNotMatch(JSON.stringify({ state, ledger }) + weftLines(ledger), /fixture-key|private provider/);
  assert.ok(port.write({ kind: 'withdraw', key: 'clear', seq: 1 }).accepted);
  assert.equal(port.read().pending, 0);
});

test('recheck deltas use consecutive delivered evidence only, handle equal-length edits and replay without inference', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'changes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = join(root, 'changes.sqlite');
  const path = join(root, 'VISION.md');
  writeFileSync(path, 'private original\n');
  writeFileSync(join(root, 'GLOSSARY.md'), 'private other\n');
  const { port, loom } = workspace(db, fixture, () => 1, { root, maxCalls: 2 });
  port.write({ kind: 'chat', key: 'start', text: 'Inspect Vision' });
  await loom.run();
  const card = () => port.read().cards[0]!;
  async function ask(key: string) {
    port.write({ kind: 'chat', key, text: 'What changed in report #1?' });
    await loom.run();
    return port.read().chat.at(-1)!;
  }
  assert.match((await ask('early')).text, /Recheck source/);
  writeFileSync(path, 'private replaced\n');
  port.write({ ...card(), kind: 'refresh', key: 'recheck' });
  await loom.run(false);
  assert.equal(card().changes, undefined);
  loom.deliver();
  assert.equal(card().changes?.since, 1);
  const answer = await ask('answer');
  assert.deepEqual(answer.reports, [1]);
  assert.match(answer.text, /Vision.*content changed.*same line count/i);
  assert.doesNotMatch(answer.text, /private/);
  assert.equal(port.decisions().snapshots.length, 2);
  const checkpoint = port.read();
  loom.close();
  const next = workspace(db, fixture, () => 2, { root, maxCalls: 2 });
  t.after(() => next.loom.close());
  await next.loom.run();
  assert.deepEqual(next.port.read(), checkpoint);
  assert.equal(next.host.invocations.length, 0);
  next.port.write({ ...checkpoint.cards[0]!, kind: 'refresh', key: 'same' });
  await next.loom.run();
  const unchanged = next.port.read().cards[0]!;
  assert.deepEqual(unchanged.changes?.details, []);
  assert.ok(next.port.read().chat.some((line) => line.corrects === answer.seq));
  next.port.write({ ...unchanged, kind: 'redirect', source: 'Glossary', key: 'different' });
  await next.loom.run();
  assert.equal(next.port.read().cards[0]?.changes, undefined);
});

for (const stop of ['cancel', 'revoke'] as const) {
  test(
    'an archive stopped by ' + stop + ' before Fabric execution requires settlement and fresh approval',
    async (t) => {
      const root = mkdtempSync(join(tmpdir(), 'archive-stopped-'));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const db = join(root, 'workspace.sqlite');
      const { loom, port, host } = workspace(db, fixture, () => 1);
      t.after(() => loom.close());
      port.write({ kind: 'chat', text: 'Inspect Vision', key: 'inspect' });
      await loom.run();
      const release = host.release.bind(host);
      host.release = (id) => {
        if (stop === 'cancel') host.requestCancel(id);
        else host.invalidate(id);
        release(id);
      };
      const approve = { ...port.read().cards[0]!, kind: 'archive', key: 'approval' } as const;
      assert.ok(port.write(approve).accepted);
      await loom.run();
      assert.equal(existsSync(db + '.reports'), false);
      const uncertain = port.read().cards[0]!;
      assert.equal(uncertain.status, 'uncertain_effect');
      assert.equal(uncertain.canArchive, false);
      const check = { ...uncertain, kind: 'reconcile', key: 'check' } as const;
      assert.ok(port.write(check).accepted);
      await loom.run();
      const ready = port.read().cards[0]!;
      assert.equal(ready.status, 'ready');
      assert.ok(ready.canArchive);
      assert.match(port.read().chat.at(-1)!.text, /stopped before writing/i);
      assert.ok(port.write(check).accepted);
      assert.ok(port.write(approve).accepted);
      assert.equal(port.write({ ...approve, key: 'old-scope' }).accepted, false);
      await loom.run();
      assert.equal(existsSync(db + '.reports'), false);
      host.release = release;
      assert.ok(port.write({ ...ready, kind: 'archive', key: 'fresh' }).accepted);
      await loom.run();
      assert.equal(port.read().cards[0]!.status, 'archived');
      assert.equal(readdirSync(db + '.reports').length, 1);
    },
  );
}

test('stopped evidence survives recovery and a conflicting file always keeps the effect uncertain', async (t) => {
  for (const conflict of ['before', 'after', null]) {
    const root = mkdtempSync(join(tmpdir(), 'archive-stop-replay-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const db = join(root, 'log.sqlite');
    const first = workspace(db, fixture, () => 1);
    first.port.write({ kind: 'chat', key: 'start', text: 'Inspect Vision' });
    await first.loom.run();
    const release = first.host.release.bind(first.host);
    first.host.release = (id) => {
      first.host.invalidate(id);
      release(id);
    };
    first.port.write({ ...first.port.read().cards[0]!, kind: 'archive', key: 'write' });
    const approved = first.loom.snapshot().objectives[0]!.archive!;
    const createConflict = () => {
      mkdirSync(db + '.reports');
      writeFileSync(join(db + '.reports', approved.key + '.json'), approved.body);
    };
    if (conflict === 'before') createConflict();
    await first.loom.run();
    first.loom.close();
    if (conflict === 'after') createConflict();
    const next = workspace(db, fixture, () => 2);
    t.after(() => next.loom.close());
    await next.loom.run();
    const card = next.port.read().cards[0]!;
    assert.equal(card.status, 'uncertain_effect');
    assert.ok(next.port.write({ ...card, kind: 'reconcile', key: 'check' }).accepted);
    await next.loom.run();
    assert.equal(next.port.read().cards[0]?.status, conflict ? 'uncertain_effect' : 'ready');
    assert.equal(next.host.invocations.length, 0);
  }
});

test('an interrupted dispatch without a Fabric stop record never infers non-commit from absence', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'archive-no-proof-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = join(root, 'workspace.sqlite');
  const first = workspace(db, fixture, () => 1);
  first.port.write({ kind: 'chat', key: 'first', text: 'Inspect Vision' });
  await first.loom.run();
  first.host.release = () => first.loom.close();
  first.port.write({ ...first.port.read().cards[0]!, kind: 'archive', key: 'write' });
  await first.loom.run();
  const next = workspace(db, fixture, () => 2);
  t.after(() => next.loom.close());
  await next.loom.run();
  assert.equal(next.port.read().cards[0]?.status, 'uncertain_effect');
  for (const key of ['check', 'another']) {
    const c = next.port.read().cards[0]!;
    assert.ok(
      next.port.write({ ...c, kind: 'reconcile', key, stoppedBeforeWrite: true, check: 'not_committed' } as typeof c & {
        kind: 'reconcile';
        key: string;
      }).accepted,
    );
    await next.loom.run();
    assert.equal(next.port.read().cards[0]?.status, 'uncertain_effect');
    assert.equal(next.port.read().cards[0]?.canArchive, false);
  }
  assert.equal(next.host.invocations.length, 0);
  assert.equal(existsSync(db + '.reports'), false);
});

test('an exact file settles an uncertain Fabric reservation without blocking a second report', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'archive-reconcile-fabric-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = join(root, 'log.sqlite');
  const { loom, port, host } = workspace(db, fixture, () => 1);
  t.after(() => loom.close());
  port.write({ kind: 'chat', text: 'Inspect Vision and Glossary', key: 'ask' });
  await loom.run();
  port.write({ ...port.read().cards[0]!, kind: 'archive', key: 'first' });
  const { key, body } = loom.snapshot().objectives[0]!.archive!;
  mkdirSync(db + '.reports');
  writeFileSync(join(db + '.reports', key + '.json'), body);
  await loom.run();
  assert.equal(host.store.getInvocation(key)?.status, 'uncertain');
  const card = port.read().cards[0]!;
  assert.equal(card.status, 'uncertain_effect');
  assert.ok(port.write({ ...card, kind: 'reconcile', key: 'settle' }).accepted);
  await loom.run();
  assert.equal(port.read().cards[0]?.status, 'archived');
  assert.equal(host.store.getInvocation(key)?.reconciliation?.resolution, 'committed');
  port.write({ ...port.read().cards[1]!, kind: 'archive', key: 'second' });
  await loom.run();
  assert.equal(port.read().cards[1]?.status, 'archived');
  assert.equal(readdirSync(db + '.reports').length, 2);
});

test('card cancellation revokes a held read before a same-turn Fabric release', async (t) => {
  const { port, loom, host } = workspace(':memory:', fixture, () => 1);
  t.after(() => loom.close());
  const release = host.release.bind(host);
  host.release = () => {};
  port.write({ kind: 'chat', text: 'Inspect Vision', key: 'inspect' });
  const work = loom.run();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const [held] = host.openActionIds();
  assert.ok(held);
  assert.ok(port.write({ ...port.read().cards[0]!, kind: 'cancel', key: 'stop' }).accepted);
  release(held);
  await work;
  assert.equal(host.resourceAccesses.length, 0);
  assert.equal(host.store.getInvocation(held)?.status, 'stopped');
  assert.equal(port.read().cards[0]!.status, 'cancelled');
  assert.equal(port.decisions().evidence.length, 0);
});

test('one correction replaces only the named approvals and replays both report histories without reissuing work', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'redirect-many-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = join(root, 'state.sqlite');
  const first = workspace(db, fixture, () => 1);
  const { port, loom, host } = first;
  port.write({ kind: 'chat', key: 'start', text: 'Inspect Vision, Architecture and Glossary' });
  await loom.run();
  port.write({ kind: 'chat', key: 'comparison', text: 'Which has more lines, #1 or #2?' });
  await loom.run();
  const original = port.read().cards;
  for (const card of original) assert.ok(port.write({ ...card, kind: 'archive', key: 'approve' + card.id }).accepted);
  const command = { kind: 'chat', key: 'redirect', text: 'Use Repository for #2 and #1 instead.' } as const;
  const receipt = port.write(command);
  await loom.run();
  const view = port.read();
  assert.deepEqual(view.stalled, []);
  assert.deepEqual(
    view.cards.map((c) => [c.source, c.status]),
    [
      ['Repository', 'ready'],
      ['Repository', 'ready'],
      ['Glossary', 'archived'],
    ],
  );
  assert.deepEqual(view.chat.find((m) => m.from === 'user' && m.seq === receipt.seq)?.reports, [2, 1]);
  assert.equal(view.chat.filter((m) => m.corrects === 2).length, 1);
  for (const card of view.cards.slice(0, 2)) {
    assert.equal(card.history.length, 2);
    assert.equal(card.history[1]?.seq, receipt.seq);
    assert.deepEqual(card.history[1]?.basis?.span, [4, 14]);
    assert.ok(card.branches.every((b) => b.evidence?.dependencies));
    assert.equal(card.undoSource, original[card.id - 1]?.source);
    assert.equal(port.write({ ...original[card.id - 1]!, kind: 'save', key: 'old' + card.id }).accepted, false);
  }
  assert.equal(host.invocations.filter((i) => i.operation === 'report.archive').length, 1);
  assert.equal(readdirSync(db + '.reports').length, 1);
  const history = port.decisions();
  assert.deepEqual(
    history.corrections.map((c) => [c.report, c.seq, c.supersedes]),
    [
      [2, receipt.seq, 1],
      [1, receipt.seq, 1],
    ],
  );
  loom.close();
  const second = workspace(db, fixture, () => 2);
  t.after(() => second.loom.close());
  assert.deepEqual(second.port.write(command), receipt);
  await second.loom.run();
  assert.deepEqual(second.port.read(), view);
  assert.deepEqual(second.port.decisions(), history);
  assert.equal(second.host.invocations.length, 0);
});

test('ambiguous or inactive group targets never partially redirect a report', async (t) => {
  const { loom, port, host } = workspace(':memory:', fixture, () => 1);
  t.after(() => loom.close());
  port.write({ kind: 'chat', text: 'Inspect Vision, Architecture and Glossary', key: 'start' });
  await loom.run();
  port.write({ ...port.read().cards[2]!, kind: 'save', key: 'save' });
  const before = port.read().cards;
  for (const [i, targets] of [
    '#1 and #1',
    '#1 and #99',
    '#1 and #3',
    '#1 or #2',
    '#1 and #bad',
    '#1 and #2 except #1',
    '#1 and #2 then archive',
  ].entries()) {
    const { seq } = port.write({ kind: 'chat', text: 'Use Repository for ' + targets + ' instead', key: 'edit' + i });
    await loom.run();
    assert.deepEqual(port.read().stalled, [seq], targets);
    assert.ok(port.write({ kind: 'withdraw', seq, key: 'withdraw' + i }).accepted);
    await loom.run();
    assert.deepEqual(port.read().cards, before, targets);
  }
  assert.equal(host.invocations.length, 3);
});

test('dependency questions pin an explicit report or the last delivery across recheck and restart', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'scoped-dependencies-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = join(root, 'state.sqlite');
  for (const name of ['agentfabric', 'weft', 'gauge']) {
    const folder = join(root, 'packages', name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'package.json'), JSON.stringify({ name: '@weave/' + name }));
  }
  const first = workspace(db, fixture, () => 1, { root });
  for (const key of ['a', 'b']) {
    first.port.write({ kind: 'chat', text: 'Inspect Repository', key });
    await first.loom.run();
  }
  writeFileSync(
    join(root, 'packages', 'gauge', 'package.json'),
    JSON.stringify({ name: '@weave/gauge', dependencies: { '@weave/weft': 'unsafe version' } }),
  );
  first.port.write({ ...first.port.read().cards[0]!, kind: 'refresh', key: 'update' });
  await first.loom.run();
  first.loom.close();
  const { loom, port, host } = workspace(db, fixture, () => 2, { root, maxCalls: 0 });
  t.after(() => loom.close());
  async function ask(key: string, text: string) {
    const { seq } = port.write({ kind: 'chat', text, key });
    await loom.run();
    const answer = port.read().chat.find((m) => m.seq === seq && m.from === 'loom')!;
    assert.ok(answer);
    assert.doesNotMatch(answer.text, /unsafe version/);
    return answer;
  }
  const latest = await ask('default', 'Which packages depend on Weft?');
  assert.deepEqual(latest.reports, [1]);
  assert.match(latest.text, /Gauge/);
  const older = await ask('explicit', 'Which packages depend on Weft in report #2?');
  assert.deepEqual(older.reports, [2]);
  assert.match(older.text, /none among/);
  assert.match((await ask('direct', 'What does Gauge depend on in #1?')).text, /Weft/);
  assert.match((await ask('unknown', 'Who depends on Weft in #6?')).text, /report #6/i);
  port.write({ ...port.read().cards[0]!, kind: 'cancel', key: 'stop' });
  await loom.run();
  assert.match((await ask('cancelled', 'Who depends on Weft in #1?')).text, /report #1/i);
  assert.deepEqual((await ask('fallback', 'Who depends on Weft?')).reports, [2]);
  assert.equal(host.invocations.length, 0);
  assert.equal(port.decisions().limits.length, 0);
});

for (const reason of ['clarification', 'limit'] as const) {
  test(
    'a user can inspect the assigned Repository after a planning ' + reason + ' without another model call',
    async (t) => {
      const root = mkdtempSync(join(tmpdir(), 'inspect-confirm-'));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const db = join(root, 'state.sqlite');
      let calls = 0;
      const open = () =>
        workspace(
          db,
          async (q) => {
            calls++;
            if (q.role === 'orchestrator')
              return { choice: 'clarify', model: 'fixture', inputTokens: 1, outputTokens: 0 };
            return fixture(q);
          },
          () => 1,
          { maxCalls: reason === 'limit' ? 1 : 2 },
        );
      const first = open();
      first.port.write({ kind: 'chat', key: 'start', text: 'Inspect Repository' });
      await first.loom.run();
      const failed = first.port.read().cards[0]!;
      assert.equal(failed.status, 'failed');
      assert.equal(failed.responsible_party, 'user');
      assert.ok(failed.branches.every((b) => b.responsible_party === 'user' && b.status === 'pending'));
      assert.ok(failed.canRefresh && !failed.canRetry && !failed.canSave && !failed.canArchive);
      assert.equal(first.host.invocations.length, 0);
      const before = calls;
      first.port.write({ ...failed, kind: 'defer', key: 'later' });
      const deferred = first.port.read().cards[0]!;
      assert.equal(first.port.write({ ...deferred, kind: 'refresh', key: 'forged' }).accepted, false);
      first.port.write({ ...deferred, kind: 'reopen', key: 'now' });
      const current = first.port.read().cards[0]!;
      assert.equal(first.port.write({ ...failed, kind: 'refresh', key: 'stale' }).accepted, false);
      const command = { ...current, kind: 'refresh', key: 'proceed' } as const;
      const receipt = first.port.write(command);
      assert.ok(receipt.accepted);
      first.loom.close();
      const second = open();
      t.after(() => second.loom.close());
      assert.deepEqual(second.port.write(command), receipt);
      await second.loom.run();
      const ready = second.port.read().cards[0]!;
      assert.equal(ready.status, 'ready');
      assert.equal(ready.history.at(-1)?.basis?.interpretation, 'inspect');
      assert.equal(ready.history.at(-1)?.basis?.origin, 'card');
      assert.equal(ready.history.at(-1)?.basis?.authority, 'read');
      assert.equal(ready.history[0]?.digest, undefined);
      assert.ok(ready.history[1]?.digest);
      assert.equal(
        second.port.read().chat.some((m) => m.corrects === 1),
        false,
      );
      assert.equal(second.host.invocations.length, 3);
      assert.ok(second.host.invocations.every((i) => i.operation === 'source.inspect'));
      assert.equal(calls, before);
      assert.equal(existsSync(db + '.reports'), false);
    },
  );
}

for (const stopped of ['before lost acknowledgement', 'during later check'] as const) {
  test('archive stop ' + stopped + ' remains authoritative after restart', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'archive-lost-stop-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const db = join(dir, 'state.sqlite');
    const first = workspace(db, fixture, () => 1);
    first.port.write({ kind: 'chat', key: 'ask', text: 'Inspect Vision' });
    await first.loom.run();
    const release = first.host.release.bind(first.host);
    first.host.release = (id) => {
      if (stopped === 'before lost acknowledgement') {
        first.host.requestCancel(id);
        release(id);
      }
      throw Error('lost acknowledgement');
    };
    first.port.write({ ...first.port.read().cards[0]!, kind: 'archive', key: 'write' });
    await first.loom.run();
    const { key, body } = first.loom.snapshot().objectives[0]!.archive!;
    assert.equal(first.port.read().cards[0]?.status, 'uncertain_effect');
    if (stopped === 'during later check') {
      release(key);
      mkdirSync(db + '.reports');
      writeFileSync(join(db + '.reports', key + '.json'), body);
      first.port.write({ ...first.port.read().cards[0]!, kind: 'reconcile', key: 'initial' });
      await first.loom.run();
      assert.equal(first.port.read().cards[0]?.status, 'uncertain_effect');
    }
    assert.equal(first.host.store.getInvocation(key)?.status, 'stopped');
    first.loom.close();
    const next = workspace(db, fixture, () => 2);
    t.after(() => next.loom.close());
    await next.loom.run();
    const pending = next.port.read().cards[0]!;
    assert.equal(pending.status, 'uncertain_effect');
    assert.ok(next.port.write({ ...pending, kind: 'reconcile', key: 'check' }).accepted);
    await next.loom.run();
    assert.equal(next.port.read().cards[0]?.status, stopped === 'during later check' ? 'uncertain_effect' : 'ready');
    assert.equal(next.host.invocations.length, 0);
  });
}

test('corrections point to the exact visible reply even when sibling results share an Outbox sequence', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'correction-link-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'events.sqlite');
  const first = workspace(db, fixture, () => 1);
  first.port.write({ kind: 'chat', key: 'start', text: 'Inspect Vision and Architecture' });
  await first.loom.run();
  const originals = first.port.read().chat.filter((m) => m.from === 'loom');
  assert.equal(originals.length, 2);
  assert.notEqual(originals[0]!.id, originals[1]!.id);
  first.port.write({ kind: 'chat', key: 'fix', text: 'Use Glossary for #2 instead' });
  await first.loom.run();
  const { chat } = first.port.read();
  const correction = chat.find((m) => m.corrects === 1)!;
  const current = chat.find((m) => m.from === 'loom' && m.seq === 1 && m.reports[0] === 1)!;
  const replaced = chat.find((m) => m.from === 'loom' && m.seq === 1 && m.reports[0] === 2)!;
  assert.equal(current.supersededBy, undefined);
  assert.equal(replaced.supersededBy, correction.id);
  assert.equal(correction.correctsReply, replaced.id);
  assert.equal(replaced.id, originals.find((m) => m.reports[0] === 2)!.id);
  first.loom.close();
  const second = workspace(db, fixture, () => 2);
  t.after(() => second.loom.close());
  await second.loom.run();
  assert.deepEqual(second.port.read().chat, chat);
});

test('deck-only evidence stays out of chat when superseded, without a broken link', async (t) => {
  const { port, loom } = workspace(':memory:', fixture, () => 1);
  t.after(() => loom.close());
  port.write({ kind: 'attention', mode: 'quiet', rev: 1, key: 'quiet' });
  port.write({ kind: 'chat', text: 'Inspect Vision', key: 'start' });
  await loom.run();
  port.write({ kind: 'chat', text: 'Use Glossary for #1 instead', key: 'change' });
  await loom.run();
  const { chat } = port.read();
  const replies = chat.filter((m) => m.from === 'loom');
  assert.equal(replies.length, 1);
  assert.equal(replies[0]!.corrects, 2);
  assert.equal(replies[0]!.correctsReply, undefined);
  assert.equal(
    chat.some((m) => m.supersededBy),
    false,
  );
});

test('previous and original source controls preserve lineage across rechecks, approval and restart', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'restore-history-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = join(root, 'events.sqlite');
  const first = workspace(db, fixture, () => 1, { maxCalls: 2 });
  const { loom, port } = first;
  port.write({ kind: 'chat', key: 'start', text: 'Inspect Vision' });
  await loom.run();
  const card = () => port.read().cards[0]!;
  for (const source of ['Glossary', 'Architecture'] as const) {
    port.write({ ...card(), kind: 'redirect', source, key: source });
    await loom.run();
  }
  port.write({ ...card(), kind: 'refresh', key: 'recheck' });
  await loom.run();
  assert.equal(card().undoSource, 'Glossary');
  port.write({ ...card(), kind: 'archive', key: 'approve' });
  const undo = { kind: 'chat', text: 'Use the previous source for #1', key: 'previous' } as const;
  const receipt = port.write(undo);
  await loom.run();
  assert.equal(card().source, 'Glossary');
  assert.equal(card().status, 'ready');
  assert.ok(card().canArchive);
  assert.equal(existsSync(db + '.reports'), false);
  const restored = card().history.at(-1)!;
  assert.equal(restored.basis?.restores, 2);
  assert.equal(restored.basis?.role, 'interaction');
  assert.equal(undo.text.slice(...restored.basis!.span!), 'previous source');
  assert.deepEqual(port.read().chat.find((m) => m.seq === receipt.seq && m.from === 'user')?.reports, [1]);
  assert.equal(port.decisions().packets.at(-1)!.previous, 4);
  loom.close();
  const second = workspace(db, fixture, () => 2, { maxCalls: 2 });
  t.after(() => second.loom.close());
  assert.deepEqual(second.port.write(undo), receipt);
  second.port.write({ kind: 'chat', text: 'Use the original source for report #1 instead.', key: 'original' });
  await second.loom.run();
  const current = second.port.read().cards[0]!;
  assert.equal(current.source, 'Vision');
  assert.equal(current.history.at(-1)?.basis?.restores, 1);
  assert.equal(current.history.at(-1)?.basis?.authority, 'read');
  assert.equal(current.undoSource, 'Glossary');
  assert.equal(second.port.decisions().limits.length, 0);
  assert.equal(second.port.decisions().snapshots.length, 2);
  assert.deepEqual(
    second.host.invocations.map((i) => i.operation),
    ['source.inspect'],
  );
});

test('a previous-source request waits for earlier steering, and missing history never releases approvals', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'restore-fence-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = join(root, 'events.sqlite');
  const { loom, port, host } = workspace(db, fixture, () => 1);
  t.after(() => loom.close());
  port.write({ kind: 'chat', text: 'Inspect Vision and Architecture', key: 'start' });
  await loom.run();
  port.write({ kind: 'chat', text: 'Use Glossary for #1 instead', key: 'edit' });
  port.write({ kind: 'chat', text: 'Use the previous source for #1', key: 'restore' });
  await loom.run();
  assert.deepEqual(
    port.read().cards[0]?.history.map((p) => p.source),
    ['Vision', 'Glossary', 'Vision'],
  );
  assert.equal(port.read().cards[0]!.history[1]!.digest, undefined);
  const card = port.read().cards[1]!;
  port.write({ ...card, kind: 'archive', key: 'approve' });
  const { seq } = port.write({ kind: 'chat', text: 'Use the previous source for #2', key: 'missing' });
  await loom.run();
  assert.deepEqual(port.read().stalled, [seq]);
  assert.equal(port.read().cards[1]!.status, 'ready');
  port.write({ kind: 'withdraw', key: 'withdraw', seq });
  await loom.run();
  assert.equal(port.read().cards[1]!.history.length, 1);
  assert.equal(
    host.invocations.some((i) => i.operation === 'report.archive'),
    false,
  );
  assert.equal(existsSync(db + '.reports'), false);
});

test('moving a misdirected chat correction restores the old report and changes the new one atomically', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rebind-reports-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = join(root, 'state.sqlite');
  const first = workspace(db, fixture, () => 1, { maxCalls: 6 });
  const { port, loom } = first;
  port.write({ kind: 'chat', key: 'start', text: 'Inspect Vision, Architecture and Glossary' });
  await loom.run();
  port.write({ kind: 'chat', key: 'wrong', text: 'Use Repository for #2 instead' });
  await loom.run();
  const original = port.decisions();
  const before = port.read().cards;
  for (const c of before.slice(0, 2)) assert.ok(port.write({ ...c, kind: 'archive', key: 'approve' + c.id }).accepted);
  const move = { kind: 'chat', key: 'move', text: 'Apply message 2 to #1 instead' } as const;
  const receipt = port.write(move);
  await loom.run();
  const view = port.read();
  assert.deepEqual(view.stalled, []);
  assert.deepEqual(
    view.cards.map((c) => c.source),
    ['Repository', 'Architecture', 'Glossary'],
  );
  assert.ok(view.cards.every((c) => c.status === 'ready'));
  assert.deepEqual(view.cards[2], before[2]);
  assert.equal(existsSync(db + '.reports'), false);
  assert.equal(view.cards[0]!.history.at(-1)?.basis?.rebinds, 2);
  assert.equal(view.cards[1]!.history.at(-1)?.basis?.restores, 1);
  assert.equal(view.chat.find((m) => m.seq === 2 && m.from === 'user')?.movedTo, 1);
  assert.deepEqual(view.chat.find((m) => m.seq === 2 && m.from === 'user')?.reports, [2]);
  assert.deepEqual(view.chat.find((m) => m.seq === receipt.seq && m.from === 'user')?.reports, [2, 1]);
  const after = port.decisions();
  assert.deepEqual(after.snapshots, original.snapshots);
  assert.deepEqual(after.packets.slice(0, original.packets.length), original.packets);
  assert.deepEqual(
    after.packets.slice(-2).map((p) => [p.id, p.watermark, p.previous]),
    [
      [2, receipt.seq, 2],
      [1, receipt.seq, 1],
    ],
  );
  assert.equal(after.limits.length, 0);
  loom.close();
  const second = workspace(db, fixture, () => 2);
  t.after(() => second.loom.close());
  assert.deepEqual(second.port.write(move), receipt);
  await second.loom.run();
  assert.deepEqual(second.port.read().cards, view.cards);
  assert.deepEqual(second.port.read().chat, view.chat);
  assert.equal(second.host.invocations.length, 0);
});

test('a move cannot undo a newer assignment, split a group, or change an inactive target', async (t) => {
  const { port, loom, host } = workspace(':memory:', fixture, () => 1);
  t.after(() => loom.close());
  for (const [key, text] of [
    'Inspect Vision, Architecture and Glossary',
    'Use Repository for #1 and #2 instead',
    'Use Glossary for #2 instead',
    'Use Vision for #2 instead',
  ].entries()) {
    port.write({ kind: 'chat', key: 'entry' + key, text });
    await loom.run();
  }
  port.write({ ...port.read().cards[2]!, kind: 'save', key: 'save' });
  const before = port.read().cards;
  const reads = host.invocations.length;
  for (const [i, text] of [
    'Apply message 2 to #2 instead',
    'Apply message 3 to #1 instead',
    'Apply message 4 to #3 instead',
    'Apply message 4 to #2 instead',
    'Apply message 1 to #1 instead',
  ].entries()) {
    const { seq } = port.write({ kind: 'chat', key: 'edit' + i, text });
    await loom.run();
    assert.deepEqual(port.read().stalled, [seq], text);
    port.write({ kind: 'withdraw', key: 'withdraw' + i, seq });
    await loom.run();
    assert.deepEqual(port.read().cards, before);
  }
  assert.equal(host.invocations.length, reads);
});

test('moving a correction cancels its held Action and never delivers the misdirected result', async (t) => {
  const { port, loom, host } = workspace(':memory:', fixture, () => 1);
  t.after(() => loom.close());
  port.write({ kind: 'chat', text: 'Inspect Vision and Architecture', key: 'start' });
  await loom.run();
  const release = host.release.bind(host);
  host.release = () => {};
  port.write({ kind: 'chat', text: 'Use Glossary for #1 instead', key: 'wrong' });
  const work = loom.run();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const [held] = host.openActionIds();
  assert.ok(held);
  host.release = release;
  port.write({ kind: 'chat', text: 'Apply message 2 to #2 instead', key: 'move' });
  await Promise.all([work, loom.run()]);
  release(held);
  assert.equal(host.store.getInvocation(held)?.status, 'stopped');
  const view = port.read();
  assert.deepEqual(
    view.cards.map((c) => [c.source, c.status]),
    [
      ['Vision', 'ready'],
      ['Glossary', 'ready'],
    ],
  );
  assert.equal(view.cards[0]!.history[1]?.digest, undefined);
  assert.ok(view.cards[1]!.history[1]?.digest);
  assert.equal(
    view.chat.some((m) => m.from === 'loom' && m.reports.includes(1) && m.text.includes('Glossary')),
    false,
  );
  assert.equal(
    port.decisions().evidence.some((e) => e.packet === 2),
    false,
  );
});

test('repeated manifest failures show branch-specific advice through restart, then clear on repair', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'read-cause-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = join(root, 'state.sqlite');
  const manifest = (name: string) => join(root, 'packages', name, 'package.json');
  for (const name of ['agentfabric', 'weft', 'gauge']) mkdirSync(join(root, 'packages', name), { recursive: true });
  writeFileSync(manifest('agentfabric'), JSON.stringify({ name: '@weave/agentfabric' }));
  writeFileSync(manifest('weft'), '{"private":"broken manifest text"');
  const first = workspace(db, fixture, () => 1, { root });
  first.port.write({ kind: 'chat', key: 'start', text: 'Inspect Repository' });
  await first.loom.run();
  const failed = first.port.read().cards[0]!;
  assert.equal(failed.status, 'failed');
  assert.match(failed.branches[1]!.reason, /verify.*manifest/i);
  assert.match(failed.branches[2]!.reason, /registered file/i);
  assert.equal(failed.canRefresh, false);
  assert.equal(first.port.write({ ...failed, kind: 'refresh', key: 'skip' }).accepted, false);
  assert.ok(first.port.write({ ...failed, kind: 'retry', key: 'retry' }).accepted);
  await first.loom.run();
  const again = first.port.read().cards[0]!;
  assert.equal(failed.attention, 'interrupt');
  assert.equal(again.attention, 'surface');
  assert.equal(first.port.read().chat.filter((m) => m.from === 'loom').length, 1);
  assert.match(again.reason, /2 consecutive/i);
  assert.match(again.branches[1]!.reason, /2 consecutive/i);
  assert.equal(
    first.port.read().chat.some((m) => m.corrects === 1),
    false,
  );
  assert.equal(again.canSave, false);
  assert.doesNotMatch(JSON.stringify([first.port.read(), first.port.decisions()]), /broken manifest|read-cause-/);
  first.loom.close();
  const second = workspace(db, fixture, () => 2, { root });
  t.after(() => second.loom.close());
  await second.loom.run();
  assert.deepEqual(second.port.read().cards[0], again);
  assert.equal(second.host.invocations.length, 0);
  for (const name of ['weft', 'gauge']) writeFileSync(manifest(name), JSON.stringify({ name: '@weave/' + name }));
  assert.ok(second.port.write({ ...again, kind: 'retry', key: 'fixed' }).accepted);
  await second.loom.run();
  const done = second.port.read().cards[0]!;
  assert.equal(done.status, 'ready');
  assert.equal(second.host.invocations.length, 2);
  assert.doesNotMatch(JSON.stringify(done), /consecutive|failed inspection/i);
});

test('HTTP local MVP keeps scoped steering and approved repository work usable after the inference budget runs out', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'weave-local-acceptance-'));
  const db = join(root, 'workspace.sqlite');
  let server = serve(db, undefined, 6);
  async function close() {
    if (!server.listening) return;
    const stopped = once(server, 'close');
    server.close();
    await stopped;
  }
  t.after(async () => {
    await close();
    rmSync(root, { recursive: true, force: true });
  });
  async function start() {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    return 'http://127.0.0.1:' + address.port;
  }
  let origin = await start();
  async function get(path: string) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 200);
    return response;
  }
  const read = async () => (await (await get('/state')).json()) as Workspace;
  const write = async (command: object, expected = 202) => {
    const response = await fetch(origin + '/outbox', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
    });
    assert.equal(response.status, expected);
    return await response.json();
  };
  const chat = (key: string, text: string) => write({ key, kind: 'chat', text });
  const action = (card: Workspace['cards'][number], kind: string, key: string) => ({
    kind,
    key,
    id: card.id,
    rev: card.rev,
    watermark: card.watermark,
  });
  await chat('start', 'Inspect Vision, Architecture and Glossary');
  const initial = await read();
  assert.ok(initial.cards.every((c) => c.status === 'ready'));
  await chat('wrong', 'Use Repository for #2 instead');
  const edit = await read();
  assert.equal(edit.budget?.remaining, 0);
  const stale = action(edit.cards[1]!, 'archive', 'old');
  const move = { key: 'move', kind: 'chat', text: 'Apply message 2 to #1 instead' };
  const receipt = await write(move);
  const moved = await read();
  assert.deepEqual(
    moved.cards.map((c) => c.source),
    ['Repository', 'Architecture', 'Glossary'],
  );
  assert.deepEqual(moved.cards[2], initial.cards[2]);
  assert.equal(moved.chat.find((m) => m.seq === 2 && m.from === 'user')?.movedTo, 1);
  for (const line of moved.chat.filter((m) => m.supersededBy))
    assert.equal(moved.chat.find((m) => m.id === line.supersededBy)?.correctsReply, line.id);
  await write(stale, 409);
  assert.equal(existsSync(db + '.reports'), false);
  await chat('dependency', 'What does Gauge depend on in report #1?');
  const answered = await read();
  assert.match(answered.chat.at(-1)!.text, /Weft/);
  assert.deepEqual(answered.chat.at(-1)!.reports, [1]);
  const approval = action(answered.cards[0]!, 'archive', 'approved');
  const approvals = await Promise.all([write(approval), write(approval)]);
  assert.deepEqual(approvals[0], approvals[1]);
  const final = await read();
  assert.equal(final.cards[0]!.status, 'archived');
  const files = readdirSync(db + '.reports');
  assert.equal(files.length, 1);
  const saved = JSON.parse(readFileSync(join(db + '.reports', files[0]!), 'utf8'));
  assert.deepEqual(saved.evidence, final.cards[0]!.evidence);
  assert.equal(saved.entries.length, 3);
  const exportBefore = await (await get('/decisions.json')).text();
  assert.doesNotMatch(exportBefore, /Apply message|Use Repository|ref_\d|invocation_id/);
  const ledger = JSON.parse(exportBefore) as DecisionLedger;
  assert.equal(ledger.snapshots.length, 6);
  assert.deepEqual(ledger.limits, []);
  await close();
  server = serve(db, undefined, 6);
  origin = await start();
  assert.deepEqual(await write(move), receipt);
  assert.deepEqual(await write(approval), approvals[0]);
  assert.deepEqual(await read(), final);
  assert.deepEqual(readdirSync(db + '.reports'), files);
  assert.equal(await (await get('/decisions.json')).text(), exportBefore);
  const report = (await (await get('/reports/1')).json()) as { evidence: unknown };
  assert.deepEqual(report.evidence, saved.evidence);
});
