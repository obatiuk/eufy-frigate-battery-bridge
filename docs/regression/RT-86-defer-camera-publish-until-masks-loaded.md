# `RT-86`: Defer Camera Publication Until Persisted Privacy Masks Load

- **Scope:** `src/app/bootstrap.js`, `AT-20`
- **Cause:** `initCameras()` pushed each constructed `Camera` into the live `cams` array shared with the already-bound
  HTTP server before awaiting `tracker.loadPersistedBoxes()` and rendering initial sleeping cards. While disk restore
  was pending and before `wireServices()` bound detection handlers, `POST /api/masks/:camera/probe` could resolve the
  camera and fall back to `tracker.runProbe()` uncoalesced against `loadPersistedBoxes()`.
- **Fix:** Collected constructed cameras into a local `initializedCams` array inside `initCameras()`, awaited
  `loadPersistedBoxes()`, rendered initial sleeping cards for deferred cameras, and pushed `initializedCams` into
  `cams` only afterward so `wireServices()` runs synchronously in the same turn with zero async exposure window.
