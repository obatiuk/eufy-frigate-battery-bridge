# `RT-72`: ONNX Worker IPC Backpressure False-Failure & Undrained Stderr Pipe

- **Scope:** `src/services/mask-detector/onnx-locator.js`, `AT-20`
- **Cause:** Two Node.js IPC and pipe handling bugs broke real `1280x720` Layer 1 ONNX inference in production:
  1. `_ensureWorkerReady()` and `_executeSingleJob()` treated `child.send(...)` returning `false` as a closed IPC
     channel and immediately killed the worker with `SIGTERM`. In Node.js, `child.send()` returns `false` on normal
     socket backpressure whenever a single message exceeds the IPC high-water mark (every `1280x720` `1.38 MB` `YUV420p`
     frame returns `false` while `child.connected === true` and delivers cleanly). Additionally, synchronous init send
     failures cleared `this._initPromise` before returning it.
  2. `child_process.fork()` configured `stdio: ['ignore', 'ignore', 'pipe', 'ipc']` without attaching a listener to
     `child.stderr`, risking pipe buffer backpressure if the forked worker emitted stderr diagnostics.
- **Fix:**
  1. Routed `init` and `infer` IPC writes through `_sendWorkerMessage()`, checking `child.connected === false` before
     sending, passing an async `(err) => ...` delivery callback, catching synchronous throws, and ignoring `false`
     backpressure returns while `child.connected !== false`. Captured `initPromise` locally in `_ensureWorkerReady()`
     so synchronous init failures return the rejected promise cleanly, and aligned `_stopChildCleanly()` with the same
     `connected === false` + callback/try-catch send guard.
  2. Attached flowing `data` and `error` listeners to `child.stderr` in `_wireChildListeners()`, retaining a bounded
     `1024`-character diagnostic tail appended to worker crash and timeout logs while keeping the stderr pipe drained.
