# Agent instructions

## Read first

1. Read `VISION.md` before making architectural or product decisions.
2. Read `ARCHITECTURE.md` for component boundaries and race invariants.
3. Read `GLOSSARY.md` and use its terms exactly.
4. Inspect the current code and tests before proposing a change.

## Core architectural rules

- **Single-writer control plane:** All durable state mutations go through Loom's deterministic Runtime Committer with explicit expected watermarks and scoped control/branch revisions. Never introduce dual writers between the unified Control Plane (Orchestrator), optional thin specialist accelerators (decision, extraction, embedding, UCE, tabular models), Action threads, or Tapestry.
- **No model owns the loop:** Keep Weave independent of any model, provider, or tool protocol. Treat model outputs as typed observations or proposals, never as implicit authority.
- **Deterministic policy bounds judgment:** Grants, spending limits, permissions, destructive-effect gates, baseline attention rules, and revision checks stay in deterministic runtime code. Dismissing or deferring a card never grants authority.
- **Close races structurally:** Enforce ordered unclassified-input fences (`classified_through_seq`) with bounded failure degradation, watermark-gated publication, pre-effect revalidation for every consequential effect, explicit `uncertain_effect` settlement reconciliation, withdrawal of queued stale output, and explicit correction of already-delivered stale claims.
- **Global read, scoped commit:** Allow the central Orchestrator full cross-objective read visibility (including the tight read-inference loop for context-aware read-only Q&A) while scoping its commits to declared watermarks and control/branch revisions so unrelated work and sibling branches never livelock.
- **Typed responsibility:** Derive `next moves` and `responsible_party` deterministically from typed facts after every relevant event. A blocked branch must never freeze its siblings.
- **No direct user delivery from Action threads:** Action threads run bounded assignments under explicit grants and return structured evidence to Loom; only the Inbox/Interaction path delivers to the user.
- **Respect package boundaries:** Keep Fabric (`packages/agentfabric`) and AgentSOP (`packages/agentsop`) independent of Loom and Gateway. Tapestry connects only through `packages/loom-binding` (disclosed read port + idempotent revisioned Outbox write port). Keep Weft and Gauge decoupled from runtime internals.
- **Keep crystallization behind the Action boundary:** Treat capability crystallization as an implementation concern in the Action/Fabric layer, fueled by replayable decision snapshots (keeping decision-time facts strictly separate from later corrections and outcomes).
- **Modality-agnostic core:** Keep Outbox, Inbox, revision checks, and card state independent of outer modalities (voice, multi-device push, sandboxed HTML).

## Change discipline

- Make the smallest coherent change that advances the requested outcome; build in tested vertical slices.
- Do not add speculative abstractions, compatibility layers, or unnecessary dependencies.
- **No code comments:** Do not write comments in code files (`//`, `/* ... */`, `<!-- ... -->`), enforced by `checks/no-code-comments.mjs`. Only explicitly allowlisted compiler directives required for negative type tests are permitted.
- **Root docs only:** Keep all repository documentation at the repository root (`README.md`, `VISION.md`, `ARCHITECTURE.md`, `GLOSSARY.md`, `CONTRACT.md`, `AGENTS.md`), enforced by `checks/root-docs-only.mjs`, and keep them mutually consistent.
- Use deterministic fixtures and controllable clocks/IDs in tests (respect all `checks/` invariants: import direction, no ambient clock, no ambient entropy, no ambient env, no swallowed failures, no code comments, root docs only, and the Gauge attribution contract).
- Add or update tests with behavioral changes, covering failure paths, races, permissions, cancellation, and recovery.
- Update `GLOSSARY.md` when introducing or changing a domain term, `CONTRACT.md` when subsystem contracts change, and `VISION.md` only when an acceptance boundary changes.
- Do not weaken permissions, validation, revision checks, or held-out evaluations to make a test pass.

## Benchmark & evaluation evidence

- Record decision inputs, policy versions, routing, timing, cost, evidence, and corrections with redaction and local-by-default retention.
- Keep decision-time facts strictly separate from later corrections and judged outcomes so replay inputs are never contaminated.
- Before sending benchmark-derived text to a hosted model, record provenance and license status, identify the external destination, and sanitize untrusted payloads or obtain explicit authorization.

## Verify

- Run the narrowest relevant checks while iterating, then the full available suite.
- Report what changed, what was verified, and any remaining uncertainty.
