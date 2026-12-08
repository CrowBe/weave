# Weave

**One continuous conversation, many concurrent objectives, minimal human supervision—without obscuring failure.**

Weave is a composable delegation system built around three subsystems:

- **Loom** (`packages/weave`, starting fresh in Slice 1) — the reference runtime. A single-writer deterministic **Runtime Committer** coordinates a fast **Interaction** stream (plus a tight high-context **read-inference** path), a parallel **Fast High-Context Decision Layer**, a central high-context **Orchestrator** (global read, objective- and branch-scoped optimistic commits), a read-only **Context** system, and bounded **Action** threads.
- **Tapestry** (`packages/tapestry`, `packages/tapestry-web`, via `packages/loom-binding`, starting fresh in Slice 2) — the reference presentation layer. Combines chronological chat with an **Attention Deck** of revisioned cards for decisions, results, failures, and inspectable automatic choices.
- **Fabric** (`packages/agentfabric`, with `packages/agentsop` contracts) — the bounded capability subsystem. Enforces capability contracts, effects, and grants behind a narrow capability host port; future capability crystallization lives behind this boundary as an Action-layer implementation concern.

Supporting packages:

- **`packages/gateway`** (starting fresh in Slice 1) — replaceable, provider-independent inference gateway serving named inference roles (`interaction`, `fast_decision`, `orchestrator`, `action`).
- **`packages/weft`** — fail-closed trace records (`weft.record@1`), redaction, and local SQLite storage.
- **`packages/gauge`** — empirical evaluation records, comparisons, failure attributions, and recomputed verdicts over Weft traces and replayable decision snapshots.
- **`packages/auth-chatgpt`** — standalone local credential management helper for provider adapters.

## Core ideas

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
- [CONTRACT.md](./CONTRACT.md) — index of package-level contracts currently in the repository.

## Development

Requires Node 26+ and npm 10+.

```bash
npm install
npm run verify
```
