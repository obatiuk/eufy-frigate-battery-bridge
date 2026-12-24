# `RT-92`: Always-On `ENC_STDIN_DRAIN` Flooded Adaptive Traces

- **Scope:** `src/infra/trace/index.js`, `AT-18`
- **Cause:** `TRACE_EVENTS.ENC_STDIN_DRAIN` was listed unconditionally in `ALWAYS_RECORDED_LUT`, so every routine
  non-anomalous `'drain'` event bypassed the adaptive pre-wake circular ring. Because raw YUV420p frames exceed pipe
  backpressure thresholds on every write, always-on `rtsp:direct` cameras logged ~15 drains/s continuously (`36.8%` of
  all records in a 4h 21m adaptive trace run). Meanwhile `_shouldRecordDirectly()` checked only `TRACE_FLAGS.ALWAYS`,
  not `TRACE_FLAGS.ANOMALY`.
- **Fix:** Removed `TRACE_EVENTS.ENC_STDIN_DRAIN` from `ALWAYS_RECORDED_LUT` so routine drains buffer in the
  `2048`-record pre-wake ring until a window opens, and updated `_shouldRecordDirectly()` to bypass the ring for
  `TRACE_FLAGS.ALWAYS | TRACE_FLAGS.ANOMALY` so `>= 50 ms` drain stalls still record directly.
