import type { Evidence, ReadSource } from './state.js';

export interface DeliveredReport {
  report: number;
  packet: number;
  seq: number;
  evidence: Evidence;
  entries: { source: ReadSource; evidence: Evidence }[];
}

export function changeTarget(text: string) {
  const match = /^what changed (?:in|for) (?:report )?#([1-9]\d{0,14})\??$/i.exec(text.trim());
  return match ? Number(match[1]) : undefined;
}

// Compare snapshots of the same report with identical registered sources. Never read the files again here.
export function summarizeChanges(previous: DeliveredReport, current: DeliveredReport) {
  if (previous.entries.length !== current.entries.length) return;
  const details: string[] = [];
  for (const [index, { source, evidence }] of current.entries.entries()) {
    const before = previous.entries[index]!;
    if (source !== before.source) return;
    const old = before.evidence;
    if (old.digest === evidence.digest) continue;
    const parts = [
      source,
      evidence.lines === old.lines ? 'Content changed, same line count' : old.lines + ' → ' + evidence.lines + ' lines',
    ];
    if (old.dependencies && evidence.dependencies) {
      const added = evidence.dependencies.filter((name) => !old.dependencies!.includes(name));
      const removed = old.dependencies.filter((name) => !evidence.dependencies!.includes(name));
      if (added.length) parts.push('Added ' + added.join(', '));
      if (removed.length) parts.push('Removed ' + removed.join(', '));
    }
    details.push(parts.join(' · '));
  }
  return { since: previous.seq, details };
}
