import type { ImplementationDiff } from './types.ts';

export function buildCompactDiff(path: string, before: string, after: string, maxLines = 36): ImplementationDiff {
  const beforeLines = before ? before.split('\n') : [];
  const afterLines = after ? after.split('\n') : [];
  const lines: string[] = [];
  const max = Math.max(beforeLines.length, afterLines.length);
  for (let i = 0; i < max && lines.length < maxLines; i++) {
    const b = beforeLines[i];
    const a = afterLines[i];
    if (b === a) continue;
    if (b !== undefined) lines.push(`- ${i + 1}: ${b}`);
    if (a !== undefined) lines.push(`+ ${i + 1}: ${a}`);
  }
  return {
    path,
    beforeLines: beforeLines.length,
    afterLines: afterLines.length,
    preview: lines.length ? lines.join('\n') : '(content unchanged)',
  };
}

export function buildUnifiedPreviewDiff(
  path: string,
  unifiedText: string,
  beforeLines: number,
  afterLines: number,
  maxLines = 48,
): ImplementationDiff {
  const rawLines = unifiedText
    .split('\n')
    .filter((line) => !line.startsWith('diff --git ') && !line.startsWith('index '));
  const clipped = rawLines.length > maxLines ? [...rawLines.slice(0, maxLines), '…(truncated)'] : rawLines;
  return {
    path,
    beforeLines,
    afterLines,
    preview: clipped.length ? clipped.join('\n') : '(content unchanged)',
  };
}
