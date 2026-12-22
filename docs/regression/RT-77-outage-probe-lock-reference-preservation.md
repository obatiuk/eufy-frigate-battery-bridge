# `RT-77`: Outage Probe Lock-Reference Preservation

- **Scope:** `src/domain/privacy-mask.js`, `AT-20`
- **Cause:** `PrivacyMaskTracker.runProbe()` unconditionally called `this._gate.captureLockReference()` whenever
  `!this._hasRecordsInGrace()` was true, even when every detector group failed (`applied.anyApplied === false`) or
  reported an outage error (`applied.firstError`). Because failed probes hold existing boxes fail-safe in `locked`
  status (`_hasRecordsInGrace() === false`), a camera pan during a detector outage overwrote the scene-change lock
  reference with the new panned frame. On detector recovery, `hasConfirmedPoseChange()` then returned `false`, causing
  small relocations to lag through EMA blending instead of snapping and causing objects that panned completely out of
  frame during the outage to remain locked forever instead of entering `grace` and clearing after `miss_threshold`.
- **Fix:** Guarded `this._gate.captureLockReference()` in `PrivacyMaskTracker.runProbe()` so an existing lock reference
  is only updated when a probe actually applied without detector errors (`applied.anyApplied && !applied.firstError`),
  preserving the pre-pan reference across outage probes until recovery verifies the new scene.
