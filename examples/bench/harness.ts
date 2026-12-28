import { createHash } from 'node:crypto';
import { cpus } from 'node:os';

export type BenchmarkSuite = 'loom' | 'fabric' | 'weft' | 'gauge' | 'gateway';

export interface BenchmarkCase {
  readonly id: string;
  readonly suite: BenchmarkSuite;
  readonly description: string;
  readonly workUnits: number;
  readonly unitLabel: string;
  readonly defaultWarmup: number;
  readonly defaultIterations: number;
  setup?(): Promise<void> | void;
  teardown?(): Promise<void> | void;
  run(): Promise<string> | string;
}

export interface BenchmarkResult {
  readonly id: string;
  readonly suite: BenchmarkSuite;
  readonly description: string;
  readonly workUnits: number;
  readonly unitLabel: string;
  readonly warmup: number;
  readonly iterations: number;
  readonly checksum: string;
  readonly coldMs: number;
  readonly medianMs: number;
  readonly meanMs: number;
  readonly minMs: number;
  readonly maxMs: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly stdevMs: number;
  readonly opsPerSec: number;
  readonly unitsPerSec: number;
  readonly heapDeltaKb: number;
  readonly samplesMs: readonly number[];
}

export interface BenchmarkReport {
  readonly schema: 'weave.bench@1';
  readonly runtime: string;
  readonly runtimeVersion: string;
  readonly platform: string;
  readonly cpu: string;
  readonly cpuCount: number;
  readonly results: readonly BenchmarkResult[];
}

export interface RunOptions {
  readonly warmup?: number;
  readonly iterations?: number;
  readonly quick?: boolean;
}

export function deterministicPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function sha256Hex(value: string, length = 16): string {
  return createHash('sha256').update(value).digest('hex').slice(0, length);
}

function round(value: number, places = 3): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index]!;
}

function median(sorted: readonly number[]): number {
  const n = sorted.length;
  if (n === 0) return 0;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export async function runBenchmark(bench: BenchmarkCase, options: RunOptions = {}): Promise<BenchmarkResult> {
  const warmup = options.quick ? 1 : (options.warmup ?? bench.defaultWarmup);
  const iterations = options.quick ? 2 : (options.iterations ?? bench.defaultIterations);
  if (!Number.isSafeInteger(warmup) || warmup < 0) throw new Error('Invalid warmup count');
  if (!Number.isSafeInteger(iterations) || iterations < 1) throw new Error('Invalid iteration count');
  if (bench.setup) await bench.setup();
  let checksum = '';
  let coldMs = 0;
  const samplesMs: number[] = [];
  let heapBefore = 0;
  let heapAfter = 0;
  try {
    const total = warmup + iterations;
    for (let i = 0; i < total; i += 1) {
      if (i === warmup) heapBefore = process.memoryUsage().heapUsed;
      const start = process.hrtime.bigint();
      const observed = await bench.run();
      const elapsedMs = Number(process.hrtime.bigint() - start) / 1_000_000;
      if (i === 0) {
        checksum = observed;
        coldMs = elapsedMs;
      } else if (observed !== checksum) {
        throw new Error(`Non-deterministic benchmark "${bench.id}": expected ${checksum}, got ${observed}`);
      }
      if (i >= warmup) samplesMs.push(elapsedMs);
    }
    heapAfter = process.memoryUsage().heapUsed;
  } finally {
    if (bench.teardown) await bench.teardown();
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const meanMs = samplesMs.reduce((sum, x) => sum + x, 0) / samplesMs.length;
  const variance = samplesMs.reduce((sum, x) => sum + (x - meanMs) ** 2, 0) / samplesMs.length;
  const medianMs = median(sorted);
  const opsPerSec = medianMs > 0 ? 1000 / medianMs : 0;
  const unitsPerSec = medianMs > 0 ? (bench.workUnits * 1000) / medianMs : 0;
  return {
    id: bench.id,
    suite: bench.suite,
    description: bench.description,
    workUnits: bench.workUnits,
    unitLabel: bench.unitLabel,
    warmup,
    iterations,
    checksum,
    coldMs: round(coldMs),
    medianMs: round(medianMs),
    meanMs: round(meanMs),
    minMs: round(sorted[0]!),
    maxMs: round(sorted[sorted.length - 1]!),
    p95Ms: round(percentile(sorted, 0.95)),
    p99Ms: round(percentile(sorted, 0.99)),
    stdevMs: round(Math.sqrt(variance)),
    opsPerSec: round(opsPerSec, 2),
    unitsPerSec: round(unitsPerSec, 1),
    heapDeltaKb: round((heapAfter - heapBefore) / 1024, 1),
    samplesMs: samplesMs.map((s) => round(s)),
  };
}

export async function runSuite(cases: readonly BenchmarkCase[], options: RunOptions = {}): Promise<BenchmarkReport> {
  const results: BenchmarkResult[] = [];
  for (const bench of cases) {
    results.push(await runBenchmark(bench, options));
  }
  const info = cpus();
  return {
    schema: 'weave.bench@1',
    runtime: 'node-typescript',
    runtimeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    cpu: info[0]?.model.trim() || 'unknown',
    cpuCount: info.length,
    results,
  };
}

function padRight(text: string, width: number): string {
  return text.length >= width ? text : text + ' '.repeat(width - text.length);
}

function padLeft(text: string, width: number): string {
  return text.length >= width ? text : ' '.repeat(width - text.length) + text;
}

function formatRate(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M/s`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k/s`;
  return `${value.toFixed(1)}/s`;
}

export function formatReportTable(report: BenchmarkReport): string {
  const header = `Weave Framework Benchmarks (${report.runtime} ${report.runtimeVersion} · ${report.platform} · ${report.cpu} x${report.cpuCount})`;
  const rows = report.results.map((r) => [
    r.id,
    `${r.coldMs.toFixed(2)}ms`,
    `${r.medianMs.toFixed(2)}ms`,
    `${r.p95Ms.toFixed(2)}ms`,
    `${r.p99Ms.toFixed(2)}ms`,
    `${formatRate(r.unitsPerSec)} ${r.unitLabel}`,
    r.checksum.slice(0, 12),
  ]);
  const cols = ['Benchmark', 'Cold', 'Median', 'P95', 'P99', 'Throughput', 'Checksum'];
  const widths = cols.map((title, idx) => Math.max(title.length, ...rows.map((row) => row[idx]!.length)));
  const line = (cells: readonly string[]) =>
    cells
      .map((cell, idx) => (idx === 0 || idx >= 5 ? padRight(cell, widths[idx]!) : padLeft(cell, widths[idx]!)))
      .join('  ');
  const rule = widths.map((w) => '-'.repeat(w)).join('  ');
  return [header, '', line(cols), rule, ...rows.map(line)].join('\n');
}

export function formatComparisonTable(baseline: BenchmarkReport, candidate: BenchmarkReport): string {
  const byId = new Map(candidate.results.map((r) => [r.id, r]));
  const rows: string[][] = [];
  for (const base of baseline.results) {
    const next = byId.get(base.id);
    if (!next) continue;
    const ratio = next.medianMs > 0 ? base.medianMs / next.medianMs : 0;
    const speedup = ratio >= 1 ? `${ratio.toFixed(2)}x faster` : `${(1 / ratio).toFixed(2)}x slower`;
    const verify = base.checksum === next.checksum ? 'MATCH' : 'MISMATCH';
    rows.push([base.id, `${base.medianMs.toFixed(2)}ms`, `${next.medianMs.toFixed(2)}ms`, speedup, verify]);
  }
  const cols = ['Benchmark', baseline.runtime, candidate.runtime, 'Speedup', 'Checksum'];
  const widths = cols.map((title, idx) => Math.max(title.length, ...rows.map((row) => row[idx]!.length)));
  const line = (cells: readonly string[]) =>
    cells
      .map((cell, idx) => (idx === 0 || idx === 4 ? padRight(cell, widths[idx]!) : padLeft(cell, widths[idx]!)))
      .join('  ');
  const rule = widths.map((w) => '-'.repeat(w)).join('  ');
  return [
    `Comparison: ${baseline.runtime} (${baseline.runtimeVersion}) vs ${candidate.runtime} (${candidate.runtimeVersion})`,
    '',
    line(cols),
    rule,
    ...rows.map(line),
  ].join('\n');
}
