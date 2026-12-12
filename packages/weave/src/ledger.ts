import type { State, Objective, Source } from './state.js';

interface Projection {
  objectives: (Pick<Objective, 'id' | 'rev' | 'watermark' | 'source' | 'phase'> & {
    lines?: number;
    selected?: boolean;
  })[];
  assignment?: Source;
  total?: number;
  omitted?: number;
  comparison?: { selected: number; finished: number; min: number | null; max: number | null };
}

// Never enrich a replay input from the current objective. Each projection is the one recorded at request time.
export function decisionLedger(state: State, models: readonly string[]) {
  const attempts = new Map<string, { request: number; number: number }>();
  const snapshots = state.requests.map(({ question, task, at, policy, attempt, remaining }, request) => {
    const { objectives, assignment, total, omitted, comparison } = question.state as Projection;
    const seq = task.kind === 'plan' ? task.scope.watermark : task.seq;
    const group = [task.kind, seq, task.kind === 'plan' ? task.scope.id : 0].join('-');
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
      role: question.role,
      task,
      options: Object.keys(question.options),
      assignment,
      total,
      omitted,
      comparison,
      objectives: objectives.map(({ id, rev, watermark, source, phase, lines, selected }) => ({
        id,
        rev,
        watermark,
        source,
        phase,
        selected,
        lines: phase === 'queued' || phase === 'cancelled' ? undefined : lines,
      })),
    };
  });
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
  }));
  const corrections = state.packets.flatMap((packet) =>
    packet.previous === null
      ? []
      : [
          {
            report: packet.id,
            seq: packet.watermark,
            supersedes: packet.previous,
          },
        ],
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
