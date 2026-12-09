# `RT-75`: Backfill Follow-Up Query Pre-Roll Clip Theft Guard

- **Scope:** `src/domain/backfill-job.js`, `src/domain/camera/backfill-state.js`, `AT-01`, `AT-02`, `AT-15`, `AT-16`
- **Cause:** `BackfillState.tryMatchCandidate()` guarded against stealing a newer queued event's clip using only
  `this.queued.isRecordingNewerOrAt(candidate.clipMs)` (`this.recordingActive && clipMs >= this.at`), ignoring Eufy's
  standard `2-10s` pre-roll before `this.at` (and settled queued jobs). When Event #1 ran a post-download follow-up
  query while Event #2 was queued behind it, Event #1's `180s` lookahead matched Event #2's `4s` pre-roll clip (`34s`
  after Event #1's `clearedAt`) and marked it downloaded, causing Event #2 to burn all `10/10` HomeBase queries and
  give up.
- **Fix:** Added `BackfillJob.getActivityEndAt()` and `BackfillJob.shouldClaimCandidateFrom(clipMs, priorJob)` and
  wired `BackfillState.tryMatchCandidate()` to yield candidates starting at or after `queued.at` or falling in
  `queued`'s pre-roll lookback window strictly after `priorJob`'s activity end (when closer to `queued.at` or within the
  `10s` pre-roll guard), while preserving `AT-16` split clips recorded during `priorJob`'s own activity span.
