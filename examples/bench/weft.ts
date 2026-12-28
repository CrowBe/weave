import { createWeftSink, serializeRecord, validateRecord, type WeftRecord } from '@weave/weft';
import { openTraceStore } from '@weave/weft/sqlite';
import { sha256Hex, type BenchmarkCase } from './harness.ts';

const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;

function buildWeftStream(count: number): readonly WeftRecord[] {
  const records: WeftRecord[] = [];
  const traceId = 'bench-trace-1';
  for (let i = 0; i < count; i += 1) {
    const id = `rec-${i}`;
    const parentId = i === 0 ? null : `rec-${Math.max(0, i - 1)}`;
    const threadId = `t-${i % 8}`;
    const mod = i % 8;
    if (i === 0) {
      records.push({
        schema: 'weft.record@1',
        trace_id: traceId,
        record_id: id,
        emitter: { kind: 'loom', id: 'loom.bench' },
        sequence: i,
        kind: 'goal.intent',
        thread_id: null,
        parent_id: null,
        links: [],
        evidence: [{ source: 'observation', ref: 'obs:0' }],
        fields: {
          goal_ref: 'goal-bench-1',
          statement: { content_class: 'non_sensitive', digest: DIGEST_A },
          criteria: ['c1', 'c2'],
        },
      });
    } else if (mod === 1) {
      records.push({
        schema: 'weft.record@1',
        trace_id: traceId,
        record_id: id,
        emitter: { kind: 'loom', id: 'loom.bench' },
        sequence: i,
        kind: 'context.assembled',
        thread_id: threadId,
        parent_id: parentId,
        links: [],
        evidence: [{ source: 'observation', ref: `obs:${i}` }],
        fields: {
          assembly_ref: `asm:${i}`,
          consumer: 'orchestrator',
          slices: ['objectives', 'packets', 'evidence'],
          source_revision: i,
          omissions: i % 3,
          disclosed_bytes: 4096 + (i % 512),
          cost_micros: 12,
        },
      });
    } else if (mod === 2) {
      records.push({
        schema: 'weft.record@1',
        trace_id: traceId,
        record_id: id,
        emitter: { kind: 'loom', id: 'loom.bench' },
        sequence: i,
        kind: 'cycle.weighed',
        thread_id: threadId,
        parent_id: parentId,
        links: [{ rel: 'caused_by', record_id: `rec-${i - 1}` }],
        evidence: [{ source: 'observation', ref: `obs:${i}` }],
        fields: {
          cycle_no: i,
          state_revision: i,
          procedure: 'inspect_and_report@1',
          weights_ref: `obs:${i}`,
          cost_micros: 25,
          candidates: [
            {
              candidate_ref: `cand-a-${i}`,
              operation: 'source.inspect',
              eligibility: 'allowed',
              weight: 0.92,
              disposition: 'selected',
            },
            {
              candidate_ref: `cand-b-${i}`,
              operation: 'report.archive',
              eligibility: 'approval_required',
              weight: null,
              disposition: 'policy_filtered',
            },
          ],
        },
      });
    } else if (mod === 3) {
      records.push({
        schema: 'weft.record@1',
        trace_id: traceId,
        record_id: id,
        emitter: { kind: 'loom', id: 'loom.bench' },
        sequence: i,
        kind: 'route.selected',
        thread_id: threadId,
        parent_id: parentId,
        links: [],
        evidence: [{ source: 'observation', ref: `obs:${i}` }],
        fields: {
          request_ref: `req:${i}`,
          routed_unit: 'bench-fixture',
          tier: 'standard',
          prefix_cache: i % 2 === 0 ? 'hit' : 'reload',
        },
      });
    } else if (mod === 4) {
      records.push({
        schema: 'weft.record@1',
        trace_id: traceId,
        record_id: id,
        emitter: { kind: 'loom', id: 'loom.bench' },
        sequence: i,
        kind: 'judgment',
        thread_id: threadId,
        parent_id: parentId,
        links: [],
        evidence: [
          { source: 'observation', ref: `obs:${i}` },
          { source: 'inference_request', ref: `req:${i - 1}` },
        ],
        fields: {
          site: 'route',
          request_ref: `req:${i - 1}`,
          accepted: true,
          confidence: 0.94,
          routed_unit: 'bench-fixture',
        },
      });
    } else if (mod === 5) {
      records.push({
        schema: 'weft.record@1',
        trace_id: traceId,
        record_id: id,
        emitter: { kind: 'loom', id: 'loom.bench' },
        sequence: i,
        kind: 'inference.attempt',
        thread_id: threadId,
        parent_id: parentId,
        links: [],
        evidence: [
          { source: 'observation', ref: `obs:${i}` },
          { source: 'inference_request', ref: `req:${i - 2}` },
        ],
        fields: {
          request_ref: `req:${i - 2}`,
          routed_unit: 'bench-fixture',
          attempt_no: 1,
          disposition: 'accepted',
          input_tokens: 420 + (i % 100),
          output_tokens: 32 + (i % 16),
          spent_micros: 150,
          cost_is_upper_bound: false,
          latency_ms: 14.5,
        },
      });
    } else if (mod === 6) {
      records.push({
        schema: 'weft.record@1',
        trace_id: traceId,
        record_id: id,
        emitter: { kind: 'loom', id: 'loom.bench' },
        sequence: i,
        kind: 'action.transition',
        thread_id: threadId,
        parent_id: parentId,
        links: [],
        evidence: [
          { source: 'observation', ref: `obs:${i}` },
          { source: 'invocation', ref: `inv:${i}` },
        ],
        fields: {
          action_ref: `act:${i}`,
          operation: 'source.inspect',
          state: 'succeeded',
          contract_rev: 'r1',
        },
      });
    } else if (mod === 7) {
      records.push({
        schema: 'weft.record@1',
        trace_id: traceId,
        record_id: id,
        emitter: { kind: 'loom', id: 'loom.bench' },
        sequence: i,
        kind: 'budget',
        thread_id: threadId,
        parent_id: parentId,
        links: [],
        evidence: [{ source: 'observation', ref: `obs:${i}` }],
        fields: {
          line: 'judgments',
          limit: 1000,
          reserved: i,
          spent: i,
        },
      });
    } else {
      records.push({
        schema: 'weft.record@1',
        trace_id: traceId,
        record_id: id,
        emitter: { kind: 'loom', id: 'loom.bench' },
        sequence: i,
        kind: 'outcome',
        thread_id: threadId,
        parent_id: parentId,
        links: [],
        evidence: [
          { source: 'observation', ref: `obs:${i}` },
          { source: 'check', ref: DIGEST_B },
        ],
        fields: {
          subject: 'action',
          subject_ref: `act:${i - 2}`,
          status: 'succeeded',
          criteria_met: 2,
          criteria_total: 2,
        },
      });
    }
  }
  return records;
}

const identityRedact = (record: WeftRecord) => record;

function createValidateSerializeBench(): BenchmarkCase {
  const count = 1000;
  let records: readonly WeftRecord[] = [];
  return {
    id: 'weft.validate_and_serialize',
    suite: 'weft',
    description:
      'Validate, redact, credential-screen, and canonically serialize 1,000 mixed weft.record@1 records to JSONL',
    workUnits: count,
    unitLabel: 'records',
    defaultWarmup: 3,
    defaultIterations: 15,
    setup() {
      records = buildWeftStream(count);
    },
    run() {
      let bytes = 0;
      let lastLine = '';
      for (const record of records) {
        const verdict = validateRecord(record);
        if (!verdict.ok) throw new Error(`Validation failed: ${verdict.reason}`);
        const line = serializeRecord(record, identityRedact);
        bytes += line.length;
        lastLine = line;
      }
      return sha256Hex(`${bytes}:${lastLine}`);
    },
  };
}

function createSqliteBatchBench(): BenchmarkCase {
  const count = 500;
  let jsonl = '';
  return {
    id: 'weft.sqlite.import_and_read',
    suite: 'weft',
    description:
      'Atomic BEGIN IMMEDIATE SQLite importJsonl + full read() of 500 weft.record@1 records across subtype tables',
    workUnits: count,
    unitLabel: 'records',
    defaultWarmup: 2,
    defaultIterations: 10,
    setup() {
      const records = buildWeftStream(count);
      jsonl = records.map((r) => serializeRecord(r, identityRedact)).join('');
    },
    async run() {
      const opened = openTraceStore(':memory:', {
        redact: identityRedact,
        redactTrace: (r) => r,
      });
      if (!opened.ok) throw new Error(`Open failed: ${opened.reason}`);
      try {
        const imported = await opened.store.importJsonl(jsonl);
        if (!imported.ok) throw new Error(`Import failed: ${imported.reason}`);
        const read = opened.store.read();
        if (!read.ok) throw new Error(`Read failed: ${read.reason}`);
        const lastRow = read.rows.at(-1);
        const lastId = lastRow && 'record_id' in lastRow ? lastRow.record_id : '';
        return sha256Hex(`${imported.inserted}:${read.rows.length}:${lastId}`);
      } finally {
        opened.store.close();
      }
    },
  };
}

function createSinkStreamBench(): BenchmarkCase {
  const count = 1000;
  let records: readonly WeftRecord[] = [];
  return {
    id: 'weft.sink.emit_stream',
    suite: 'weft',
    description:
      'createWeftSink fail-closed streaming redaction, validation, credential screen, and JSONL emit over 1,000 weft.record@1 records',
    workUnits: count,
    unitLabel: 'records',
    defaultWarmup: 3,
    defaultIterations: 15,
    setup() {
      records = buildWeftStream(count);
    },
    run() {
      let bytes = 0;
      let lines = 0;
      const sink = createWeftSink({
        redact: identityRedact,
        write(line) {
          bytes += line.length;
          lines += 1;
        },
      });
      for (const record of records) {
        sink.emit(record);
      }
      return sha256Hex(`${lines}:${bytes}:${sink.rejected}`);
    },
  };
}

export function weftBenchmarks(): readonly BenchmarkCase[] {
  return [createValidateSerializeBench(), createSqliteBatchBench(), createSinkStreamBench()];
}
