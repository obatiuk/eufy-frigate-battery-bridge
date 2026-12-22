---
name: bridge-change-workflow
description: >-
  Use before investigating behavior or changing src/, test/, docs/, or CHANGELOG.md in the Eufy Frigate bridge, or when
  writing or updating acceptance criteria and acceptance tests. Gives the step-by-step procedures for a code change, a
  bug fix with a regression entry, an acceptance criterion change, and backlog updates, plus which documents to read for
  which files.
---

# Bridge Change Workflow

Always-on rules and the doc map live in `AGENTS.md`. Cataloged suites use 2-char `*T-NN` IDs (`AT-NN`, `IT-NN`,
`RT-NN`, `PT-NN`), disjoint from 1-char brain/audit/spine IDs (`R-NN`, `F-NN`, `G-N`, `C-N`, `S-NN`).
`test/unit/<rel>.test.js` mirrors `src/<rel>.js` `1:1` with no ID prefix.

## 1. Any code change

1. Read `docs/ACCEPTANCE.md` sections 1 and 3, then the `docs/acceptance/AT-NN.md` files listed for your files and
   concern.
2. Read matching `docs/` files from the doc map (such as `docs/stream-lifecycle.md` for wake or backfill logic).
3. Red (`tdd-workflow`): reproduce in `1:1` `test/unit/<rel>.test.js` (or `test/integration/IT-NN.test.js` paired with
   `docs/INTEGRATION.md` for real subprocess/socket boundaries; line 1 `// Verify: ...` or `// Regression: ...`, from
   the task, never the code) and run `make test` to confirm failure. For `src/media/{decoder,encoder}/*` and
   `src/infra/ffmpeg-args.js`, spawn real `ffmpeg` with bursty Eufy HomeBase 3 P2P video and sparse AAC audio - never
   rely solely on `PassThrough`.
4. Green: change `src/` without editing the Red test. Run `make check` until green.
5. On config key/default/bound changes, sync `src/infra/config/`, `deploy/config.schema.json`,
   `deploy/config.example.*.yaml`, and `README.md` (`test/unit/infra/config/builder.test.js`). Move finished
   `docs/TODO.md` items to `CHANGELOG.md` as one plain line (no paths or symbols).
6. Extracting a `Camera` sub-model, routing callers, or splitting a module: follow
   [model-extraction.md](references/model-extraction.md) (`1:1` `test/unit/` mirrors, typed sub-model getters, no
   `Camera` pass-through forwarders, and `<= 3` `src/` file cap). Stop to commit after `make check`.

## 2. Bug fix or regression

1. Do section 1, placing the test in `test/regression/RT-NN-slug.test.js` (`it('RT-NN: ...')`, line 1
   `// Regression: ...`, verified by `make test-regression`).
2. Pick the next zero-padded `RT-NN` in `docs/REGRESSION.md` and create `docs/regression/RT-NN-slug.md`
   (``# `RT-NN`: Title``, `<= 100` chars; longer scope lists in `- **Scope:**`) with `Cause` and `Fix` (`< 4 KB`).
3. Add one matching `- **RT-NN**` line to `docs/REGRESSION.md` (ID, linked title, `src/` filenames, related `AT-NN` or
   `-`), and update `docs/TODO.md`.

## 3. Acceptance, integration & performance catalogs

Follow `tdd-workflow` (only when the user asks or approves; literal expected values, enforced by `make docs-check`).

1. Edit or create `docs/acceptance/AT-NN.md` and sync `docs/ACCEPTANCE.md` sections 2 and 3 (`1:1` parity with
   `it('AT-NN: ...')` in `test/acceptance/AT-NN.test.js`).
2. Write or extend `AT-NN` in `test/acceptance/AT-NN.test.js` (black-box driver arrange, public `Camera` queries, no
   commands, `?.`, `Boolean()`, or compound asserts); run Red, Green, then `make check`.
3. Add an `RT-NN` regression entry (section 2) when fixing a defect.
4. Slugless `1:1` integration (`docs/INTEGRATION.md` <-> `test/integration/IT-NN.test.js`) and performance
   (`docs/PERFORMANCE.md` <-> `test/performance/PT-NN.perf.js` + `run.js`) catalogs are enforced by `make docs-check`.

## 4. Docs only

- Upgrade guide entry: use [upgrade-entry-template.md](references/upgrade-entry-template.md) (`UG-NN`, `Index`,
  `CHANGELOG.md` link).
- Run `make format-docs` then `make docs-check`; wrap long lines instead of ignoring the check, and keep `AGENTS.md`
  under 8 KB without copying text across docs.
