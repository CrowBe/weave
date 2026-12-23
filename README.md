# Weave

**One continuous conversation, many concurrent objectives, minimal human supervision—without obscuring failure.**

Weave is a composable delegation system built around three subsystems:

- **Loom** (`packages/loom`) — the reference runtime. A single-writer deterministic **Runtime Committer** coordinates a unified **Central High-Context Control Plane** (conversation, single-call routing + grounded read-inference, and orchestration over a shared prefix cache), a read-only **Context** system, dedicated bounded **Action** threads, and optional thin specialist accelerators (decision, extraction, embedding, UCE, and tabular models).
- **Tapestry** (`packages/tapestry`, `packages/tapestry-web`, via `packages/loom-binding`) — the reference presentation layer. Combines chronological chat with an **Attention Deck** of revisioned cards for decisions, results, failures, and inspectable automatic choices.
- **Fabric** (`packages/agentfabric`, with `packages/agentsop` contracts) — the bounded capability subsystem. Enforces capability contracts, effects, and grants behind a narrow capability host port; future capability crystallization lives behind this boundary as an Action-layer implementation concern.

Supporting packages:

- **`packages/gateway`** — replaceable, provider-independent inference gateway serving named inference roles (`interaction`, `fast_decision`, `orchestrator`, `action`).
- **`packages/weft`** — fail-closed trace records (`weft.record@1`), redaction, and local SQLite storage.
- **`packages/gauge`** — empirical evaluation records, comparisons, failure attributions, and recomputed verdicts over Weft traces and replayable decision snapshots.
- **`packages/auth-chatgpt`** — standalone local credential management helper for provider adapters.

## Try the local inspection MVP

Use Node 26+ and npm 10+. Run `npm ci` and `npm run workspace`, then open [the local workspace](http://127.0.0.1:5187). By default, inference uses deterministic fixtures. Both modes run Fabric's real `source.inspect` capability over the three project documents and three package manifests. Each assignment takes a fresh snapshot of a registered file. Choose **Recheck source** on a ready card after editing a file; earlier digests remain in source history, and change summaries are computed on delivery.

1. Send “Inspect Vision and Architecture”. Fast Decision binds both reports and runs parallel Fabric reads directly (chat supports up to 4,000 characters, `#N`, `Nth report`, and ordinals `first` through `tenth`).
2. Send “Use Glossary for #2 instead”. Follow **View earlier reply** on the correction in chat to see which result it replaced, and expand source history to inspect provenance and digests.
3. Ask read-only questions (“Which has the most lines?”, “Which packages depend on Weft?”, “What changed in #1?”) to exercise the Orchestrator's tight read-inference loop (with 1-retry on transient failure or changed targets). Send “Status” to check progress.
4. Try **Defer**, **Reopen**, **Recheck source**, or **Undo** / redirect from the Attention Deck.
5. Save or locally archive one report, download it as JSON, and cancel the other. Restart the workspace to check persistence.

Send “Inspect repository” to read the Fabric, Weft, and Gauge package manifests in parallel under one objective. Each branch tracks its own `branch_rev`, line count, digest, and direct dependencies among Fabric, AgentSOP, Weft, and Gauge. Retry re-runs only failed reads.

Send “Cancel #2” to stop a specific active report, or “Stop” / “Don't archive” to revoke pending archive approvals without recalling a dispatched write (questions containing words like “wait” or “stop” route normally). If classification stalls—or a low-confidence fast decision escalates to the Orchestrator—use “Status” to inspect progress, or resolve/withdraw a stalled message from the Attention Deck.

For a separate write through Fabric, choose **Archive JSON locally** on a ready report. One approval creates one JSON file under `.local/inspection.sqlite.reports/` (or `.local/subq.sqlite.reports/` in live mode) via Loom's durable effect lifecycle (`authorized → dispatched → completed | failed | cancelled_before_effect | uncertain_effect`). Chat and model responses cannot grant this permission. If the workspace stops during the write, **Check archive** reconciles against the approved bytes and Fabric stop evidence without overwriting or auto-retrying.

Turn on **Quiet mode** to review inspection results and clarifications in the Attention Deck. Normal mode also keeps routine results in the deck after 30 seconds or a change of subject, and suppresses repeated chat interruptions for identical unresolved read failures.

Open **Decision records** for redacted decision snapshots (compact `asked` SQLite metadata, confidence, and token cache telemetry) and validated Weft JSONL traces (`LoomWeft` also streams live `weft.record@1` events via `WeftPort`). Run `npm run --silent eval:attention` to replay eight local synthetic cases against immediate clarification using Gauge (`info_only`).

### Optional live inference

With `SUBQ_API_KEY` (and optionally `META_API_KEY` for sandboxed implementation Action threads) set in the process environment or `.env.local`, run `npm run workspace -- --live`. By default, online mode runs the **2-tier unified architecture**: [SubQ Savant](https://docs.subq.ai/endpoints/chat-completions-api) (`subq-savant-1.5`) handles conversation, single-call unified routing + grounded read-inference, and planning over a shared radix-tree prefix cache with session affinity (`x-session-id`), adaptive deadlines, and 429 retry backoff, while `muse-ember-1.1` (override via `WEAVE_ACTION_MODEL`) runs dedicated fast Action threads. Optional specialist splits remain opt-in (`WEAVE_USE_SNAP=1` for [SubQ Snap](https://docs.subq.ai/endpoints/decisions-api) `subq-snap-1.3`, or `WEAVE_CF_MODEL` for a separate chat model). Live mode sends chat requests, document names, report states, and disclosed evidence metadata to SubQ; document bodies and host references stay local. Provider usage may incur charges.

Live mode defaults to **32 model calls per database** (configurable via `WEAVE_MAX_CALLS`, `0` disables new inference). The local SQLite files are `.local/inspection.sqlite` and `.local/subq.sqlite`.

Run `npm run test:slice` for the offline end-to-end and race tests, or `npm run test:slice:live` for the opt-in SubQ smoke test. Neither `npm run verify` nor the offline tests require an API key.

## Core ideas

The following sections describe the target system. The local MVP supports the six registered sources and a single approved local archive operation.

1. **Three independent axes:** tune _computational effort_, _user attention_, and _execution autonomy_ separately. Model confidence never extends authority.
2. **Single-writer race safety:** every user message and UI action flows through a durable Outbox; ordered unclassified-input fences, input watermarks, branch-scoped revisions, pre-effect gates, and `uncertain_effect` reconciliation prevent stale completions and obsolete effects.
3. **Unified prefix-cached control plane + dedicated Action threads:** one Central Control Plane handles conversation, single-call routing, and grounded read-inference over a shared radix prefix cache (with staleness fallback on mid-flight mutations), while fast bounded Action threads execute work behind Fabric and thin specialist models remain optional Gauge-justified accelerators.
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
