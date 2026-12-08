---
name: verify-weave-index
description: >-
  Before verifying a weave change or approving its PR, to choose which
  verify-<pkg> skills to run from the files the change touches. Use after
  running `git diff --name-only origin/main...HEAD`, or when you are unsure
  whether to run verify-weft or verify-gauge.
---

# Choose weave verification skills by touched packages

Agents pick package skills from the change's paths. This index only selects skills. It does not replace them.

## Always first

Run **`npm run verify` from the repo root first**, and record the result per package. Do this before any package-specific skill, including when the path set is empty or unmatched. Then follow the Monorepo baseline in the selected skills (clean SHA, Node 26, `npm ci`, every `checks/` script, CI green on the same SHA).

## Select skills

From the repo root:

```bash
git diff --name-only origin/main...HEAD
```

Use the merge-base form (`...`), not a two-dot range. If you are not on a branch with `origin/main` as upstream, replace `origin/main` with the PR base. Working-tree edits not yet committed are added with `git diff --name-only` and `git ls-files --others --exclude-standard`.

Then:

1. If any path matches a **shared / root** glob below, select **all** package skills: `verify-weft`, `verify-gauge`.
2. Otherwise, select **every** package skill whose globs match at least one path (the union; never just the first hit).
3. If nothing matches, still keep the monorepo verify result, and report that no package skill applied. Do not invent a surface.

Run each selected skill's Launch / Doctor / Drive / Evidence / Cleanup for the features the change can affect. A gap in any selected skill is a failure.

## Shared / root — triggers all

These paths are repo-wide or are libraries several packages depend on and that have no `verify-*` skill of their own:

| Glob                                                            | Why                                 |
| --------------------------------------------------------------- | ----------------------------------- |
| `package.json`, `package-lock.json`                             | Root manifests and lockfile         |
| `tsconfig.json`, `tsconfig.base.json`, `tsconfig.examples.json` | Shared TypeScript config            |
| `checks/**`                                                     | Monorepo static checks              |
| `scripts/**`                                                    | Shared verify and cache scripts     |
| `.github/**`                                                    | CI that gates the same SHA          |
| `packages/agentsop/**`                                          | Shared capability contract layer    |
| `packages/agentfabric/**`                                       | Shared capability host              |
| `packages/auth-chatgpt/**`                                      | Shared auth helper used by examples |

## Package skills

| Skill                                    | Path globs          | Helper                                             | What it proves                                                           |
| ---------------------------------------- | ------------------- | -------------------------------------------------- | ------------------------------------------------------------------------ |
| [verify-weft](../verify-weft/SKILL.md)   | `packages/weft/**`  | `.claude/skills/verify-weft/bin/weft-verify.mjs`   | Trace contract, sink, weave.trace@1 import, OTel round-trip, OTLP intake |
| [verify-gauge](../verify-gauge/SKILL.md) | `packages/gauge/**` | `.claude/skills/verify-gauge/bin/gauge-verify.mjs` | Evaluation records, evaluate/compare/track, info-only                    |

Consumer note, not a shared/root trigger: a change to Weft's public contract (`packages/weft/src/WEFT-CONTRACT.md`, `packages/weft/src/types.ts`, `packages/weft/src/index.ts`) should also run `verify-gauge`, because Gauge depends on that contract.

## After selection

Add new `verify-*` entries here as fresh Loom, Gateway, and Tapestry packages land in vertical slices.
