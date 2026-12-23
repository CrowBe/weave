import { weftLines } from './decisions.ts';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Gateway, TranscriptMessage } from '@weave/gateway';
import { liveGateway, workspace, fixture } from './inspection.ts';
import { createOnlineWorkspaceGateway, type OnlineModelMap } from './live-workspace-gateway.ts';
import { DEFAULT_META_ACTION_MODEL, SUBQ_ORCHESTRATOR_MODEL } from './eval/meta-gateway.ts';
import { ImplementationManager, type ImplementationRunView } from './workspace-implement.ts';

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
] as const);

export interface OnlineWorkspaceConfig {
  readonly subqApiKey: string;
  readonly metaApiKey: string;
  readonly savantModel?: string;
  readonly cfModel?: string;
  readonly useSnapFastDecision?: boolean;
  readonly actionModel?: string;
  readonly gateway?: Gateway;
  readonly models?: OnlineModelMap;
  readonly repoRoot?: string;
}

interface ExtraChatMessage {
  readonly id: number;
  readonly from: 'user' | 'loom';
  readonly text: string;
  readonly seq: number;
  readonly reports: number[];
  readonly role?: string;
  readonly model?: string;
  readonly order: number;
}

const workspaceRoutes = {
  chat: 'General conversation, greeting, explanation of Weave or the workspace interface, or open chat',
  inspect:
    'Inspect Vision, Architecture, Glossary, or Repository docs/manifests, redirect report #N, ask Status, or ask read-only questions about finished reports (line counts, dependencies, changes)',
  implement: 'Write, edit, add, fix, refactor, or test code or files in the Weave codebase (implementation work)',
};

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
  const { loom, port } = workspace(path, (question, signal) => activeGateway(question, signal), undefined, {
    traceId,
    ...(maxCalls === undefined ? {} : { maxCalls }),
    ...(online ? { unifiedRouting: true } : {}),
  });
  const sessionId = port.decisions().trace_id ?? traceId;
  if (online) {
    if (online.gateway && online.models) {
      activeGateway = online.gateway;
      activeModels = online.models;
    } else {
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
    }
  } else if (key) {
    activeGateway = liveGateway(key, sessionId);
  }

  let failed = false;
  let onlineOrder = 1;
  let onlineMessageId = 100_000;
  let onlinePending = 0;
  const handledKeys = new Set<string>();
  const extraChat: ExtraChatMessage[] = [];
  const loomMessageOrder = new Map<number, number>();
  const repoRoot = online?.repoRoot ?? fileURLToPath(new URL('../', import.meta.url));
  const implManager = activeModels
    ? new ImplementationManager({
        repoRoot,
        gateway: activeGateway,
        planModel: activeModels.orchestrator,
        actionModel: activeModels.action,
        onComplete(run: ImplementationRunView) {
          const text =
            run.status === 'ready'
              ? `Implementation #${run.id} ready in sandbox (${run.editedFiles.length} file${run.editedFiles.length === 1 ? '' : 's'} edited, ${run.checks.length} check${run.checks.length === 1 ? '' : 's'} run).\n${run.summary ?? ''}`.trim()
              : `Implementation #${run.id} ${run.status}: ${run.error ?? run.summary ?? 'Stopped.'}`;
          extraChat.push({
            id: ++onlineMessageId,
            from: 'loom',
            text,
            seq: 0,
            reports: [],
            role: 'action',
            model: run.actionModel,
            order: ++onlineOrder,
          });
        },
      })
    : undefined;

  function wake() {
    void loom.run().catch(() => {
      failed = true;
      console.error('Workspace processing stopped. Restart to recover.');
    });
  }

  function buildStatePayload() {
    const base = port.read();
    for (const msg of base.chat) {
      if (!loomMessageOrder.has(msg.id)) {
        loomMessageOrder.set(msg.id, ++onlineOrder);
      }
    }
    const mergedChat = [
      ...base.chat.map((msg) => ({
        ...msg,
        ...(activeModels && msg.from === 'loom' ? { role: 'orchestrator', model: activeModels.orchestrator } : {}),
        _order: loomMessageOrder.get(msg.id) ?? 0,
      })),
      ...extraChat.map((msg) => ({
        id: msg.id,
        from: msg.from,
        text: msg.text,
        seq: msg.seq,
        reports: msg.reports,
        ...(msg.role ? { role: msg.role } : {}),
        ...(msg.model ? { model: msg.model } : {}),
        _order: msg.order,
      })),
    ]
      .sort((a, b) => a._order - b._order)
      .map(({ _order: _unused, ...rest }) => rest);

    return {
      ...base,
      chat: mergedChat,
      pending: base.pending + onlinePending,
      failed,
      live: !!key || !!online,
      ...(activeModels ? { models: activeModels } : {}),
      ...(implManager ? { implementations: implManager.list() } : {}),
    };
  }

  async function routeOnlineChat(keyId: string, text: string) {
    onlinePending++;
    try {
      const current = port.read();
      const recentChat = extraChat.slice(-6).map((m) => ({ from: m.from, text: m.text }));
      const summaryState = {
        text,
        existingReports: current.cards.map((c) => ({ id: c.id, source: c.source, status: c.status })),
        activeImplementations: implManager?.list().map((r) => ({ id: r.id, status: r.status, prompt: r.prompt })) ?? [],
        recentChat,
      };
      let lane: 'chat' | 'inspect' | 'implement' = 'chat';
      let routedBy = activeModels?.orchestrator ?? 'orchestrator';
      let directReply: string | undefined;
      let directRole: 'orchestrator' | 'interaction' = 'orchestrator';
      const unifiedControlPlane =
        activeModels !== undefined &&
        activeModels.interaction === activeModels.orchestrator &&
        activeModels.fast_decision === activeModels.orchestrator;
      const routeInstructions = unifiedControlPlane
        ? [
            'Classify this user workspace message into chat, inspect, or implement.',
            'Choose inspect only for Vision/Architecture/Glossary/Repository inspection, #N report redirects, Status, or questions about existing reports.',
            'Choose implement for code writing, editing, fixing, refactoring, or running tests/checks.',
            'Otherwise choose chat and provide a concise, friendly 2-4 sentence reply in answer (never invent completed actions or file edits); for inspect or implement set answer to an empty string.',
            `Active models: Control Plane=${activeModels?.orchestrator}, Action=${activeModels?.action}.`,
            'Workspace layout: Left pane is Conversation; right pane is the Attention Deck showing revisioned Document Inspection cards and sandboxed Implementation cards.',
          ].join(' ')
        : 'Classify this user workspace message into chat, inspect, or implement. Choose inspect only for Vision/Architecture/Glossary/Repository inspection, #N report redirects, Status, or questions about existing reports. Choose implement for code writing, editing, fixing, refactoring, or running tests/checks. Otherwise choose chat.';
      try {
        const decision = await activeGateway({
          role: unifiedControlPlane ? 'orchestrator' : 'fast_decision',
          options: workspaceRoutes,
          ...(unifiedControlPlane ? { includeAnswer: true } : {}),
          instructions: routeInstructions,
          state: summaryState,
        });
        if (decision.choice === 'inspect' || decision.choice === 'implement' || decision.choice === 'chat') {
          lane = decision.choice;
          routedBy = decision.model;
          if (decision.choice === 'chat' && decision.answer?.trim()) {
            directReply = decision.answer.trim();
            directRole = 'orchestrator';
          }
        }
      } catch {
        try {
          const fallback = await activeGateway({
            role: 'orchestrator',
            options: workspaceRoutes,
            ...(unifiedControlPlane ? { includeAnswer: true } : {}),
            instructions: routeInstructions,
            state: summaryState,
          });
          if (fallback.choice === 'inspect' || fallback.choice === 'implement' || fallback.choice === 'chat') {
            lane = fallback.choice;
            routedBy = fallback.model;
            if (fallback.choice === 'chat' && fallback.answer?.trim()) {
              directReply = fallback.answer.trim();
              directRole = 'orchestrator';
            }
          }
        } catch {
          if (/\b(inspect|vision|architecture|glossary|repository|status)\b|#\d+/i.test(text)) lane = 'inspect';
          else if (/\b(implement|code|edit|fix|refactor|create|write|build|helper|function|test)\b/i.test(text))
            lane = 'implement';
          else lane = 'chat';
        }
      }

      if (lane === 'inspect') {
        port.write({ kind: 'chat', key: keyId, text });
        wake();
        return;
      }

      const seq = extraChat.length + 1;
      extraChat.push({
        id: ++onlineMessageId,
        from: 'user',
        text,
        seq,
        reports: [],
        order: ++onlineOrder,
      });

      if (lane === 'implement' && implManager) {
        const run = implManager.start(text);
        extraChat.push({
          id: ++onlineMessageId,
          from: 'loom',
          text: `Started sandbox Implementation #${run.id} (routed by ${routedBy}). Planning with ${run.planModel}, then implementing with ${run.actionModel}. Track live progress and diffs in the Attention Deck.`,
          seq,
          reports: [],
          role: unifiedControlPlane ? 'orchestrator' : 'fast_decision',
          model: routedBy,
          order: ++onlineOrder,
        });
        return;
      }

      if (directReply) {
        extraChat.push({
          id: ++onlineMessageId,
          from: 'loom',
          text: directReply,
          seq,
          reports: [],
          role: directRole,
          model: routedBy,
          order: ++onlineOrder,
        });
        return;
      }

      const recentHistory: TranscriptMessage[] = extraChat
        .slice(-8)
        .map((m) => ({ role: m.from === 'user' ? 'user' : 'assistant', content: m.text }));
      try {
        const reply = await activeGateway({
          role: 'interaction',
          instructions: [
            'You are Weave Interaction, the concise, friendly conversational front-end for the Weave workspace.',
            'Explain clearly and briefly (2-4 sentences). Never invent completed actions or file edits.',
            `Active models: Control Plane=${activeModels?.orchestrator}, Action=${activeModels?.action}.`,
            'Workspace layout: Left pane is Conversation; right pane is the Attention Deck showing revisioned Document Inspection cards (Vision, Architecture, Glossary, Repository) and sandboxed Implementation cards (diffs, checks, cancel).',
            `Current inspection cards: ${current.cards.length}. Current implementation cards: ${implManager?.list().length ?? 0}.`,
          ].join(' '),
          state: summaryState,
          messages: recentHistory,
        });
        extraChat.push({
          id: ++onlineMessageId,
          from: 'loom',
          text: reply.answer?.trim() || 'Ready when you are.',
          seq,
          reports: [],
          role: 'interaction',
          model: reply.model,
          order: ++onlineOrder,
        });
      } catch (error) {
        extraChat.push({
          id: ++onlineMessageId,
          from: 'loom',
          text: `Chat model (${activeModels?.interaction ?? 'interaction'}) unavailable: ${error instanceof Error ? error.message : String(error)}`,
          seq,
          reports: [],
          role: 'interaction',
          model: activeModels?.interaction ?? 'interaction',
          order: ++onlineOrder,
        });
      }
    } finally {
      onlinePending = Math.max(0, onlinePending - 1);
    }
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
          const accepted = implManager.cancel(command.id);
          return send(accepted ? 202 : 409, { accepted, reason: accepted ? undefined : 'Not cancellable' });
        }
        if (command.kind === 'dismiss_impl' && typeof command.id === 'number') {
          const accepted = implManager.dismiss(command.id);
          return send(accepted ? 202 : 409, { accepted, reason: accepted ? undefined : 'Not found' });
        }
      }
      if (
        online &&
        command &&
        typeof command === 'object' &&
        command.kind === 'chat' &&
        typeof command.key === 'string' &&
        typeof command.text === 'string'
      ) {
        const trimmed = command.text.trim();
        if (!command.key.trim() || !trimmed || trimmed.length > 4000) return send(400, {});
        if (handledKeys.has(command.key)) return send(202, { accepted: true, duplicate: true });
        handledKeys.add(command.key);
        send(202, { accepted: true });
        void routeOnlineChat(command.key, trimmed);
        return;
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
  server.on('listening', wake);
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
