import { comparable, scope, type Objective, type Task } from './state.js';

export function reportNumbers(text: string) {
  return [...text.matchAll(/#(\d+)\b|\b(first|second|third)\b/gi)].map((match) =>
    match[1] ? Number(match[1]) : ['first', 'second', 'third'].indexOf(match[2]!.toLowerCase()) + 1,
  );
}

export function project(reports: readonly Objective[], text: string, task: Task) {
  const compared = task.kind === 'compare' ? new Set(task.scope.map((s) => s.id)) : undefined;
  const objectives = reports.map((o) => ({
    ...scope(o),
    source: o.source,
    phase: o.phase,
    ...(compared ? { selected: compared.has(o.id) } : {}),
    lines: o.phase === 'queued' || o.phase === 'cancelled' ? undefined : o.evidence?.lines,
  }));
  const state = { text, objectives, total: reports.length };
  if (!compared) return state;
  let finished = 0;
  let min: number | null = null;
  let max: number | null = null;
  for (const id of compared) {
    const o = reports[id - 1]!;
    if (!comparable(o)) continue;
    const count = o.evidence!.lines;
    finished++;
    min = min === null ? count : Math.min(min, count);
    max = max === null ? count : Math.max(max, count);
  }
  return { ...state, comparison: { selected: compared.size, finished, min, max } };
}
