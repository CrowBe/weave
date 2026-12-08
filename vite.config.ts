import { defineConfig } from 'vite-plus';

// Lint and formatting are required CI gates. `verify-cached` runs the same
// `npm run verify` command with a cache.
export default defineConfig({
  lint: {
    ignorePatterns: ['dist/', 'node_modules/', '.claude/worktrees/'],
  },
  fmt: {
    singleQuote: true,
    printWidth: 120,
    // Preserve fixture and golden bytes, including line-delimited trace records.
    ignorePatterns: [
      'dist/',
      'node_modules/',
      '.claude/worktrees/',
      '**/fixtures/**/*.json',
      '**/fixtures/**/*.jsonl',
      // Check fixtures pin source layouts (e.g. a multiline import) that formatting would erase.
      'checks/fixtures/**',
    ],
  },
  run: {
    tasks: {
      // Same command as `npm run verify`. Cached only through this task; start it with
      // `npm run verify:cached`, which sets WEAVE_TOOLCHAIN.
      'verify-cached': {
        command: 'npm run verify',
        cache: {
          // Tasks run in a clean environment. These change what verify runs or skips, so they are
          // passed through and fingerprinted. Credentials are deliberately absent: no verify test
          // reads one, and a fingerprinted value would be stored in the cache.
          env: ['WEAVE_TOOLCHAIN', 'PATH'],
          // Explicit globs, not `{ auto: true }`. Automatic tracking observes the run by injecting
          // LD_PRELOAD into every child process, which the shell.run@1 env-isolation test rightly
          // rejects.
          input: [
            // Root dotfiles such as `.npmrc` can change dependency resolution and verify behavior.
            '.*',
            '*.json',
            // Formatting also checks root Markdown and configuration.
            '*.md',
            '*.ts',
            '.github/**',
            'checks/**',
            'scripts/**',
            'packages/**',
            'examples/**',
            '!**/node_modules/**',
            '!**/dist/**',
            '!**/*.tsbuildinfo',
          ],
          output: ['packages/*/dist/**'],
        },
      },
    },
  },
});
