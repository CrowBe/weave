import { weftLines } from './decisions.ts';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Gateway } from '@weave/gateway';
import { liveGateway, workspace, fixture } from './inspection.ts';

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
] as const);

export function liveCallLimit(value: string | undefined) {
  if (value === undefined) return 32;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw Error('WEAVE_MAX_CALLS must be a nonnegative integer');
  return Number(value);
}

export function serve(path: string, key?: string, maxCalls = key ? liveCallLimit(undefined) : undefined) {
  if (key !== undefined && !key.trim()) throw new Error('Missing SubQ key');
  const traceId = randomUUID();
  let activeGateway: Gateway = fixture;
  const { loom, port } = workspace(path, (question, signal) => activeGateway(question, signal), undefined, {
    traceId,
    ...(maxCalls === undefined ? {} : { maxCalls }),
  });
  const sessionId = port.decisions().trace_id ?? traceId;
  if (key) activeGateway = liveGateway(key, sessionId);
  let failed = false;
  function wake() {
    void loom.run().catch(() => {
      failed = true;
      console.error('Workspace processing stopped. Restart to recover.');
    });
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
        if (req.url === '/state') return send(200, { ...port.read(), failed, live: !!key });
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
      const receipt = port.write(JSON.parse(Buffer.concat(chunks).toString('utf8')));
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
  server.on('close', () => loom.close());
  server.on('listening', wake);
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const live = process.argv.includes('--live');
  const key = live ? process.env['SUBQ_API_KEY'] : undefined;
  if (live && !key) throw new Error('Set SUBQ_API_KEY to enable live requests');
  mkdirSync('.local', { recursive: true, mode: 0o700 });
  const server = serve(
    live ? '.local/subq.sqlite' : '.local/inspection.sqlite',
    key,
    live ? liveCallLimit(process.env['WEAVE_MAX_CALLS']) : undefined,
  );
  server.listen(5187, '127.0.0.1', () =>
    console.log('Weave · ' + (live ? 'SubQ' : 'offline') + ' · http://127.0.0.1:5187'),
  );
}
