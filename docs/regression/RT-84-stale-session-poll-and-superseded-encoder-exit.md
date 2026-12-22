# `RT-84`: Stale Session Housekeeping Polls, Superseded Encoder Exit & Bounded Clip Queue

- **Scope:** `src/services/orchestrator/housekeeping.js`, `src/services/frigate-client.js`, `src/media/encoder.js`,
  `src/domain/camera/backfill-state.js`, `src/domain/backfill-job.js`, `AT-03`, `AT-04`, `AT-11`, `AT-12`, `AT-18`
- **Cause:** Three lifecycle and bounding gaps allowed stale work or unbounded growth across transitions:
  1. `evaluateEarlySleep()` and `evaluateActiveHoldExtension()` did not verify `session.isCurrent(mySession)` after
     `await isFrigateCameraIdle()` (and `isFrigateCameraIdle()` called `cam.evaluateFrigateEventsActivity()` before
     returning), letting a slow Session 1 reply mutate Session 2's `frigateActivity`, clear pending backfill, clear
     `extendCheckInFlight`, extend or arbitrate Session 2's hold, or stop Session 2 via early sleep.
  2. `handleEncoderTerminated()` cleared `retryState.drainTimer` and reset `backpressureSinceMonoMs` before calling
     `frames.detachEncoderIfMatch(enc)`, so a delayed `stderr.close` from a superseded encoder disrupted the
     replacement encoder's pending drain timer and backpressure timing.
  3. `BackfillState.clipQueue` had no hard cap on queued clips during prolonged disconnects, and evicted clips remained
     in `BackfillJob.matchedClips`, leaving drained jobs in `MATCHED` instead of `COMPLETED`.
- **Fix:**
  1. Captured `session` and `mySession = session.getId()` before `await isFrigateCameraIdle()` in both
     `evaluateEarlySleep()` and `evaluateActiveHoldExtension()`, passed an `isCurrent` guard into
     `isFrigateCameraIdle()` so stale replies return `'unknown'` before calling `evaluateFrigateEventsActivity()`,
     returned immediately when `!isCurrent()` after the `await`, and guarded `extendCheckInFlight` clearing and expiry
     arbitration in `finally`.
  2. Moved `frames.detachEncoderIfMatch(enc)` and the unattached/superseded early return ahead of clearing
     `retryState.drainTimer`, `backpressureSinceMonoMs`, and `activeDrainTimers` in `handleEncoderTerminated()`.
  3. Exported `MAX_BACKFILL_CLIP_QUEUE = 64` and enforced it via `_enforceClipQueueCap()` on `tryMatchCandidate()`
     (dropping the oldest queued clip and returning `false` if the candidate itself is evicted) and
     `_requeueFailedClip()` (preserving index `0` for retry), removing each evicted path via
     `BackfillJob.removeMatchedClipByPath()` across `active`, `pending`, and `queued`, and logging each drop at `WARN`.
