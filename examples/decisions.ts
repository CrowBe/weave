import type { DecisionLedger } from '@weave/weave';
import { serializeRecord, type WeftRecord } from '@weave/weft';

export function weftLines(ledger: DecisionLedger) {
  const trace_id = ledger.trace_id;
  if (!trace_id) throw Error('Missing workspace trace identity');
  const routes = new Map<number, { id: string; unit: string; request_ref: string }>();
  const lines: string[] = [];
  function emit(record: WeftRecord) {
    lines.push(serializeRecord(record, (r) => r));
  }
  for (const result of ledger.results) {
    const snapshot = ledger.snapshots[result.request]!;
    const previous = snapshot.previous;
    const prior = previous === null ? undefined : routes.get(previous);
    const request_ref = prior?.request_ref ?? 'request-' + result.request;
    const routed_unit = result.model ?? snapshot.role;
    const envelope = {
      schema: 'weft.record@1',
      trace_id,
      emitter: { kind: 'loom', id: 'inspection' },
      thread_id: null,
      evidence: [
        { source: 'observation', ref: 'result-' + result.request },
        { source: 'inference_request', ref: request_ref },
      ],
    } as const;
    let route = prior;
    if (!prior || prior.unit !== routed_unit) {
      route = { id: 'route-' + result.request, unit: routed_unit, request_ref };
      emit({
        ...envelope,
        sequence: lines.length,
        kind: 'route.selected',
        record_id: route.id,
        parent_id: null,
        links: prior
          ? [
              { rel: 'supersedes', record_id: prior.id },
              { rel: 'caused_by', record_id: 'attempt-' + previous },
            ]
          : [],
        fields: {
          request_ref,
          routed_unit,
          ...(result.cached_tokens && result.cached_tokens > 0 ? { prefix_cache: 'hit' as const } : {}),
        },
      });
    }
    routes.set(result.request, route!);
    if (result.confidence !== null) {
      emit({
        ...envelope,
        sequence: lines.length,
        kind: 'judgment',
        record_id: 'judgment-' + result.request,
        parent_id: route!.id,
        links: [],
        fields: {
          site: snapshot.role,
          request_ref,
          accepted: result.disposition === 'accepted',
          confidence: result.confidence,
          routed_unit,
        },
      });
    }
    const record_id = 'attempt-' + result.request;
    emit({
      ...envelope,
      record_id,
      sequence: lines.length,
      kind: 'inference.attempt',
      parent_id: route!.id,
      links: previous === null ? [] : [{ rel: 'retry_of', record_id: 'attempt-' + previous }],
      fields: {
        request_ref,
        routed_unit,
        attempt_no: snapshot.attempt,
        disposition: result.disposition,
        ...(result.elapsed_ms === null ? {} : { latency_ms: result.elapsed_ms }),
        ...(result.input_tokens === null ? {} : { input_tokens: result.input_tokens }),
        ...(result.output_tokens === null ? {} : { output_tokens: result.output_tokens }),
        ...(result.model === 'fixture' ? { spent_micros: 0 } : {}),
      },
    });
    if (result.disposition === 'failed') {
      emit({
        ...envelope,
        sequence: lines.length,
        kind: 'error',
        record_id: 'error-' + result.request,
        parent_id: record_id,
        links: [],
        fields: {
          code: 'decision_unavailable',
          retryable: snapshot.task.kind === 'route' ? snapshot.attempt < 3 : snapshot.attempt < 2,
        },
      });
    }
  }
  return lines.join('');
}
