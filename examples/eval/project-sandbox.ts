import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import type { ImplementTaskStep, ProjectMountConfig } from './schema.ts';

const FORBIDDEN_DIR_NAMES = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.next',
  '.wrangler',
  'dist',
  '.cache',
  'test-results',
]);

const FORBIDDEN_FILE_PATTERNS = [
  /^\.env(?:\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /^id_(?:rsa|ed25519|ecdsa)(?:\.pub)?$/i,
  /^credentials.*\.json$/i,
  /^secrets.*\.json$/i,
  /^\.npmrc$/i,
];

export function isForbiddenPathEntry(name: string, isDir: boolean): boolean {
  if (isDir && FORBIDDEN_DIR_NAMES.has(name)) return true;
  if (!isDir && FORBIDDEN_FILE_PATTERNS.some((pattern) => pattern.test(name))) return true;
  return false;
}

function copyFilteredEntry(src: string, dst: string): void {
  const st = lstatSync(src);
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    mkdirSync(dst, { recursive: true });
    for (const entry of readdirSync(src)) {
      const childSrc = join(src, entry);
      const childStat = lstatSync(childSrc);
      if (childStat.isSymbolicLink()) continue;
      if (isForbiddenPathEntry(entry, childStat.isDirectory())) continue;
      copyFilteredEntry(childSrc, join(dst, entry));
    }
    return;
  }
  if (st.isFile()) {
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(src, dst);
  }
}

export interface MountedProject {
  readonly name: string;
  readonly dir: string;
  readonly sourcePath: string;
  readonly config: ProjectMountConfig;
}

export function materializeProjects(
  projectsRoot: string,
  projects: Readonly<Record<string, ProjectMountConfig>> | undefined,
): Map<string, MountedProject> {
  const mounted = new Map<string, MountedProject>();
  if (!projects) return mounted;
  mkdirSync(projectsRoot, { recursive: true });

  for (const [name, config] of Object.entries(projects)) {
    const projectDir = resolve(projectsRoot, name);
    if (!projectDir.startsWith(resolve(projectsRoot) + '/')) {
      throw new Error(`Invalid project name: ${name}`);
    }
    mkdirSync(projectDir, { recursive: true });
    const sourcePath = resolve(config.source_path);

    if (existsSync(sourcePath)) {
      for (const rel of config.include_paths) {
        const src = resolve(sourcePath, rel);
        if (!src.startsWith(sourcePath + '/') && src !== sourcePath) {
          throw new Error(`Project ${name} include_path escapes source_path: ${rel}`);
        }
        const dst = resolve(projectDir, rel);
        if (!dst.startsWith(projectDir + '/') && dst !== projectDir) {
          throw new Error(`Project ${name} include_path escapes project sandbox: ${rel}`);
        }
        if (!existsSync(src)) {
          throw new Error(`Project ${name} include_path does not exist: ${src}`);
        }
        const baseName = rel.split('/').at(-1) ?? rel;
        const isDir = statSync(src).isDirectory();
        if (isForbiddenPathEntry(baseName, isDir)) {
          throw new Error(`Project ${name} include_path is forbidden: ${rel}`);
        }
        copyFilteredEntry(src, dst);
      }

      for (const rel of config.symlink_paths ?? []) {
        const src = resolve(sourcePath, rel);
        if (!src.startsWith(sourcePath + '/')) {
          throw new Error(`Project ${name} symlink_path escapes source_path: ${rel}`);
        }
        const dst = resolve(projectDir, rel);
        if (!dst.startsWith(projectDir + '/')) {
          throw new Error(`Project ${name} symlink_path escapes project sandbox: ${rel}`);
        }
        if (existsSync(src) && !existsSync(dst)) {
          mkdirSync(dirname(dst), { recursive: true });
          symlinkSync(src, dst);
        }
      }
    }

    if (config.inline_files) {
      for (const [rel, body] of Object.entries(config.inline_files)) {
        const dst = resolve(projectDir, rel);
        if (!dst.startsWith(projectDir + '/')) {
          throw new Error(`Project ${name} inline_file escapes sandbox: ${rel}`);
        }
        mkdirSync(dirname(dst), { recursive: true });
        writeFileSync(dst, body, 'utf8');
      }
    }

    mounted.set(name, { name, dir: projectDir, sourcePath, config });
  }

  return mounted;
}

export function resolveProjectArgv(argv: readonly string[], projectDir: string, sourcePath: string): readonly string[] {
  return argv.map((arg) => arg.replaceAll('{{project_dir}}', projectDir).replaceAll('{{source_path}}', sourcePath));
}

export function resolveTargetFiles(step: ImplementTaskStep): readonly string[] {
  if (step.target_files && step.target_files.length > 0) return step.target_files;
  if (step.target_file) return [step.target_file];
  return [];
}

export function detectLanguageLabel(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.py') return 'Python';
  if (ext === '.ts' || ext === '.tsx' || ext === '.mts') return 'TypeScript';
  if (ext === '.json') return 'JSON';
  return 'JavaScript ESM';
}

export function readProjectFiles(baseDir: string, relPaths: readonly string[]): Record<string, string> {
  const resolvedBase = resolve(baseDir);
  const out: Record<string, string> = {};
  for (const rel of relPaths) {
    const full = resolve(resolvedBase, rel);
    if (!full.startsWith(resolvedBase + '/')) {
      throw new Error(`File path escapes workspace: ${rel}`);
    }
    out[rel] = readFileSync(full, 'utf8');
  }
  return out;
}
