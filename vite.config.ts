import { defineConfig } from 'vite-plus';

export default defineConfig({
  lint: {
    ignorePatterns: ['dist/', 'node_modules/', '.claude/worktrees/'],
  },
  fmt: {
    singleQuote: true,
    printWidth: 120,
    ignorePatterns: [
      'dist/',
      'node_modules/',
      '.claude/worktrees/',
      '**/fixtures/**/*.json',
      '**/fixtures/**/*.jsonl',
      'checks/fixtures/**',
    ],
  },
  run: {
    tasks: {
      'verify-cached': {
        command: 'npm run verify',
        cache: {
          env: ['WEAVE_TOOLCHAIN', 'PATH'],
          input: [
            '.*',
            '*.json',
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
