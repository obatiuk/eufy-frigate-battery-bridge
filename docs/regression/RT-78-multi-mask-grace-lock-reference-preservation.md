# `RT-78`: Multi-Mask Grace Lock-Reference Preservation

- **Scope:** `src/domain/privacy-mask.js`, `AT-20`
- **Cause:** `PrivacyMaskTracker.runProbe()` refreshed `this._gate.captureLockReference()` whenever
  `applied.anyLocked || applied.anyCleared` was true, even when another sibling mask on the same camera remained in
  `grace` counting toward `miss_threshold`. When a camera with multiple masks panned so one mask stayed locked (or
  cleared) while a sibling mask entered `grace`, overwriting the scene-change lock reference made
  `hasConfirmedPoseChange()` return `false` on subsequent probes and stranded the sibling mask in `grace` forever.
- **Fix:** Required `!this._hasRecordsInGrace()` unconditionally before updating an existing lock reference in
  `PrivacyMaskTracker.runProbe()` (removing the premature `anyLocked || anyCleared` bypass), preserving the pre-pan
  reference until every in-grace sibling mask either re-locks or clears.
