import type { State } from './state.js';

export function decisionLedger(state: State, models: readonly string[]) {
  const attempts = new Map<string, { request: number; number: number }>();
  const snapshots = state.requests.map(
    ({ role, options, total, omitted, disclosedBytes, objectives, task, at, policy, attempt, remaining }, request) => {
      const seq = task.seq;
      const group = task.kind + '-' + seq;
      const prior = attempts.get(group);
      const number = attempt ?? (prior?.number ?? 0) + 1;
      attempts.set(group, { request, number });
      return {
        request,
        seq,
        previous: prior?.request ?? null,
        policy: policy ?? null,
        attempt: number,
        remaining,
        at,
        role,
        task,
        options,
        total,
        ...(omitted !== undefined ? { omitted } : {}),
        ...(disclosedBytes !== undefined ? { disclosed_bytes: disclosedBytes } : {}),
        objectives: objectives.map(({ id, rev, watermark, source, status, lines, selected }) => ({
          id,
          rev,
          watermark,
          source,
          status,
          selected,
          lines,
        })),
      };
    },
  );
  const results = state.results.map(({ request, decision, elapsed, obsolete, interrupted }) => ({
    request,
    disposition: interrupted
      ? ('uncertain' as const)
      : !decision
        ? ('failed' as const)
        : obsolete
          ? ('unaccepted' as const)
          : ('accepted' as const),
    elapsed_ms: interrupted ? null : elapsed,
    choice: decision?.choice ?? null,
    model: decision && models.includes(decision.model) ? decision.model : null,
    input_tokens: decision?.inputTokens ?? null,
    output_tokens: decision?.outputTokens ?? null,
    confidence: decision?.confidence ?? null,
    cached_tokens: decision?.cachedTokens ?? null,
    reasoning_tokens: decision?.reasoningTokens ?? null,
  }));
  const corrections = state.packets.flatMap((packet) =>
    packet.previous === null ? [] : [{ report: packet.id, seq: packet.watermark, supersedes: packet.previous }],
  );
  const attention = state.messages.flatMap((m, index) => (m.attention ? [{ index, seq: m.seq, ...m.attention }] : []));
  return structuredClone({
    trace_id: state.traceId,
    limits: state.limits,
    packets: state.packets,
    evidence: state.deliveredEvidence,
    snapshots,
    results,
    corrections,
    attention,
  });
}

export type DecisionLedger = ReturnType<typeof decisionLedger>;
