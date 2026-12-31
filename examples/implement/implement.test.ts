import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { serve } from '../workspace.ts';
import { buildCompactDiff, buildUnifiedPreviewDiff } from './diff.ts';
import { ImplementationManager } from './manager.ts';
import { SqliteImplementationRunStore } from './store.ts';
import type {
  ImplementationBackend,
  ImplementationBackendHandle,
  ImplementationBackendHooks,
  ImplementationBackendOutcome,
  ImplementationDispatchRequest,
  ImplementationInterruptOutcome,
  ImplementationLifecycleEvent,
  ImplementationReconcileOutcome,
} from './types.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('buildCompactDiff and buildUnifiedPreviewDiff produce bounded previews', () => {
  const diff = buildCompactDiff('src/a.ts', 'const a = 1;\nconst b = 2;', 'const a = 1;\nconst b = 3;');
  assert.equal(diff.path, 'src/a.ts');
  assert.equal(diff.beforeLines, 2);
  assert.equal(diff.afterLines, 2);
  assert.match(diff.preview, /- 2: const b = 2;/);
  assert.match(diff.preview, /\+ 2: const b = 3;/);

  const unchanged = buildCompactDiff('src/a.ts', 'same', 'same');
  assert.equal(unchanged.preview, '(content unchanged)');

  const unified = buildUnifiedPreviewDiff(
    'src/b.ts',
    'diff --git a/src/b.ts b/src/b.ts\nindex 111..222 100644\n--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1 @@\n-old\n+new',
    1,
    1,
  );
  assert.equal(unified.preview.includes('diff --git'), false);
  assert.match(unified.preview, /\+new/);
});

test('ImplementationManager tracks deterministic lifecycle, steering, and pending questions', async () => {
  const gate = deferred<ImplementationBackendOutcome>();
  const steered: Array<{ message: string; key: string }> = [];
  const answered: Array<{ requestId: string; answers: Readonly<Record<string, unknown>> }> = [];
  const cleaned: ImplementationBackendHandle[] = [];
  let activeHooks: ImplementationBackendHooks | undefined;
  let activeRequest: ImplementationDispatchRequest | undefined;

  const backend: ImplementationBackend = {
    name: 'fake-backend',
    defaultModelLabel: 'fake/model-1',
    maxSteps: 5,
    supportsSteer: true,
    async start(request, hooks) {
      activeRequest = request;
      activeHooks = hooks;
      hooks.setHandle({
        runId: request.runId,
        clientRequestId: request.clientRequestId,
        externalRef: { backend: 'fake-backend', threadId: 'thr-1', branch: 'wt/1' },
      });
      hooks.update({ steps: 1 });
      return gate.promise;
    },
    async steer(_handle, message, clientRequestId) {
      steered.push({ message, key: clientRequestId });
      return true;
    },
    async answerQuestion(_handle, requestId, answers) {
      answered.push({ requestId, answers });
      return true;
    },
    async cleanup(handle) {
      cleaned.push(handle);
    },
  };

  let clock = 1000;
  const events: ImplementationLifecycleEvent[] = [];
  const manager = new ImplementationManager({
    backend,
    now: () => (clock += 10),
    nextKey: (prefix, runId, seq) => `k:${prefix}:${runId}:${seq}`,
    onEvent: (event) => events.push(event),
  });

  const started = manager.start('Add helper');
  assert.equal(started.id, 1);
  assert.equal(started.backend, 'fake-backend');
  assert.equal(started.status, 'implementing');
  assert.equal(started.responsible_party, 'action');
  assert.equal(activeRequest?.clientRequestId, 'k:start:1:1');

  const badSteer = await manager.steer(1, '   ');
  assert.equal(badSteer.accepted, false);

  const okSteer = await manager.steer(1, 'Keep it minimal');
  assert.equal(okSteer.accepted, true);
  assert.deepEqual(steered, [{ message: 'Keep it minimal', key: 'k:steer:1:2' }]);

  activeHooks!.update({
    status: 'waiting_for_user',
    pendingQuestion: {
      requestId: 'req-42',
      prompt: 'Export from index?',
      options: [{ label: 'Yes' }, { label: 'No' }],
    },
  });
  const waiting = manager.get(1)!;
  assert.equal(waiting.status, 'waiting_for_user');
  assert.equal(waiting.responsible_party, 'user');
  assert.equal(waiting.pendingQuestion?.requestId, 'req-42');

  const wrongAnswer = await manager.answerQuestion(1, 'wrong', { response: 'Yes' });
  assert.equal(wrongAnswer.accepted, false);

  const rightAnswer = await manager.answerQuestion(1, 'req-42', { response: 'Yes' });
  assert.equal(rightAnswer.accepted, true);
  assert.equal(manager.get(1)?.status, 'implementing');
  assert.equal(manager.get(1)?.pendingQuestion, undefined);
  assert.deepEqual(answered, [{ requestId: 'req-42', answers: { response: 'Yes' } }]);

  gate.resolve({
    status: 'ready',
    summary: 'Implemented helper.',
    editedFiles: ['src/helper.ts'],
    diffs: [buildCompactDiff('src/helper.ts', '', 'export const helper = () => 1;')],
  });
  const done = await manager.waitFor(1);
  assert.equal(done?.status, 'ready');
  assert.equal(done?.responsible_party, 'user');
  assert.equal(done?.canCancel, false);
  assert.equal(done?.canSteer, false);
  assert.deepEqual(done?.editedFiles, ['src/helper.ts']);

  const lateSteer = await manager.steer(1, 'too late');
  assert.equal(lateSteer.accepted, false);

  assert.equal(await manager.dismiss(1), true);
  assert.equal(cleaned.length, 1);
  assert.equal(manager.list().length, 0);
  assert.ok(events.some((e) => e.kind === 'started'));
  assert.ok(events.some((e) => e.kind === 'steered'));
  assert.ok(events.some((e) => e.kind === 'answered'));
  assert.ok(events.some((e) => e.kind === 'settled'));
  assert.ok(events.some((e) => e.kind === 'dismissed'));
});

test('ImplementationManager enters uncertain state on unverified interrupt and settles via reconcile', async () => {
  const gate = deferred<ImplementationBackendOutcome>();
  let interruptOutcome: ImplementationInterruptOutcome = {
    settled: 'uncertain',
    reason: 'Worktree has 1 uncommitted edit after interrupt',
    editedFiles: ['packages/tapestry/src/index.ts'],
    diffs: [buildCompactDiff('packages/tapestry/src/index.ts', 'a', 'b')],
  };
  let reconcileOutcomes: ImplementationReconcileOutcome[] = [
    { settled: 'uncertain', reason: 'Still running' },
    {
      settled: 'ready',
      summary: 'Worker stopped with 1 edited file ready for review.',
      editedFiles: ['packages/tapestry/src/index.ts'],
      diffs: [buildCompactDiff('packages/tapestry/src/index.ts', 'a', 'b')],
    },
  ];

  const backend: ImplementationBackend = {
    name: 'fake-async',
    defaultModelLabel: 'fake/model-async',
    maxSteps: 10,
    supportsSteer: true,
    async start(request, hooks) {
      hooks.setHandle({ runId: request.runId, clientRequestId: request.clientRequestId });
      return gate.promise;
    },
    async interrupt() {
      return interruptOutcome;
    },
    async reconcile() {
      return reconcileOutcomes.shift()!;
    },
  };

  const manager = new ImplementationManager({ backend });
  manager.start('Modify tapestry');

  const cancelled = await manager.cancel(1, 'Stop now');
  assert.equal(cancelled.accepted, true);
  assert.equal(cancelled.view?.status, 'uncertain');
  assert.equal(cancelled.view?.responsible_party, 'external');
  assert.equal(cancelled.view?.canReconcile, true);
  assert.equal(cancelled.view?.canCancel, false);
  assert.equal(cancelled.view?.editedFiles.length, 1);

  const rec1 = await manager.reconcile(1);
  assert.equal(rec1.accepted, true);
  assert.equal(rec1.view?.status, 'uncertain');
  assert.equal(rec1.view?.uncertainReason, 'Still running');

  const rec2 = await manager.reconcile(1);
  assert.equal(rec2.accepted, true);
  assert.equal(rec2.view?.status, 'ready');
  assert.equal(rec2.view?.responsible_party, 'user');
  assert.equal(rec2.view?.canReconcile, false);

  gate.resolve({ status: 'cancelled' });
  await manager.waitFor(1);
  assert.equal(manager.get(1)?.status, 'ready');

  interruptOutcome = { settled: 'cancelled', summary: 'Cleanly aborted.' };
  const gate2 = deferred<ImplementationBackendOutcome>();
  const cleanBackend: ImplementationBackend = {
    ...backend,
    async start(request, hooks) {
      hooks.setHandle({ runId: request.runId, clientRequestId: request.clientRequestId });
      return gate2.promise;
    },
  };
  const manager2 = new ImplementationManager({ backend: cleanBackend });
  manager2.start('Clean cancel');
  const cleanResult = await manager2.cancel(1);
  assert.equal(cleanResult.accepted, true);
  assert.equal(cleanResult.view?.status, 'cancelled');
  assert.equal(cleanResult.view?.responsible_party, 'nobody');
  assert.equal(cleanResult.view?.canReconcile, false);
  gate2.resolve({ status: 'cancelled' });
});

test('SqliteImplementationRunStore persists runs across restart, resumes attachable runs, and marks non-resumable in-flight runs uncertain', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'weave-impl-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'runs.sqlite');

  const startGate1 = deferred<ImplementationBackendOutcome>();
  const resumeGate1 = deferred<ImplementationBackendOutcome>();
  let startCalls = 0;
  let resumeCalls = 0;
  let cleanupCalls = 0;

  const resumableBackend: ImplementationBackend = {
    name: 'resumable-backend',
    defaultModelLabel: 'fake/resumable',
    maxSteps: 10,
    supportsSteer: true,
    async start(request, hooks) {
      startCalls += 1;
      hooks.setHandle({
        runId: request.runId,
        clientRequestId: request.clientRequestId,
        externalRef: { backend: 'resumable-backend', threadId: 'run-persist-1', branch: 'wt/1' },
        data: { threadId: 'run-persist-1' },
      });
      hooks.update({ steps: 2 });
      return startGate1.promise;
    },
    async resume(handle, hooks) {
      resumeCalls += 1;
      assert.equal(handle.externalRef?.threadId, 'run-persist-1');
      hooks.update({ steps: 3 });
      return resumeGate1.promise;
    },
    async cleanup() {
      cleanupCalls += 1;
    },
  };

  const first = new ImplementationManager({
    backend: resumableBackend,
    store: new SqliteImplementationRunStore(dbPath),
  });
  first.start('Survive restart');
  assert.equal(first.get(1)?.steps, 2);
  first.close();
  assert.equal(cleanupCalls, 0);
  assert.equal(startCalls, 1);

  const events: ImplementationLifecycleEvent[] = [];
  const second = new ImplementationManager({
    backend: resumableBackend,
    store: new SqliteImplementationRunStore(dbPath),
    onEvent: (event) => events.push(event),
  });
  assert.equal(second.list().length, 1);
  assert.equal(second.get(1)?.status, 'implementing');
  assert.equal(resumeCalls, 0);

  assert.equal(second.recover(), 1);
  assert.equal(second.recover(), 0);
  assert.equal(startCalls, 1);
  assert.equal(resumeCalls, 1);
  assert.ok(events.some((e) => e.kind === 'recovered' && e.detail === 'resumed'));

  resumeGate1.resolve({
    status: 'ready',
    summary: 'Finished after re-attach.',
    editedFiles: ['src/reattached.ts'],
  });
  const settled = await second.waitFor(1);
  assert.equal(settled?.status, 'ready');
  assert.equal(settled?.summary, 'Finished after re-attach.');
  second.close();

  const third = new ImplementationManager({
    backend: resumableBackend,
    store: new SqliteImplementationRunStore(dbPath),
  });
  assert.equal(third.recover(), 0);
  assert.equal(third.get(1)?.status, 'ready');
  const nextRun = third.start('Second run');
  assert.equal(nextRun.id, 2);
  assert.equal(await third.dismiss(1), true);
  assert.equal(cleanupCalls, 1);
  third.close();

  const nonResumablePath = join(dir, 'non-resumable.sqlite');
  const stuckGate = deferred<ImplementationBackendOutcome>();
  const nonResumableBackend: ImplementationBackend = {
    name: 'local-only',
    defaultModelLabel: 'local/1',
    maxSteps: 5,
    async start(request, hooks) {
      hooks.setHandle({
        runId: request.runId,
        clientRequestId: request.clientRequestId,
      });
      return stuckGate.promise;
    },
    async reconcile() {
      return { settled: 'cancelled', summary: 'Confirmed clean after restart.' };
    },
  };

  const nr1 = new ImplementationManager({
    backend: nonResumableBackend,
    store: new SqliteImplementationRunStore(nonResumablePath),
  });
  nr1.start('Crash mid-flight');
  nr1.close();

  const nr2 = new ImplementationManager({
    backend: nonResumableBackend,
    store: new SqliteImplementationRunStore(nonResumablePath),
  });
  assert.equal(nr2.recover(), 1);
  const uncertain = nr2.get(1)!;
  assert.equal(uncertain.status, 'uncertain');
  assert.equal(uncertain.responsible_party, 'external');
  assert.equal(uncertain.canReconcile, true);
  const reconciled = await nr2.reconcile(1);
  assert.equal(reconciled.accepted, true);
  assert.equal(reconciled.view?.status, 'cancelled');
  nr2.close();
});

test('workspace server injects custom ImplementationBackend, handles steer/answer/reconcile over /outbox, and resumes across SQLite restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'weave-impl-http-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'workspace.sqlite');

  const steered: Array<{ message: string; key: string }> = [];
  const answered: Array<{ requestId: string; answers: Readonly<Record<string, unknown>> }> = [];
  let startCalls = 0;
  let resumeCalls = 0;
  let cleanedCount = 0;
  const startGate = deferred<ImplementationBackendOutcome>();
  const resumeGate = deferred<ImplementationBackendOutcome>();

  const makeBackend = (): ImplementationBackend => ({
    name: 'fake-worker',
    defaultModelLabel: 'fake/worker-1',
    maxSteps: 8,
    supportsSteer: true,
    async start(request, hooks) {
      startCalls += 1;
      hooks.setHandle({
        runId: request.runId,
        clientRequestId: request.clientRequestId,
        externalRef: { backend: 'fake-worker', threadId: 'ext-1', branch: 'feat/1' },
      });
      hooks.update({
        status: 'waiting_for_user',
        steps: 1,
        pendingQuestion: {
          requestId: 'q-1',
          prompt: 'Proceed with strict types?',
          options: [{ label: 'Yes' }, { label: 'No' }],
        },
      });
      return startGate.promise;
    },
    async resume(_handle, hooks) {
      resumeCalls += 1;
      hooks.update({ steps: 2 });
      return resumeGate.promise;
    },
    async steer(_handle, message, clientRequestId) {
      steered.push({ message, key: clientRequestId });
      return true;
    },
    async answerQuestion(_handle, requestId, answers) {
      answered.push({ requestId, answers });
      return true;
    },
    async cleanup() {
      cleanedCount += 1;
    },
  });

  const makeServer = () =>
    serve(dbPath, undefined, 16, {
      repoRoot: dir,
      gateway: async ({ options }) =>
        options
          ? { choice: 'implement', model: 'fixture', inputTokens: 1, outputTokens: 1 }
          : { answer: 'ok', model: 'fixture', inputTokens: 1, outputTokens: 1 },
      models: {
        interaction: 'fixture',
        fast_decision: 'fixture',
        orchestrator: 'fixture',
        action: 'fake/worker-1',
      },
      implementationBackend: makeBackend(),
    });

  const s1 = makeServer();
  await new Promise<void>((resolve) => s1.listen(0, '127.0.0.1', resolve));
  const base1 = 'http://127.0.0.1:' + (s1.address() as AddressInfo).port;
  const post1 = (body: unknown) =>
    fetch(base1 + '/outbox', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  assert.equal((await post1({ kind: 'chat', key: 'c1', text: 'Implement helper' })).status, 202);
  let waiting: { id: number; status: string; pendingQuestion?: { requestId: string } } | undefined;
  for (let i = 0; i < 100; i++) {
    const state = (await (await fetch(base1 + '/state')).json()) as {
      implementations?: Array<{ id: number; status: string; pendingQuestion?: { requestId: string } }>;
    };
    if (state.implementations?.[0]?.status === 'waiting_for_user') {
      waiting = state.implementations[0];
      break;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(waiting);
  assert.equal(
    (await post1({ kind: 'steer_impl', id: waiting.id, message: 'Keep it concise', key: 'sk-1' })).status,
    202,
  );
  assert.deepEqual(steered, [{ message: 'Keep it concise', key: 'sk-1' }]);
  assert.equal(
    (await post1({ kind: 'answer_impl', id: waiting.id, requestId: 'q-1', answers: { response: 'Yes' } })).status,
    202,
  );
  assert.deepEqual(answered, [{ requestId: 'q-1', answers: { response: 'Yes' } }]);

  s1.closeAllConnections();
  await new Promise<void>((resolve) => s1.close(() => resolve()));
  assert.equal(cleanedCount, 0);

  const s2 = makeServer();
  await new Promise<void>((resolve) => s2.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    s2.closeAllConnections();
    return new Promise<void>((resolve) => s2.close(() => resolve()));
  });
  const base2 = 'http://127.0.0.1:' + (s2.address() as AddressInfo).port;
  assert.equal(startCalls, 1);
  assert.equal(resumeCalls, 1);

  resumeGate.resolve({
    status: 'ready',
    summary: 'Completed after restart.',
    editedFiles: ['src/helper.ts'],
  });
  let ready: { id: number; status: string; summary?: string } | undefined;
  for (let i = 0; i < 100; i++) {
    const state = (await (await fetch(base2 + '/state')).json()) as {
      implementations?: Array<{ id: number; status: string; summary?: string }>;
    };
    if (state.implementations?.[0]?.status === 'ready') {
      ready = state.implementations[0];
      break;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(ready);
  assert.equal(ready.summary, 'Completed after restart.');

  const dismissRes = await fetch(base2 + '/outbox', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'dismiss_impl', id: ready.id }),
  });
  assert.equal(dismissRes.status, 202);
  assert.equal(cleanedCount, 1);
});
