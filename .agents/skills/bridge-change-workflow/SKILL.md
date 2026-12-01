---
name: bridge-change-workflow
description: >-
  Use before investigating behavior or changing src/, test/, docs/, or CHANGELOG.md in the Eufy Frigate bridge, or when
  writing or updating acceptance criteria and acceptance tests. Gives the step-by-step procedures for a code change, a
  bug fix with a regression entry, an acceptance criterion change, and backlog updates, plus which documents to read for
  which files.
---

# Bridge Change Workflow

Always-on rules and the doc map live in `AGENTS.md`.

## 1. Any code change

1. Read `docs/ACCEPTANCE.md` sections 1 and 3, then the `docs/acceptance/AT-NN.md` files listed for your files and
   subsystem concern.
2. Read matching `docs/` files from the doc map (for example `docs/stream-lifecycle.md` for wake or backfill logic).
3. Verify validity and Red (`tdd-workflow`): reproduce in `test/<package>/*.test.js` (`// Verify ...` or
   `// Regression: ...`, derived from the task, not the code) and run `make test` to confirm failure before editing
   `src/`. For `src/media/{decoder,encoder,ffmpeg-args}.js`, spawn real `ffmpeg` with bursty Eufy HomeBase 3 P2P video
   and sparse AAC audio pacing - never rely solely on `PassThrough` mocks.
4. Green: change `src/` without editing the Red test. Run `make check` until it passes.
5. If config keys, defaults, or bounds changed, sync `src/config/`, `deploy/config.schema.json`,
   `deploy/config.example.*.yaml`, and `README.md` (`test/config/config.test.js`). Sync `README.md` on user-visible
   changes, and move finished `docs/TODO.md` items to `CHANGELOG.md` as one plain line (no paths or symbols).
6. Extracting a `Camera` sub-model, routing callers, or splitting a module: follow
   [model-extraction.md](references/model-extraction.md). Route single-subsystem callers via typed `Camera` getters
   (`getSession()`, `getFrames()`, `getTelemetry()`, `getCard()`, `getEventFiling()`, `getBackfill()`; no `coordinator`
   getter) and avoid adding `Camera` pass-through forwarders. Cap structural/hot-path steps at `<= 3` `src/` files
   (separate from `pushFrameToEncoder`, `yuv-canvas`, or P2P handlers); behavior-preserving AST codemod call-site
   rewrites may touch any number of files. Stop to commit after `make check`.

## 2. Bug fix or regression

1. Do section 1, placing the regression test in `test/regression/NN-slug.test.js` (`Regression NN: ...`, verified by
   `make test-regression`).
2. Find the next number in `docs/REGRESSION.md`. Create `docs/regression/NN-slug.md` (`# NN. Title`, `<= 100` chars; put
   longer scope lists in `- **Scope:**`) with `Cause` and `Fix` bullets (< 4 KB).
3. Add one matching line to `docs/REGRESSION.md` (number, linked title, `src/` filenames, related `AT-NN`).
4. Update or remove the matching item in `docs/TODO.md`.

## 3. Acceptance criteria and tests

Follow `tdd-workflow` (only when the user asks or approves; literal expected values, enforced by `make docs-check`).

1. Edit or create `docs/acceptance/AT-NN.md` and sync `docs/ACCEPTANCE.md` section 2 (index) and section 3 (file and
   concern maps); `make docs-check` enforces 1:1 parity with `it('AT-NN: ...')` in `test/acceptance/AT-NN.test.js`.
2. Write or extend `AT-NN` in `test/acceptance/AT-NN.test.js`.
3. Run Red first (the new assertions must fail), then Green, then `make check`.
4. Add a regression entry (section 2) when the change fixes a defect.

- Locked `AT-NN` test files use black-box driver arrange, public `Camera` queries, and no commands, `?.`, `Boolean()`,
  or compound asserts.

## 4. Docs only

- Run `make format-docs` then `make docs-check` before finishing; wrap long lines instead of ignoring the check.
- Keep `AGENTS.md` under 8 KB (move reference text into `docs/` and link it from the doc map); never copy text between
  documents.
