#!/usr/bin/env node
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const root = resolve(new URL('..', import.meta.url).pathname);
const packagesDir = join(root, 'packages');

const ALLOWED = {
  agentsop: new Set(),
  'auth-chatgpt': new Set(),
  weft: new Set(),
  gauge: new Set(['weft']),
  agentfabric: new Set(['agentsop']),
  gateway: new Set(),
  weave: new Set(['agentsop', 'gateway']),
  tapestry: new Set(),
  'tapestry-web': new Set(['tapestry']),
  'loom-binding': new Set(['weave', 'tapestry']),
};

const TEST_EXTRA = {};

const TAPESTRY_TOOLKIT =
  /^(react|react-dom|react\/jsx-runtime|vite|@radix-ui\/|class-variance-authority|tailwindcss|lucide-react|shadcn|@weave\/weave|@weave\/agentfabric|@weave\/gateway)(?:\/|$)/;

const FAKE_HOST_ALLOWED = new Set(['agentsop']);

const CONSUMERS = ['examples'];

const IMPORT_RE =
  /(?:import|export)\s+(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]|(?:import|require)\(\s*['"]([^'"]+)['"]\s*\)/g;

function walk(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (entry === 'node_modules' || entry === 'dist') continue;
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (/\.(ts|mts|tsx|js|mjs|jsx)$/.test(full)) out.push(full);
  }
  return out;
}

function packageOf(file) {
  const rel = relative(packagesDir, file);
  if (rel.startsWith('..')) return null;
  return rel.split(sep)[0];
}

function targetPackage(specifier, fromFile) {
  const scoped = specifier.match(/^@weave\/([a-z][a-z0-9-]*)(?:\/|$)/);
  if (scoped) return scoped[1];
  if (specifier.startsWith('.')) {
    return packageOf(resolve(dirname(fromFile), specifier));
  }
  return null;
}

function consumerOf(specifier, fromFile) {
  if (!specifier.startsWith('.')) return null;
  const rel = relative(root, resolve(dirname(fromFile), specifier));
  if (rel.startsWith('..')) return null;
  return rel.split(sep)[0];
}

const violations = [];
let filesChecked = 0;

for (const entry of readdirSync(packagesDir)) {
  if (statSync(join(packagesDir, entry)).isDirectory() && !Object.hasOwn(ALLOWED, entry)) {
    violations.push(
      `packages/${entry}: no import direction declared — add it to ALLOWED in checks/import-direction.mjs`,
    );
  }
}

for (const pkg of Object.keys(ALLOWED)) {
  const pkgDir = join(packagesDir, pkg);
  if (!existsSync(pkgDir)) continue;
  for (const file of walk(pkgDir)) {
    filesChecked += 1;
    const text = readFileSync(file, 'utf8');
    const isFakeHost = pkg === 'weave' && relative(pkgDir, file).replace(/\\/g, '/') === 'test/fake-host.ts';
    const isTest = relative(pkgDir, file).split(sep)[0] === 'test';
    for (const match of text.matchAll(IMPORT_RE)) {
      const specifier = match[1] ?? match[2];
      const escaped = consumerOf(specifier, file);
      if (escaped !== null && escaped !== 'packages') {
        violations.push(
          `${relative(root, file)}: ${pkg} may not import from ${escaped}/ ('${specifier}') — ` +
            'the dependency runs from a consumer to a package, never back',
        );
        continue;
      }
      const target = targetPackage(specifier, file);
      if (target === null || target === pkg) {
        if (isFakeHost && target === pkg) {
          violations.push(`${relative(root, file)}: fake host imports Weave runtime code ('${specifier}')`);
        }
        continue;
      }
      const allowed = isFakeHost
        ? FAKE_HOST_ALLOWED
        : isTest
          ? new Set([...ALLOWED[pkg], pkg, ...(TEST_EXTRA[pkg] ?? [])])
          : ALLOWED[pkg];
      if (!allowed.has(target)) {
        violations.push(`${relative(root, file)}: ${pkg} may not import ${target} ('${specifier}')`);
      }
      if (pkg === 'tapestry' && TAPESTRY_TOOLKIT.test(specifier)) {
        violations.push(`${relative(root, file)}: tapestry may not import a renderer or runtime ('${specifier}')`);
      }
    }
    if (pkg === 'tapestry' && (file.endsWith('.tsx') || file.endsWith('.jsx'))) {
      violations.push(`${relative(root, file)}: tapestry core exports no JSX`);
    }
  }
}

for (const consumer of CONSUMERS) {
  const dir = join(root, consumer);
  if (!existsSync(dir)) continue;
  for (const file of walk(dir)) {
    filesChecked += 1;
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(IMPORT_RE)) {
      const specifier = match[1] ?? match[2];
      if (!specifier.startsWith('.')) continue;
      const landed = consumerOf(specifier, file);
      if (landed === 'packages') {
        violations.push(
          `${relative(root, file)}: ${consumer} reaches into package internals ('${specifier}') — ` +
            "import the package's @weave/* entry point instead",
        );
      }
    }
  }
}

if (filesChecked === 0) {
  console.error('M0-C1 FAIL: no package sources found under packages/');
  process.exit(1);
}

if (violations.length > 0) {
  console.error('M0-C1 FAIL: import direction violations');
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}

console.log(`M0-C1 OK: import direction holds across ${filesChecked} files`);
