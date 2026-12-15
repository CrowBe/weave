#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { findCssComments, findHtmlComments, findJsComments } from './source-scan.mjs';

const repository = resolve(new URL('..', import.meta.url).pathname);
const root = resolve(process.argv[2] ?? repository);

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.local', 'worktrees']);

const ALLOWED = [{ file: 'packages/gauge/test/attribution-types.test.ts', text: '// @ts-expect-error' }];
const allowanceUses = new Map(ALLOWED.map((entry) => [entry, 0]));

function kindOf(file) {
  if (/\.(?:ts|tsx|mts|js|mjs|jsx)$/.test(file) && !file.endsWith('.d.ts')) return 'js';
  if (file.endsWith('.css')) return 'css';
  if (file.endsWith('.html')) return 'html';
  return null;
}

function walk(dir, out) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    const rel = relative(root, full).replace(/\\/g, '/');
    if (rel === 'checks/fixtures' || rel.startsWith('checks/fixtures/')) continue;
    const st = statSync(full);
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(entry)) continue;
      walk(full, out);
    } else if (kindOf(full) !== null) {
      out.push(full);
    }
  }
}

const files = [];
walk(root, files);

const violations = [];
for (const file of files) {
  const path = relative(root, file).replace(/\\/g, '/');
  const source = readFileSync(file, 'utf8');
  const kind = kindOf(file);
  const found =
    kind === 'js' ? findJsComments(source) : kind === 'css' ? findCssComments(source) : findHtmlComments(source);
  for (const comment of found) {
    const allowed = ALLOWED.find((entry) => entry.file === path && entry.text === comment.text.trim());
    if (allowed) {
      allowanceUses.set(allowed, allowanceUses.get(allowed) + 1);
      continue;
    }
    violations.push(`${path}:${comment.line}: code comment`);
  }
}

for (const [entry, uses] of allowanceUses) {
  if (uses === 0 && root === repository) {
    violations.push(`${entry.file}: unused allowance \`${entry.text}\``);
  }
}

if (files.length === 0) {
  console.error('No code comments FAIL: no code files found');
  process.exit(1);
}

if (violations.length > 0) {
  console.error('No code comments FAIL: comments are not allowed in code files');
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}

console.log(`No code comments OK: 0 disallowed comments across ${files.length} code files`);
