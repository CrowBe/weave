# Architecture

This document defines the high-level architecture derived from [VISION.md](./VISION.md), using the terms in [GLOSSARY.md](./GLOSSARY.md). It establishes component boundaries, control-plane invariants, state and race guarantees, and vertical delivery slices.

## 1. Architectural thesis

Concurrent delegation over one continuous conversation creates two core engineering problems:

1. **Responsiveness without split-brain:** keeping conversation instant and routing parallel while a high-context supervisor coordinates complex work—without two components racing to mutate control state.
2. **Concurrency without stale corruption:** letting independent objectives and branches execute in parallel while ensuring mid-flight user corrections, cancellations, and UI actions safely invalidate stale work and never trigger obsolete effects.

The architecture solves both with a **single-writer deterministic Runtime Committer** flanked by **parallel fast high-context decisioning**, a **central high-context Orchestrator** (global read, objective-scoped optimistic commits), and **bounded Action threads** behind a capability host port.

## 2. Control-plane topology

```
  Tapestry (Chat + Attention Deck + Modality Adapters)
        │  disclosed read projection        ▲
        ▼  idempotent revisioned Outbox     │  Inbox wakeups / cards
┌───────────────────────────────────────────────────────────────────┐
│                    Loom (Reference Runtime)                       │
│                                                                   │
│  ┌─────────────────────────────────────────────────────────────┐  │
│  │        Deterministic Runtime Committer (Single Writer)      │  │
│  │  • Durable log, Outbox, Inbox, Objective revisions & marks  │  │
│  │  • Optimistic concurrency gates: commit(rev, watermark, tx) │  │
│  │  • Policy / grants / budgets & typed responsibility engine  │  │
│  └───────────────▲───────────────────────▲─────────────────────┘  │
│                  │ typed proposals       │ typed proposals        │
│    ┌─────────────┴───────────┐   ┌───────┴───────────────────┐   │
│    │ Fast High-Context       │   │ Central High-Context      │   │
│    │ Decision Layer          │   │ Orchestrator              │   │
│    │ (parallel, structured)  │   │ (deep reasoning, global   │   │
│    │ • route & bind (0/1/N)  │   │  read, scoped commits)    │   │
│    │ • advance watermarks    │   │ • plan, steer, replan     │   │
│    │ • wake/escalation triage│   │ • synthesize & verify     │   │
│    │ • contradiction watch   │   │ • judge objective met     │   │
│    │ • attention gating      │   │ • manage Inbox meaning    │   │
│    └─────────────────────────┘   └───────────────────────────┘   │
│                                                                   │
│  ┌────────────────┐  ┌─────────────────┐  ┌───────────────────┐  │
│  │ Interaction    │  │ Context System  │  │ Action Threads    │  │
│  │ • fast ack     │  │ • user-space    │  │ • bounded grants  │  │
│  │ • render Inbox │  │   ref resolution│  │ • budgets & stops │  │
│  │ • no heavy ops │  │ • shared cache  │  │ • no user delivery│  │
│  └────────────────┘  └─────────────────┘  └─────────┬─────────┘  │
└─────────────────────────────────────────────────────┼─────────────┘
                                                      │ capability host port
                                                      ▼
                                      Fabric (AgentSOP contracts + host)
```

### Component responsibilities

| Component | Owns | Must not own |
|---|---|---|
| **Runtime Committer** | Durable log, Outbox, Inbox delivery state, per-objective revisions & watermarks, atomic commit validation, grants/policy/budgets, typed responsibility derivation | Model calls, semantic planning, or subjective wording |
| **Interaction** | Responsive conversational stream, accurate receipt acknowledgement, rendering supplied Inbox items and questions | Expensive reasoning, retrieval, execution, or claiming success from intent |
| **Fast High-Context Decision Layer** | Parallel structured assessment over active workspace context: message binding (`0/1/N` objectives), immediate watermark advancement, wake/escalation triage, contradiction watch, attention-level classification, narrow disambiguation proposals | Mutating state directly, owning plans, or publishing final objective claims |
| **Central High-Context Orchestrator** | Cross-objective reasoning, planning, steering, redirecting, context enrichment requests, model escalation, combining partial results, judging objective satisfaction vs. assignment completion, Inbox meaning & reconciliation | Bypassing the Committer, mutating grants/policy, or blocking unrelated objectives |
| **Context System** | User-space reference resolution (memory, files, repos, messages, prior artefacts), provenance, freshness, relevance, shared read cache, progressive enrichment | Granting authority or treating untrusted content as instructions |
| **Action Threads** | Executing bounded assignments within explicit capabilities, permissions, budgets, and stopping conditions; bounded read-only discovery within grant; returning structured results, evidence, limitations, and blockers | Direct user delivery, self-broadening scope, or bypassing supervision |
| **Inbox & Attention Policy** | Runtime-owned delivery state, reply IDs, objective/revision links, urgency, supersession, withdrawal, explicit correction tracking, and delivery timing vs. visual prominence | Granting authority on dismiss/defer or bypassing revision checks |

## 3. Single-writer commits and race closure

Every state mutation flows through the **Runtime Committer** as a typed transition checked atomically against expected revisions and watermarks:

```
commit(scope: ObjectiveRev[], expectedWatermarks: Watermark[], transition) → Committed | StaleConflict(currentState)
```

### How the pipeline closes races

1. **Durable Outbox capture:** Every committed user message or UI action (approve, cancel, pick option, redirect) is recorded once logically with an idempotency key and ordering link before Interaction acknowledges receipt.
2. **Unclassified-input fence:** While a newly committed message is being classified, the runtime marks an unclassified-input fence. Final publications and irreversible effects on potentially affected objectives wait for relevance to be narrowed; unrelated conversation and in-flight read-only work continue uninterrupted.
3. **Fast watermark advancement:** As soon as the Fast High-Context Decision Layer binds the message to affected objective(s) (or marks it `social_noop` / `new_objective`), the Committer atomically advances `input_watermark` on *only* the affected objectives and clears the fence. Unrelated objectives unblock immediately.
4. **Objective-scoped optimistic commits:** The Central Orchestrator reads the full active workspace globally, but every proposal it submits declares the objective revisions and watermarks it depended on. Unrelated activity elsewhere in the workspace does not cause false conflicts.
5. **Publication & effect revalidation:** Before publishing an Inbox result or executing a consequential effect, the Committer verifies `assessed_watermark == current_input_watermark` and `assessed_rev == current_rev`. On mismatch, publication is rejected atomically and the Orchestrator reconciles against the newer input—preserving unaffected evidence and redirecting only obsolete work.
6. **Withdrawal & explicit correction:** Queued stale Inbox items are withdrawn before delivery. If a material claim was already delivered, the Orchestrator emits an explicit correction linked to the superseded delivery.
7. **Deterministic fast-path actions:** Explicit, revision-tagged UI actions (e.g., clicking *Cancel* or *Approve* on a card at `rev=5`) are validated and committed directly by the Runtime Committer against current revision and permissions, with stale taps rejected safely and multi-device duplicates deduplicated.

## 4. Typed responsibility model

After every relevant event, the Runtime Committer deterministically derives the set of active **next moves** per objective from typed facts. Each next move records: `branch`, `responsible_party`, `reason`, `blocker`, `wake_condition`, `last_progress`, and `next_review`.

| Responsible party | Meaning |
|---|---|
| `runtime` | Apply a known deterministic transition or bounded retry |
| `context` | Retrieve or refresh missing evidence |
| `action` | Execute an in-flight bounded assignment |
| `orchestrator` | Resolve conflicting evidence, replan, synthesize, or verify |
| `user` | Supply an indispensable decision or explicit permission |
| `external` | Wait for a named external event with a defined recovery path |
| `nobody` | Terminal or explicitly paused (`completed`, `cancelled`, `suspended`) |

Invariants:
- Multiple branches on one objective may have different concurrent owners; a blocked branch never freezes its siblings.
- A fresh user reply invalidates stale waiting states and recomputes ownership before waking any actor.
- Missing wakeups, circular dependencies, and repeated non-progressing retries are detected deterministically and escalated to the Orchestrator without spamming the user.
- Needing a `user` decision is a responsibility fact; *whether and how to interrupt* is a separate attention decision.

## 5. Attention policy

The Inbox separates **delivery timing** (immediate interrupt, next conversational turn, task end, deck-only) from **visual prominence** across five levels:

| Level | Default behaviour |
|---|---|
| `silent` | Record for inspection and lineage only |
| `ambient` | Update a quiet status indicator or association |
| `surface` | Place prominently in the Attention Deck without interrupting chat |
| `converse` | Raise at a natural conversational opening |
| `interrupt` | Request immediate user attention |

Start with **three explainable baseline rules** rather than an opaque heuristic soup:
1. **Irreversibility & hard blockage:** Irreversible effects requiring authority or consequential failures always surface clearly; silent relaxation of permissions or evidence standards is forbidden.
2. **Active conversational focus:** Immediately after a request, clarify consequential ambiguity cheaply while the topic is warm; after topic shift or elapsed time, spend bounded computation on retrieval/verification first and batch residual questions.
3. **User interruption mode & budget:** Respect explicit user interruption preferences and avoid repeated prompts for the same unresolved state.

Additional attention tuning must earn its place through measured evaluation against an immediate-clarification baseline.

## 6. Tapestry and the runtime binding

Tapestry is a thin presentation layer over shared Loom state, connected through a narrow binding with two explicit ports:
- **Disclosed Read Port:** Provides chronological conversation, active objectives, typed next-moves/responsibility, Attention Deck cards, artefacts, and plain-language dispatch provenance (never raw internal runtime handles or host locators).
- **Idempotent Outbox Write Port:** Submits user messages, card replies, approvals/denials, cancellations, and automatic-choice reversals with expected revisions through the exact same durable Outbox as chat.

UX priorities:
- **Chronological chat** stays primary; objective associations appear quietly as classification finishes without breaking scroll position.
- **Attention Deck** groups current decisions, ready results, consequential failures, and inspectable automatic choices into stable, revisioned cards (`seen` ≠ `answered`; `defer`/`dismiss` never grants authority).
- **Conversational correction first:** Users steer naturally in chat. Cards offer crisp, high-leverage actions (Approve/Deny, Pick A/B, Cancel, Undo/Redirect automatic choice). Full dispatch packets, consumed message spans, and evidence remain inspectable as a read-only trust drill-down rather than a mandatory form editor.
- **Modality adapters at the edge:** Streaming voice, multi-device notification/speech reconciliation, and sandboxed interactive HTML artefacts plug into the same Outbox/Inbox contracts without leaking modality complexity into Loom's durability core.

## 7. Package boundaries and subsystem reuse

Keep package ownership strict and enforced by static checks (no ambient clock, no ambient entropy, no ambient env, strict import direction):

- **`packages/weave` (Loom):** Single-writer Runtime Committer, Outbox/Inbox, responsibility engine, inference role contracts, Orchestrator/Decision/Context/Action coordination, and replayable decision ledger.
- **`packages/loom-binding`:** Disclosed read projections (chat, objectives, responsibility, deck, provenance) and the idempotent revisioned Outbox write port.
- **`packages/tapestry` & `packages/tapestry-web`:** Presentation model and web UI (chronological chat, mobile/desktop Attention Deck, objective detail, provenance drill-down, accessibility).
- **`packages/gateway`:** Replaceable provider-independent inference gateway serving the named inference roles (`interaction`, `fast_decision`, `orchestrator`, `action`).
- **`packages/agentsop` & `packages/agentfabric` (Fabric):** Preserved untouched as the capability contract layer and enforcing capability host. Loom reaches Fabric only through the capability host port; Fabric never imports Loom. Future Action-layer crystallization lives here behind the capability boundary.
- **`packages/weft` & `packages/gauge`:** Preserved untouched for fail-closed trace capture, decision-ledger export (decision-time inputs strictly separated from later corrections/outcomes, redacted and local by default), and empirical evaluation against baselines.

## 8. Vertical delivery slices

Build and prove the architecture in tested vertical slices using deterministic fixtures and a controllable clock:

1. **Slice 1 — Core durable pipeline & responsibility:** Outbox, Interaction, Fast Decision binding + watermark advancement, Central Orchestrator scoped commits, bounded parallel Action execution over at least one real capability, typed responsibility tracking, and Inbox delivery.
2. **Slice 2 — Race closure, Attention Deck & recovery:** Mid-flight correction races (delayed classification, publication-time and post-enqueue invalidation, explicit correction of delivered claims), Attention Deck cards with atomic revision checks and multi-device deduplication, automatic-choice inspection/reversal, crash recovery, and lost-wake/cycle escalation.
3. **Slice 3 — Adaptive context, escalation, attention policy & evals:** Progressive Context enrichment, model escalation, ongoing verification, attention-policy timing windows, replayable decision-ledger export into Weft/Gauge, and comparison against an immediate-clarification baseline.
4. **Slice 4 — Outer modalities, polish & cutover:** Streaming voice adapter, multi-device speech/notification reconciliation, sandboxed interactive artefacts, full accessibility, migration/rollback path, and cutover.
