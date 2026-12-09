# `RT-73`: Scene-Shift Registration Threshold Parity & ONNX Worker Prewarm/Unload Safety

- **Scope:** `src/domain/privacy-mask.js`, `src/services/mask-detector/onnx-locator.js`, `AT-20`
- **Cause:** Two runtime edge-case bugs surfaced during pre-release audit:
  1. `matchesMaskCriteria()` filtered `scene_shift` detections against `maskConfig.minConfidence` (`0.40` default, or
     higher on `hybrid` / `ir_mode: "scene_shift"` masks) even though `SceneShiftMaskLocator` already gates
     background edge registration at `MIN_REGISTRATION_ZNCC = 0.35` and `arbitrateHybridDetections()` selects valid
     `scene_shift` fallbacks unconditionally. Valid registrations in `[0.35, min_confidence)` were dropped, causing
     `hybrid` and IR fallback masks to miss and clear after pans.
  2. `OnnxMaskLocator._ensureWorkerReady()` invoked `this._forkFn()` outside a `try/catch` in a non-`async` method, so
     a synchronous fork failure threw out of `prewarm()` into `inspectCameraOnTick()` instead of returning a rejected
     promise; `prewarm()` also cleared `this._idleTimer` and returned early when the worker was already ready without
     re-arming `_scheduleIdleUnloadIfQuiet()`, leaving the idle worker resident if no `locate()` followed; and
     `_stopChildCleanly()` shared `this._shutdownTimer` with `_clearDeadlineTimers()`, allowing a newer worker init
     failure to cancel an older hung idle worker's `SIGTERM` grace timer.
- **Fix:**
  1. Exempted anchor detectors (`static` and `scene_shift`, already validated by their own backend thresholds) from the
     semantic `min_confidence` filter in `matchesMaskCriteria()`, requiring only a positive finite score.
  2. Wrapped `this._forkFn()` in `_ensureWorkerReady()` to return `Promise.reject(err)` on synchronous throws,
     refreshed `_scheduleIdleUnloadIfQuiet()` when `prewarm()` hits an already-ready worker, and scoped the shutdown
     grace `ManagedTimer` per child inside `_stopChildCleanly()`.
