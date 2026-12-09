# `RT-76`: Persisted Polygon Bounds Self-Heal & Cold Scene-Shift Resize

- **Scope:** `src/domain/privacy-mask.js`, `AT-20`
- **Cause:** Two remaining custom-polygon geometry edge cases left shifted polygons active after upgrading past `RT-74`:
  1. `loadPersistedBoxes()` restored persisted `entry.polygon` coordinates verbatim without checking whether
     `computePolygonBounds(entry.polygon)` matched `entry.box`. A cache file written before `RT-74` (where `scene_shift`
     translated a full-size configured polygon by the top-left corner delta of a tighter ONNX box) stayed stuck inside
     `_updateRecordInstances()` deadband hits across restarts and steady probes.
  2. `resolveTrackedPolygon()` still translated `maskConfig.polygon` by the top-left corner delta without checking size
     parity when `meta.detector === 'scene_shift'` and `meta.prevInstance` was `null` (such as resized cold or
     post-clear re-acquisitions).
- **Fix:**
  1. Validated `meta.persistedPolygon` enclosing bounds against `box` (`PERSISTED_POLYGON_BOUNDS_EPS = 1e-3`) inside
     `resolveTrackedPolygon()`, falling back to re-projecting `maskConfig.polygon` onto `box` and re-persisting the
     repaired cache atomically in `loadPersistedBoxes()`.
  2. Unified the `scene_shift` polygon branch in `resolveTrackedPolygon()` to compare `box` dimensions against
     `computePolygonBounds(maskConfig.polygon)` when `meta.prevInstance` is absent, translating only when dimensions
     match and projecting onto `box` otherwise.
