import { weftLines } from './decisions.ts';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Gateway } from '@weave/gateway';
import { liveGateway, workspace, fixture } from './inspection.ts';
import { createOnlineWorkspaceGateway, type OnlineModelMap } from './live-workspace-gateway.ts';
import { DEFAULT_META_ACTION_MODEL, SUBQ_ORCHESTRATOR_MODEL } from './eval/meta-gateway.ts';
import {
  ImplementationManager,
  MemoryImplementationRunStore,
  SandboxImplementationBackend,
  SqliteImplementationRunStore,
  type ImplementationBackend,
  type ImplementationRunStore,
} from './workspace-implement.ts';

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
] as const);

export interface OnlineWorkspaceConfig {
  readonly subqApiKey?: string;
  readonly metaApiKey?: string;
  readonly savantModel?: string;
  readonly cfModel?: string;
  readonly useSnapFastDecision?: boolean;
  readonly actionModel?: string;
  readonly gateway?: Gateway;
  readonly models?: OnlineModelMap;
  readonly repoRoot?: string;
  readonly implementationBackend?: ImplementationBackend;
  readonly implementationStore?: ImplementationRunStore;
}

export function liveCallLimit(value: string | undefined) {
  if (value === undefined) return 32;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw Error('WEAVE_MAX_CALLS must be a nonnegative integer');
  return Number(value);
}

export function serve(
  path: string,
  key?: string,
  maxCalls = key ? liveCallLimit(undefined) : undefined,
  online?: OnlineWorkspaceConfig,
) {
  if (key !== undefined && !key.trim()) throw new Error('Missing SubQ key');
  const traceId = randomUUID();
  let activeGateway: Gateway = fixture;
  let activeModels: OnlineModelMap | undefined;
  let implManager: ImplementationManager | undefined;
  const { loom, port } = workspace(path, (question, signal) => activeGateway(question, signal), undefined, {
    traceId,
    ...(maxCalls === undefined ? {} : { maxCalls }),
    ...(online
      ? {
          unifiedRouting: true,
          onImplement(text: string) {
            const run = implManager!.start(text);
            return `Started ${run.backend} Implementation #${run.id} using ${run.actionModel}. Track live progress and diffs in the Attention Deck.`;
          },
        }
      : {}),
  });
  const sessionId = port.decisions().trace_id ?? traceId;
  if (online) {
    const repoRoot = online.repoRoot ?? fileURLToPath(new URL('../', import.meta.url));
    if (online.gateway && online.models) {
      activeGateway = online.gateway;
      activeModels = online.models;
    } else if (online.subqApiKey && online.metaApiKey) {
      const wired = createOnlineWorkspaceGateway({
        subqApiKey: online.subqApiKey,
        metaApiKey: online.metaApiKey,
        ...(online.savantModel ? { savantModel: online.savantModel } : {}),
        ...(online.cfModel ? { cfModel: online.cfModel } : {}),
        ...(online.useSnapFastDecision ? { useSnapFastDecision: true } : {}),
        ...(online.actionModel ? { actionModel: online.actionModel } : {}),
        sessionId,
      });
      activeGateway = wired.gateway;
      activeModels = wired.models;
    } else if (online.subqApiKey && online.implementationBackend) {
      const savantModel = online.savantModel ?? SUBQ_ORCHESTRATOR_MODEL;
      activeGateway = liveGateway(online.subqApiKey, sessionId);
      activeModels = {
        interaction: savantModel,
        fast_decision: savantModel,
        orchestrator: savantModel,
        action: online.implementationBackend.defaultModelLabel,
      };
    } else if (online.gateway) {
      activeGateway = online.gateway;
      activeModels = online.models ?? {
        interaction: 'fixture',
        fast_decision: 'fixture',
        orchestrator: 'fixture',
        action: online.implementationBackend?.defaultModelLabel ?? 'sandbox',
      };
    } else {
      throw new Error(
        'Online workspace requires gateway+models, subqApiKey+metaApiKey, or subqApiKey+implementationBackend',
      );
    }

    const backend: ImplementationBackend =
      online.implementationBackend ??
      new SandboxImplementationBackend({
        repoRoot,
        gateway: activeGateway,
        actionModel: activeModels.action,
      });
    if (activeModels && online.implementationBackend) {
      activeModels = { ...activeModels, action: backend.defaultModelLabel };
    }
    const store: ImplementationRunStore =
      online.implementationStore ??
      (path === ':memory:'
        ? new MemoryImplementationRunStore()
        : new SqliteImplementationRunStore(path + '.impl.sqlite'));
    implManager = new ImplementationManager({ backend, store });
  } else if (key) {
    activeGateway = liveGateway(key, sessionId);
  }

  let failed = false;

  function wake() {
    void loom.run().catch(() => {
      failed = true;
      console.error('Workspace processing stopped. Restart to recover.');
    });
  }

  function buildStatePayload() {
    const base = port.read();
    return {
      ...base,
      chat: activeModels
        ? base.chat.map((msg) =>
            msg.from === 'loom' ? { ...msg, role: 'orchestrator', model: activeModels!.orchestrator } : msg,
          )
        : base.chat,
      failed,
      live: !!key || !!online,
      ...(activeModels ? { models: activeModels } : {}),
      ...(implManager ? { implementations: implManager.list() } : {}),
    };
  }

  const server = createServer(async (req, res) => {
    const host = '127.0.0.1:' + req.socket.localPort;
    const send = (code: number, data: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== 'http://' + host))
      return send(403, {});
    try {
      if (req.method === 'GET') {
        if (req.url === '/client.js') {
          res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
          res.end(readFileSync(new URL('./workspace-client.js', import.meta.url)));
          return;
        }
        for (const [url, [file, mime]] of assets) {
          if (req.url === url) {
            const content = readFileSync(new URL('../packages/tapestry-web/src/' + file, import.meta.url));
            res.writeHead(200, { 'Content-Type': mime + '; charset=utf-8' });
            res.end(content);
            return;
          }
        }
        if (req.url === '/decisions.json' || req.url === '/decisions.jsonl') {
          const ledger = port.decisions();
          const lines = req.url === '/decisions.jsonl';
          let body: string;
          try {
            body = lines ? weftLines(ledger) : JSON.stringify(ledger);
          } catch {
            return send(500, {});
          }
          res.writeHead(200, {
            'Content-Type': lines ? 'application/x-ndjson' : 'application/json',
            'Content-Disposition': 'attachment; filename="decisions.' + (lines ? 'jsonl' : 'json') + '"',
          });
          res.end(body);
          return;
        }
        const report = /^\/reports\/([1-9]\d*)$/.exec(req.url ?? '');
        if (report) {
          const card = port
            .read()
            .cards.find((c) => c.id === Number(report[1]) && ['saved', 'archived'].includes(c.status));
          if (!card) return send(404, {});
          res.setHeader('Content-Disposition', 'attachment; filename="report-' + card.id + '.json"');
          return send(200, {
            report: card.id,
            source: card.source,
            evidence: card.evidence,
            history: card.history,
            ...(card.branches.length > 1
              ? { branches: card.branches.map(({ source, evidence }) => ({ source, evidence })) }
              : {}),
          });
        }
        if (req.url === '/state') return send(200, buildStatePayload());
      }
      if (req.url !== '/outbox' || req.method !== 'POST') return send(404, {});
      if (failed) return send(503, {});
      if (req.headers['content-type'] !== 'application/json') return send(415, {});
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 16384) return send(413, {});
        chunks.push(chunk);
      }
      const command = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      if (implManager && command && typeof command === 'object') {
        if (command.kind === 'cancel_impl' && typeof command.id === 'number') {
          const result = await implManager.cancel(command.id);
          return send(result.accepted ? 202 : 409, result);
        }
        if (command.kind === 'dismiss_impl' && typeof command.id === 'number') {
          const accepted = await implManager.dismiss(command.id);
          return send(accepted ? 202 : 409, { accepted, reason: accepted ? undefined : 'Not found' });
        }
        if (command.kind === 'steer_impl' && typeof command.id === 'number' && typeof command.message === 'string') {
          const key = typeof command.key === 'string' ? command.key : undefined;
          const result = await implManager.steer(command.id, command.message, key);
          return send(result.accepted ? 202 : 409, result);
        }
        if (
          command.kind === 'answer_impl' &&
          typeof command.id === 'number' &&
          typeof command.requestId === 'string' &&
          command.answers &&
          typeof command.answers === 'object' &&
          !Array.isArray(command.answers)
        ) {
          const result = await implManager.answerQuestion(
            command.id,
            command.requestId,
            command.answers as Record<string, unknown>,
          );
          return send(result.accepted ? 202 : 409, result);
        }
        if (command.kind === 'reconcile_impl' && typeof command.id === 'number') {
          const result = await implManager.reconcile(command.id);
          return send(result.accepted ? 202 : 409, result);
        }
      }
      const receipt = port.write(command as Parameters<typeof port.write>[0]);
      send(receipt.accepted ? 202 : 409, receipt);
      wake();
    } catch (error) {
      if (
        error instanceof SyntaxError ||
        (error instanceof Error && ['Invalid command', 'Conflicting idempotency key'].includes(error.message))
      )
        return send(400, {});
      failed = true;
      send(500, {});
    }
  });
  server.on('close', () => {
    implManager?.close();
    loom.close();
  });
  server.on('listening', () => {
    implManager?.recover();
    wake();
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const live = process.argv.includes('--live');
  const subqKey = live ? process.env['SUBQ_API_KEY'] : undefined;
  const metaKey = live ? process.env['META_API_KEY'] : undefined;
  const savantModel = process.env['WEAVE_SAVANT_MODEL'] || SUBQ_ORCHESTRATOR_MODEL;
  const cfModel = process.env['WEAVE_CF_MODEL']?.trim() || undefined;
  const useSnapFastDecision = process.env['WEAVE_USE_SNAP'] === '1';
  const actionModel = process.env['WEAVE_ACTION_MODEL'] || DEFAULT_META_ACTION_MODEL;
  if (live && !subqKey) throw new Error('Set SUBQ_API_KEY to enable live requests');
  mkdirSync('.local', { recursive: true, mode: 0o700 });
  const maxCalls = live
    ? process.env['WEAVE_MAX_CALLS'] !== undefined
      ? liveCallLimit(process.env['WEAVE_MAX_CALLS'])
      : 128
    : undefined;
  const onlineConfig: OnlineWorkspaceConfig | undefined =
    live && subqKey && metaKey
      ? {
          subqApiKey: subqKey,
          metaApiKey: metaKey,
          savantModel,
          ...(cfModel ? { cfModel } : {}),
          ...(useSnapFastDecision ? { useSnapFastDecision: true } : {}),
          actionModel,
        }
      : undefined;
  const server = serve(
    live ? '.local/live.sqlite' : '.local/inspection.sqlite',
    onlineConfig ? undefined : subqKey,
    maxCalls,
    onlineConfig,
  );
  server.listen(5187, '127.0.0.1', () => {
    if (onlineConfig) {
      console.log(
        cfModel || useSnapFastDecision
          ? `Weave · online (chat=${cfModel ?? savantModel}, fast=${useSnapFastDecision ? 'subq-snap-1.3' : savantModel}, orch=${savantModel}, action=${actionModel}) · http://127.0.0.1:5187`
          : `Weave · online (unified=${savantModel}, action=${actionModel}) · http://127.0.0.1:5187`,
      );
    } else {
      console.log('Weave · ' + (live ? 'SubQ' : 'offline') + ' · http://127.0.0.1:5187');
    }
  });
}
