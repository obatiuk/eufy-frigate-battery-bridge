# `RT-83`: Stale WebSocket Frames & Reconnect Epoch Guards

- **Scope:** `src/services/eufy/ws-transport.js`, `src/services/eufy/telemetry-sync.js`, `AT-05`, `AT-08`, `AT-10`
- **Cause:** Three WebSocket reconnect races could leak stale frames or side effects into a newer connection:
  1. `handleSocketMessage()` did not verify `socket === this.ws` before updating keepalive tracking, decoding frames,
     dispatching `onEvent`, resolving `pendingRpcMap`, or starting `handleVersionMessage()`, unlike `open`, `close`,
     `error`, and `pong`.
  2. `EufyWsSession` had no monotonic `connectionEpoch`, and `handleVersionMessage()` did not re-check socket identity
     and epoch after its `await` points, allowing a superseded handshake to call `failHandshakeAndScheduleReconnect()`,
     apply stale `stateSnapshot.devices`, or arm `initialTelemetryRetryTimer`.
  3. `runTelemetryFetchPass()` only checked `isWsReady()` before and inside `fetchDevicePropertiesForCameras()`, so if
     the socket closed and reconnected during the `2s` post-`driver.poll_refresh` settle `sleep`, the stale pass resumed
     on the new socket and issued `device.get_properties` calls or marked initial telemetry loaded.
- **Fix:**
  1. Returned immediately at entry to `handleSocketMessage(socket, rawFrame)` when `socket !== this.ws`.
  2. Added a monotonic `_connectionEpoch` counter and read-only `connectionEpoch` getter on `EufyWsSession`,
     incremented on socket creation, socket close (`this.ws = null`), supersede teardown in `connect()`, and `stop()`,
     never reset backwards in `reset()`. Captured `epoch` and passed `socket` into `handleVersionMessage()`, checking
     `socket === this.ws && epoch === this._connectionEpoch` after every `await`, before arming
     `initialTelemetryRetryTimer`, and inside its callback.
  3. Captured `eufySession.connectionEpoch` in `runTelemetryFetchPass()` and aborted if the epoch changed or the socket
     closed across `driver.poll_refresh`, recovery, or the `2s` settle `sleep`.
