import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import type { ToolCall, ToolSpec } from '@weave/gateway';
import { isForbiddenPathEntry } from './project-sandbox.ts';
import type {
  HarnessEvalReport,
  ImplementTaskStep,
  MultiTrialEvalReport,
  MultiTrialHarnessSummary,
  MultiTrialMetricStats,
  MultiTrialStepAggregate,
} from './schema.ts';

export interface DeterministicEditSpec {
  readonly find: string;
  readonly replace: string;
}

export type ApplyEditsFn = (
  original: string,
  edits: readonly DeterministicEditSpec[],
) => { readonly ok: true; readonly content: string } | { readonly ok: false; readonly error: string };

export type OpenEndedAction =
  | { readonly tool: 'list_files'; readonly path?: string; readonly max_entries?: number }
  | { readonly tool: 'grep'; readonly pattern: string; readonly path?: string; readonly max_matches?: number }
  | { readonly tool: 'read_file'; readonly path: string; readonly start_line?: number; readonly end_line?: number }
  | { readonly tool: 'edit_file'; readonly path: string; readonly edits: readonly DeterministicEditSpec[] }
  | { readonly tool: 'create_file'; readonly path: string; readonly content: string; readonly overwrite?: boolean }
  | { readonly tool: 'run_tests' }
  | { readonly tool: 'run_check'; readonly argv: readonly string[] }
  | { readonly tool: 'done'; readonly summary?: string; readonly verified_checks?: readonly string[] };

export interface OpenEndedTestRunResult {
  readonly ok: boolean;
  readonly outcome: string;
  readonly exit: number | null;
  readonly output: string;
}

export interface OpenEndedToolContext {
  readonly workspaceDir: string;
  readonly applyEdits: ApplyEditsFn;
  readonly runTests: () => Promise<OpenEndedTestRunResult>;
  readonly runCheck?: (argv: readonly string[]) => Promise<OpenEndedTestRunResult>;
}

export interface OpenEndedToolExecution {
  readonly ok: boolean;
  readonly finished: boolean;
  readonly failureCode?: string;
  readonly editedFile?: string;
  readonly ranTests?: boolean;
  readonly testsPassed?: boolean;
  readonly ranCheck?: boolean;
  readonly checkPassed?: boolean;
  readonly output: unknown;
}

export const ALLOWED_CHECK_EXECUTABLES = new Set<string>([
  'python',
  'python3',
  'pytest',
  'node',
  'tsx',
  'vitest',
  'tsc',
  './node_modules/.bin/vitest',
  './node_modules/.bin/tsx',
  './node_modules/.bin/tsc',
  'node_modules/.bin/vitest',
  'node_modules/.bin/tsx',
  'node_modules/.bin/tsc',
]);

const NPX_UNWRAPPABLE_EXECUTABLES = new Set<string>(['tsx', 'vitest', 'tsc']);

export function validateCheckArgv(
  argv: readonly string[],
): { readonly ok: true; readonly argv: readonly string[] } | { readonly ok: false; readonly error: string } {
  if (!Array.isArray(argv) || argv.length === 0) {
    return { ok: false, error: 'run_check requires a non-empty argv string array.' };
  }
  if (argv.length > 32) {
    return { ok: false, error: 'run_check argv cannot exceed 32 arguments.' };
  }
  const cleaned: string[] = [];
  for (const item of argv) {
    if (typeof item !== 'string' || item.length === 0 || item.includes('\0')) {
      return { ok: false, error: 'run_check argv entries must be non-empty strings without null bytes.' };
    }
    cleaned.push(item);
  }
  const bin = cleaned[0]!.trim();
  if (bin === 'npx') {
    const rest = cleaned.slice(1);
    const nextIdx = rest[0] === '--no-install' ? 1 : 0;
    const wrapped = rest[nextIdx]?.trim();
    if (wrapped && NPX_UNWRAPPABLE_EXECUTABLES.has(wrapped)) {
      return { ok: true, argv: [wrapped, ...rest.slice(nextIdx + 1)] };
    }
    return {
      ok: false,
      error: 'Disallowed npx invocation in run_check. Invoke tsx, vitest, or tsc directly without npx.',
    };
  }
  if (!ALLOWED_CHECK_EXECUTABLES.has(bin)) {
    return {
      ok: false,
      error: `Disallowed run_check executable "${bin}". Allowed: python, python3, pytest, node, tsx, vitest, tsc.`,
    };
  }
  return { ok: true, argv: [bin, ...cleaned.slice(1)] };
}

export const OPEN_ENDED_TOOL_SPECS: readonly ToolSpec[] = [
  {
    name: 'list_files',
    description: 'List relative file paths inside the isolated project workspace.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Optional relative subdirectory path (default ".")' },
        max_entries: { type: 'integer', description: 'Max files to return (default 200)' },
      },
    },
  },
  {
    name: 'grep',
    description: 'Search workspace files for a regex or literal text pattern.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regex or literal search text' },
        path: { type: 'string', description: 'Optional relative subdirectory path' },
        max_matches: { type: 'integer', description: 'Max matching lines to return (default 40)' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'read_file',
    description: 'Read numbered lines from an existing workspace file.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path to the file' },
        start_line: { type: 'integer', description: '1-based start line (default 1)' },
        end_line: { type: 'integer', description: '1-based inclusive end line (max span 400 lines)' },
      },
      required: ['path'],
    },
  },
  {
    name: 'edit_file',
    description: 'Apply one or more exact, unique substring replacements to an existing workspace file.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path to the file to edit' },
        edits: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              find: { type: 'string', description: 'Exact verbatim substring appearing uniquely in the file' },
              replace: { type: 'string', description: 'Replacement text' },
            },
            required: ['find', 'replace'],
          },
        },
      },
      required: ['path', 'edits'],
    },
  },
  {
    name: 'create_file',
    description: 'Create a new file (or overwrite when overwrite=true) inside the isolated workspace sandbox.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path for the file to create' },
        content: { type: 'string', description: 'Exact UTF-8 file contents to write' },
        overwrite: { type: 'boolean', description: 'Set true to overwrite an existing file (default false)' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'run_tests',
    description: 'Run the repository verification test suite under Fabric grant.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'run_check',
    description:
      'Run a bounded sandboxed check command (python, python3, pytest, node, tsx, vitest, or tsc) inside the workspace to verify new behavior, edge cases, and backwards compatibility.',
    parameters: {
      type: 'object',
      properties: {
        argv: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Command argv array, e.g. ["python", "-c", "from pkg import fn; assert ..."] for Python or ["tsx", "-e", "import ..."] for TypeScript (prefer tsx over node for .ts imports; do not wrap in npx)',
        },
      },
      required: ['argv'],
    },
  },
  {
    name: 'done',
    description:
      'Signal completion ONLY after required edits are applied, run_tests passes after the final edit, and targeted run_check assertions verify every requested requirement and edge case.',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'Concise summary of files edited and tests/checks verified' },
        verified_checks: {
          type: 'array',
          items: { type: 'string' },
          description: 'List of concrete invariants verified via run_tests and run_check',
        },
      },
      required: ['summary'],
    },
  },
];

export const OPEN_ENDED_TOOL_INSTRUCTIONS = [
  'You are a bounded Action coding agent operating inside an isolated project sandbox.',
  'Use the provided tools directly to discover relevant files, inspect existing callers and tests, apply minimal exact edits, and verify every requirement before calling `done`.',
  'Workflow:',
  '1. Start from the pre-disclosed `workspace_files` list in the initial message, using `grep` and `read_file` to inspect target files and existing callers/tests before editing (only call `list_files` if you need a narrower subdirectory listing).',
  '2. Make minimal, exact edits with `edit_file` (every `find` string must match the file verbatim and uniquely).',
  '3. Run `run_tests` after editing to ensure existing tests pass.',
  '4. Because existing repository tests may only cover baseline behavior, use `run_check` (e.g., python -c, node -e, tsx -e, or tsc --noEmit) to explicitly verify every newly requested behavior, boundary condition, error case, and backwards-compatible caller signature.',
  '5. Call `done` only after both `run_tests` and your targeted `run_check` assertions pass on the final edited code.',
].join('\n');

export const OPEN_ENDED_ACTION_INSTRUCTIONS = [
  'You are a bounded Action coding agent operating inside an isolated project sandbox.',
  'Discover the relevant files yourself, make minimal exact edits, run tests and edge-case checks to verify, and finish only when all checks pass.',
  'Return strictly valid JSON inside the `answer` field matching one of these tool calls:',
  '  {"tool":"list_files","path":"optional/subdir","max_entries":120}',
  '  {"tool":"grep","pattern":"regex or text","path":"optional/subdir","max_matches":40}',
  '  {"tool":"read_file","path":"relative/file.ts","start_line":1,"end_line":220}',
  '  {"tool":"edit_file","path":"relative/file.ts","edits":[{"find":"exact substring","replace":"replacement"}]}',
  '  {"tool":"create_file","path":"relative/new-file.txt","content":"exact contents","overwrite":false}',
  '  {"tool":"run_tests"}',
  '  {"tool":"run_check","argv":["python","-c","..."]}',
  '  {"tool":"done","summary":"short summary of changes and test result"}',
  'You may also batch up to 4 tool calls in one turn using {"actions":[...]} (for example reading multiple files or editing then running tests).',
  'Rules:',
  '- Every `find` in `edit_file` must match the file verbatim and uniquely.',
  '- Never guess file contents before reading them with `read_file`.',
  '- Run `run_tests` and targeted `run_check` assertions after editing, and fix any failures before returning `done`.',
  '- Return JSON only inside `answer` (no prose or markdown fences).',
].join('\n');

function resolveSandboxedPath(baseDir: string, relPath: string): string {
  const resolvedBase = resolve(baseDir);
  const cleaned = relPath.trim().replace(/^\/+/, '');
  const full = cleaned === '' || cleaned === '.' ? resolvedBase : resolve(resolvedBase, cleaned);
  if (full !== resolvedBase && !full.startsWith(resolvedBase + '/')) {
    throw new Error(`Path escapes workspace sandbox: ${relPath}`);
  }
  return full;
}

function normalizeRelPath(baseDir: string, fullPath: string): string {
  return relative(resolve(baseDir), fullPath).replace(/\\/g, '/');
}

export function listWorkspaceFiles(baseDir: string, subPath = '.', maxEntries = 200): readonly string[] {
  const root = resolve(baseDir);
  const startDir = resolveSandboxedPath(root, subPath);
  if (!existsSync(startDir)) {
    throw new Error(`Path does not exist: ${subPath}`);
  }
  const limit = Math.max(1, Math.min(500, Math.floor(maxEntries)));
  const out: string[] = [];

  const st = lstatSync(startDir);
  if (st.isFile()) {
    return [normalizeRelPath(root, startDir)];
  }

  function walk(dir: string): void {
    if (out.length >= limit) return;
    const entries = readdirSync(dir).sort();
    for (const entry of entries) {
      if (out.length >= limit) return;
      const full = join(dir, entry);
      const entryStat = lstatSync(full);
      if (entryStat.isSymbolicLink()) continue;
      const isDir = entryStat.isDirectory();
      if (isForbiddenPathEntry(entry, isDir)) continue;
      if (isDir) {
        walk(full);
      } else if (entryStat.isFile()) {
        out.push(normalizeRelPath(root, full));
      }
    }
  }

  walk(startDir);
  return out;
}

export function grepWorkspace(
  baseDir: string,
  pattern: string,
  subPath = '.',
  maxMatches = 40,
): { readonly matches: readonly string[]; readonly truncated: boolean } {
  if (!pattern.trim()) throw new Error('grep requires a non-empty pattern');
  const root = resolve(baseDir);
  const files = listWorkspaceFiles(root, subPath, 500);
  const limit = Math.max(1, Math.min(100, Math.floor(maxMatches)));
  let matcher: RegExp;
  try {
    matcher = new RegExp(pattern, 'i');
  } catch {
    const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    matcher = new RegExp(escaped, 'i');
  }

  const matches: string[] = [];
  let truncated = false;

  for (const rel of files) {
    const full = resolve(root, rel);
    const st = statSync(full);
    if (st.size > 512 * 1024) continue;
    const raw = readFileSync(full);
    if (raw.includes(0)) continue;
    const lines = raw.toString('utf8').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (!matcher.test(line)) continue;
      matches.push(`${rel}:${i + 1}:${line.slice(0, 220)}`);
      if (matches.length >= limit) {
        truncated = true;
        return { matches, truncated };
      }
    }
  }

  return { matches, truncated };
}

export function readWorkspaceFile(
  baseDir: string,
  relPath: string,
  startLine = 1,
  endLine?: number,
): {
  readonly path: string;
  readonly total_lines: number;
  readonly start_line: number;
  readonly end_line: number;
  readonly truncated: boolean;
  readonly content: string;
} {
  if (!relPath.trim()) throw new Error('read_file requires a non-empty path');
  const full = resolveSandboxedPath(baseDir, relPath);
  if (!existsSync(full) || !statSync(full).isFile()) {
    throw new Error(`File does not exist: ${relPath}`);
  }
  const text = readFileSync(full, 'utf8');
  const lines = text.split('\n');
  const totalLines = lines.length;
  const start = Math.max(1, Math.min(totalLines, Math.floor(startLine || 1)));
  const maxSpan = 400;
  const requestedEnd = endLine !== undefined ? Math.floor(endLine) : start + 299;
  const end = Math.max(start, Math.min(totalLines, Math.min(requestedEnd, start + maxSpan - 1)));
  const numbered = lines
    .slice(start - 1, end)
    .map((line, idx) => `${start + idx}|${line}`)
    .join('\n');
  return {
    path: normalizeRelPath(baseDir, full),
    total_lines: totalLines,
    start_line: start,
    end_line: end,
    truncated: end < totalLines,
    content: numbered,
  };
}

export function applyHiddenGradingFiles(baseDir: string, step: ImplementTaskStep): readonly string[] {
  const written: string[] = [];
  if (step.hidden_write_files) {
    for (const [rel, body] of Object.entries(step.hidden_write_files)) {
      const full = resolveSandboxedPath(baseDir, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, body, 'utf8');
      written.push(normalizeRelPath(baseDir, full));
    }
  }
  if (step.hidden_test_file && step.hidden_append_test_code) {
    const full = resolveSandboxedPath(baseDir, step.hidden_test_file);
    const existing = existsSync(full) ? readFileSync(full, 'utf8') : '';
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, existing + '\n' + step.hidden_append_test_code + '\n', 'utf8');
    written.push(normalizeRelPath(baseDir, full));
  }
  return written;
}

function stripJsonFence(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
  return match ? match[1]!.trim() : trimmed;
}

function parseMaybeJsonArray(value: unknown): unknown {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed;
      } catch {
        return value;
      }
    }
  }
  return value;
}

function validateSingleAction(
  raw: unknown,
): { readonly ok: true; readonly action: OpenEndedAction } | { readonly ok: false; readonly error: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: 'Action must be a JSON object with a `tool` field.' };
  }
  const obj = raw as Record<string, unknown>;
  const tool = obj['tool'];
  if (tool === 'list_files') {
    return {
      ok: true,
      action: {
        tool: 'list_files',
        ...(typeof obj['path'] === 'string' ? { path: obj['path'] } : {}),
        ...(typeof obj['max_entries'] === 'number' ? { max_entries: obj['max_entries'] } : {}),
      },
    };
  }
  if (tool === 'grep') {
    if (typeof obj['pattern'] !== 'string' || !obj['pattern'].trim()) {
      return { ok: false, error: 'grep requires a non-empty string `pattern`.' };
    }
    return {
      ok: true,
      action: {
        tool: 'grep',
        pattern: obj['pattern'],
        ...(typeof obj['path'] === 'string' ? { path: obj['path'] } : {}),
        ...(typeof obj['max_matches'] === 'number' ? { max_matches: obj['max_matches'] } : {}),
      },
    };
  }
  if (tool === 'read_file') {
    if (typeof obj['path'] !== 'string' || !obj['path'].trim()) {
      return { ok: false, error: 'read_file requires a non-empty string `path`.' };
    }
    return {
      ok: true,
      action: {
        tool: 'read_file',
        path: obj['path'],
        ...(typeof obj['start_line'] === 'number' ? { start_line: obj['start_line'] } : {}),
        ...(typeof obj['end_line'] === 'number' ? { end_line: obj['end_line'] } : {}),
      },
    };
  }
  if (tool === 'edit_file') {
    if (typeof obj['path'] !== 'string' || !obj['path'].trim()) {
      return { ok: false, error: 'edit_file requires a non-empty string `path`.' };
    }
    const rawEdits = parseMaybeJsonArray(obj['edits']);
    if (!Array.isArray(rawEdits) || rawEdits.length === 0) {
      return { ok: false, error: 'edit_file requires a non-empty `edits` array of {find, replace}.' };
    }
    const edits: DeterministicEditSpec[] = [];
    for (const item of rawEdits) {
      if (
        typeof item !== 'object' ||
        item === null ||
        typeof (item as Record<string, unknown>)['find'] !== 'string' ||
        typeof (item as Record<string, unknown>)['replace'] !== 'string'
      ) {
        return { ok: false, error: 'Every edit in `edits` must have string `find` and `replace` fields.' };
      }
      edits.push({
        find: (item as Record<string, string>)['find']!,
        replace: (item as Record<string, string>)['replace']!,
      });
    }
    return { ok: true, action: { tool: 'edit_file', path: obj['path'], edits } };
  }
  if (tool === 'create_file') {
    if (typeof obj['path'] !== 'string' || !obj['path'].trim()) {
      return { ok: false, error: 'create_file requires a non-empty string `path`.' };
    }
    if (typeof obj['content'] !== 'string') {
      return { ok: false, error: 'create_file requires a string `content`.' };
    }
    if (obj['overwrite'] !== undefined && typeof obj['overwrite'] !== 'boolean') {
      return { ok: false, error: 'create_file `overwrite` must be a boolean when provided.' };
    }
    return {
      ok: true,
      action: {
        tool: 'create_file',
        path: obj['path'],
        content: obj['content'],
        ...(obj['overwrite'] === true ? { overwrite: true } : {}),
      },
    };
  }
  if (tool === 'run_tests') {
    return { ok: true, action: { tool: 'run_tests' } };
  }
  if (tool === 'run_check') {
    const rawArgv = parseMaybeJsonArray(obj['argv']);
    if (!Array.isArray(rawArgv)) {
      return { ok: false, error: 'run_check requires an `argv` array of strings.' };
    }
    const checked = validateCheckArgv(rawArgv as readonly string[]);
    if (!checked.ok) return checked;
    return { ok: true, action: { tool: 'run_check', argv: checked.argv } };
  }
  if (tool === 'done') {
    const verifiedChecks = Array.isArray(obj['verified_checks'])
      ? obj['verified_checks'].filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : undefined;
    return {
      ok: true,
      action: {
        tool: 'done',
        ...(typeof obj['summary'] === 'string' ? { summary: obj['summary'] } : {}),
        ...(verifiedChecks && verifiedChecks.length > 0 ? { verified_checks: verifiedChecks } : {}),
      },
    };
  }
  return {
    ok: false,
    error: `Unknown tool "${String(tool)}". Allowed: list_files, grep, read_file, edit_file, create_file, run_tests, run_check, done.`,
  };
}

export type ParsedNativeToolCall =
  | { readonly ok: true; readonly id: string; readonly name: string; readonly action: OpenEndedAction }
  | { readonly ok: false; readonly id: string; readonly name: string; readonly error: string };

export function parseNativeToolCalls(toolCalls: readonly ToolCall[]): readonly ParsedNativeToolCall[] {
  const results: ParsedNativeToolCall[] = [];
  for (const call of toolCalls) {
    let parsedArgs: unknown = {};
    const trimmed = call.arguments.trim();
    if (trimmed.length > 0) {
      try {
        parsedArgs = JSON.parse(trimmed);
      } catch (err) {
        results.push({
          ok: false,
          id: call.id,
          name: call.name,
          error: `Invalid JSON arguments for ${call.name}: ${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }
    }
    if (typeof parsedArgs !== 'object' || parsedArgs === null || Array.isArray(parsedArgs)) {
      results.push({
        ok: false,
        id: call.id,
        name: call.name,
        error: `Tool ${call.name} arguments must be a JSON object.`,
      });
      continue;
    }
    const checked = validateSingleAction({ ...(parsedArgs as Record<string, unknown>), tool: call.name });
    if (!checked.ok) {
      results.push({ ok: false, id: call.id, name: call.name, error: checked.error });
    } else {
      results.push({ ok: true, id: call.id, name: call.name, action: checked.action });
    }
  }
  return results;
}

export function parseOpenEndedActionResponse(
  rawText: string,
):
  | { readonly ok: true; readonly actions: readonly OpenEndedAction[] }
  | { readonly ok: false; readonly error: string } {
  const cleaned = stripJsonFence(rawText);
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid JSON in answer: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (
    typeof parsed === 'object' &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    Array.isArray((parsed as Record<string, unknown>)['actions'])
  ) {
    const rawList = (parsed as Record<string, unknown>)['actions'] as unknown[];
    if (rawList.length === 0) return { ok: false, error: '`actions` array must not be empty.' };
    if (rawList.length > 4) return { ok: false, error: '`actions` batch cannot exceed 4 actions per turn.' };
    const actions: OpenEndedAction[] = [];
    for (const item of rawList) {
      const checked = validateSingleAction(item);
      if (!checked.ok) return checked;
      actions.push(checked.action);
    }
    return { ok: true, actions };
  }

  const single = validateSingleAction(parsed);
  if (!single.ok) return single;
  return { ok: true, actions: [single.action] };
}

export async function executeOpenEndedAction(
  action: OpenEndedAction,
  ctx: OpenEndedToolContext,
): Promise<OpenEndedToolExecution> {
  try {
    if (action.tool === 'list_files') {
      const files = listWorkspaceFiles(ctx.workspaceDir, action.path ?? '.', action.max_entries ?? 200);
      return { ok: true, finished: false, output: { count: files.length, files } };
    }
    if (action.tool === 'grep') {
      const result = grepWorkspace(ctx.workspaceDir, action.pattern, action.path ?? '.', action.max_matches ?? 40);
      return { ok: true, finished: false, output: result };
    }
    if (action.tool === 'read_file') {
      const result = readWorkspaceFile(ctx.workspaceDir, action.path, action.start_line ?? 1, action.end_line);
      return { ok: true, finished: false, output: result };
    }
    if (action.tool === 'edit_file') {
      const full = resolveSandboxedPath(ctx.workspaceDir, action.path);
      if (!existsSync(full) || !statSync(full).isFile()) {
        return {
          ok: false,
          finished: false,
          failureCode: 'not_found',
          output: { error: `File does not exist: ${action.path}` },
        };
      }
      const original = readFileSync(full, 'utf8');
      const applied = ctx.applyEdits(original, action.edits);
      if (!applied.ok) {
        return {
          ok: false,
          finished: false,
          failureCode: 'edit_mismatch',
          output: { error: applied.error },
        };
      }
      writeFileSync(full, applied.content, 'utf8');
      const rel = normalizeRelPath(ctx.workspaceDir, full);
      const updatedLines = applied.content.split('\n');
      const snippets: string[] = [];
      for (const edit of action.edits.slice(0, 3)) {
        const needle = edit.replace.trim();
        if (!needle) continue;
        const pos = applied.content.indexOf(edit.replace);
        if (pos === -1) continue;
        const startIdx = Math.max(0, applied.content.slice(0, pos).split('\n').length - 2);
        const spanLines = edit.replace.split('\n').length;
        const endIdx = Math.min(updatedLines.length, startIdx + spanLines + 3);
        const excerpt = updatedLines
          .slice(startIdx, endIdx)
          .map((line, i) => `${startIdx + i + 1}|${line}`)
          .join('\n');
        snippets.push(excerpt.length > 700 ? excerpt.slice(0, 700) + '...' : excerpt);
      }
      return {
        ok: true,
        finished: false,
        editedFile: rel,
        output: {
          edited: rel,
          edits_applied: action.edits.length,
          bytes: applied.content.length,
          ...(snippets.length > 0 ? { applied_snippets: snippets } : {}),
        },
      };
    }
    if (action.tool === 'create_file') {
      const full = resolveSandboxedPath(ctx.workspaceDir, action.path);
      if (existsSync(full) && action.overwrite !== true) {
        return {
          ok: false,
          finished: false,
          failureCode: 'already_exists',
          output: { error: `File already exists: ${action.path}. Use edit_file or pass overwrite=true.` },
        };
      }
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, action.content, 'utf8');
      const rel = normalizeRelPath(ctx.workspaceDir, full);
      return {
        ok: true,
        finished: false,
        editedFile: rel,
        output: { created: rel, bytes: Buffer.byteLength(action.content, 'utf8') },
      };
    }
    if (action.tool === 'run_tests') {
      const res = await ctx.runTests();
      return {
        ok: res.ok,
        finished: false,
        ...(!res.ok ? { failureCode: res.outcome === 'denied' ? 'denied' : 'tests_failed' } : {}),
        ranTests: true,
        testsPassed: res.ok,
        output: {
          outcome: res.outcome,
          exit: res.exit,
          output: res.output.slice(-2400),
        },
      };
    }
    if (action.tool === 'run_check') {
      if (!ctx.runCheck) {
        return {
          ok: false,
          finished: false,
          failureCode: 'denied',
          output: { error: 'run_check capability is not granted for this assignment.' },
        };
      }
      const checked = validateCheckArgv(action.argv);
      if (!checked.ok) {
        return {
          ok: false,
          finished: false,
          failureCode: 'denied',
          output: { error: checked.error },
        };
      }
      const res = await ctx.runCheck(checked.argv);
      return {
        ok: res.ok,
        finished: false,
        ...(!res.ok ? { failureCode: res.outcome === 'denied' ? 'denied' : 'check_failed' } : {}),
        ranCheck: true,
        checkPassed: res.ok,
        output: {
          outcome: res.outcome,
          exit: res.exit,
          output: res.output.slice(-2400),
        },
      };
    }
    return {
      ok: true,
      finished: true,
      output: {
        summary: action.summary ?? 'completed',
        ...(action.verified_checks ? { verified_checks: action.verified_checks } : {}),
      },
    };
  } catch (err) {
    return {
      ok: false,
      finished: false,
      failureCode: 'execution_failed',
      output: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}

export interface ActionEvidenceRecord {
  readonly turn: number;
  readonly tool: string;
  readonly ok: boolean;
  readonly failureCode?: string;
  readonly detail: string;
}

export interface AppliedEditSummary {
  readonly file: string;
  readonly find: string;
  readonly replace: string;
}

export class NonProgressTracker {
  readonly editedFiles = new Set<string>();
  readonly appliedEdits: AppliedEditSummary[] = [];
  passedCheckCommands: (readonly string[])[] = [];
  editedSinceLastTest = false;
  testsPassedAfterLastEdit = false;
  testsRunCount = 0;
  checksPassedAfterLastEdit = 0;
  checksRunAfterLastEdit = 0;
  lastTestOutput = '';
  lastCheckOutput = '';
  readonly evidence: ActionEvidenceRecord[] = [];
  private consecutiveFailures = 0;
  private repeatedFailureKey: string | null = null;
  private repeatedFailureCount = 0;

  checkBeforeExecute(
    action: OpenEndedAction,
  ): { readonly allowed: true } | { readonly allowed: false; readonly failureCode: string; readonly error: string } {
    if (action.tool === 'run_tests' && this.testsRunCount > 0 && !this.editedSinceLastTest) {
      return {
        allowed: false,
        failureCode: 'non_progress_guard',
        error:
          'Tests already ran with no file edits since the last test run. Inspect the prior test output and edit code or run a targeted run_check before calling run_tests again.',
      };
    }
    if (action.tool === 'done') {
      if (this.editedFiles.size === 0) {
        return {
          allowed: false,
          failureCode: 'unverified_completion',
          error: 'Cannot complete yet: no workspace files have been edited.',
        };
      }
      if (!this.testsPassedAfterLastEdit) {
        return {
          allowed: false,
          failureCode: 'unverified_completion',
          error: 'Cannot complete yet: run_tests must succeed after your most recent file edit.',
        };
      }
    }
    return { allowed: true };
  }

  record(turn: number, tool: string, exec: OpenEndedToolExecution, action?: OpenEndedAction): void {
    const serialized = JSON.stringify(exec.output);
    const detail = serialized.length > 400 ? serialized.slice(0, 400) + '...' : serialized;
    this.evidence.push({
      turn,
      tool,
      ok: exec.ok,
      ...(exec.failureCode ? { failureCode: exec.failureCode } : {}),
      detail,
    });

    if (exec.editedFile) {
      this.editedFiles.add(exec.editedFile);
      this.editedSinceLastTest = true;
      this.testsPassedAfterLastEdit = false;
      this.checksRunAfterLastEdit = 0;
      this.checksPassedAfterLastEdit = 0;
      this.passedCheckCommands = [];
      if (action?.tool === 'edit_file') {
        for (const edit of action.edits) {
          this.appliedEdits.push({
            file: exec.editedFile,
            find: edit.find.length > 600 ? edit.find.slice(0, 600) + '...' : edit.find,
            replace: edit.replace.length > 600 ? edit.replace.slice(0, 600) + '...' : edit.replace,
          });
        }
        if (this.appliedEdits.length > 12) {
          this.appliedEdits.splice(0, this.appliedEdits.length - 12);
        }
      } else if (action?.tool === 'create_file') {
        this.appliedEdits.push({
          file: exec.editedFile,
          find: '',
          replace: action.content.length > 600 ? action.content.slice(0, 600) + '...' : action.content,
        });
        if (this.appliedEdits.length > 12) {
          this.appliedEdits.splice(0, this.appliedEdits.length - 12);
        }
      }
    }
    if (exec.ranTests) {
      this.testsRunCount += 1;
      this.editedSinceLastTest = false;
      this.testsPassedAfterLastEdit = exec.testsPassed === true;
      const out = (exec.output as { output?: string } | undefined)?.output ?? '';
      this.lastTestOutput = out.slice(-1200);
    }
    if (exec.ranCheck) {
      this.checksRunAfterLastEdit += 1;
      if (exec.checkPassed) {
        this.checksPassedAfterLastEdit += 1;
        if (action?.tool === 'run_check') {
          this.passedCheckCommands.push(action.argv.map((arg) => (arg.length > 400 ? arg.slice(0, 400) + '...' : arg)));
          if (this.passedCheckCommands.length > 8) {
            this.passedCheckCommands.splice(0, this.passedCheckCommands.length - 8);
          }
        }
      }
      const out = (exec.output as { output?: string } | undefined)?.output ?? '';
      this.lastCheckOutput = out.slice(-1200);
    }

    if (exec.ok) {
      this.consecutiveFailures = 0;
      this.repeatedFailureKey = null;
      this.repeatedFailureCount = 0;
    } else {
      this.consecutiveFailures += 1;
      const key = `${tool}:${exec.failureCode ?? 'failed'}:${detail.slice(0, 120)}`;
      if (key === this.repeatedFailureKey) {
        this.repeatedFailureCount += 1;
      } else {
        this.repeatedFailureKey = key;
        this.repeatedFailureCount = 1;
      }
    }
  }

  shouldEscalate(): { readonly escalate: boolean; readonly reason?: string } {
    if (this.repeatedFailureCount >= 2) {
      return {
        escalate: true,
        reason: `Repeated non-progress failure (${this.repeatedFailureCount}x): ${this.repeatedFailureKey ?? 'unknown'}`,
      };
    }
    if (this.consecutiveFailures >= 3) {
      return {
        escalate: true,
        reason: `${this.consecutiveFailures} consecutive tool failures without progress.`,
      };
    }
    return { escalate: false };
  }
}

export function computeMultiTrialStats(values: readonly number[]): MultiTrialMetricStats {
  if (values.length === 0) {
    return { mean: 0, median: 0, min: 0, max: 0, stddev: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = values.reduce((acc, v) => acc + v, 0);
  const mean = sum / values.length;
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  const variance = values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / values.length;
  return {
    mean: Math.round(mean * 100) / 100,
    median: Math.round(median * 100) / 100,
    min: sorted[0]!,
    max: sorted[sorted.length - 1]!,
    stddev: Math.round(Math.sqrt(variance) * 100) / 100,
  };
}

export function aggregateMultiTrialReports(
  scriptId: string,
  runs: number,
  harnessGroups: ReadonlyArray<readonly HarnessEvalReport[]>,
): MultiTrialEvalReport {
  const harnesses: MultiTrialHarnessSummary[] = harnessGroups
    .filter((group) => group.length > 0)
    .map((group) => {
      const first = group[0]!;
      const stepOrder = first.steps.map((s) => s.step_id);
      const perStep: MultiTrialStepAggregate[] = stepOrder.map((stepId) => {
        const matching = group
          .map((report) => report.steps.find((s) => s.step_id === stepId))
          .filter((s): s is NonNullable<typeof s> => s !== undefined);
        const passes = matching.filter((s) => s.passed).length;
        const sample = matching[0]!;
        return {
          step_id: stepId,
          ...(sample.project !== undefined ? { project: sample.project } : {}),
          category: sample.category,
          kind: sample.kind,
          trials: matching.length,
          passes,
          pass_rate: matching.length > 0 ? Math.round((passes / matching.length) * 1000) / 1000 : 0,
          elapsed_ms: computeMultiTrialStats(matching.map((s) => s.elapsed_ms)),
          calls: computeMultiTrialStats(matching.map((s) => s.calls)),
        };
      });

      const stepsPassedTotal = group.reduce((acc, r) => acc + r.summary.steps_passed, 0);
      const stepsTotal = group.reduce((acc, r) => acc + r.summary.steps_total, 0);
      const inputTotal = group.reduce((acc, r) => acc + r.summary.input_tokens, 0);
      const cachedTotal = group.reduce((acc, r) => acc + r.summary.cached_tokens, 0);
      const implElapsedList = group.map((r) =>
        r.steps.filter((s) => s.kind === 'implement_task').reduce((acc, s) => acc + s.elapsed_ms, 0),
      );

      return {
        harness: first.harness,
        harness_kind: first.harness_kind,
        mode: first.mode,
        ...(first.plan_mode !== undefined ? { plan_mode: first.plan_mode } : {}),
        trials: group.length,
        trials_all_passed: group.filter((r) => r.passed).length,
        step_pass_rate: stepsTotal > 0 ? Math.round((stepsPassedTotal / stepsTotal) * 1000) / 1000 : 0,
        steps_passed_total: stepsPassedTotal,
        steps_total: stepsTotal,
        elapsed_ms: computeMultiTrialStats(group.map((r) => r.elapsed_ms)),
        impl_elapsed_ms: computeMultiTrialStats(implElapsedList),
        total_calls: computeMultiTrialStats(group.map((r) => r.summary.total_calls)),
        input_tokens: computeMultiTrialStats(group.map((r) => r.summary.input_tokens)),
        cached_tokens: computeMultiTrialStats(group.map((r) => r.summary.cached_tokens)),
        output_tokens: computeMultiTrialStats(group.map((r) => r.summary.output_tokens)),
        cache_hit_pct: inputTotal > 0 ? Math.round((cachedTotal / inputTotal) * 1000) / 10 : 0,
        per_step: perStep,
        reports: group,
      };
    });

  return {
    schema: 'weave.multi-trial-report@1',
    script_id: scriptId,
    runs,
    harnesses,
  };
}
