import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ImplementationBackendHandle, ImplementationRunView } from './types.ts';

export interface PersistedImplementationRun {
  readonly id: number;
  readonly seq: number;
  readonly clientRequestId: string;
  readonly profile?: string;
  readonly view: ImplementationRunView;
  readonly handle?: ImplementationBackendHandle;
  readonly updatedAtMs: number;
}

export interface ImplementationRunStore {
  list(): readonly PersistedImplementationRun[];
  save(record: PersistedImplementationRun): void;
  remove(id: number): void;
  close?(): void;
}

function validateRecord(raw: unknown): PersistedImplementationRun {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid persisted implementation run record');
  }
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.id !== 'number' ||
    !Number.isSafeInteger(rec.id) ||
    rec.id < 1 ||
    typeof rec.seq !== 'number' ||
    !Number.isSafeInteger(rec.seq) ||
    rec.seq < 1 ||
    typeof rec.clientRequestId !== 'string' ||
    !rec.clientRequestId.trim() ||
    typeof rec.updatedAtMs !== 'number' ||
    !Number.isFinite(rec.updatedAtMs) ||
    !rec.view ||
    typeof rec.view !== 'object'
  ) {
    throw new Error('Malformed persisted implementation run record');
  }
  return structuredClone(raw as PersistedImplementationRun);
}

export class MemoryImplementationRunStore implements ImplementationRunStore {
  private readonly records = new Map<number, PersistedImplementationRun>();

  constructor(initial?: readonly PersistedImplementationRun[]) {
    if (initial) {
      for (const item of initial) {
        const validated = validateRecord(item);
        this.records.set(validated.id, validated);
      }
    }
  }

  list(): readonly PersistedImplementationRun[] {
    return [...this.records.values()].sort((a, b) => a.id - b.id).map((entry) => structuredClone(entry));
  }

  save(record: PersistedImplementationRun): void {
    const validated = validateRecord(record);
    this.records.set(validated.id, validated);
  }

  remove(id: number): void {
    this.records.delete(id);
  }
}

export class SqliteImplementationRunStore implements ImplementationRunStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL;');
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS implementation_runs (
        id INTEGER PRIMARY KEY,
        body TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  list(): readonly PersistedImplementationRun[] {
    if (this.closed) return [];
    const rows = this.db.prepare('SELECT body FROM implementation_runs ORDER BY id ASC').all() as Array<{
      body: string;
    }>;
    return rows.map((row) => validateRecord(JSON.parse(row.body)));
  }

  save(record: PersistedImplementationRun): void {
    if (this.closed) return;
    const validated = validateRecord(record);
    this.db
      .prepare(
        'INSERT INTO implementation_runs (id, body, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at',
      )
      .run(validated.id, JSON.stringify(validated), validated.updatedAtMs);
  }

  remove(id: number): void {
    if (this.closed) return;
    this.db.prepare('DELETE FROM implementation_runs WHERE id = ?').run(id);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
