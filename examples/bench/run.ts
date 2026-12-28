import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fabricBenchmarks } from './fabric.ts';
import { gatewayBenchmarks } from './gateway.ts';
import { gaugeBenchmarks } from './gauge.ts';
import {
  formatComparisonTable,
  formatReportTable,
  runSuite,
  type BenchmarkCase,
  type BenchmarkReport,
} from './harness.ts';
import { loomBenchmarks } from './loom.ts';
import { weftBenchmarks } from './weft.ts';

export function allBenchmarks(): readonly BenchmarkCase[] {
  return [
    ...loomBenchmarks(),
    ...fabricBenchmarks(),
    ...weftBenchmarks(),
    ...gaugeBenchmarks(),
    ...gatewayBenchmarks(),
  ];
}

interface CliArgs {
  filter?: string;
  suite?: string;
  warmup?: number;
  iterations?: number;
  quick: boolean;
  json: boolean;
  out?: string;
  compare?: string;
  compareFiles?: readonly [string, string];
  list: boolean;
}

function parseIntArg(flag: string, raw: string | undefined): number {
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid integer for ${flag}: ${String(raw)}`);
  }
  return parsed;
}

function parseStringArg(flag: string, raw: string | undefined): string {
  if (!raw) throw new Error(`Missing value for ${flag}`);
  return raw;
}

function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = { quick: false, json: false, list: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--quick') args.quick = true;
    else if (token === '--json') args.json = true;
    else if (token === '--list') args.list = true;
    else if (token === '--filter') args.filter = parseStringArg(token, argv[++i]);
    else if (token === '--suite') args.suite = parseStringArg(token, argv[++i]);
    else if (token === '--warmup') args.warmup = parseIntArg(token, argv[++i]);
    else if (token === '--iterations') args.iterations = parseIntArg(token, argv[++i]);
    else if (token === '--out') args.out = parseStringArg(token, argv[++i]);
    else if (token === '--compare') args.compare = parseStringArg(token, argv[++i]);
    else if (token === '--compare-files') {
      const a = argv[++i];
      const b = argv[++i];
      if (!a || !b) throw new Error('--compare-files requires two JSON report paths');
      args.compareFiles = [a, b];
    } else {
      throw new Error(`Unknown flag: ${token}`);
    }
  }
  return args;
}

function readReport(path: string): BenchmarkReport {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as BenchmarkReport;
  if (parsed?.schema !== 'weave.bench@1' || !Array.isArray(parsed.results)) {
    throw new Error(`Invalid weave.bench@1 report: ${path}`);
  }
  return parsed;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.compareFiles) {
    const [basePath, candPath] = args.compareFiles;
    console.log(formatComparisonTable(readReport(basePath), readReport(candPath)));
    return;
  }
  let cases = allBenchmarks();
  if (args.suite) {
    const wanted = args.suite.toLowerCase();
    cases = cases.filter((c) => c.suite === wanted);
  }
  if (args.filter) {
    const needle = args.filter.toLowerCase();
    cases = cases.filter((c) => c.id.toLowerCase().includes(needle) || c.description.toLowerCase().includes(needle));
  }
  if (args.list) {
    for (const c of cases) {
      console.log(`${c.id} [${c.suite}] (${c.workUnits} ${c.unitLabel}) — ${c.description}`);
    }
    return;
  }
  if (cases.length === 0) {
    throw new Error('No benchmarks matched the given filter/suite');
  }
  const report = await runSuite(cases, {
    ...(args.warmup !== undefined ? { warmup: args.warmup } : {}),
    ...(args.iterations !== undefined ? { iterations: args.iterations } : {}),
    quick: args.quick,
  });
  if (args.out) {
    writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
  }
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(formatReportTable(report));
  if (args.compare) {
    console.log('');
    console.log(formatComparisonTable(readReport(args.compare), report));
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
