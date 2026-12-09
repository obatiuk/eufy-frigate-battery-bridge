# Model Extraction & Sub-Model Routing Playbook

Read when: extracting a sub-model out of `Camera`, routing callers off `Camera` pass-through forwarders, or splitting a
large module.

## Extraction recipe (one model per commit, `make check` green each time)

1. Pick a slice that owns several fields plus the rules about them, needs only a few methods from callers, and is
   testable alone. Measure first: `grep -n "this\.<field>" src/domain/camera.js`.
2. Test first: write `test/unit/domain/camera/<model>.test.js` from today's behavior (literal values, no `Camera`). Run
   `.venv/node/bin/node --test test/unit/domain/camera/<model>.test.js` and confirm it fails with `Cannot find module`.
3. Implement `src/domain/camera/<model>.js` (`// @ts-check`, JSDoc, at most 3 parameters or one options object, a
   callback for logging, `/** @type {string} */` on state fields). Tests pass.
4. Wire `this.<owner> = new Model(...)` in `camera.js`, drop unused imports and constants (`tsc` has `noUnusedLocals`),
   and delete any leftover `/** @type {...} */` comment above a replaced field (it retypes the new property). Do **not**
   add new single-statement `this.<member>.<method>(...)` pass-through forwarders on `Camera`; keep cross-sub-model
   coordination on `Camera` itself and expose single-subsystem handles via typed read-only getters (below).
5. Format and lint: `PATH="$PWD/.venv/node/bin:$PATH" .venv/node_modules/.bin/prettier --write <js files>`, then
   `make lint-prune` (or `make lint-baseline` when suppressions move to a new file; review the diff and keep the
   trailing newline in `scripts/eslint-suppressions.json`).
6. `make check`, then update `docs/architecture.md`, the file map in `docs/ACCEPTANCE.md`, `CHANGELOG.md`, and
   `docs/TODO.md` when applicable (keep every line at `<= 120` columns; `make format-docs` does not rewrap prose).

## Encapsulation & slice rules

- **Sanctioned sub-model getters:** Single-subsystem callers reach their encapsulated sub-model through typed read-only
  `Camera` getters (`getSession()`, `getFrames()`, `getTelemetry()`, `getCard()`, `getEventFiling()`, `getBackfill()`).
  Cross-sub-model coordination lives on `Camera` itself (`coordinator` never gets a getter). Direct instance-field
  access on `Camera` (across `src/` and `test/`) and on composed domain sub-models (outside their owning `src/` files)
  stays banned.
- **No pass-through forwarders or white-box mutators:** Never add a new single-statement `this.<member>.<method>(...)`
  forwarder or white-box `set*` mutator on `Camera`.
- **Codemod slice exemption:** Structural extraction and hot-path steps keep `<= 3` `src/` files per commit and never
  mix structural moves with hot-path changes in `pushFrameToEncoder`, `yuv-canvas`, or P2P message handlers. A step
  whose call-site rewrite comes from a temporary AST codemod in `.tmp/` (hoisting `const x = cam.getX();` once per
  function or attach/handler setup - never per chunk or frame - and deleting now-uncalled `Camera` forwarders with their
  JSDoc) may touch any number of files when it changes no behavior and no hot-path logic.
- **Strict `1:1` unit test mirroring:** Every new `src/<rel>.js` module pairs with `test/unit/<rel>.test.js` with zero
  multi-module grab-bags or orphan test files.

## Traps found so far

- The logger resolves the `[STATE]` tag only from an explicit scope: a name string, `{name, state}`, or an object with
  `getLogScope()` (`Camera`, `BackfillJob`). Sub-FSM scopes are plain `{name, state}` objects.
- Locked `test/acceptance/AT-NN.test.js`: never weaken, skip, or delete any `AT-01..AT-20` assertion unless the user
  explicitly approves a requirement change (updating `docs/acceptance/AT-NN.md` and `test/acceptance/AT-NN.test.js`
  together).
- `eventActive` and `eventPriority` stay on `Camera` (session semantics).
- `.dockerignore` excludes `test/performance/` from the Dockerfile builder stage, and `scripts/test-reporter.js`
  tolerates zero skips anywhere.
- `.tmp/` is ignored scratch space (temporary AST codemods, drift snapshots, and measuring scripts live there or in
  `~/.agents/artifacts/` and are never committed).
