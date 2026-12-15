#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { blankComments, walkTs } from './source-scan.mjs';

const root = resolve(process.argv[2] ?? new URL('..', import.meta.url).pathname);
const SCANNED = [
  'packages/agentsop/src',
  'packages/gateway/src',
  'packages/gauge/src',
  'packages/loom-binding/src',
  'packages/tapestry/src',
  'packages/weave/src',
  'packages/weft/src',
];

const FORBIDDEN = [
  [/\brandomUUID\b/, 'randomUUID'],
  [/\brandomBytes\b/, 'randomBytes'],
  [/\brandomInt\b/, 'randomInt'],
  [/\brandomFill(?:Sync)?\b/, 'randomFill'],
  [/\bgetRandomValues\b/, 'getRandomValues'],
  [/\bMath\.random\b/, 'Math.random'],
];

const violations = [];
let filesChecked = 0;

for (const dir of SCANNED) {
  for (const file of walkTs(join(root, dir))) {
    filesChecked += 1;
    const lines = blankComments(readFileSync(file, 'utf8')).split('\n');
    lines.forEach((code, index) => {
      for (const [pattern, name] of FORBIDDEN) {
        if (pattern.test(code)) {
          violations.push(`${relative(root, file)}:${index + 1}: ${name}`);
        }
      }
    });
  }
}

if (filesChecked === 0) {
  console.error('No ambient entropy FAIL: no Loom sources found');
  process.exit(1);
}

if (violations.length > 0) {
  console.error('No ambient entropy FAIL: entropy API in Loom runtime code');
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}

console.log(`No ambient entropy OK: no entropy API in ${filesChecked} Loom files`);
