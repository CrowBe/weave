import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createGrantAuthority, type CapabilityContract, type Grant } from '@weave/agentsop';
import {
  AgentFabricHost,
  CODE_RUN,
  CodeModeSession,
  FabricLifecycle,
  IsolateRunner,
  REPORT_PUBLISH,
  SHELL_RUN,
  SOURCE_INSPECT,
  TEXT_NORMALIZE,
  collapseWhitespace,
  describeReadOnlyCatalogue,
  extractCrystallizationCandidates,
  formatReadOnlyCatalogue,
  isReadOnlyContract,
  type WeftRecordShape,
} from '@weave/agentfabric';

function inspectGrant(authority: ReturnType<typeof createGrantAuthority>, source: string, action_id: string): Grant {
  return authority.issue({
    action_id,
    operation: SOURCE_INSPECT.id,
    contract_rev: SOURCE_INSPECT.revision,
    permissions: [{ resource: source, mode: 'read' }],
    effects: [{ resource: source, mode: 'read' }],
    issued_at: 1,
  });
}

function fakeClock(step = 5) {
  let t = 1000;
  return {
    now(): number {
      t += step;
      return t;
    },
  };
}

function realTimer() {
  return {
    sleep(ms: number, signal?: AbortSignal): Promise<void> {
      if (signal?.aborted) {
        return Promise.reject(new Error('aborted'));
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        const onAbort = (): void => {
          clearTimeout(timer);
          reject(new Error('aborted'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
}

describe('code-mode isolate & read-only broker', () => {
  it('filters catalogue strictly to read-only and pure capabilities', () => {
    assert.equal(isReadOnlyContract(SOURCE_INSPECT), true);
    assert.equal(isReadOnlyContract(TEXT_NORMALIZE), true);
    assert.equal(isReadOnlyContract(CODE_RUN), true);
    assert.equal(isReadOnlyContract(REPORT_PUBLISH), false);
    assert.equal(isReadOnlyContract(SHELL_RUN), false);

    const catalogue = describeReadOnlyCatalogue([REPORT_PUBLISH, SOURCE_INSPECT, SHELL_RUN, TEXT_NORMALIZE]);
    assert.deepEqual(
      catalogue.map((c) => c.id),
      ['source.inspect', 'text.normalize'],
    );
    const formatted = formatReadOnlyCatalogue([REPORT_PUBLISH, SOURCE_INSPECT, SHELL_RUN]);
    assert.match(formatted, /source\.inspect@r1/);
    assert.equal(formatted.includes('report.publish'), false);
    assert.equal(formatted.includes('shell.run'), false);
  });

  it('keeps isolate hardened and blocks broker.read and broker.write', async () => {
    const authority = createGrantAuthority();
    const host = new AgentFabricHost({ authority });
    const session = new CodeModeSession({ host, clock: fakeClock() });

    const { result } = await session.run({
      source: `
        return {
          hasProcess: typeof process !== 'undefined',
          hasRequire: typeof require !== 'undefined',
          hasFetch: typeof fetch !== 'undefined',
          hasBoot: typeof __boot !== 'undefined',
          readRes: broker.read('x'),
          writeRes: broker.write('x', 'y'),
        };
      `,
      input: {},
    });

    assert.equal(result.ok, true);
    if (!result.ok) throw new Error('expected ok');
    assert.deepEqual(result.output, {
      hasProcess: false,
      hasRequire: false,
      hasFetch: false,
      hasBoot: false,
      readRes: { ok: false, code: 'DENIED' },
      writeRes: { ok: false, code: 'DENIED' },
    });
  });

  it('composes multiple granted read-only capabilities in one turn with Weft provenance', async () => {
    const authority = createGrantAuthority();
    const weftRecords: WeftRecordShape[] = [];
    const host = new AgentFabricHost({ authority });
    const s1 = host.registerSource('doc:a', 'one\ntwo\nthree');
    const s2 = host.registerSource('doc:b', 'alpha\nbeta');
    const s3 = host.registerSource('doc:c', 'solo');

    host.installAdmitted(
      SOURCE_INSPECT,
      (inputs) => {
        const ref = (inputs as { source: string }).source;
        const body = host.content(ref) ?? '';
        const lines = body.split('\n').length;
        return {
          outcome: 'succeeded',
          output: { source: ref, revision: host.revision(ref) ?? 1, line_count: lines, digest: 'd:' + lines },
        };
      },
      'impl.inspect',
    );

    const session = new CodeModeSession({
      host,
      clock: fakeClock(4),
      weft: {
        trace_id: 'trace-code-1',
        emitter_id: 'fabric.code',
        emit: (record) => void weftRecords.push(record),
      },
    });

    const { invocation_id, result, snapshot } = await session.run({
      invocation_id: 'code:compose-1',
      source: `
        const results = await Promise.all(
          input.sources.map((source) => broker.invoke('source.inspect', { source }))
        );
        const lines = results.filter((r) => r.ok).map((r) => r.output.line_count);
        return {
          total_lines: lines.reduce((a, b) => a + b, 0),
          max_lines: Math.max(...lines),
          count: lines.length,
        };
      `,
      input: { sources: [s1, s2, s3] },
      grantFor: (operation, inputs, callIndex) => {
        if (operation !== SOURCE_INSPECT.id) return undefined;
        const source = (inputs as { source?: string })?.source;
        if (!source) return undefined;
        return inspectGrant(authority, source, `code:compose-1:g${callIndex}`);
      },
    });

    assert.equal(invocation_id, 'code:compose-1');
    assert.equal(result.ok, true);
    if (!result.ok) throw new Error('expected ok');
    assert.deepEqual(result.output, { total_lines: 6, max_lines: 3, count: 3 });
    assert.equal(result.broker_calls.length, 3);
    assert.equal(
      result.broker_calls.every((call) => call.ok && call.operation === SOURCE_INSPECT.id),
      true,
    );
    assert.equal(snapshot.pure, false);
    assert.deepEqual(snapshot.broker_operations, ['source.inspect']);
    assert.equal(snapshot.broker_call_count, 3);

    assert.deepEqual(
      weftRecords.map((r) => r.kind),
      [
        'capability.lifecycle',
        'capability.invoked',
        'capability.invoked',
        'capability.invoked',
        'capability.invoked',
        'outcome',
      ],
    );
    assert.deepEqual(
      weftRecords.map((r) => r.sequence),
      [1, 2, 3, 4, 5, 6],
    );
    const selectedId = weftRecords[0]!.record_id;
    for (const child of weftRecords.slice(1, 4)) {
      assert.equal(child.parent_id, selectedId);
      assert.equal(child.fields['execution_tier'], 'brokered_read');
      assert.equal(child.fields['status'], 'succeeded');
      assert.deepEqual(child.links, [{ rel: 'caused_by', record_id: selectedId }]);
    }
    assert.equal(weftRecords[4]!.fields['execution_tier'], 'untrusted');
    assert.equal(weftRecords[4]!.parent_id, selectedId);
    assert.equal(weftRecords[5]!.fields['status'], 'succeeded');
  });

  it('denies write capabilities even when granted and emits deterministic error records', async () => {
    const authority = createGrantAuthority();
    const weftRecords: WeftRecordShape[] = [];
    const host = new AgentFabricHost({ authority });
    const src = host.registerSource('doc:x', 'hello');
    const dst = host.registerDestination('dest:x');

    let writeExecuted = false;
    host.installAdmitted(
      REPORT_PUBLISH,
      () => {
        writeExecuted = true;
        return {
          outcome: 'succeeded',
          output: { invocation_id: 'i1', report_digest: 'r1', destination: dst, committed_revision: 2 },
        };
      },
      'impl.publish',
    );
    host.installAdmitted(
      SOURCE_INSPECT,
      () => ({ outcome: 'succeeded', output: { source: src, revision: 1, line_count: 1, digest: 'd1' } }),
      'impl.inspect',
    );

    const session = new CodeModeSession({
      host,
      weft: {
        trace_id: 'trace-deny-1',
        emitter_id: 'fabric.code',
        emit: (record) => void weftRecords.push(record),
      },
    });

    const { result } = await session.run({
      invocation_id: 'code:deny-1',
      source: `
        const writeAttempt = await broker.invoke('report.publish', {
          report: { entries: [], read_set: [] },
          read_set: [],
          sources: [input.src],
          destination: input.dst,
          expected_revision: 1,
        });
        const ungrantedRead = await broker.invoke('source.inspect', { source: input.src });
        return { writeAttempt, ungrantedRead };
      `,
      input: { src, dst },
      grantFor: (operation) => {
        if (operation === REPORT_PUBLISH.id) {
          return authority.issue({
            action_id: 'bad-write-grant',
            operation: REPORT_PUBLISH.id,
            contract_rev: REPORT_PUBLISH.revision,
            permissions: [
              { resource: src, mode: 'read' },
              { resource: dst, mode: 'write' },
            ],
            effects: [
              { resource: src, mode: 'read' },
              { resource: dst, mode: 'write' },
            ],
            issued_at: 1,
          });
        }
        return undefined;
      },
    });

    assert.equal(writeExecuted, false);
    assert.equal(result.ok, true);
    if (!result.ok) throw new Error('expected ok');
    assert.deepEqual(result.output, {
      writeAttempt: { ok: false, code: 'DENIED' },
      ungrantedRead: { ok: false, code: 'DENIED' },
    });
    assert.equal(weftRecords.filter((r) => r.kind === 'error' && r.fields['code'] === 'denied').length, 2);
  });

  it('enforces broker call cap, output size cap, syntax errors, CPU cap, wall timeout, and cancellation', async () => {
    const authority = createGrantAuthority();
    const host = new AgentFabricHost({ authority });
    host.installAdmitted(
      TEXT_NORMALIZE,
      (inputs) => ({
        outcome: 'succeeded',
        output: { text: collapseWhitespace(String((inputs as { text: string }).text)) },
      }),
      'impl.norm',
    );
    const session = new CodeModeSession({ host, timer: realTimer(), clock: fakeClock(2) });

    const overCalls = await session.run({
      max_broker_calls: 2,
      source: `
        const out = [];
        for (let i = 0; i < 4; i += 1) {
          out.push(await broker.invoke('text.normalize', { text: '  hi  ' + i }));
        }
        return out;
      `,
      input: {},
      grantFor: (_op, _inputs, callIndex) =>
        authority.issue({
          action_id: `norm-${callIndex}`,
          operation: TEXT_NORMALIZE.id,
          contract_rev: TEXT_NORMALIZE.revision,
          permissions: [],
          effects: [],
          issued_at: 1,
        }),
    });
    assert.equal(overCalls.result.ok, true);
    if (!overCalls.result.ok) throw new Error('expected ok');
    const items = overCalls.result.output as Array<{ ok: boolean; code?: string }>;
    assert.equal(items.filter((x) => x.ok).length, 2);
    assert.equal(items.filter((x) => !x.ok && x.code === 'BUDGET_EXCEEDED').length, 2);

    const overOutput = await session.run({
      max_output_bytes: 32,
      source: `return { big: 'x'.repeat(200) };`,
      input: {},
    });
    assert.equal(overOutput.result.ok, false);
    if (overOutput.result.ok) throw new Error('expected failure');
    assert.equal(overOutput.result.failure, 'output_budget_exceeded');

    const badSyntax = await session.run({
      source: `const = ;`,
      input: {},
    });
    assert.equal(badSyntax.result.ok, false);
    if (badSyntax.result.ok) throw new Error('expected failure');
    assert.equal(badSyntax.result.failure, 'syntax_error');

    const cpuSpin = await session.run({
      source: `for (;;) {}`,
      input: {},
    });
    assert.equal(cpuSpin.result.ok, false);
    if (cpuSpin.result.ok) throw new Error('expected failure');
    assert.equal(cpuSpin.result.failure, 'cpu_budget_exceeded');

    const slowContract: CapabilityContract = {
      id: 'slow.read',
      revision: 'r1',
      purpose: 'Slow read-only test capability',
      input: { ms: 'number' },
      output: { ok: 'boolean' },
      effects: [],
      permissions: [],
      failures: [],
      depends_on: [],
    };
    host.installAdmitted(
      slowContract,
      async (inputs) => {
        await realTimer().sleep(Number((inputs as { ms: number }).ms));
        return { outcome: 'succeeded', output: { ok: true } };
      },
      'impl.slow',
    );

    const wallTimeout = await session.run({
      max_wall_ms: 60,
      source: `await broker.invoke('slow.read', { ms: 500 }); return 1;`,
      input: {},
      grantFor: () =>
        authority.issue({
          action_id: 'slow-1',
          operation: slowContract.id,
          contract_rev: slowContract.revision,
          permissions: [],
          effects: [],
          issued_at: 1,
        }),
    });
    assert.equal(wallTimeout.result.ok, false);
    if (wallTimeout.result.ok) throw new Error('expected failure');
    assert.equal(wallTimeout.result.failure, 'timeout');

    const preAborted = new AbortController();
    preAborted.abort();
    const cancelled = await session.run({
      source: `return 1;`,
      input: {},
      signal: preAborted.signal,
    });
    assert.equal(cancelled.result.ok, false);
    if (cancelled.result.ok) throw new Error('expected failure');
    assert.equal(cancelled.result.failure, 'cancelled');

    const unsupportedSession = new CodeModeSession({
      host,
      runner: new IsolateRunner('unsupported'),
    });
    const unsupported = await unsupportedSession.run({ source: `return 1;`, input: {} });
    assert.equal(unsupported.result.ok, false);
    if (unsupported.result.ok) throw new Error('expected failure');
    assert.equal(unsupported.result.failure, 'isolation_unsupported');
  });

  it('crystallizes a recurring pure code-mode script through FabricLifecycle into an admitted capability', async () => {
    const authority = createGrantAuthority();
    const host = new AgentFabricHost({ authority });
    const session = new CodeModeSession({ host, clock: fakeClock(3) });

    const script = `
      const clean = String(input.text).trim().replace(/\\s+/g, ' ').toLowerCase();
      return { fold: clean };
    `;
    const inputs = [
      { text: '  Hello   World  ' },
      { text: 'Weave\t\tFabric' },
      { text: '  CODE   MODE  ' },
      { text: '  Hello   World  ' },
    ];

    for (const input of inputs) {
      const outcome = await session.run({ source: script, input });
      assert.equal(outcome.result.ok, true);
    }

    const candidates = extractCrystallizationCandidates(session.snapshots(), {
      minOccurrences: 3,
      minExamples: 3,
      pureOnly: true,
    });
    assert.equal(candidates.length, 1);
    const candidate = candidates[0]!;
    assert.equal(candidate.occurrences, 4);
    assert.equal(candidate.pure, true);
    assert.equal(candidate.visible.length, 2);
    assert.equal(candidate.held_out.length, 1);

    const contract: CapabilityContract = {
      id: 'text.fold_clean',
      revision: 'r1',
      purpose: 'Trim, collapse whitespace, and lowercase one text value',
      input: { text: 'string' },
      output: { fold: 'string' },
      effects: [],
      permissions: [],
      failures: [],
      depends_on: [],
    };
    const lifecycle = new FabricLifecycle(host, 'enforcing');
    assert.equal(lifecycle.proposeContract(contract).ok, true);
    assert.equal(lifecycle.submitCases('visible', candidate.visible).ok, true);
    assert.equal(lifecycle.submitCases('held_out', candidate.held_out).ok, true);
    assert.equal(lifecycle.validateCorpus().ok, true);
    assert.equal((await lifecycle.demonstrateRed()).ok, true);
    const implId = `crys.${candidate.source_digest.slice(0, 12)}`;
    assert.equal(lifecycle.attachImplementation(implId, candidate.source).ok, true);
    const green = await lifecycle.proveGreen(implId);
    assert.equal(green.ok, true);
    const req = lifecycle.requestAdmission(implId);
    assert.equal(req.ok, true);
    if (!req.ok) throw new Error('expected admission request');
    const admitted = lifecycle.admit({
      request_id: String(req.output['request_id']),
      implementation_id: implId,
      evidence_digest: String(req.output['evidence_digest']),
      approver: 'operator:test',
      authority_revision: 1,
    });
    assert.equal(admitted.ok, true);

    const grant = authority.issue({
      action_id: 'call-crystallized-1',
      operation: contract.id,
      contract_rev: contract.revision,
      permissions: [],
      effects: [],
      issued_at: 2,
    });
    const handle = host.invoke(grant, contract.id, { text: '  Crystallized   Works! ' });
    assert.equal(handle.kind, 'handle');
    if (handle.kind !== 'handle') throw new Error('expected handle');
    host.release(grant.action_id);
    const settled = await handle.result;
    assert.deepEqual(settled, { outcome: 'succeeded', output: { fold: 'crystallized works!' } });
  });

  it('excludes non-deterministic scripts from crystallization candidates', () => {
    const candidates = extractCrystallizationCandidates([
      {
        invocation_id: 'c1',
        source_digest: 'aaa111',
        source: 'return { x: 1 };',
        input_digest: 'in1',
        input: { a: 1 },
        broker_operations: [],
        pure: true,
        ok: true,
        output_digest: 'out1',
        output: { x: 1 },
        failure: null,
        latency_ms: 1,
        broker_call_count: 0,
      },
      {
        invocation_id: 'c2',
        source_digest: 'aaa111',
        source: 'return { x: 1 };',
        input_digest: 'in1',
        input: { a: 1 },
        broker_operations: [],
        pure: true,
        ok: true,
        output_digest: 'out2',
        output: { x: 2 },
        failure: null,
        latency_ms: 1,
        broker_call_count: 0,
      },
      {
        invocation_id: 'c3',
        source_digest: 'aaa111',
        source: 'return { x: 1 };',
        input_digest: 'in2',
        input: { a: 2 },
        broker_operations: [],
        pure: true,
        ok: true,
        output_digest: 'out3',
        output: { x: 3 },
        failure: null,
        latency_ms: 1,
        broker_call_count: 0,
      },
    ]);
    assert.deepEqual(candidates, []);
  });
});
