# Upgrading Guide

Standardized, version-to-version upgrade entries with scope, severity, rationale, before/after examples, rollback notes,
and verification steps. See [CHANGELOG.md](../CHANGELOG.md) for full release history and
[config-modes.md](config-modes.md) for the full camera mode reference.

Entry IDs use sequential `UG-NN` identifiers matching this repository's `AT-NN`, `IT-NN`, `RT-NN`, and `PT-NN`
taxonomy. Release tags (`vX.Y.Z`) serve as the stable version anchor instead of commit hashes (which change on rebase
or squash before tagging); add an optional `Commit` row only after a tag is published.

## Index

| ID                                                                  | From -> To           | Date       | Severity                   | Scope                                  | Summary                                                       |
| :------------------------------------------------------------------ | :------------------- | :--------- | :------------------------- | :------------------------------------- | :------------------------------------------------------------ |
| [`UG-01`](#ug-01-remove-t8214-and-t8030-serial-prefix-detection)    | `v0.0.6` -> `v0.0.7` | 2026-12-21 | Breaking - action required | `eufy-security-ws` backend only        | Remove `T8214` doorbell and `T8030` `HomeBase` prefix checks  |
| [`UG-02`](#ug-02-rename-websocket-specific-api-hud-and-error-names) | `v0.0.6` -> `v0.0.7` | 2026-12-21 | Breaking - API / UI only   | HTTP API, `hud` card theme, error text | Rename `ws_connected`, `WS_DISCONNECTED`, `WS:`, and log text |
| [`UG-03`](#ug-03-require-explicit-bridge_eufy_adapter-selection)    | `v0.0.7` -> `v0.0.8` | 2026-12-23 | Breaking - action required | Eufy backend container env             | Require explicit `BRIDGE_EUFY_ADAPTER` for Eufy cameras       |

## `UG-01`: Remove `T8214` and `T8030` Serial-Prefix Detection

> [!IMPORTANT]
> **Scope - `eufy-security-ws` adapter only:** This entry applies only if you use the `eufy-security-ws` backend
> adapter. If you use a different Eufy backend adapter or only direct `rtsp_url` cameras, no configuration changes are
> needed.

| Field            | Value                                                                                             |
| :--------------- | :------------------------------------------------------------------------------------------------ |
| **ID**           | `UG-01`                                                                                           |
| **From -> To**   | `v0.0.6` -> `v0.0.7`                                                                              |
| **Date**         | `2026-12-21`                                                                                      |
| **Severity**     | Breaking - action required                                                                        |
| **Scope**        | `eufy-security-ws` backend only                                                                   |
| **Affected**     | `config.yaml` (`mode`, `use_rtsp`, `station_serial`)                                              |
| **Applies if**   | Using `eufy-security-ws` with `P2P`-only doorbells (`T8214`) or multiple stations                 |
| **Not affected** | Direct `rtsp_url` cameras; future non-`eufy-security-ws` adapters; `mode: "rtsp"` / `mode: "p2p"` |
| **Rollback**     | Fully compatible with `v0.0.6` (`use_rtsp`, `mode: "rtsp"`, and `station_serial` already existed) |
| **Related**      | `AT-04`, [config-modes.md](config-modes.md)                                                       |

### Why

Earlier releases hardcoded Eufy model prefixes in source code:

- `T8214*` forced `use_rtsp: false` even when omitted in `config.yaml`.
- `T8030*` steered `station_serial` fallback discovery toward the first sibling camera whose station serial started with
  `T8030`.

Those checks broke down for newer or unlisted Eufy camera and station models and blocked adapter-neutral capability
discovery for future Eufy backends. In `v0.0.7`, transport and station assignment rely solely on explicit `config.yaml`
options and runtime properties reported by `eufy-security-ws`.

### Impact

**Does omitting `use_rtsp: false` break a `P2P`-only doorbell stream?** It depends on what `eufy-security-ws` reports
for that doorbell's `rtspStream` property:

1. **If `eufy-security-ws` omits `rtspStream` (or sends a non-boolean) and has no `rtspStreamUrl`:**
   - `rtspSupported` stays `false`, no `rtspStream=true` write is sent, and `isRtspCapable()` stays `false`.
   - Motion backfill, Frigate Live View, and `POST /api/wake` continue using `P2P` without breaking.
2. **If `eufy-security-ws` reports `rtspStream` as a boolean (even `rtspStream: false` on a `P2P`-only doorbell):**
   - `evaluateDiscoveredRtspConfig()` latches `rtspSupported = true` as soon as it sees a boolean `rtspStream` property.
   - Startup sync sends one `device.set_property` `rtspStream=true` write. Even if the device permanently rejects it
     (`device_invalid_property` or `device_not_supported`), retrying stops, **but `rtspSupported` is never cleared**.
   - `isRtspCapable()` stays `true`: Frigate Live View and `POST /api/wake` call `device.start_rtsp_livestream`
     instead of `P2P`, never receive `rtspStreamUrl`, and **fail to start live video** with no fallback to `P2P`.
   - In `mode: "backfill"`, motion clip replay still works because motion triggers do not wake live streams, and stray
     `'rtsp livestream started'` recovery (`AT-04`) only triggers when `use_rtsp: false`.

**Multi-station fallback (`HomeBase` + Chime):** When `eufy-security-ws` reports `stationSerialNumber`, the bridge
always uses it. Only when `stationSerialNumber` is empty (for example early during startup or when omitted) does
fallback discovery run:

- **`v0.0.6`:** Picked the first sibling camera whose `station_serial` started with `T8030`.
- **`v0.0.7`:** Picks the first sibling camera with **any** non-empty `station_serial`.

### Action Required

- **`P2P`-only doorbells (such as `T8214`):** Set `use_rtsp: false` explicitly in `"backfill"`, `"auto"`, or `"custom"`
  mode.
- **`RTSP`-capable cameras (such as `T8161`):** Prefer `mode: "rtsp"` over `mode: "auto"` plus `use_rtsp: true`. It
  enforces `use_rtsp: true` without an extra flag, and marks the camera `Disconnected` with an `[ERROR]` if an adapter
  or device reports `supportsRtsp: false` instead of silently falling back to `P2P`. Use `mode: "auto"` with explicit
  `use_rtsp: true` only if you want `RTSP` preferred with automatic `P2P` fallback.
- **Multi-station setups (`HomeBase` + Chime):** If you set `station_serial` on any `eufy-security-ws` camera, set it
  on all of them so fallback never selects the wrong station.
- **Avoid conflicting flags:** Do not set `use_rtsp: false` in `mode: "rtsp"` or `use_rtsp: true` in `mode: "p2p"`,
  because those modes fix the transport and log an ignored-option warning.

Where to find `station_serial` (if you choose to set it):

- **Bridge API (easiest while running):** Query `GET /api/status` and check `stations[].serial` (with the attached
  camera names in `stations[].cameras[]`) or each camera's `cameras[].station_serial`.
- **Eufy Security app:** Open the station (`HomeBase` or Chime) -> Settings -> General -> About Device -> Serial Number
  (also printed on the device label).
- **`eufy-security-ws`:** Read the `stationSerialNumber` device property (or station entries from `start_listening`).

### Before / After

Before (`v0.0.6`):

```yaml
cameras:
  - name: garage
    title: Garage Camera
    serial: SN0000000001
    mode: auto

  - name: front_doorbell
    title: Front Doorbell
    serial: SN0000000002
    mode: backfill
```

After (`v0.0.7`):

```yaml
cameras:
  - name: garage
    title: Garage Camera
    serial: SN0000000001
    station_serial: SN0000000000 # Optional explicit station serial when multiple stations exist
    mode: rtsp # Enforces use_rtsp: true (or use mode: auto + use_rtsp: true for P2P fallback)

  - name: front_doorbell
    title: Front Doorbell
    serial: SN0000000002
    station_serial: SN0000000000 # Optional explicit station serial backing this doorbell
    mode: backfill
    use_rtsp: false # Required for P2P-only doorbells (such as T8214)
```

### Verification

- Confirm startup logs show no `ignored` warnings for `use_rtsp` or `station_serial` and no `enabling HomeBase RTSP`
  write for the `P2P`-only doorbell.
- Open Frigate Live View or call `POST /api/wake/<doorbell>` while idle and verify the doorbell wakes over `P2P` and
  returns live video.
- Verify `RTSP`-capable cameras still wake and stream normally over `RTSP`.

## `UG-02`: Rename WebSocket-Specific API, HUD, and Error Names

| Field            | Value                                                                                                    |
| :--------------- | :------------------------------------------------------------------------------------------------------- |
| **ID**           | `UG-02`                                                                                                  |
| **From -> To**   | `v0.0.6` -> `v0.0.7`                                                                                     |
| **Date**         | `2026-12-21`                                                                                             |
| **Severity**     | Breaking - API / UI only                                                                                 |
| **Scope**        | HTTP API, `card_theme: hud`, and disconnect error text (all backends)                                    |
| **Affected**     | `GET /api/status`, `POST /api/wake`, `card_theme: hud` (non-breaking: log `initiator=...`)               |
| **Applies if**   | External scripts, Home Assistant, or alerts match old field/error names                                  |
| **Not affected** | `config.yaml` (no config changes required); direct `rtsp_url` streaming behavior                         |
| **Rollback**     | Revert external API consumers to old names if rolling the container image back to `v0.0.6`               |
| **Related**      | [logging-and-initiators.md](logging-and-initiators.md), [status-card-and-hud.md](status-card-and-hud.md) |

### Why

Names containing `ws` tied public HTTP responses, HUD labels, and disconnect messages to `eufy-security-ws` rather than
remaining adapter-neutral for future Eufy backends.

### Impact

| Surface                  | `v0.0.6`              | `v0.0.7`                | Breaking? |
| :----------------------- | :-------------------- | :---------------------- | :-------: |
| `GET /api/status` JSON   | `ws_connected`        | `eufy_connected`        |    Yes    |
| `POST /api/wake` error   | `WS_DISCONNECTED`     | `EUFY_DISCONNECTED`     |    Yes    |
| `card_theme: hud` prefix | `WS:`                 | `EF:`                   |    Yes    |
| Disconnect error wording | WebSocket wording     | `Eufy backend`          |    Yes    |
| Logs (`initiator=...`)   | `bridge/eufy-ws`      | `bridge/stale-stream`   |    No     |
| Logs (`initiator=...`)   | `error/ws-disconnect` | `error/eufy-disconnect` |    No     |

### Action Required

- Update any script, sensor, or automation reading `ws_connected` from `GET /api/status` to read `eufy_connected`.
- Update any automation matching `WS_DISCONNECTED` from `POST /api/wake` to match `EUFY_DISCONNECTED`.
- Optional: update saved log queries from `bridge/eufy-ws` and `error/ws-disconnect` to `bridge/stale-stream` and
  `error/eufy-disconnect`.

### Verification

- Query `GET /api/status` and confirm the JSON response contains `eufy_connected` (and no `ws_connected`).
- If `card_theme: hud` is enabled, confirm the status bar renders `EF:`.

## `UG-03`: Require Explicit `BRIDGE_EUFY_ADAPTER` Selection

> [!IMPORTANT]
> **Scope - Eufy backend container environment:** This entry applies if any camera uses Eufy (including hybrid direct
> `rtsp_url` + `serial` PTZ cameras). Setups where every camera uses a standalone direct `rtsp_url` need no changes.

| Field            | Value                                                                                         |
| :--------------- | :-------------------------------------------------------------------------------------------- |
| **ID**           | `UG-03`                                                                                       |
| **From -> To**   | `v0.0.7` -> `v0.0.8`                                                                          |
| **Date**         | `2026-12-23`                                                                                  |
| **Severity**     | Breaking - action required                                                                    |
| **Scope**        | Eufy backend container environment (`docker-compose.yml`)                                     |
| **Affected**     | `BRIDGE_EUFY_ADAPTER`, `EUFY_WS_*`, `EUFY_SDK_*`                                              |
| **Applies if**   | Any camera uses Eufy, including hybrid direct `rtsp_url` + `serial` PTZ cameras               |
| **Not affected** | Pure direct `rtsp_url` configs with zero Eufy cameras (leave `BRIDGE_EUFY_ADAPTER` unset)     |
| **Rollback**     | Safe; `v0.0.7` ignores `BRIDGE_EUFY_ADAPTER` and always connects via `eufy-security-ws`       |
| **Related**      | `AT-19`, [adapter-eufy-ws.md](adapter-eufy-ws.md), [adapter-eufy-sdk.md](adapter-eufy-sdk.md) |

### Why

Adding a second Eufy adapter (`eufy-sdk`) alongside `eufy-ws` removed the implicit default backend. Requiring an
explicit `BRIDGE_EUFY_ADAPTER` prevents silent connections to the wrong companion container and validates only the
active adapter's environment variables.

### Impact

Upgrading a configuration with any Eufy camera without setting `BRIDGE_EUFY_ADAPTER` causes startup to exit with an
`[ERROR]` line: `BRIDGE_EUFY_ADAPTER must be set to "eufy-ws" or "eufy-sdk" when any camera uses Eufy`. On pure
direct `rtsp_url` configs, any `BRIDGE_EUFY_ADAPTER`, `EUFY_WS_*`, or `EUFY_SDK_*` variables log an ignored-option
`[WARN ]` line instead of failing startup.

### Action Required

- Existing `eufy-security-ws` deployments: add `BRIDGE_EUFY_ADAPTER: eufy-ws` to the bridge container environment.
- Experimental `ha-eufy-sdk-bridge` deployments: add `BRIDGE_EUFY_ADAPTER: eufy-sdk`, set `EUFY_SDK_HOST` (or a full
  `EUFY_SDK_URL` including `/ws`, because trailing slashes are stripped without auto-appending `/ws`), and remove
  unused `EUFY_WS_*` variables.
- Pure direct `rtsp_url` deployments: leave `BRIDGE_EUFY_ADAPTER` unset (and remove unused `EUFY_WS_*` / `EUFY_SDK_*`
  variables to keep startup logs warning-free).

### Before / After

Before (`v0.0.7`):

```yaml
environment:
  EUFY_WS_HOST: eufy-security-ws
  FRIGATE_HOST: frigate
```

After (`v0.0.8`):

```yaml
environment:
  BRIDGE_EUFY_ADAPTER: eufy-ws
  EUFY_WS_HOST: eufy-security-ws
  FRIGATE_HOST: frigate
```

### Verification

- Confirm startup logs contain no `BRIDGE_EUFY_ADAPTER` error and no `ignoring inactive Eufy env var(s)` warnings.
- Query `GET /api/config` and `GET /api/status` and confirm `eufy_adapter` reports `"eufy-ws"` (or `"eufy-sdk"`).
