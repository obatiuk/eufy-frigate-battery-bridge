# `RT-88`: Unknown-Telemetry Offline Recovery & Null-Battery Recovery Log

- **Scope:** `src/domain/telemetry.js`, `AT-07`, `AT-08`
- **Cause:** `_reconcileOfflineRecovery()` computed `healthyOnline` from `!isReportedOfflineByState()` and
  `!isBatteryDepleted()` without requiring any online or battery evidence. When `deviceState` and `battery` were both
  `null`, an empty or partial property refresh cleared `wakeTimedOutOffline` immediately. `resolveLogOutput()` then fell
  through to `formatStateChangeLog()`, printing `battery state updated (n/a% -> null%, power=battery, normal mode
restored)` on an offline-to-online transition with no battery reading.
- **Fix:** Required `this.deviceState !== null || this.battery !== null` (`hasOnlineEvidence`) before `healthyOnline`
  can clear `wakeTimedOutOffline`, and emitted `device online status restored (battery telemetry unavailable)` in
  `resolveLogOutput()` when `offlineChanged && !nowOffline && !this.hasBatteryReading()`.
