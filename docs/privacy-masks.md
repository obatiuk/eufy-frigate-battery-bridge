# Dynamic Privacy Masks & Auto Object Tracking

Read when: configuring or debugging `mask_tracking`, `privacy_masks`, `BRIDGE_MASK_MODEL_PATH`, Layer 2
`BRIDGE_MASK_DETECTOR_*`, covers, Frigate `eufy_bridge_mask_*` sync, `/api/masks*`, `/ui/masks`,
`src/domain/mask-states.js`, `src/detection/{tracker,mask-matching,box-store,geometry,guards}.js`,
`src/detection/{scene-change-gate,probe-runner}.js`, `src/detection/locators/*`, `src/detection/ui/mask-ui.js`, or
`src/overlay/privacy-*.js`.
Related: [ACCEPTANCE.md](ACCEPTANCE.md) (`AT-17`, `AT-18`, `AT-20`), [config-modes.md](config-modes.md),
[status-card-and-hud.md](status-card-and-hud.md), [PERFORMANCE.md](PERFORMANCE.md) (`PT-35`, `PT-36`).

## 1. Overview & Pipeline Guarantees

Portable/PTZ cameras (such as direct `rtsp_url` Eufy Baby `E20`/`E21` monitors) move out of static Frigate polygons on
pan/tilt, and expanding Frigate's `objects.mask` downward to hide elevated TV actors can suppress people below.

Release 1 provides self-contained Layer 1 `YUV420p` privacy masking; Release 2 adds an **experimental** Layer 2 external
`HTTP` detector (`detector: "http"`):

- **Zero overhead when disabled:** Cameras with no `privacy_masks` (or `mask_tracking: {enabled: false}`) allocate no
  tracker, keep the zero-copy live path (`renderLiveFrameWithCard() === rawFrame` when `card_show_on_live` is `false`),
  and never load `onnxruntime-web` unless a camera uses `onnx`, `hybrid`, or HTTP `fallback_detector: "onnx"`.
- **Clean `lastFrame` invariant:** `FramePipeline.lastFrame` and `/config/cache/*.jpg` keep uncovered raw frames so the
  scene-change gate, detectors, and `/api/masks/:camera/snapshot.jpg` inspect the real scene while `RTSP` streams and
  sleeping cards display covers.
- **Cold-start persistence (`PersistedBoxStore` in `src/detection/box-store.js`):** Locked boxes/polygons save
  atomically to `BRIDGE_CACHE_DIR/<stem>_privacy_masks.json` keyed by a SHA-256 fingerprint (`id`, `target`, `detector`,
  `approx_box`, `polygon`, `search_scope`, `max_instances`). Matching entries restore before initial sleeping cards
  render; mismatches fall back to hints or probe.

## 2. Detector Backends (`static`, `scene_shift`, `onnx`, `hybrid`, `http`)

Every `privacy_masks[]` entry resolves its detector in order:
`mask.detector -> camera.mask_tracking.detector -> root.mask_tracking.detector -> target` (`"static"` for
`target: "region"`, `"onnx"` for semantic targets such as `"tv"` or `"laptop"`).

| Detector       | Dependencies & RAM                 | Target Types                         | Pan / Relocation Support       | Typical Use Case                                        |
| :------------- | :--------------------------------- | :----------------------------------- | :----------------------------- | :------------------------------------------------------ |
| `static`       | Zero ML deps (`0 MB`)              | `region` (`approx_box` or `polygon`) | None (fixed shape)             | Fixed camera masking an angled window or sidewalk       |
| `scene_shift`  | Pure-JS Sobel edges (`< 2 MB`)     | `region` (`approx_box` or `polygon`) | Small/medium shifts (`<= 40%`) | Non-COCO shapes (mirror, window, crib) on bumped mounts |
| `onnx`         | Built-in WASM SIMD (`0 -> ~213MB`) | COCO-80 (`tv`, `laptop`, etc.)       | Full PTZ pan/tilt & relocation | Offline auto-tracking TVs/monitors on portable cameras  |
| `hybrid`       | `scene_shift` + `onnx` (`~213MB`)  | COCO-80 (`tv`, `laptop`, etc.)       | Pan/tilt + TV-off/IR stability | Best-of-both TV tracking across pans and dark rooms     |
| `http` _(exp)_ | External HTTP sidecar (`< 1 MB`)   | Any free-text prompt (non-`region`)  | Full PTZ pan/tilt & relocation | Experimental open-vocab (`YOLO-World`) / local VLM      |

### How the Tracking FSM Works

`MASK_TRACKER_STATES`, `MASK_BOX_STATUSES`, and `SCENE_GRID_*` (`48x27`) live in `src/domain/mask-states.js`.

1. **Mask-excluded scene-change gate (`48x27`):** Runs on clean luma frames each tick, excluding active masks so TV
   flicker never trips camera-motion detection (`STABLE`).
2. **Hold on pan (`STABLE -> MOVING -> SETTLING -> PROBING`):** When `>= 25%` of unmasked cells shift (or drift from
   the lock reference), the tracker enters `MOVING`, pre-warms `onnx`, holds covers for `settle_secs` (`2s`), then runs
   one async probe and snaps cleanly.
3. **Periodic vs. event-driven probing (`probe_interval_secs`):** Defaults to `5s` (`1..3600`). Setting `0` disables
   periodic `STABLE` polling (matching `worker_idle_unload_secs: 0`), probing only on startup lock, settled
   `scene_change`/`scene_drift`, and manual `POST /api/masks/:cam/probe`. When `0`, active `GRACE` still retries every
   `5s` until lock/clear and detector outages retry every `60s` until one clean probe locks `_lockRefLuma`.
4. **Dark-IR hold & `miss_threshold` clear:** Uniform brightness drops (lights off / IR) keep pose unchanged (`missCount
= 0`). Masks enter `GRACE` and clear (`CLEARED`) only after a confirmed pose change plus `miss_threshold` (`3`) empty
   probes.
5. **Multi-instance & shape guards (`mask-matching.js`, `guards.js`):** `max_instances: 1` picks the best match (nearest
   locked box, `approx_box`, then score); `0` tracks all (`1..20`). `max_aspect_ratio_drift` (`1.8`) and
   `max_area_ratio_drift` (`2.8`; `0` disables) reject wild `onnx`/`hybrid`/`http` shapes vs `approx_box`/`polygon`.
6. **Monochrome IR guards (`ir_mode`, `ir_confidence_boost`):** A `16x16` chroma sampler detects IR frames. For
   `onnx`/`hybrid`, `ir_mode` selects `"boost"` (default, `+0.15`), `"scene_shift"`, `"hold"`, or `"off"`.
7. **`hybrid` arbitration & startup logs:** Runs `scene_shift` and `onnx` together, preferring `onnx` on agreement or
   high confidence, falling back to `scene_shift` when a TV is off/glared, and rebasing daylight edges on confirmed
   matches. Startup logs active mask configs and cache status at `INFO`.

### Built-In Layer 1 ONNX Worker & `BRIDGE_MASK_MODEL_PATH`

- **Packaged model & lazy worker:** Ships SHA-256-verified Apache-2.0 `nanodet-plus-m_416.onnx` with a pruned 29-file
  `onnxruntime-web` WASM SIMD runtime at `/app/models/nanodet-plus-m_416.onnx`. One shared `child_process.fork()` worker
  serves all `onnx`/`hybrid` cameras sequentially without blocking `15 fps` video or `64 ms` audio, exiting after
  `worker_idle_unload_secs` (`300s` default; `0` keeps loaded) to reclaim `~201-213 MB`.
- **Custom override (`BRIDGE_MASK_MODEL_PATH`):** Mount a compatible NanoDet-Plus-m `416` `.onnx` (`data`
  `[1, 3, 416, 416]` BGR letterbox -> `output` `[1, 3598, 112]` COCO-80) and set `BRIDGE_MASK_MODEL_PATH` in Compose:

```yaml
environment:
  BRIDGE_MASK_MODEL_PATH: /config/models/custom-nanodet.onnx
volumes:
  - ./models:/config/models:ro
```

### Example Layer 1 `config.yaml` Setups

A non-empty `privacy_masks` list auto-enables tracking (`mask_tracking` is optional for tuning or `enabled: false`):

```yaml
card_frigate_mask: true # status card mask (eufy_bridge_card)
mask_tracking:
  probe_interval_secs: 5 # 1-3600s periodic polling; 0 = scene-change only when stable
  settle_secs: 2
  miss_threshold: 3
  worker_idle_unload_secs: 300
cameras:
  - name: nursery_cam
    mode: rtsp
    rtsp_url: rtsp://192.0.2.20:554/live0
    privacy_masks:
      - id: living_tv
        target: tv # auto-infers detector: onnx, cover: frost
        approx_box: [0.55, 0.15, 0.35, 0.35]
        frigate_mask: motion
        frigate_bottom_pad: 0.05
  - name: patio_cam
    serial: SN0000000001
    mode: rtsp
    mask_tracking: {detector: scene_shift, probe_interval_secs: 10, settle_secs: 3}
    privacy_masks:
      - id: neighbor_window
        target: region
        polygon: [[0.02, 0.08], [0.26, 0.05], [0.24, 0.36], [0.02, 0.38]]
        cover: black
        frigate_mask: both
```

### Arbitrary N-Point Polygons (`polygon`)

Any `privacy_masks[]` entry accepts `polygon` (`>= 3` normalized `[x, y]` pairs in `[0, 1]` with non-zero area):

- **Bounds & tracking:** Auto-derives `approx_box` when omitted. `static` keeps exact vertices, `scene_shift` translates
  by `(dx, dy)` clamped to `[0, 1]`, and `onnx`/`hybrid`/`http` affinely project the normalized shape into each detected
  box with outward `padding`.
- **Scanline covers & Frigate sync:** `black`, `frost`, and `pixelate` paint strictly inside precomputed even-odd
  scanline spans (convex or concave), `debug_overlay` strokes polygon edges, and Frigate receives exact `x1,y1,...`
  vertices (`coverPolygon` for `motion`, `frigatePolygon` with `frigate_bottom_pad` for `objects`).

## 3. In-Stream Cover Styles & Paint Order

Covers paint in place via `src/overlay/privacy-painter.js`, `privacy-frost.js`, and `privacy-geometry.js` (calibration
chrome in `privacy-debug.js`) in pre-allocated BT.709 `tv` `YUV420p` buffers (`PT-35`: `< 0.5 ms` frost on `500x302`,
`0` GCs):

| `cover`    | Rendering Behavior                                                             | Best For                                               |
| :--------- | :----------------------------------------------------------------------------- | :----------------------------------------------------- |
| `frost`    | Default. `8x` strided downsample, 2-pass blur, Smoked Obsidian tint + EMA damp | Glassy TV/window cover with low flicker and bitrate    |
| `black`    | Row-wise BT.709 limited-range black (`Y=16, U=128, V=128`)                     | Zero Frigate motion inside box, minimal H.264 bitrate  |
| `pixelate` | `16x16` luma / `8x8` chroma block average                                      | Hides faces/actors while preserving ambient light cues |
| `none`     | No pixels modified (use with `frigate_mask` and/or `debug_overlay`)            | Testing alignment or Frigate-only polygon masking      |

- **Paint order & sleep screens:** Live frames and sleeping `sleep_screen: "snapshot"` cards always paint
  `privacy covers -> debug overlay (if active) -> StatusCard` so corner cards stay unobstructed. Solid `"black"` and
  `"slate"` sleep screens skip covers and debug overlays.

## 4. Dynamic Frigate Mask Sync (`eufy_bridge_mask_*` vs `card_frigate_mask`)

Independent of `card_frigate_mask` (which manages only `eufy_bridge_card`):

- **Per-mask target (`frigate_mask`):** `none` (default), `motion`, `objects`, or `both`. `objects` expands downward by
  `frigate_bottom_pad` (`0..0.5`) while `motion.mask` stays tight to `coverBox`/`coverPolygon`.
- **Keys, anti-churn & cleanup:** Writes `eufy_bridge_mask_<id>` (`_2`, `_3` for multi-instance) via
  `PUT /api/config/set` (`requires_restart: 0`) only on `>= 2.5%` edge move or `IoU < 0.92` (max once per `15s` per
  camera), and deletes only orphaned `eufy_bridge_mask_*` keys (`""`) without touching user masks or `eufy_bridge_card`.

## 5. `/ui/masks` Box Picker, Bearer Auth & `/api/masks*` HTTP API

The built-in HTTP server (`BRIDGE_HTTP_PORT`, default `8080`) exposes a read-only visual picker and JSON API:

| Method & Path                                   | Auth (`BRIDGE_HTTP_TOKEN`) | Purpose & Responses                                                                                      |
| :---------------------------------------------- | :------------------------: | :------------------------------------------------------------------------------------------------------- |
| `GET`/`HEAD /ui/masks` (`styles.css`, `app.js`) |  Open (static UI assets)   | Zero-dep HTML5 `<canvas>` box picker with strict CSP (contains zero camera names, snapshots, or tokens)  |
| `GET`/`HEAD /api/masks`                         |  Bearer required when set  | `200` JSON status (`state`, `masks`, `candidates`, `hints`, `backends`, `frigate_sync`, `debug_overlay`) |
| `GET`/`HEAD /api/masks/:cam/snapshot.jpg`       |  Bearer required when set  | `200` clean on-demand JPEG from `lastFrame` (`503` `SNAPSHOT_UNAVAILABLE` if absent)                     |
| `POST /api/masks/:cam/probe`                    |  Bearer required when set  | `200` runs immediate probe (`422` `UNSUPPORTED_OPERATION` if masks disabled on camera)                   |
| `POST /api/masks/:cam/debug`                    |  Bearer required when set  | `200` sets `mode` (`off\|outline\|grid\|full`) and `ttl_secs` (`0..86400`, default `600`)                |

### Using `/ui/masks` & CLI

1. Open `http://127.0.0.1:8080/ui/masks`. If `BRIDGE_HTTP_TOKEN` is set, `/api/masks` returns `401` and prompts for a
   Bearer token stored only in `sessionStorage`.
2. Pick a camera, use **Box** (drag to draw/move/resize) or **Polygon** (click `>= 3` points, close via first
   point/double-click/`Enter`, drag handles, double-click edge to add, right-click/`Alt`+click to remove), or click
   **Load Configured** and copy the read-only YAML snippet into `config.yaml`.
3. Use **Probe Now**, **Auto probe**, candidate previews, or **Apply Debug** (`off`/`outline`/`grid`/`full`).

```bash
curl -H "Authorization: Bearer changeme" "http://127.0.0.1:8080/api/masks"
curl -X POST -H "Authorization: Bearer changeme" "http://127.0.0.1:8080/api/masks/nursery_cam/probe"
curl -X POST -H "Authorization: Bearer changeme" -H "Content-Type: application/json" -d '{"mode":"outline","ttl_secs":600}' "http://127.0.0.1:8080/api/masks/nursery_cam/debug"
```

## 6. In-Feed `debug_overlay` Calibration

Configure `mask_tracking.debug_overlay` in YAML or toggle it temporarily via `POST /api/masks/:camera/debug` (default
`ttl_secs: 600` auto-expires after 10 minutes and re-renders sleeping cards clean so debug chrome never burns into
overnight recordings):

| Mode      | What Is Painted Beneath `StatusCard`                                                                    |
| :-------- | :------------------------------------------------------------------------------------------------------ |
| `off`     | Default. Zero debug chrome drawn.                                                                       |
| `outline` | `2px` box outlines, compact `id [x,y,w,h] score DET STATUS` labels, `approx_box` corner L's, state pill |
| `grid`    | `outline` plus a `10x10` normalized coordinate ruler (`0.1..0.9`) along X and Y                         |
| `full`    | `grid` plus subtle amber markers on changed `48x27` scene-change tiles to verify TV flicker exclusion   |

Visual state indicators use non-Frigate colors (`debug_color: yellow | magenta | cyan`, default `yellow`):

- **Solid primary color (`LOCK` / `PROV`):** Locked or provisional box.
- **Dashed amber-orange (`STTL`):** Camera moving, settling, or probe in flight (top-center pill shows `MASK:MOVING`,
  `MASK:SETTLE 1.4s`, or `MASK:PROBE`).
- **Dashed magenta (`GRACE`):** Temporarily unseen after a confirmed pose change while counting toward `miss_threshold`.
- **Soft slate corner L's:** Configured `approx_box` hint from `config.yaml`.

## 7. Experimental Layer 2 External HTTP Detector (`http`)

> [!WARNING]
> **Experimental:** Layer 2 external `HTTP` detection (`detector: "http"`, `fallback_detector`,
> `BRIDGE_MASK_DETECTOR_*`) and the example sidecars under `deploy/examples/mask-detector/` are experimental and may
> change between releases.

Use `detector: "http"` to delegate settled probes to an external `HTTP` service for open-vocabulary prompts (such as
`"television screen"`, `"wall mirror"`, or `"bedroom window"`) without adding ML dependencies to the bridge image.
`target: "region"` cannot use `detector: "http"` (rejected at startup; use `"static"` or `"scene_shift"`).

### Environment Variables & `fallback_detector`

Configure endpoints via env vars only (rejected in `config.yaml`; `GET /api/config` masks URL credentials as `***` and
reports token presence as a boolean):

| Variable                          | Default | Valid Values               | Meaning                                                                             |
| :-------------------------------- | :-----: | :------------------------- | :---------------------------------------------------------------------------------- |
| `BRIDGE_MASK_DETECTOR_URL`        |    -    | `http://...` / `https://`  | External v1 `POST` endpoint or OpenAI-compatible base URL (`http://.../v1`)         |
| `BRIDGE_MASK_DETECTOR_MODEL`      |    -    | Model ID without spaces    | When set, calls `<URL>/chat/completions` directly (OpenAI VLM mode; no sidecar)     |
| `BRIDGE_MASK_DETECTOR_TOKEN`      |    -    | Token without whitespace   | Optional `Authorization: Bearer <token>` (or API key in OpenAI VLM mode)            |
| `BRIDGE_MASK_DETECTOR_TIMEOUT_MS` | `5000`  | `100 - 60000` (integer ms) | Per-probe `AbortSignal.timeout()` ceiling (raise to `15000`-`25000` for local VLMs) |

- **Direct OpenAI VLM (`BRIDGE_MASK_DETECTOR_MODEL` set):** Zero extra containers. Point `BRIDGE_MASK_DETECTOR_URL` at
  `Ollama`/`oMLX`/`vLLM`/`llama.cpp` (e.g. `http://192.0.2.30:11434/v1`) with `BRIDGE_MASK_DETECTOR_MODEL` (e.g.
  `qwen3-vl:8b`). Sends `reasoning_effort: "none"` and `max_tokens: 512`, prompts in `0..1000` `bbox_2d` with soft pan
  hints, and accepts `label`/empty `id`.
- **Custom `POST /detect` sidecar (default):** Calls the v1 JSON contract below for dedicated detectors (`YOLO-World`,
  `YOLOE`, `Grounding DINO`, `Florence-2`) or custom preprocessing.
- **Probe logs:** Summary at `INFO` on lock, change, or recovery and `DEBUG` steady-state; raw VLM snippets log at
  `DEBUG` on dropped entries or missed masks.

Set `mask_tracking.fallback_detector` (globally or per camera) to control outage behavior (timeout, non-2xx, malformed
JSON, or missing URL):

- **`"none"` _(default)_:** Fail-safe hold. Emits one episode-gated `[WARN]` (`[INFO]` on recovery), keeps covers and
  the lock reference so post-outage pans snap on recovery, and never loads ONNX.
- **`"onnx"`:** Lazily initializes the shared Layer 1 ONNX worker only when configured and routes failed HTTP probes to
  it (COCO targets such as `"tv"` or `"laptop"`).
- **`"scene_shift"`:** Routes failed HTTP probes to Sobel edge registration rebased only onto accepted HTTP boxes.

```yaml
# config.yaml (experimental Layer 2 setup)
cameras:
  - name: playroom_cam
    mode: rtsp
    rtsp_url: rtsp://192.0.2.21:554/live0
    mask_tracking:
      detector: http # experimental Layer 2 external HTTP backend
      fallback_detector: none # none (default) | onnx | scene_shift
      settle_secs: 2.5
    privacy_masks:
      - id: wall_tv
        target: television screen
        cover: frost
        frigate_mask: motion
      - id: hallway_mirror
        target: wall mirror
        approx_box: [0.05, 0.1, 0.18, 0.55]
        cover: black
```

### v1 HTTP JSON Contract (`POST $BRIDGE_MASK_DETECTOR_URL`)

The bridge encodes the clean `YUV420p` frame asynchronously to JPEG and sends `Content-Type: application/json`,
`Accept: application/json`, and optional `Authorization: Bearer <token>`:

```json
{
  "version": 1,
  "camera": "playroom_cam",
  "width": 1280,
  "height": 720,
  "image_jpeg_base64": "<base64 JPEG of clean raw frame>",
  "targets": [
    {"id": "wall_tv", "target": "television screen", "approx_box": null, "min_confidence": 0.4},
    {"id": "hallway_mirror", "target": "wall mirror", "approx_box": [0.05, 0.1, 0.18, 0.55], "min_confidence": 0.4}
  ]
}
```

Respond with `200 OK` JSON containing `[x, y, w, h]` boxes in `[0, 1]` (clamped within `[-0.5, 1.5]`; malformed entries
fail the response so masks hold):

```json
{
  "version": 1,
  "model": "yolov8s-worldv2.pt",
  "inference_ms": 84,
  "detections": [
    {"id": "wall_tv", "target": "television screen", "box": [0.541, 0.162, 0.338, 0.326], "score": 0.89},
    {"target": "wall mirror", "box": [0.048, 0.105, 0.175, 0.54], "score": 0.76}
  ]
}
```

Each detection must include `box` (`[x, y, w, h]` with positive `w`/`h`), `score` (`0..1`), and at least `id` or
`target` (if `id` is omitted, the bridge matches by `target` and proximity to the last box / `approx_box`).

### Runnable Experimental Sidecar Tutorial

For non-VLM open-vocab detectors, a rootless (`USER 65532`) sidecar (`Dockerfile`, Compose, Quadlet) lives under
`deploy/examples/mask-detector/`:

- **[`yoloworld-fastapi`](../deploy/examples/mask-detector/yoloworld-fastapi/README.md):** FastAPI + `YOLO-World`
  detector (`~50-150 ms` GPU; AGPL-3.0 upstream weights installed by you, never bundled in the MIT bridge). For
  OpenAI-compatible VLMs (`Ollama`/`oMLX`/`vLLM`/`llama.cpp`), use `BRIDGE_MASK_DETECTOR_MODEL` above without a sidecar.
