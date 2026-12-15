#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';

function probe(command, args) {
  try {
    return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return 'missing';
  }
}

const toolchain = [
  `node ${process.version} ${process.execPath}`,
  `npm ${probe('npm', ['--version'])}`,
  `python3 ${probe('python3', ['-c', 'import sys; print(sys.version.split()[0], sys.executable)'])}`,
].join('; ');

const result = spawnSync('vp', ['run', 'verify-cached', ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, WEAVE_TOOLCHAIN: toolchain },
});
process.exit(result.status ?? 1);
