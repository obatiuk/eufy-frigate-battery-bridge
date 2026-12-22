# Upgrade Guide Entry Template

Use this template when adding a breaking, deprecating, or action-required entry to
[`docs/upgrading.md`](../../../../docs/upgrading.md).

## Steps

1. Pick the next sequential `UG-NN` ID (matching `AT-NN`, `IT-NN`, `RT-NN`, and `PT-NN`).
2. Add the entry to [`docs/upgrading.md`](../../../../docs/upgrading.md) using the block below.
3. Add one matching row to the `## Index` table in `docs/upgrading.md`.
4. Link the entry anchor directly from the release bullet in [`CHANGELOG.md`](../../../../CHANGELOG.md).
5. Omit any `Commit` row while unreleased; add it only after the release tag exists if needed.
6. Run `make format-docs` and `make docs-check`.

## Template

```markdown
## `UG-NN`: <Short Imperative Title>

> [!IMPORTANT]
> **Scope - <backend/feature scope>:** One sentence stating who must read this and who can skip it.

| Field            | Value                                                                      |
| :--------------- | :------------------------------------------------------------------------- |
| **ID**           | `UG-NN`                                                                    |
| **From -> To**   | `vX.Y.Z` -> `vA.B.C`                                                       |
| **Date**         | `YYYY-MM-DD`                                                               |
| **Severity**     | Breaking - action required / Breaking - API / UI only / Deprecation / Info |
| **Scope**        | `<adapter, backend, env vars, API, UI, or storage scope>`                  |
| **Affected**     | `<config.yaml keys, env vars, endpoints, files, or themes>`                |
| **Applies if**   | `<exact condition under which a user is affected>`                         |
| **Not affected** | `<setups/adapters/modes that need no changes>`                             |
| **Rollback**     | `<safe / revert X first / incompatible storage change>`                    |
| **Related**      | `<AT-NN, RT-NN, docs/*.md, optional PR/issue>`                             |

### Why

<1-3 sentences explaining the rationale.>

### Impact

<Exact runtime behavior if the user upgrades without making changes.>

### Action Required

- <Concrete imperative steps.>

### Before / After

<Minimal copy-pasteable snippet with Zero-PII placeholders.>

### Verification

- <Exact log line, endpoint response, or test action proving the upgrade succeeded.>
```
