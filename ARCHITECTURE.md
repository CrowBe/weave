# Architecture

This document defines the high-level architecture derived from [VISION.md](./VISION.md), using the terms in [GLOSSARY.md](./GLOSSARY.md). It establishes component boundaries, control-plane invariants, state and race guarantees, and vertical delivery slices.

## 1. Architectural thesis

Concurrent delegation over one continuous conversation creates two core engineering problems:

1. **Responsiveness without split-brain:** keeping conversation instant and routing parallel while a high-context supervisor coordinates complex work—without two components racing to mutate control state.
2. **Concurrency without stale corruption:** letting independent objectives and branches execute in parallel while ensuring mid-flight user corrections, cancellations, and UI actions safely invalidate stale work and never trigger obsolete effects.

The architecture solves both with a **single-writer deterministic Runtime Committer** paired with a **2-tier generative core**—a **Central High-Context Control Plane (unified Orchestrator)** handling conversation, single-call routing + grounded read-inference Q&A, planning, and supervision over one shared radix-tree prefix cache, and **dedicated bounded Action threads** behind a capability host port—plus **thin, optional specialist accelerators** (decision, extraction, embedding, UCE, and tabular models) attached at narrow seams only when justified by Gauge evidence.

## 2. Control-plane topology

```
  Tapestry (Chat + Attention Deck + Modality Adapters)
        │  disclosed read projection        ▲
        ▼  idempotent revisioned Outbox     │  Inbox wakeups / cards
┌─────────────────────────────────────────────────────────────────────┐
│                     Loom (Reference Runtime)                        │
│                                                                     │
│  ┌───────────────────────────────────────────────────────────────┐  │
│  │        Deterministic Runtime Committer (Single Writer)        │  │
│  │  • Durable log, Outbox, Inbox, immutable Packets & lineage    │  │
│  │  • Instant deterministic fast-paths (stop, cancel, status, UI)│  │
│  │  • Unclassified-input fence cursor (`classified_through_seq`) │  │
│  │  • Watermarks, branch/control revs, atomic commit & pre-gates │  │
│  │  • Policy / grants / budgets, baseline attention policy       │  │
│  │  • Typed responsibility engine & uncertain-effect tracking    │  │
│  └───────────────▲───────────────────────▲───────────────────────┘  │
│                  │ typed proposals       │ optional thin signals    │
│  ┌───────────────┴─────────────────┐  ┌──┴───────────────────────┐  │
│  │ Central High-Context            │  │ Thin Specialist          │  │
│  │ Control Plane (Unified)         │  │ Accelerators (Optional)  │  │
│  │ (full workspace read, shared    │  │ • decision guard/triage  │  │
│  │  prefix cache, scoped commits)  │  │ • slot/evidence extract  │  │
│  │ • conversation + single-call    │  │ • embedding retrieval    │  │
│  │   route & read-inference Q&A    │  │ • UCE topic-focus/tags   │  │
│  │ • plan, steer, replan, verify   │  │ • tabular effort/tier    │  │
│  │ • rebind misclassifications     │  │   & attention policy     │  │
│  │ • manage Inbox meaning          │  │ (all Gauge-justified)    │  │
│  └─────────────────────────────────┘  └──────────────────────────┘  │
│                                                                     │
│  ┌─────────────────────────────┐  ┌──────────────────────────────┐  │
│  │ Context System              │  │ Action Threads (Dedicated)   │  │
│  │ • read-only ref resolution  │  │ • fast execution models /    │  │
│  │ • shared cache & packing    │  │   crystallized capabilities  │  │
│  │ • untrusted-content tagging │  │ • bounded grants & pre-gates │  │
│  └──────────────┬──────────────┘  │ • no direct user delivery    │  │
│                 │                 └──────────────┬───────────────┘  │
└─────────────────┼────────────────────────────────┼──────────────────┘
                  │ read-only port                 │ capability host port
                  ▼                                ▼
                  Fabric (AgentSOP contracts + host)
```

### Component responsibilities

| Component                                   | Owns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Must not own                                                                                                         |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| **Runtime Committer**                       | Durable log, Outbox, Inbox delivery state, immutable `Packet` records and lineage, deterministic fast-paths (`stop`, `cancel #N`, `status`, revisioned card actions), `classified_through_seq` fence cursor, per-objective `input_watermark` and branch/control revisions, atomic commit validation, pre-effect gates, uncertain-effect tracking, grants/policy/budgets, deterministic baseline attention policy, typed responsibility derivation                                                                    | Model calls, semantic planning, or subjective wording                                                                |
| **Central High-Context Control Plane**      | Full cross-objective read visibility over a single radix-tree prefix-cached workspace projection (`workspace_checkpoint` + append-only `objective_delta`). Combines responsive conversation, single-call routing (`0/1/N` objectives, `redirect`, `read_inference`, `clarify`) with inline grounded read-inference answers, planning, steering, redirecting, context enrichment requests, misbinding correction, partial-result synthesis, objective-satisfaction judgment, and Inbox meaning & explicit corrections | Bypassing the Committer, mutating grants/policy, blocking unrelated objectives, or executing heavy coding edit loops |
| **Thin Specialist Accelerators (Optional)** | Non-integral, swappable helpers behind narrow Gateway/Context/guard ports: **decision models** (sub-second mid-flight interrupt/contradiction guards, wake triage, or opt-in fast routing), **extraction models** (typed slot/span/evidence normalization), **embedding models** (semantic context retrieval/packing), **UCE** (`topic-focus` drift and offline clustering), and **tabular models** (auditable effort/tier/attention prediction trained on Decision Ledger + Gauge holdout splits)                   | Mandatory control-plane ownership, state mutation, plan ownership, or bypassing Committer race/authority invariants  |
| **Context System**                          | Read-only user-space reference resolution (memory, files, repositories, messages, prior artifacts) over permitted stores and read-only Fabric capabilities; provenance, freshness, relevance, shared read cache, progressive enrichment; tagging and isolating untrusted content                                                                                                                                                                                                                                     | Mutating external state, granting authority, or treating untrusted retrieved content as instructions                 |
| **Action Threads**                          | Executing bounded assignments (reads, code edits, checks, tool loops) on dedicated fast execution models or crystallized capabilities within explicit grants, permissions, budgets, and stopping conditions; bounded read-only discovery within grant; returning structured results, evidence, observations, limitations, and blockers                                                                                                                                                                               | Direct user delivery, self-broadening scope, bypassing pre-effect gates, or bypassing supervision                    |
| **Inbox & Attention Policy**                | Runtime-owned delivery state, reply IDs, objective/revision links, urgency, supersession, withdrawal, explicit correction tracking, and deterministic baseline attention rules (delivery timing vs. visual prominence) executed by the Committer                                                                                                                                                                                                                                                                     | Granting authority on dismiss/defer or bypassing revision checks                                                     |

## 3. Single-writer commits, concurrency, and race closure

Every durable state mutation flows through the **Runtime Committer** as a typed transition checked atomically against expected watermarks and scoped revisions:

```
commit(
  expectedWatermarks: ObjectiveWatermark[],
  expectedRevs: ScopedRev[],          // objective control_rev and/or branch_rev
  transition: TypedTransition
) → Committed | StaleConflict(currentState)
```

### Separating watermarks from branch revisions

To prevent parallel branches inside one objective from livelocking the Central Orchestrator:

- **`input_watermark` (per objective, strict):** Advances whenever a committed user message or UI action binds (or re-binds) to the objective. Final Inbox publication and irreversible effects **always** require `assessed_watermark == current_input_watermark`.
- **`control_rev` (per objective) and `branch_rev` (per branch):** Track structural/plan/authority changes separately from branch-local progress. Non-conflicting sibling updates (such as Branch B appending Action evidence or Context results) advance `branch_rev(B)` without invalidating an in-flight Orchestrator transition scoped to Branch A or an unrelated control decision—unless the transition explicitly depends on Branch B's state or is a final objective publication.

### How the pipeline closes races

1. **Durable Outbox capture:** Every committed user message or UI action (approve, deny, choose, cancel, redirect, edit objective association) is recorded once logically with a monotonic sequence number `seq`, an idempotency key, and ordering links before Interaction acknowledges receipt.
2. **Ordered unclassified-input fence with bounded degradation:** The Committer tracks pending unclassified Outbox messages via a cursor (`classified_through_seq`, plus per-message pending set). While any Outbox message `seq > classified_through_seq` remains unclassified, final publications and irreversible effects on potentially affected objectives wait—and classifying a later message (`seq=11`) never lifts the fence while an earlier message (`seq=10`) is still unclassified. Unrelated conversation and in-flight read-only work continue uninterrupted. If classification times out or fails, the Committer applies bounded retries (escalating from an optional `fast_decision` tier to the Orchestrator when split) and—if still unresolved—fails closed on irreversible effects while surfacing the stall visibly rather than deadlocking silently.
3. **Single-call unified routing, fast watermark advancement, and revisable bindings:** In the default 2-tier unified path, the Central Control Plane classifies a message (`0/1/N` objectives, `redirect`, `read_inference`, `clarify`) and, for read-only questions, supplies a grounded inline answer in the same prefix-cached call. When an optional `fast_decision` guard/router is enabled, it submits the same typed binding proposals. Either way, the Committer atomically records an immutable binding fact, advances `input_watermark` on _only_ the affected objectives, mints a provisional Objective immediately for new work, and advances `classified_through_seq` once contiguous earlier messages are classified. Bindings are append-only and revisable via the Committer (by Orchestrator correction or User edit); re-binding advances the newly-affected objective's `input_watermark` and triggers withdrawal or explicit correction of any stale output.
4. **Immutable dispatch packets:** When Loom interprets user input into work or dispatches an assignment/decision, the Committer records an immutable **Packet** capturing source Outbox message spans, interpreted request, assumptions, uncertainties, selected context references, target objective(s), authority, and provisional completion criteria. Corrections and enrichments append new Packets linked by lineage rather than mutating prior ones.
5. **Staleness-checked read-inference & fallback:** When unified routing produces an inline `read_inference` answer, the Committer accepts it at bind time only if every objective in the query's scope is settled and still matches its exact `rev` and `watermark` from when the call was issued. If anything mutated mid-flight (or when split two-hop routing is used), Loom enqueues a dedicated tight read-inference call on the Orchestrator after affected objectives settle and publishes the grounded answer through the watermark-gated Inbox.
6. **Pre-effect revalidation & uncertain-effect durability:** Before executing any consequential or irreversible Fabric capability, the Committer atomically verifies `assessed_watermark == current_input_watermark`, matching control/branch revision, active grant, and absence of cancellation. For multi-step Action threads, either (a) multi-step grants are restricted to read/reversible operations and irreversible effects are emitted back to Loom as single gated transitions, or (b) every consequential Fabric invocation must clear a Committer pre-effect gate right before execution. Every external effect carries a deterministic idempotency key and transitions through an explicit durable lifecycle:
   `planned → authorized → dispatched → completed | failed | cancelled_before_effect | uncertain_effect`.
   On crash or mid-flight abort after dispatch, effects enter `uncertain_effect` for explicit settlement reconciliation rather than silent retry.
7. **Withdrawal & explicit correction:** Queued stale Inbox items are withdrawn before delivery. If a material claim was already delivered before a superseding input or re-binding arrived, the Orchestrator emits an explicit correction linked to the superseded delivery.
8. **Deterministic fast-path UI actions:** Explicit, revision-tagged UI actions (e.g., clicking _Cancel_ or _Approve_ on a card at `rev=5`) are validated and committed directly by the Runtime Committer against current revision and permissions; stale taps are rejected safely with fresh state, and multi-device duplicates deduplicate by idempotency key.

## 4. Typed responsibility model

After every relevant event, the Runtime Committer deterministically derives the set of active **next moves** per objective from typed facts. Each next move records: `branch`, `responsible_party`, `reason`, `blocker`, `wake_condition`, `last_progress`, and `next_review`.

| Responsible party | Meaning                                                                                   |
| ----------------- | ----------------------------------------------------------------------------------------- |
| `runtime`         | Apply a known deterministic transition or bounded retry                                   |
| `context`         | Retrieve or refresh missing evidence                                                      |
| `action`          | Execute an in-flight bounded assignment                                                   |
| `orchestrator`    | Resolve conflicting evidence, replan, synthesize, verify, or answer read inference        |
| `user`            | Supply an indispensable decision or explicit permission                                   |
| `external`        | Wait for a named external event or settlement reconciliation with a defined recovery path |
| `nobody`          | Terminal or explicitly paused (`completed`, `cancelled`, `suspended`)                     |

Invariants:

- Multiple branches on one objective may have different concurrent owners; a blocked branch never freezes its siblings.
- A fresh user reply invalidates stale waiting states and recomputes ownership before waking any actor.
- Missing wakeups, circular dependencies, stalled fences, and repeated non-progressing retries are detected deterministically and escalated to the Orchestrator without spamming the user.
- Needing a `user` decision is a responsibility fact; _whether and how to interrupt_ is a separate deterministic attention decision.

## 5. Attention policy

The Inbox separates **delivery timing** (immediate interrupt, next conversational turn, task end, deck-only) from **visual prominence** across five levels:

| Level       | Default behavior                                                  |
| ----------- | ----------------------------------------------------------------- |
| `silent`    | Record for inspection and lineage only                            |
| `ambient`   | Update a quiet status indicator or association                    |
| `surface`   | Place prominently in the Attention Deck without interrupting chat |
| `converse`  | Raise at a natural conversational opening                         |
| `interrupt` | Request immediate user attention                                  |

The **Runtime Committer** enforces **three deterministic baseline rules** from typed facts (irreversibility, hard blocker, Fast Decision's topic-focus signal, user interruption mode, and prior-prompt dedupe state) rather than an opaque heuristic soup:

1. **Irreversibility & hard blockage:** Irreversible effects requiring authority or consequential failures always surface clearly; silent relaxation of permissions or evidence standards is forbidden.
2. **Active conversational focus:** Immediately after a request, clarify consequential ambiguity cheaply while the topic is warm; after topic shift or elapsed time, spend bounded computation on retrieval/verification first and batch residual questions.
3. **User interruption mode & budget:** Respect explicit user interruption preferences and avoid repeated prompts for the same unresolved state.

Additional attention tuning must earn its place through measured evaluation against an immediate-clarification baseline.

## 6. Tapestry and the runtime binding

Tapestry is a thin presentation layer over shared Loom state, connected through a narrow binding with two explicit ports:

- **Disclosed Read Port:** Provides chronological conversation, active objectives, typed next-moves/responsibility, Attention Deck cards, artifacts, and plain-language dispatch Packet provenance (never raw internal runtime handles or host locators).
- **Idempotent Outbox Write Port:** Submits user messages, objective association edits, card replies, approvals/denials, cancellations, and automatic-choice reversals with expected revisions through the exact same durable Outbox as chat.

UX priorities:

- **Chronological chat** stays primary; editable objective associations appear quietly as classification finishes without breaking scroll position.
- **Attention Deck** groups current decisions, ready results, consequential failures, and inspectable automatic choices into stable, revisioned cards (`seen` ≠ `answered`; `defer`/`dismiss` never grants authority).
- **Conversational correction first:** Users steer naturally in chat. Cards offer crisp, high-leverage actions (Approve/Deny, Pick A/B, Cancel, Undo/Redirect automatic choice). Full dispatch Packets, consumed message spans, and evidence remain inspectable as a read-only trust drill-down rather than a mandatory form editor.
- **Modality adapters at the edge:** Streaming voice, multi-device notification/speech reconciliation, and sandboxed interactive HTML artifacts plug into the same Outbox/Inbox contracts without leaking modality complexity into Loom's durability core.

## 7. Package boundaries and subsystem reuse

Keep package ownership and repository hygiene strict and enforced by static checks (import direction, no ambient clock, no ambient entropy, no ambient env, no swallowed failures, no code comments, root docs only, and contract alignment):

### Preserved foundation packages

- **`packages/agentsop` & `packages/agentfabric` (Fabric):** Capability contract layer and enforcing capability host, decoupled from Loom and Gateway. Loom reaches Fabric only through the capability host port; Fabric never imports Loom. Future Action-layer crystallization lives here behind the capability boundary.
- **`packages/weft` & `packages/gauge`:** Fail-closed trace capture (`weft.record@1`), decision-ledger export (decision-time inputs strictly separated from later corrections/outcomes, redacted and local by default), and empirical evaluation with recomputed verdicts.
- **`packages/auth-chatgpt`:** Standalone local credential management utility for provider adapters.

### Core runtime and presentation packages (vertical slices)

- **`packages/gateway`:** Replaceable, provider-independent inference gateway serving the named inference roles (`orchestrator`, `action`, plus optional `interaction` and `fast_decision` splits) with deterministic routing, shared prefix-cache hints, strict structured choice / choice+answer schemas, budgets, and privacy filters.
- **`packages/loom` (Loom):** Single-writer Runtime Committer, Outbox/Inbox, immutable Packets, responsibility engine, baseline attention policy, unified Control Plane / Action / Context coordination (with optional split `fast_decision` mode), and replayable decision ledger.
- **`packages/loom-binding`:** Disclosed read projections (chat, objectives, responsibility, deck, provenance) and the idempotent revisioned Outbox write port.
- **`packages/tapestry` & `packages/tapestry-web`:** Presentation model and web UI (chronological chat, mobile/desktop Attention Deck, objective detail, provenance drill-down, accessibility).

## 8. Vertical delivery slices

Build and prove the architecture in tested vertical slices using deterministic fixtures and a controllable clock:

1. **Slice 1 — Core durable pipeline, gateway & responsibility:** Fresh inference gateway (`interaction`, `fast_decision`, `orchestrator`, `action`), Outbox, Interaction (ack + direct read-only Q&A), Fast Decision binding + ordered fence + watermark advancement, immutable Packets, Central Orchestrator (tight read-inference loop + scoped commits), bounded parallel Action execution over at least one real Fabric capability, typed responsibility tracking, and Inbox delivery.
2. **Slice 2 — Race closure, Attention Deck & recovery:** Mid-flight correction races (delayed classification, pipelined messages, fence timeout degradation, re-binding, publication-time and pre-effect invalidation, explicit correction of delivered claims), Tapestry + `loom-binding` Attention Deck cards with atomic revision checks and multi-device deduplication, automatic-choice inspection/reversal, crash recovery with `uncertain_effect` reconciliation, and lost-wake/cycle escalation.
3. **Slice 3 — Adaptive context, escalation, attention policy & evals:** Progressive Context enrichment with untrusted-content isolation, model escalation, ongoing verification, deterministic attention-policy timing windows, replayable decision-ledger export into Weft/Gauge, and comparison against an immediate-clarification baseline.
4. **Slice 4 — Outer modalities, polish & cutover:** Streaming voice adapter, multi-device speech/notification reconciliation, sandboxed interactive artifacts, full accessibility, migration/rollback path, and cutover.
