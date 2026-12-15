#!/usr/bin/env node
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const repository = resolve(new URL('..', import.meta.url).pathname);
const root = resolve(process.argv[2] ?? repository);

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.local', '.claude']);

const violations = [];
let rootDocs = 0;

function walk(dir, depth) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    const rel = relative(root, full).replace(/\\/g, '/');
    if (rel === 'checks/fixtures' || rel.startsWith('checks/fixtures/')) continue;
    const st = statSync(full);
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(entry)) continue;
      walk(full, depth + 1);
    } else if (/\.(?:md|markdown)$/i.test(entry)) {
      if (depth === 0) rootDocs += 1;
      else violations.push(`${rel}: documentation must live at the repository root`);
    }
  }
}

walk(root, 0);

if (rootDocs === 0) {
  console.error('Root docs only FAIL: no root Markdown documentation found');
  process.exit(1);
}

if (violations.length > 0) {
  console.error('Root docs only FAIL: non-root Markdown documentation found');
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}

console.log(`Root docs only OK: ${rootDocs} root Markdown docs, 0 nested docs`);
