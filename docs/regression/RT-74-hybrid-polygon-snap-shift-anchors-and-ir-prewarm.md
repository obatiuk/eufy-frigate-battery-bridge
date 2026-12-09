# `RT-74`: Hybrid Polygon Snap, Cold-Start Shift Anchors, Sibling Rebase & IR Prewarm

- **Scope:** `src/domain/privacy-mask.js`, `src/services/mask-detector/locators.js`, `AT-20`
- **Cause:** Production log and flight-recorder trace auditing surfaced four privacy-mask tracking defects:
  1. When a locked `hybrid` mask with a custom `polygon` fell back to `scene_shift` inside the box deadband (or on a
     pan), `resolveTrackedPolygon()` translated `maskConfig.polygon` from `approxBox`, discarding the ONNX-locked width
     and height and triggering periodic Frigate mask-sync churn without update logs.
  2. On cold start (`!existingRef`), `SceneShiftMaskLocator.locate()` called `buildAnchorBoxesMap(..., false)`, ignoring
     cache-restored `lockedBoxes` and dragging restored boxes back toward `approx_box` via EMA under `ir_mode:
"scene_shift"`.
  3. Cameras mixing `hybrid` and `scene_shift` masks shared one `_references` entry keyed by `cameraName`; daylight
     `hybrid` ONNX rebases ran with only the `hybrid` group (and before sibling groups applied detections), dropping
     sibling `scene_shift` anchors and snapping them back to `approx_box`.
  4. `PrivacyMaskTracker.evaluateFrame()` called `_prewarmLocators()` on `scene_change` and `scene_drift` without
     checking whether the frame was monochrome IR under `ir_mode: "hold"` or `"scene_shift"`, forking the ONNX worker
     unnecessarily at night.
- **Fix:**
  1. Preserved `prevInst` geometry verbatim on deadband hits in `_updateRecordInstances()`, and updated
     `resolveTrackedPolygon()` to translate `prevInst.polygon` (or project onto `nextBox` if dimensions change) when
     `scene_shift` moves a locked/grace instance.
  2. Filtered `_buildLockedBoxesMap()` to `LOCKED` and `GRACE` records and set `preferLocked = true` on
     `SceneShiftMaskLocator` cold-start reference initialization.
  3. Passed all shift-capable masks into `scene_shift` locate/rebase calls, deferred hybrid reference rebasing until
     after all detector groups apply detections in `runProbe()`, and preserved sibling anchors defensively in
     `SceneShiftMaskLocator.rebaseReference()`.
  4. Passed `yuvFrame` into `_prewarmLocators()` and skipped `onnx` prewarm on monochrome IR frames when `ir_mode` is
     `"hold"` or `"scene_shift"`.
