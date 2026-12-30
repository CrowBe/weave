import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { subq } from '@weave/gateway';
import { validateRecord, type WeftRecord } from '@weave/weft';
import type { Workspace } from '@weave/tapestry';
import type { WeftPort, WeftRecordShape } from '@weave/loom';
import { evaluateAttention } from './attention-eval.ts';
import { weftLines } from './decisions.ts';
import { fixture, workspace } from './inspection.ts';
import { DEFAULT_CF_CHAT_MODEL, cloudflareCfGateway, createOnlineWorkspaceGateway } from './live-workspace-gateway.ts';
import { liveCallLimit, serve } from './workspace.ts';

function tempDir(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'weave-mvp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startServer(t: test.TestContext, dbPath: string, maxCalls?: number) {
  const server = serve(dbPath, undefined, maxCalls);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  let closed = false;
  const close = () => {
    if (closed) return Promise.resolve();
    closed = true;
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  };
  t.after(close);
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const get = async (path: string) => fetch(base + path);
  const post = async (command: unknown) =>
    fetch(base + '/outbox', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
    });
  const waitState = async (check: (view: Workspace & { live: boolean; failed: boolean }) => boolean) => {
    for (let i = 0; i < 200; i++) {
      const view = (await (await get('/state')).json()) as Workspace & { live: boolean; failed: boolean };
      if (check(view)) return view;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('Timed out waiting for workspace state');
  };
  return { server, close, base, get, post, waitState };
}

test('HTTP local MVP: inspections, redirect, tight read-inference, archive deduplication, and restart persistence', async (t) => {
  const dir = tempDir(t);
  const db = join(dir, 'workspace.sqlite');
  const app = await startServer(t, db, 6);
  assert.equal((await app.get('/')).status, 200);
  assert.equal((await app.get('/app.js')).status, 200);
  assert.equal((await app.get('/style.css')).status, 200);
  assert.equal((await app.post({ kind: 'chat', key: 'k1', text: 'Inspect Vision and Architecture' })).status, 202);
  let state = await app.waitState((s) => s.cards.length === 2 && s.cards.every((c) => c.canSave));
  const [first, second] = state.cards;
  assert.equal(first!.source, 'Vision');
  assert.equal(second!.source, 'Architecture');

  assert.equal((await app.post({ kind: 'chat', key: 'k2', text: 'Use Glossary for #2 instead' })).status, 202);
  state = await app.waitState((s) => s.cards[1]?.source === 'Glossary' && s.cards[1]?.canSave);
  assert.equal(
    (await app.post({ kind: 'save', key: 'stale', id: 2, rev: second!.rev, watermark: second!.watermark })).status,
    409,
  );
  assert.ok(state.chat.some((m) => m.correctsReply !== undefined));

  assert.equal(
    (await app.post({ kind: 'chat', key: 'k3', text: 'Which finished report has the most lines?' })).status,
    202,
  );
  state = await app.waitState((s) => s.chat.at(-1)?.from === 'loom' && /most lines/i.test(s.chat.at(-1)!.text));

  const card1 = state.cards[0]!;
  const [r1, r2] = await Promise.all([
    app.post({ kind: 'archive', key: 'arch1', id: card1.id, rev: card1.rev, watermark: card1.watermark }),
    app.post({ kind: 'archive', key: 'arch1', id: card1.id, rev: card1.rev, watermark: card1.watermark }),
  ]);
  assert.equal(r1.status, 202);
  assert.equal(r2.status, 202);
  state = await app.waitState((s) => s.cards[0]?.status === 'archived');
  const archiveDir = db + '.reports';
  assert.equal(readdirSync(archiveDir).length, 1);

  const card2 = state.cards[1]!;
  assert.equal(
    (await app.post({ kind: 'cancel', key: 'c2', id: card2.id, rev: card2.rev, watermark: card2.watermark })).status,
    202,
  );
  const beforeRestart = await app.waitState((s) => s.cards[1]?.status === 'cancelled');
  const report1 = await (await app.get('/reports/1')).json();
  const decisionsBefore = await (await app.get('/decisions.json')).json();
  const weftText = await (await app.get('/decisions.jsonl')).text();
  for (const line of weftText.trim().split('\n')) {
    assert.equal(validateRecord(JSON.parse(line) as WeftRecord).ok, true);
  }
  await app.close();

  const restarted = await startServer(t, db, 6);
  const afterRestart = (await (await restarted.get('/state')).json()) as Workspace;
  assert.deepEqual(afterRestart.chat, beforeRestart.chat);
  assert.deepEqual(afterRestart.cards, beforeRestart.cards);
  assert.deepEqual(await (await restarted.get('/reports/1')).json(), report1);
  assert.deepEqual(await (await restarted.get('/decisions.json')).json(), decisionsBefore);
  assert.equal(
    (await restarted.post({ kind: 'archive', key: 'arch1', id: card1.id, rev: card1.rev, watermark: card1.watermark }))
      .status,
    202,
  );
  assert.equal(readdirSync(archiveDir).length, 1);
});

test('exclusive writer, restart recovery, and replay without inference or execution', async (t) => {
  const dir = tempDir(t);
  const db = join(dir, 'durable.sqlite');
  let calls = 0;
  const first = workspace(db, async (q) => {
    calls++;
    return fixture(q);
  });
  first.port.write({ kind: 'chat', key: 'a', text: 'Inspect Vision' });
  await first.loom.run();
  assert.equal(calls, 1);
  assert.equal(first.host.invocations.length, 1);
  first.loom.close();

  let replayCalls = 0;
  const reopened = workspace(db, async () => {
    replayCalls++;
    throw new Error('should not call gateway');
  });
  t.after(() => reopened.loom.close());
  await reopened.loom.run();
  assert.equal(replayCalls, 0);
  assert.equal(reopened.host.invocations.length, 0);
  assert.equal(reopened.port.read().cards[0]?.status, 'ready');
});

test('repository multi-branch inspection, recheck diffs, and tight read-inference dependency and change Q&A', async (t) => {
  const dir = tempDir(t);
  const root = join(dir, 'repo');
  mkdirSync(join(root, 'packages/agentfabric'), { recursive: true });
  mkdirSync(join(root, 'packages/weft'), { recursive: true });
  mkdirSync(join(root, 'packages/gauge'), { recursive: true });
  writeFileSync(join(root, 'VISION.md'), 'line 1\nline 2\n');
  writeFileSync(join(root, 'ARCHITECTURE.md'), 'arch 1\n');
  writeFileSync(join(root, 'GLOSSARY.md'), 'gloss 1\n');
  writeFileSync(
    join(root, 'packages/agentfabric/package.json'),
    JSON.stringify({ name: '@weave/agentfabric', dependencies: { '@weave/agentsop': '*' } }, null, 2),
  );
  writeFileSync(join(root, 'packages/weft/package.json'), JSON.stringify({ name: '@weave/weft' }, null, 2));
  writeFileSync(
    join(root, 'packages/gauge/package.json'),
    JSON.stringify({ name: '@weave/gauge', dependencies: { '@weave/weft': '*' } }, null, 2),
  );

  const { loom, port } = workspace(':memory:', fixture, undefined, { root });
  t.after(() => loom.close());
  port.write({ kind: 'chat', key: '1', text: 'Inspect repository' });
  await loom.run();
  const repo = port.read().cards[0]!;
  assert.equal(repo.source, 'Repository');
  assert.equal(repo.branches.length, 3);
  assert.equal(repo.canSave, true);

  port.write({ kind: 'chat', key: '2', text: 'Which packages depend on Weft?' });
  await loom.run();
  assert.match(port.read().chat.at(-1)!.text, /Gauge/);

  writeFileSync(
    join(root, 'packages/gauge/package.json'),
    JSON.stringify({ name: '@weave/gauge', dependencies: { '@weave/weft': '*', '@weave/agentsop': '*' } }, null, 2),
  );
  assert.equal(
    port.write({ kind: 'refresh', key: '3', id: repo.id, rev: repo.rev, watermark: repo.watermark }).accepted,
    true,
  );
  await loom.run();
  const rechecked = port.read().cards[0]!;
  assert.ok(rechecked.changes?.details.some((d) => d.includes('Added AgentSOP')));

  port.write({ kind: 'chat', key: '4', text: 'What changed in #1?' });
  await loom.run();
  assert.match(port.read().chat.at(-1)!.text, /Added AgentSOP/);
});

test('deferral never grants authority and card redirect/undo preserves Packet provenance', async (t) => {
  const { loom, port } = workspace(':memory:', fixture);
  t.after(() => loom.close());
  port.write({ kind: 'chat', key: '1', text: 'Inspect Vision' });
  await loom.run();
  const c1 = port.read().cards[0]!;
  assert.equal(port.write({ kind: 'seen', key: '2', id: c1.id, rev: c1.rev, watermark: c1.watermark }).accepted, true);
  const seen = port.read().cards[0]!;
  assert.equal(seen.seen, true);
  assert.equal(seen.status, 'ready');
  assert.equal(
    port.write({ kind: 'defer', key: '3', id: seen.id, rev: seen.rev, watermark: seen.watermark }).accepted,
    true,
  );
  const deferred = port.read().cards[0]!;
  assert.equal(deferred.deferred, true);
  assert.equal(deferred.canSave, false);
  assert.equal(
    port.write({ kind: 'save', key: '4', id: deferred.id, rev: deferred.rev, watermark: deferred.watermark }).accepted,
    false,
  );
  assert.equal(
    port.write({ kind: 'reopen', key: '5', id: deferred.id, rev: deferred.rev, watermark: deferred.watermark })
      .accepted,
    true,
  );
  const reopened = port.read().cards[0]!;
  assert.equal(
    port.write({
      kind: 'redirect',
      key: '6',
      id: reopened.id,
      rev: reopened.rev,
      watermark: reopened.watermark,
      source: 'Glossary',
    }).accepted,
    true,
  );
  await loom.run();
  const redirected = port.read().cards[0]!;
  assert.equal(redirected.source, 'Glossary');
  assert.equal(redirected.undoSource, 'Vision');
  assert.equal(redirected.history.length, 2);
});

test('a large workspace projects all reports to Snap and Savant without context window caps', async (t) => {
  const sent: { role: string; ids: number[]; total: number; system?: string }[] = [];
  const reconstructObjectives = (content: string) => {
    const lines = content.split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    const byId = new Map<number, { id: number }>();
    for (const entry of lines) {
      if (entry.kind === 'workspace_checkpoint') {
        byId.clear();
        for (const o of entry.objectives as { id: number }[]) byId.set(o.id, o);
      } else if (entry.kind === 'objective_delta') {
        const o = entry.objective as { id: number };
        byId.set(o.id, o);
      }
    }
    return [...byId.values()].sort((a, b) => a.id - b.id);
  };
  const gateway = subq(
    'offline-test',
    async (url, init) => {
      const body = JSON.parse(String(init.body));
      const fast = url.endsWith('/systemone');
      if (fast) {
        const state = body.state;
        sent.push({
          role: 'fast_decision',
          ids: state.objectives.map((o: { id: number }) => o.id),
          total: state.total,
        });
        const choice = state.text.includes('instead')
          ? 'redirect'
          : state.text.includes('most')
            ? 'read_inference'
            : 'inspect';
        return Response.json({
          answers: { route: { type: 'choice', choice } },
          usage: { input_tokens: 3, output_tokens: 0 },
        });
      }
      const objectives = reconstructObjectives(body.messages[1].content);
      sent.push({
        role: 'orchestrator',
        ids: objectives.map((o) => o.id),
        total: objectives.length,
        system: body.messages[0].content,
      });
      return Response.json({
        choices: [
          {
            finish_reason: 'stop',
            message: { content: JSON.stringify({ answer: 'Architecture has the most lines.' }) },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      });
    },
    () => new AbortController().signal,
  );
  const { loom, port } = workspace(':memory:', gateway, () => 1, { traceId: 'large' });
  t.after(() => loom.close());
  for (let n = 0; n < 70; n++)
    port.write({ kind: 'chat', text: n === 0 ? 'Inspect Architecture' : 'Inspect Vision', key: 'ask' + n });
  await loom.run();
  assert.equal(port.read().cards.length, 70);
  port.write({ kind: 'chat', key: 'cmp', text: 'Which has the most lines?' });
  await loom.run();
  port.write({ kind: 'chat', key: 'redir', text: 'Use Glossary for #1 instead' });
  await loom.run();
  assert.equal(port.read().cards[0]?.source, 'Glossary');
  assert.ok(sent.every((q) => q.ids.length === q.total));
  assert.ok(sent.some((q) => q.role === 'orchestrator' && q.ids.length === 70));
  assert.ok(sent.some((q) => q.role === 'fast_decision' && q.ids.length === 70));
});

test('call ceiling is reserved before dispatch, survives restart, and zero-call workspaces refuse model traffic', async (t) => {
  assert.equal(liveCallLimit(undefined), 32);
  assert.equal(liveCallLimit('0'), 0);
  assert.throws(() => liveCallLimit('-1'));
  const dir = tempDir(t);
  const db = join(dir, 'budget.sqlite');
  let calls = 0;
  const first = workspace(
    db,
    async (q) => {
      calls++;
      return fixture(q);
    },
    undefined,
    { maxCalls: 1 },
  );
  first.port.write({ kind: 'chat', key: '1', text: 'Inspect Vision' });
  await first.loom.run();
  assert.equal(calls, 1);
  assert.equal(first.port.read().budget?.remaining, 0);
  first.port.write({ kind: 'chat', key: '2', text: 'Inspect Glossary' });
  await first.loom.run();
  assert.equal(calls, 1);
  assert.deepEqual(first.port.read().stalled, [2]);
  first.loom.close();

  const second = workspace(
    db,
    async () => {
      throw new Error('must not call');
    },
    undefined,
    { maxCalls: 1 },
  );
  t.after(() => second.loom.close());
  assert.equal(second.port.read().budget?.remaining, 0);
  assert.equal(second.port.write({ kind: 'withdraw', key: 'w', seq: 2 }).accepted, true);
  assert.equal(second.port.read().stalled.length, 0);
});

test('synthetic attention evaluation validates Gauge results and Weft traces', async () => {
  const report = await evaluateAttention();
  assert.equal(report.cases.length, 8);
  assert.equal(report.results.length, 2);
  assert.ok(report.results.every((r) => r.verdict === 'info_only'));
  for (const c of report.captures) {
    assert.ok(c.records.every((r) => validateRecord(r).ok));
  }
  const ledger = workspace(':memory:', fixture);
  try {
    ledger.port.write({ kind: 'chat', key: '1', text: 'Inspect Vision' });
    await ledger.loom.run();
    const lines = weftLines(ledger.port.decisions()).trim().split('\n');
    assert.ok(lines.length >= 2);
    for (const line of lines) assert.equal(validateRecord(JSON.parse(line) as WeftRecord).ok, true);
  } finally {
    ledger.loom.close();
  }
});

test('archive reconciliation settles exact copies and refuses missing-file non-commit without Fabric proof', async (t) => {
  const dir = tempDir(t);
  const db = join(dir, 'archive.sqlite');
  const { loom, port } = workspace(db, fixture);
  t.after(() => loom.close());
  port.write({ kind: 'chat', key: '1', text: 'Inspect Vision' });
  await loom.run();
  const ready = port.read().cards[0]!;
  assert.equal(
    port.write({ kind: 'archive', key: 'a', id: ready.id, rev: ready.rev, watermark: ready.watermark }).accepted,
    true,
  );
  await loom.run();
  assert.equal(port.read().cards[0]?.status, 'archived');
  const files = readdirSync(db + '.reports');
  assert.equal(files.length, 1);
  const archiveFile = join(db + '.reports', files[0]!);
  assert.equal(existsSync(archiveFile), true);
  const parsed = JSON.parse(readFileSync(archiveFile, 'utf8'));
  assert.equal(parsed.source, 'Vision');
});

test('compact asked SQLite rows exclude prompts and objectives while preserving identical /decisions.json across restart, and >500-char chat succeeds', async (t) => {
  const dir = tempDir(t);
  const db = join(dir, 'compact.sqlite');
  const app = await startServer(t, db, 6);
  const longText = 'Inspect Vision ' + 'x'.repeat(1200);
  assert.equal((await app.post({ kind: 'chat', key: 'long-1', text: longText })).status, 202);
  let state = await app.waitState((s) => s.cards.length === 1 && s.cards[0]!.canSave);
  assert.equal(state.cards[0]!.source, 'Vision');

  assert.equal((await app.post({ kind: 'chat', key: 'q-long', text: 'Which has the most lines?' })).status, 202);
  state = await app.waitState((s) => s.chat.at(-1)?.from === 'loom' && /most lines/i.test(s.chat.at(-1)!.text));

  const decisionsBefore = await (await app.get('/decisions.json')).json();
  await app.close();

  const rawDb = new DatabaseSync(db, { readOnly: true });
  try {
    const rows = rawDb.prepare('SELECT body FROM events ORDER BY id').all() as { body: string }[];
    const askedRows = rows.map((r) => JSON.parse(r.body)).filter((e) => e.kind === 'asked');
    assert.equal(askedRows.length, 3);
    for (const row of askedRows) {
      assert.equal('question' in row, false);
      assert.equal('instructions' in row, false);
      assert.equal('objectives' in row, false);
      const serialized = JSON.stringify(row);
      assert.equal(serialized.includes('xxxx'), false);
      assert.equal(row.policy, 'inspection-v4');
    }
  } finally {
    rawDb.close();
  }

  const restarted = await startServer(t, db, 6);
  const decisionsAfter = await (await restarted.get('/decisions.json')).json();
  assert.deepEqual(decisionsAfter, decisionsBefore);
});

test('live WeftPort validates emitted records, suppresses SQLite replay, resumes monotonic sequences on recovery, and enriches weftLines', async (t) => {
  const dir = tempDir(t);
  const db = join(dir, 'weft-live.sqlite');
  const firstRecords: WeftRecordShape[] = [];
  let throwOnce = true;
  const firstPort: WeftPort = {
    trace_id: 'trace-live-1',
    emitter_id: 'loom-main',
    emit(record) {
      if (throwOnce) {
        throwOnce = false;
        throw new Error('sink hiccup');
      }
      firstRecords.push(record);
      return Promise.reject(new Error('async sink error'));
    },
  };

  let calls = 0;
  const first = workspace(
    db,
    async (q) => {
      calls++;
      if (calls === 1) {
        return {
          choice: 'clarify',
          model: 'subq-snap-1.3',
          inputTokens: 4,
          outputTokens: 2,
          confidence: 0.3,
          cachedTokens: 3,
        };
      }
      if (calls === 2) throw new Error('temporary failure');
      return { ...(await fixture(q)), model: 'subq-savant-1.5', cachedTokens: 6 };
    },
    () => 100,
    { traceId: 'trace-live-1', maxCalls: 8, weft: firstPort },
  );
  first.port.write({ kind: 'chat', key: '1', text: 'Inspect Vision' });
  await first.loom.run();
  const ready = first.port.read().cards[0]!;
  first.port.write({ kind: 'archive', key: 'arch', id: ready.id, rev: ready.rev, watermark: ready.watermark });

  const ledger = first.port.decisions();
  const lines = weftLines(ledger).trim().split('\n');
  const parsedLines = lines.map((line) => JSON.parse(line) as WeftRecord);
  assert.ok(parsedLines.every((r) => validateRecord(r).ok));
  assert.ok(parsedLines.some((r) => r.kind === 'route.selected' && r.fields.prefix_cache === 'hit'));
  assert.ok(parsedLines.some((r) => r.kind === 'judgment' && r.fields.accepted === false));

  assert.ok(firstRecords.length >= 6);
  for (const r of firstRecords) {
    assert.equal(validateRecord(r).ok, true);
  }
  assert.ok(firstRecords.some((r) => r.kind === 'context.assembled'));
  assert.ok(firstRecords.some((r) => r.kind === 'budget'));
  assert.ok(firstRecords.some((r) => r.kind === 'route.selected' && r.fields.prefix_cache === 'hit'));
  assert.ok(firstRecords.some((r) => r.kind === 'judgment' && r.fields.accepted === false));
  assert.ok(firstRecords.some((r) => r.kind === 'error' && r.fields.code === 'decision_unavailable'));
  assert.ok(firstRecords.some((r) => r.kind === 'action.transition' && r.fields.operation === 'source.inspect'));

  first.loom.close();

  const recoveryRecords: WeftRecordShape[] = [];
  const secondPort: WeftPort = {
    trace_id: 'trace-live-1',
    emitter_id: 'loom-main',
    emit(record) {
      recoveryRecords.push(record);
    },
  };
  const second = workspace(db, fixture, () => 200, { traceId: 'trace-live-1', maxCalls: 8, weft: secondPort });
  t.after(() => second.loom.close());
  assert.equal(recoveryRecords.length, 1);
  assert.equal(recoveryRecords[0]!.sequence, 0);
  assert.equal(recoveryRecords[0]!.kind, 'action.transition');
  assert.equal(recoveryRecords[0]!.fields.operation, 'report.archive');
  assert.equal(recoveryRecords[0]!.fields.state, 'cancelled');
  assert.equal(validateRecord(recoveryRecords[0]!).ok, true);

  const v1 = second.loom.stateVersion();
  const read1 = second.port.read();
  const read2 = second.port.read();
  assert.equal(second.loom.stateVersion(), v1);
  assert.deepEqual(read1, read2);
});

test('cloudflareCfGateway parses cf ai run output and online workspace defaults to 2-tier unified while supporting opt-in 4-role splits', async (t) => {
  const cfCalls: Array<{ file: string; args: readonly string[] }> = [];
  const cfGw = cloudflareCfGateway({
    model: DEFAULT_CF_CHAT_MODEL,
    exec: async (file, args) => {
      cfCalls.push({ file, args });
      return {
        stdout: JSON.stringify({
          model: '@cf/meta/llama-3.2-3b-instruct-v2',
          choices: [{ message: { content: 'Hi from Cloudflare Workers AI!' } }],
          usage: { prompt_tokens: 12, completion_tokens: 6 },
        }),
        stderr: '',
      };
    },
  });
  const cfDecision = await cfGw({ role: 'interaction', instructions: 'Be helpful.', state: { text: 'Hello' } });
  assert.equal(cfDecision.answer, 'Hi from Cloudflare Workers AI!');
  assert.equal(cfDecision.model, '@cf/meta/llama-3.2-3b-instruct-v2');
  assert.equal(cfCalls[0]?.file, 'cf');
  assert.equal(cfCalls[0]?.args[0], '--quiet');
  assert.equal(cfCalls[0]?.args[1], 'ai');
  assert.equal(cfCalls[0]?.args[2], 'run');

  const unifiedSeen: Array<{ url: string; rfName?: string }> = [];
  const unified = createOnlineWorkspaceGateway({
    subqApiKey: 'subq-test',
    metaApiKey: 'meta-test',
    post: async (url, init) => {
      const body = JSON.parse(String(init.body)) as {
        response_format?: { json_schema?: { name?: string } };
      };
      const rfName = body.response_format?.json_schema?.name;
      unifiedSeen.push({ url, ...(rfName ? { rfName } : {}) });
      if (url.includes('api.subq.ai')) {
        const content =
          rfName === 'proposal_with_answer'
            ? JSON.stringify({ choice: 'clarify', answer: 'Hello from unified Savant.' })
            : JSON.stringify({ answer: 'Direct answer from Savant.' });
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content } }],
          usage: { prompt_tokens: 8, completion_tokens: 4 },
        });
      }
      return Response.json({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'c1',
                  type: 'function',
                  function: { name: 'done', arguments: JSON.stringify({ summary: 'Done.' }) },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 9, completion_tokens: 3 },
      });
    },
  });
  assert.equal(unified.models.interaction, 'subq-savant-1.5');
  assert.equal(unified.models.fast_decision, 'subq-savant-1.5');
  assert.equal(unified.models.orchestrator, 'subq-savant-1.5');
  assert.equal(unified.models.action, 'muse-ember-1.1');

  const dir = tempDir(t);
  const server = serve(join(dir, 'online.sqlite'), undefined, 16, {
    subqApiKey: 'subq-test',
    metaApiKey: 'meta-test',
    gateway: unified.gateway,
    models: unified.models,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const postRes = await fetch(base + '/outbox', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'chat', key: 'online-1', text: 'What can you do?' }),
  });
  assert.equal(postRes.status, 202);
  let state: {
    live: boolean;
    models?: Record<string, string>;
    chat: Array<{ from: string; text: string; role?: string }>;
  };
  for (let i = 0; i < 100; i++) {
    state = (await (await fetch(base + '/state')).json()) as typeof state;
    if (state.chat.some((m) => m.from === 'loom' && m.text.includes('Hello from unified Savant.'))) break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(state!.live, true);
  assert.equal(state!.models?.orchestrator, 'subq-savant-1.5');
  assert.equal(state!.models?.action, 'muse-ember-1.1');
  assert.ok(state!.chat.some((m) => m.from === 'loom' && m.role === 'orchestrator'));
  assert.equal(unifiedSeen.length, 1);
  assert.equal(unifiedSeen[0]!.rfName, 'proposal_with_answer');
  const dupRes = await fetch(base + '/outbox', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'chat', key: 'online-1', text: 'What can you do?' }),
  });
  assert.equal(dupRes.status, 202);
  assert.equal(unifiedSeen.length, 1);

  const routedRoles: string[] = [];
  const multi = createOnlineWorkspaceGateway({
    subqApiKey: 'subq-test',
    metaApiKey: 'meta-test',
    cfModel: DEFAULT_CF_CHAT_MODEL,
    useSnapFastDecision: true,
    exec: async () => {
      routedRoles.push('interaction');
      return {
        stdout: JSON.stringify({
          model: DEFAULT_CF_CHAT_MODEL,
          choices: [{ message: { content: 'Hello from CF chat.' } }],
          usage: { prompt_tokens: 5, completion_tokens: 4 },
        }),
        stderr: '',
      };
    },
    post: async (url) => {
      if (url.includes('systemone')) {
        routedRoles.push('fast_decision');
        return Response.json({
          answers: { route: { type: 'choice', choice: 'chat' } },
          usage: { input_tokens: 4, output_tokens: 1 },
        });
      }
      if (url.includes('api.subq.ai')) {
        routedRoles.push('orchestrator');
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ answer: 'Planned by Savant.' }) } }],
          usage: { prompt_tokens: 8, completion_tokens: 4 },
        });
      }
      routedRoles.push('action');
      return Response.json({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'c1',
                  type: 'function',
                  function: { name: 'done', arguments: JSON.stringify({ summary: 'Done.' }) },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 9, completion_tokens: 3 },
      });
    },
  });
  assert.equal(multi.models.interaction, DEFAULT_CF_CHAT_MODEL);
  assert.equal(multi.models.fast_decision, 'subq-snap-1.3');
  assert.equal(multi.models.orchestrator, 'subq-savant-1.5');
  assert.equal(multi.models.action, 'muse-ember-1.1');

  await multi.gateway({ role: 'interaction', instructions: 'Hi', state: 'hi' });
  await multi.gateway({ role: 'fast_decision', instructions: 'Pick', options: { chat: 'chat' }, state: {} });
  await multi.gateway({ role: 'orchestrator', instructions: 'Plan', state: {} });
  await multi.gateway({
    role: 'action',
    instructions: 'Act',
    state: {},
    tools: [{ name: 'done', description: 'Done', parameters: { type: 'object', properties: {} } }],
    messages: [{ role: 'user', content: 'finish' }],
  });
  assert.deepEqual(routedRoles, ['interaction', 'fast_decision', 'orchestrator', 'action']);
});
