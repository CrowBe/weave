import { active, comparable, scope, type Objective, type Task } from './state.js';

// Use the same references for routing context and deterministic binding.
export function reportNumbers(text: string) {
  return [...text.matchAll(/#(\d+)\b|\b(first|second|third)\b/gi)].map((match) =>
    match[1] ? Number(match[1]) : ['first', 'second', 'third'].indexOf(match[2]!.toLowerCase()) + 1,
  );
}

// Keep room for escaped input, structured choices and the provider's request envelope.
// A model chooses an operation. The runtime still computes it over the complete scoped evidence.
export function project(reports: readonly Objective[], text: string, task: Task, fast: boolean) {
  const limit = fast ? 12 : 48;
  const selected = new Set<number>();
  function add(id: number) {
    if (selected.size < limit && reports[id - 1]) selected.add(id);
  }
  if (task.kind === 'plan') add(task.scope.id);
  for (const id of reportNumbers(text)) add(id);
  for (let i = reports.length - 1; i >= 0 && selected.size < limit; i--) {
    const report = reports[i]!;
    if (active(report)) add(report.id);
  }
  for (let i = reports.length; i > 0 && selected.size < limit; i--) add(i);
  const compared = task.kind === 'compare' ? new Set(task.scope.map((s) => s.id)) : undefined;
  const objectives = [...selected]
    .sort((a, b) => a - b)
    .map((id) => {
      const o = reports[id - 1]!;
      return {
        ...scope(o),
        source: o.source,
        phase: o.phase,
        ...(compared ? { selected: compared.has(id) } : {}),
        lines: o.phase === 'queued' || o.phase === 'cancelled' ? undefined : o.evidence?.lines,
      };
    });
  const state = { text, objectives, total: reports.length, omitted: reports.length - objectives.length };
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
