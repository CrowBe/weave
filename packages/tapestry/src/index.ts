export interface Card {
  changes?: { since: number; details: string[] };
  attention: 'ambient' | 'surface' | 'converse' | 'interrupt';
  id: number;
  rev: number;
  watermark: number;
  source: string;
  status: string;
  responsible_party: string;
  reason: string;
  evidence?: { lines: number; digest: string };
  history: {
    source: string;
    seq: number;
    digest?: string;
    basis?: {
      origin: 'chat' | 'card';
      role?: string;
      resolves?: number;
      restores?: number;
      rebinds?: number;
      span?: [number, number];
      reads: string[];
      authority: 'read';
      operation: string;
      interpretation: 'inspect' | 'redirect' | 'refresh';
      criteria: 'lines_and_digest' | 'verified_manifest_dependencies';
    };
  }[];
  seen: boolean;
  deferred: boolean;
  canMarkSeen: boolean;
  canDefer: boolean;
  canReopen: boolean;
  canRedirect: boolean;
  resolution?: { seq: number; sources: string[] };
  redirects: string[];
  undoSource?: string;
  canRetry: boolean;
  branches: {
    source: string;
    status: string;
    responsible_party: string;
    reason: string;
    evidence?: { lines: number; digest: string; dependencies?: string[] };
  }[];
  canRefresh: boolean;
  canArchive: boolean;
  canReconcile: boolean;
  canSave: boolean;
  canCancel: boolean;
}
export interface Workspace {
  budget?: { limit: number; reserved: number; remaining: number };
  attention: { rev: number; mode: 'normal' | 'quiet' };
  chat: {
    id: number;
    from: 'user' | 'loom';
    text: string;
    seq: number;
    reports: number[];
    corrects?: number;
    correctsReply?: number;
    supersededBy?: number;
    movedTo?: number;
  }[];
  cards: Card[];
  pending: number;
  stalled: number[];
}
