# Weave

**One continuous conversation, many concurrent objectives, minimal human supervision—without obscuring failure.**

Weave is a composable delegation system built around three subsystems:

- **Loom** (`packages/weave`) — the reference runtime. A single-writer deterministic **Runtime Committer** coordinates a fast **Interaction** stream (plus a tight high-context **read-inference** path), a parallel **Fast High-Context Decision Layer**, a central high-context **Orchestrator** (global read, objective- and branch-scoped optimistic commits), a read-only **Context** system, and bounded **Action** threads.
- **Tapestry** (`packages/tapestry`, `packages/tapestry-web`, via `packages/loom-binding`) — the reference presentation layer. Combines chronological chat with an **Attention Deck** of revisioned cards for decisions, results, failures, and inspectable automatic choices.
- **Fabric** (`packages/agentfabric`, with `packages/agentsop` contracts) — the bounded capability subsystem. Enforces capability contracts, effects, and grants behind a narrow capability host port; future capability crystallization lives behind this boundary as an Action-layer implementation concern.

Supporting packages:

- **`packages/gateway`** — replaceable, provider-independent inference gateway serving named inference roles (`interaction`, `fast_decision`, `orchestrator`, `action`).
- **`packages/weft`** — fail-closed trace records (`weft.record@1`), redaction, and local SQLite storage.
- **`packages/gauge`** — empirical evaluation records, comparisons, failure attributions, and recomputed verdicts over Weft traces and replayable decision snapshots.
- **`packages/auth-chatgpt`** — standalone local credential management helper for provider adapters.

## Try the local inspection MVP

Use Node 26+ and npm 10+. Run `npm ci` and `npm run workspace`, then open [the local workspace](http://127.0.0.1:5187). By default, inference uses deterministic fixtures. Both modes run Fabric's real `source.inspect` capability over the three project documents and three package manifests. Each assignment takes a fresh snapshot of a registered file. Choose **Recheck source** on a ready card after editing a file. Earlier digests remain in source history. Ask “What changed in #1?” to see line-count changes, edits that kept the same line count, and direct dependencies added or removed since the previous inspection. These answers use delivered evidence without calling a model.

1. Send “Inspect Vision and Architecture”. Two reports can progress independently.
2. Send “Use Glossary for #2 instead”. Follow **View earlier reply** on the correction in chat to see exactly which result it replaced. Expand the source history to see who routed each request, what Loom could read, and the digest of each delivered result.
3. Ask “Which has the most lines?” or “Which has more lines, #1 or #2?” to compare specific reports. Send “Status” to check progress.
4. Try **Defer** and **Reopen**, or restore the previous source under **Source history and redirect**.
5. Save one report locally, download it as JSON and cancel the other. Restart the workspace to check persistence.

Send “Inspect repository” to read the Fabric, Weft and Gauge package manifests in parallel under one objective. Each branch shows its progress, line count, digest and direct dependencies among Fabric, AgentSOP, Weft and Gauge. Try “Which packages depend on Weft?” or “What does Fabric depend on?” once the report is ready. Questions use the most recently delivered Repository evidence, including rechecks. Ask “Which packages depend on Weft in report #2?” to select a specific report. Retry re-runs only failed reads. The repository report totals the line counts and fingerprints the ordered set of results. Saving records a decision in the local SQLite log and enables a download.

To redirect several reports at once, send “Use Repository for #1 and #2 instead”. Name up to four distinct active reports. Loom checks every target before changing any of them. Each report then proceeds independently. Send “Use the previous source for #1” to undo a source change, or “Use the original source for #1” to return to its first assignment. Rechecks of the same source are skipped. Both commands inspect fresh file contents under the existing read policy.

If a correction went to the wrong report, try “Apply message 2 to #1 instead”. Use the message number shown in chat. Loom restores the prior source on the first report and applies the correction to the intended report. Both must be active and the correction must still be the latest single-report assignment.

Send “Cancel #2” to stop a specific active report. Send “Stop” to revoke all pending archive approvals while leaving inspections open. A write that already started cannot be recalled. If classification stalls, “Status” identifies the message blocking delivery and new writes. Try “Use Architecture or Glossary for #1 instead”. Choose a named source on the intended card, or withdraw the message. A stall revokes pending archive approvals.

If planning fails or asks for clarification before any read starts, the card offers **Inspect** with the proposed source name. This runs only the registered reads without another model call. Choose another source in the history or cancel if the proposed source is wrong.

For a separate write through Fabric, choose **Archive JSON locally** on a ready report. One approval creates one JSON file under `.local/inspection.sqlite.reports/` (or `.local/subq.sqlite.reports/` in live mode). The file contains report evidence and branch revisions. Chat and model responses cannot grant this permission. If the workspace stops during the write, **Check archive** compares the existing file with the approved bytes. A missing file stays unconfirmed unless Fabric recorded that execution stopped before the write. In that case, checking the archive returns the report to review and a new copy requires fresh approval. Conflicting files stay unconfirmed. The workspace never overwrites a copy or retries automatically. Nothing is published externally.

Turn on **Quiet mode** to review inspection results and clarifications in the Attention Deck. Direct answers, corrections and explicit command receipts still reach chat. Normal mode also keeps routine results in the deck after 30 seconds or a change of subject. A failed inspection or unresolved write remains visible for review. If the same read fails again, its card shows the count and guidance without another chat interruption. A different failure triggers a fresh warning in normal mode. The setting persists across restarts.

Open **Decision records** for local downloads. The JSON contains redacted decision snapshots, results and corrections in separate lists. The Weft JSONL trace links routes, inference attempts, retries and errors. Both omit chat and document text. They still reveal report sources, timing and usage. Fixture inference costs zero. Unknown hosted costs are omitted.

Run `npm run --silent eval:attention` to replay eight local synthetic cases against immediate clarification. The report includes the case definitions, Weft records, recorded attention decisions and independently validated Gauge results. This is a tuning exercise with an `info_only` verdict. It does not measure user satisfaction or establish a release threshold.

### Optional live inference

With `SUBQ_API_KEY` set in the process environment or `.env.local`, run `npm run workspace -- --live`. [SubQ Snap](https://docs.subq.ai/endpoints/decisions-api) handles fast decisions and [SubQ Savant](https://docs.subq.ai/endpoints/chat-completions-api) handles orchestration and read inference. Live mode sends chat requests, document names, report states and counts to SubQ. Document bodies and host references stay local. Provider usage may incur charges.

Live mode defaults to **32 model calls per database**, including earlier attempts, retries, failures and interrupted requests. The workspace shows how many remain. Set `WEAVE_MAX_CALLS` to an absolute nonnegative total before starting live mode to change the ceiling. Zero disables new inference. A restart preserves the count. This limits calls only. Token charges vary by request. Offline fixtures have no paid traffic or default call limit.

The local SQLite files are `.local/inspection.sqlite` and `.local/subq.sqlite`. Each contains the full chat and decision inputs in plaintext. Use synthetic or non-sensitive inputs. Run one local process per database. This is a single-user loopback demo.

Run `npm run test:slice` for the offline end-to-end and race tests. To run the local MVP walkthrough by itself, use `npm run build && node --test --test-name-pattern='HTTP local MVP' examples/workspace.test.ts`. It opens a temporary loopback workspace, exhausts a six-call fixture budget, corrects a misdirected inspection, rejects a stale approval and verifies that concurrent duplicate approvals create one archive. After restart it checks the chat, decision records and downloaded report against the originals.

The separate `npm run test:slice:live` smoke test uses synthetic messages, an in-memory database and at most eight SubQ requests. Neither `npm run verify` nor the offline tests require a key.

## Core ideas

The following sections describe the target system. The local MVP supports the six registered sources and a single approved local archive operation.

1. **Three independent axes:** tune _computational effort_, _user attention_, and _execution autonomy_ separately. Model confidence never extends authority.
2. **Single-writer race safety:** every user message and UI action flows through a durable Outbox; ordered unclassified-input fences, input watermarks, branch-scoped revisions, pre-effect gates, and `uncertain_effect` reconciliation prevent stale completions and obsolete effects.
3. **Responsive Q&A + deep supervision:** Interaction answers directly from disclosed state; questions requiring deeper reasoning take a tight read-inference loop into the Central Orchestrator without full planning or Action overhead.
4. **Typed responsibility & deterministic attention:** after every event, Loom derives who can advance each branch (`runtime`, `context`, `action`, `orchestrator`, `user`, `external`, `nobody`) and enforces deterministic baseline attention rules in the Runtime Committer.
5. **Conversational-first steering + Attention Deck:** steer naturally in chat, take crisp revision-checked actions on cards, and drill into plain-language Packet provenance when needed.
6. **Real-usage improvement:** replayable decision snapshots (strictly separated from later corrections and outcomes) feed Weft/Gauge evaluations, routing improvements, and future Action-layer crystallization.

## Start here

- [VISION.md](./VISION.md) — product direction, control-plane thesis, and boundaries.
- [ARCHITECTURE.md](./ARCHITECTURE.md) — component topology, single-writer race closure, responsibility model, attention policy, and vertical delivery slices.
- [GLOSSARY.md](./GLOSSARY.md) — ubiquitous language and naming constraints.
- [AGENTS.md](./AGENTS.md) — working rules for coding agents in this repository.
- [CONTRACT.md](./CONTRACT.md) — subsystem contracts for document inspection (Loom/Gateway/Tapestry), Fabric uncertain invocation recovery, Weft records, and Gauge evaluation.

## Development

Requires Node 26+ and npm 10+.

```bash
npm install
npm run verify
```
