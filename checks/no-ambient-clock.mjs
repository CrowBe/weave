#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { blankComments, walkTs } from './source-scan.mjs';

const root = resolve(new URL('..', import.meta.url).pathname);
const SCANNED = [
  'packages/gateway/src',
  'packages/weave/src',
  'packages/loom-binding/src',
  'packages/tapestry/src',
  'packages/agentsop/src',
  'packages/agentfabric/src',
  'packages/auth-chatgpt/src',
  'packages/weft/src',
  'packages/gauge/src',
];

const FORBIDDEN = [
  [/\bDate\b/, 'Date'],
  [/\bperformance\.now\b/, 'performance.now'],
  [/\bperformance\.timeOrigin\b/, 'performance.timeOrigin'],
  [/\bhrtime\b/, 'process.hrtime'],
  [/\bsetTimeout\b/, 'setTimeout'],
  [/\bsetInterval\b/, 'setInterval'],
  [/\bsetImmediate\b/, 'setImmediate'],
  [/\bIntl\.DateTimeFormat\b/, 'Intl.DateTimeFormat'],
];

const ALLOWED = [
  { file: 'packages/auth-chatgpt/src/index.ts', expression: 'new Date(clock.now()).toISOString()' },
  { file: 'packages/auth-chatgpt/src/file-store.ts', expression: 'Date.parse(record.saved_at as string)' },
];
const allowanceUses = new Map(ALLOWED.map((entry) => [entry, 0]));

const violations = [];
let filesChecked = 0;

for (const dir of SCANNED) {
  for (const file of walkTs(join(root, dir))) {
    filesChecked += 1;
    const path = relative(root, file);
    const allowed = ALLOWED.filter((entry) => entry.file === path);
    const lines = blankComments(readFileSync(file, 'utf8')).split('\n');
    lines.forEach((line, index) => {
      let code = line;
      for (const entry of allowed) {
        const parts = code.split(entry.expression);
        allowanceUses.set(entry, allowanceUses.get(entry) + parts.length - 1);
        code = parts.join(' ');
      }
      for (const [pattern, name] of FORBIDDEN) {
        if (pattern.test(code)) {
          violations.push(`${path}:${index + 1}: ${name}`);
        }
      }
    });
  }
}

for (const [entry, uses] of allowanceUses) {
  if (uses === 0) violations.push(`${entry.file}: unused allowance \`${entry.expression}\``);
}

if (filesChecked === 0) {
  console.error('M0-C2 FAIL: no runtime sources found');
  process.exit(1);
}

if (violations.length > 0) {
  console.error('M0-C2 FAIL: ambient clock access in runtime code');
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}

console.log(`M0-C2 OK: no ambient clock in ${filesChecked} runtime files`);
