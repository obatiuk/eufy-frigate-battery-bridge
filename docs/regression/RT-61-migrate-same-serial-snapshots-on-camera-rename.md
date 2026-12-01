# `RT-61`: Migrate Same-Serial Cached Snapshots Across Camera Renames

- **Scope:** `src/config/camera-config.js`, `src/overlay/snapshot-cache.js`, `AT-18`
- **Cause:** `migrateLegacyCacheFile()`, `listCameraSnapshotCandidates()`, and `removeSupersededSnapshots()` only
  matched the camera's current `<name>[_<serial>]_snapshot_` prefix and `last_<name>[_<serial>].jpg` filenames. When a
  user added, changed, or removed `name` in `config.yaml` for an existing hardware `serial` (for example adding
  `name: front_doorbell` to a camera previously configured only with `serial: SN0000000001`), its existing
  `SN0000000001_snapshot_<timestamp>.jpg` file stayed orphaned in `/config/cache`. Healthy cameras then ran an
  unnecessary `startup_snapshot` wake probe, while cameras in Low-Battery Saver (`<= 30%`, where startup probes and
  viewer wakes are skipped) remained on a dark `#222222` sleeping backdrop until a hardware motion event arrived.
- **Fix:** Added `CameraConfig.resolveExplicitSerial()` and `CameraConfig.matchesSerialSnapshotStem()`, and taught
  `migrateLegacyCacheFile()`, `listCameraSnapshotCandidates()`, and `removeSupersededSnapshots()` in
  `src/overlay/snapshot-cache.js` to migrate pre-rename timestamped snapshots (`<serial>_snapshot_<ts>.jpg` and
  `<old_name>_<serial>_snapshot_<ts>.jpg`), legacy `last_*` files, and orphaned `.tmp.jpg` artifacts belonging to the
  same explicit hardware `serial` (excluding any file owned by another configured camera) while preserving original
  capture timestamps and pruning superseded copies.
