# `RT-95`: Eufy SDK Recordings Query Timeout & Warning

- **Scope:** `src/adapters/eufy/eufy-sdk/sdk-transport.js`, `src/adapters/eufy/eufy-sdk/index.js`, `AT-02`, `AT-16`
- **Cause:** `EufySdkSession.fetchRecordings()` called `fetchJson()` without a timeout override, inheriting
  `SDK_HTTP_TIMEOUT_MS` (`5000ms`), and `EufySdkPlatform.queryRecordings()` returned failures without logging. Because
  `ha-eufy-sdk-bridge` `readDatabase` failures take `~15s`, each `/recordings/<sn>` request aborted silently at `5s`,
  burning all `10/10` backfill attempts in `50s` while orphaned reads queued up on the companion until after recovery.
- **Fix:** Added `SDK_RECORDINGS_TIMEOUT_MS = 30000` in `sdk-transport.js` and defaulted `fetchRecordings()`
  `timeoutMs` to it (leaving `/healthz` and other metadata calls at `5000ms` and honoring explicit overrides), and
  logged `[WARN]` in `EufySdkPlatform.queryRecordings()` on `!res.ok` matching `eufy-ws`.
