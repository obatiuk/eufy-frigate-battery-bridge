# `RT-91`: Eufy SDK Event Serial (`deviceSn`/`device_sn`)

- **Scope:** `src/adapters/eufy/eufy-sdk/index.js`, `AT-02`, `AT-16`
- **Cause:** `extractEventSerial()` in `src/adapters/eufy/eufy-sdk/index.js` only inspected `payload.sn` and
  `payload.serialNumber`. Live `ha-eufy-sdk-bridge` WebSocket event broadcasts carry `deviceSn` and `device_sn`, so
  `handleSdkEvent()` returned early on `if (!cam) return;` and silently dropped per-device events (`personDetected`,
  `doorbellPress`, `motion`, `propertyChanged`, `batteryLevel`, and `ptzNotify`), preventing doorbell backfills and
  camera push triggers from running.
- **Fix:** Added frozen `EVENT_SERIAL_KEYS` (`['sn', 'serialNumber', 'deviceSn', 'device_sn']`) and updated
  `extractEventSerial()` to return the first non-empty trimmed string match.
