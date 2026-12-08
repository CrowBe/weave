# Weave

**One continuous conversation, many concurrent objectives, minimal human supervision—without obscuring failure.**

Weave is a composable delegation system built around three subsystems:

- **Loom** (`packages/weave`) — the reference runtime. A single-writer deterministic **Runtime Committer** coordinates a fast **Interaction** stream, a parallel **Fast High-Context Decision Layer**, a central high-context **Orchestrator** (global read, objective-scoped optimistic commits), a tunable **Context** system, and bounded **Action** threads.
- **Tapestry** (`packages/tapestry`, `packages/tapestry-web`, via `packages/loom-binding`) — the reference presentation layer. Combines chronological chat with an **Attention Deck** of revisioned cards for decisions, results, failures, and inspectable automatic choices.
- **Fabric** (`packages/agentfabric`, with `packages/agentsop` contracts) — the bounded capability subsystem. Enforces capability contracts, effects, and grants behind a narrow capability host port; future capability crystallization lives behind this boundary as an Action-layer implementation concern.

Supporting packages:

- **`packages/gateway`** — replaceable, provider-independent inference gateway serving named inference roles (`interaction`, `fast_decision`, `orchestrator`, `action`).
- **`packages/weft`** — fail-closed trace records (`weft.record@1`), redaction, and local SQLite storage.
- **`packages/gauge`** — empirical evaluation records, comparisons, and recomputed verdicts over Weft traces and replayable decision snapshots.

## Core ideas

1. **Three independent axes:** tune *computational effort*, *user attention*, and *execution autonomy* separately. Model confidence never extends authority.
2. **Single-writer race safety:** every user message and UI action flows through a durable Outbox; watermarks, unclassified-input fences, and atomic revision checks prevent stale completions and obsolete effects.
3. **Typed responsibility:** after every event, Loom derives who can advance each branch (`runtime`, `context`, `action`, `orchestrator`, `user`, `external`, `nobody`) so blocked work never freezes siblings and anomalies surface cleanly.
4. **Conversational-first steering + Attention Deck:** steer naturally in chat, take crisp revision-checked actions on cards, and drill into plain-language provenance when needed.
5. **Real-usage improvement:** replayable decision snapshots (strictly separated from later corrections and outcomes) feed Weft/Gauge evaluations, routing improvements, and future Action-layer crystallization.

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
