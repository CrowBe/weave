# Contract index

Weave's contracts live beside their owning subsystem. The root vision and
architecture documents explain how subsystems compose; they do not authorize
execution or replace deterministic evidence.

Loom (`packages/weave`), Gateway (`packages/gateway`), and Tapestry
(`packages/loom-binding`, `packages/tapestry`, `packages/tapestry-web`) are
starting fresh under [ARCHITECTURE.md](./ARCHITECTURE.md) and will add their
subsystem contracts as vertical slices land.

Preserved foundation contracts:

- [Weft records](packages/weft/src/WEFT-CONTRACT.md): `weft.record@1`
  envelope, kinds, links, evidence and fail-closed validation
  (`@weave/weft`, `validateRecord`); disclosure classes, the scoped inline
  content policy and the redaction boundary (`serializeRecord`); and the
  `weave.trace@1` JSONL tree envelope it still supports: redaction and
  idempotent importer port (`validateTrace`, `serializeTrace`,
  `importTraceLines`); optional Node SQLite storage (`@weave/weft/sqlite`)
  with atomic conflict-rejecting imports, and disclosed local OTLP intake
  (`@weave/weft/intake`) with an explicitly injected loopback listener.
- [Gauge evaluation](packages/gauge/src/GAUGE-CONTRACT.md): criteria sets,
  case sets and their governed revisions, evaluation results, comparisons,
  evaluation costs and failure attributions with recomputed verdicts, plus
  seeded statistics (`@weave/gauge`: `validate`, `evaluate`, `compare`,
  `track`, `costed`).
