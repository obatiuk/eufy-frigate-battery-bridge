# Dynamic Privacy Masks & Auto Object Tracking

Read when: configuring or debugging `mask_tracking`, `privacy_masks`, `BRIDGE_MASK_MODEL_PATH`, in-stream covers,
dynamic Frigate `eufy_bridge_mask_*` sync, `/api/masks*`, `/ui/masks`, or `src/domain/privacy-mask.js`,
`src/overlay/privacy-painter.js`, `src/services/mask-detector/*`, and `src/services/mask-ui.js`.
Related: [ACCEPTANCE.md](ACCEPTANCE.md) (`AT-17`, `AT-18`, `AT-20`), [config-modes.md](config-modes.md),
[status-card-and-hud.md](status-card-and-hud.md), [PERFORMANCE.md](PERFORMANCE.md) (`PT-35`, `PT-36`).

## 1. Overview & Pipeline Guarantees

Portable and pan-tilt cameras (such as direct `rtsp_url` Eufy Baby `E20`/`E21` monitors) move out of static Frigate
mask polygons whenever the lens pans or tilts. Elevated TVs also suffer from Frigate's bottom-center `objects.mask`
trade-off: expanding an object mask downward to hide TV actors can suppress real people standing below the screen.

Release 1 provides self-contained Layer 1 privacy masking directly in the bridge's `YUV420p` pipeline:

- **Zero overhead when disabled:** Cameras with no `privacy_masks` (or `mask_tracking: {enabled: false}`) allocate no
  tracker, keep the zero-copy live frame path (`renderLiveFrameWithCard() === rawFrame` when `card_show_on_live` is
  `false`), and never load `onnxruntime-web` or spawn a worker when no camera uses `detector: "onnx"` or `"hybrid"`.
- **Clean `lastFrame` invariant:** `FramePipeline.lastFrame` and saved `/config/cache/*.jpg` snapshots always store the
  uncovered raw frame. The scene-change gate, off-thread detector, and `/api/masks/:camera/snapshot.jpg` always inspect
  the real scene while the outgoing `RTSP` stream and sleeping snapshot cards display painted covers.
- **Cold-start persistence:** Locked boxes and polygons persist atomically to
  `BRIDGE_CACHE_DIR/<stem>_privacy_masks.json` keyed by a SHA-256 fingerprint of each camera's mask definitions (`id`,
  `target`, `detector`, `approx_box`, `polygon`, `search_scope`, `max_instances`). On restart, matching boxes and
  polygons restore before the initial sleeping cards render; mismatched fingerprints fall back to provisional
  `approx_box`/`polygon` (if configured) or wait for the first probe.

## 2. Layer 1 Detectors (`static`, `scene_shift`, `onnx`, `hybrid`)

Every `privacy_masks[]` entry resolves its detector in order:
`mask.detector -> camera.mask_tracking.detector -> root.mask_tracking.detector -> target` (`"static"` for
`target: "region"`, `"onnx"` for semantic targets such as `"tv"` or `"laptop"`).

| Detector      | Dependencies & RAM                 | Target Types                         | Pan / Relocation Support       | Typical Use Case                                        |
| :------------ | :--------------------------------- | :----------------------------------- | :----------------------------- | :------------------------------------------------------ |
| `static`      | Zero ML deps (`0 MB`)              | `region` (`approx_box` or `polygon`) | None (fixed shape)             | Fixed camera masking an angled window or sidewalk       |
| `scene_shift` | Pure-JS Sobel edges (`< 2 MB`)     | `region` (`approx_box` or `polygon`) | Small/medium shifts (`<= 40%`) | Non-COCO shapes (mirror, window, crib) on bumped mounts |
| `onnx`        | Built-in WASM SIMD (`0 -> ~213MB`) | COCO-80 (`tv`, `laptop`, etc.)       | Full PTZ pan/tilt & relocation | Offline auto-tracking TVs/monitors on portable cameras  |
| `hybrid`      | `scene_shift` + `onnx` (`~213MB`)  | COCO-80 (`tv`, `laptop`, etc.)       | Pan/tilt + TV-off/IR stability | Best-of-both TV tracking across pans and dark rooms     |

### How the Tracking FSM Works

1. **Mask-excluded scene-change gate (`48x27`):** Runs on clean luma frames every housekeeping tick, excluding active
   masked rectangles so flashing TV video never trips camera-motion detection (`STABLE`).
2. **Hold on pan (`STABLE -> MOVING -> SETTLING -> PROBING`):** When `>= 25%` of unmasked cells shift structurally, the
   tracker enters `MOVING`, pre-warms the `onnx` worker, and holds existing covers in place. Once the scene stops
   moving, it waits `settle_secs` (`2s` default) before dispatching one async off-thread probe and snapping to the new
   box.
3. **Dark-IR hold & `miss_threshold` clear:** Uniform brightness/contrast drops (lights off / monochrome IR) do not
   register as a structural pose change, so locked boxes stay held (`missCount = 0`) even if an OFF TV drops below
   `min_confidence`. A mask only enters `GRACE` and clears (`CLEARED`) after a confirmed background pose change plus
   `miss_threshold` (`3` default) consecutive zero-detection probes.
4. **Multi-instance matching & shape guards:** `max_instances: 1` (default) selects the single best detection (nearest
   previous locked box, then nearest `approx_box`, then highest confidence). Set `max_instances: 0` for all matches or
   `N` (`1..20`). When `approx_box`/`polygon` is set on `onnx`/`hybrid` masks, `max_aspect_ratio_drift` (`1.8` default)
   and `max_area_ratio_drift` (`2.8` default; `0` disables either) reject wild false-positive shapes.
5. **Monochrome IR night-vision guards (`ir_mode`, `ir_confidence_boost`):** A zero-allocation `16x16` chroma sampler
   detects monochrome IR frames automatically. For `onnx`/`hybrid` masks, `ir_mode` controls night behavior: `"boost"`
   (default, raises `min_confidence` by `ir_confidence_boost`, `0.15` default), `"scene_shift"` (switches to Sobel edge
   tracking), `"hold"` (skips ONNX and keeps locked boxes), or `"off"` (no IR adjustment).
6. **`hybrid` arbitration & startup logs:** `detector: "hybrid"` runs `scene_shift` and `onnx` together, preferring
   `onnx` when it agrees with `scene_shift` or clears a strong confidence margin, falling back to `scene_shift` when a
   TV is off or glared, and rebasing the daylight edge reference on confirmed matches. On startup, the bridge logs each
   camera's active mask configuration and cache restore status at `INFO` level.

### Built-In Layer 1 ONNX Worker & `BRIDGE_MASK_MODEL_PATH`

- **Packaged model:** The container image ships Apache-2.0 `nanodet-plus-m_416.onnx` (SHA-256 verified at build time)
  with a pruned 29-file `onnxruntime-web` WASM SIMD runtime under `/app/models/nanodet-plus-m_416.onnx`.
- **Isolated lazy subprocess:** One shared `child_process.fork()` worker serves all `onnx` and `hybrid` cameras
  sequentially so multi-camera setups never multiply WASM memory and inference never blocks the `15 fps` video or
  `64 ms` audio loops.
- **Full idle memory reclamation:** After `worker_idle_unload_secs` (`300s` default; `0` keeps loaded) with no probes,
  the worker exits cleanly so the OS reclaims its `~201-213 MB` WASM linear memory.
- **Custom model override (`BRIDGE_MASK_MODEL_PATH`):** Mount a compatible NanoDet-Plus-m `416` `.onnx` file (input
  `"data"` `[1, 3, 416, 416]` BGR centered letterbox, output `"output"` `[1, 3598, 112]` COCO-80) and point
  `BRIDGE_MASK_MODEL_PATH` to it in `docker-compose.yml`:

```yaml
environment:
  BRIDGE_MASK_MODEL_PATH: /config/models/custom-nanodet.onnx
volumes:
  - ./models:/config/models:ro
```

### Example `config.yaml` Setups

Adding a non-empty `privacy_masks` list auto-enables tracking on that camera (`mask_tracking` is optional for tuning or
disabling via `enabled: false`):

```yaml
card_frigate_mask: true # status card mask (eufy_bridge_card)
mask_tracking: # optional shared defaults across cameras
  probe_interval_secs: 5
  settle_secs: 2
  miss_threshold: 3
  worker_idle_unload_secs: 300

cameras:
  # 1. Built-in Layer 1 ONNX: tracks a TV across full PTZ pans
  - name: nursery_cam
    mode: rtsp
    rtsp_url: rtsp://192.0.2.20:554/live0
    privacy_masks:
      - id: living_tv
        target: tv # auto-infers detector: onnx, cover: frost
        approx_box: [0.55, 0.15, 0.35, 0.35] # optional tie-breaker hint
        search_scope: full_frame # full_frame (PTZ-safe) | hint_region (fixed cam)
        min_confidence: 0.4
        max_instances: 1
        cover: frost # none | black | frost | pixelate
        frigate_mask: motion # none | motion | objects | both
        padding: 0.04
        frigate_bottom_pad: 0.05 # extra bottom pad when frigate_mask includes objects

  # 2. Zero-ML Sobel edge shift: tracks a non-COCO window across mount bumps
  - name: patio_cam
    serial: SN0000000001
    mode: rtsp
    mask_tracking:
      detector: scene_shift
      probe_interval_secs: 10
      settle_secs: 3
    privacy_masks:
      - id: neighbor_window
        target: region
        approx_box: [0.02, 0.08, 0.24, 0.30]
        cover: black
        frigate_mask: both

  # 3. Fixed static arbitrary N-point polygon privacy zone (zero probing)
  - name: driveway_cam
    serial: SN0000000002
    mode: backfill
    privacy_masks:
      - id: angled_window
        target: region # auto-infers detector: static; derives approx_box from polygon bounds
        polygon:
          - [0.02, 0.08]
          - [0.26, 0.05]
          - [0.24, 0.36]
          - [0.02, 0.38]
        cover: black
        frigate_mask: none
```

### Arbitrary N-Point Polygons (`polygon`)

Any `privacy_masks[]` entry can specify `polygon` (an array of `>= 3` normalized `[x, y]` coordinate pairs inside
`[0, 1]` with non-zero area) instead of or alongside `approx_box`:

- **Auto bounding box:** When `polygon` is provided without `approx_box`, the bridge derives `approx_box` from the
  polygon's enclosing bounding box automatically.
- **Detector shape preservation:** `static` keeps exact vertices, `scene_shift` translates all vertices by `(dx, dy)`
  clamped to `[0, 1]`, and `onnx`/`hybrid` affinely project the polygon's normalized shape into each detected bounding
  box with outward `padding`.
- **Zero-allocation scanline covers & native Frigate sync:** `black`, `frost`, and `pixelate` paint strictly inside
  precomputed even-odd scanline spans (supporting both convex and concave polygons while keeping outside pixels
  untouched), `debug_overlay` strokes the actual polygon edges, and Frigate receives the exact `x1,y1,x2,y2,...`
  coordinates (`motion.mask` uses `coverPolygon`; `objects.mask` uses `frigatePolygon` with downward
  `frigate_bottom_pad`).

## 3. In-Stream Cover Styles & Paint Order

All covers run in place in `src/overlay/privacy-painter.js` using pre-allocated buffers in limited-range BT.709 `tv`
`YUV420p` (`PT-35` verifies `< 0.5 ms` frost cost on a `500x302` box with `0` GCs):

| `cover`    | Rendering Behavior                                                             | Best For                                               |
| :--------- | :----------------------------------------------------------------------------- | :----------------------------------------------------- |
| `frost`    | Default. `8x` strided downsample, 2-pass blur, Smoked Obsidian tint + EMA damp | Glassy TV/window cover with low flicker and bitrate    |
| `black`    | Row-wise BT.709 limited-range black (`Y=16, U=128, V=128`)                     | Zero Frigate motion inside box, minimal H.264 bitrate  |
| `pixelate` | `16x16` luma / `8x8` chroma block average                                      | Hides faces/actors while preserving ambient light cues |
| `none`     | No pixels modified (use with `frigate_mask` and/or `debug_overlay`)            | Testing alignment or Frigate-only polygon masking      |

- **Paint order:** Both live frames and sleeping `sleep_screen: "snapshot"` cards always paint in strict order:
  `privacy covers -> debug overlay (if active) -> StatusCard`. Corner status cards stay unobstructed even when a masked
  object sits behind a corner.
- **Solid sleep screens:** When `sleep_screen` is `"black"` or `"slate"`, privacy covers and debug overlays are skipped
  on sleeping cards because no camera image is shown.

## 4. Dynamic Frigate Mask Sync (`eufy_bridge_mask_*` vs `card_frigate_mask`)

Privacy mask synchronization in Frigate is independent of `card_frigate_mask` (which manages only `eufy_bridge_card` for
the corner status card):

- **Per-mask target (`frigate_mask`):** Set `none` (default), `motion`, `objects`, or `both`. When `objects` or `both`
  is selected, the `objects` polygon expands downward by `frigate_bottom_pad` (`0..0.5`) to cover Frigate's
  bottom-center bounding-box check while keeping `motion.mask` tight to `coverBox` / `coverPolygon`.
- **Key naming:** Single instances write `eufy_bridge_mask_<id>`; additional multi-instance matches append `_2`, `_3`,
  and so on.
- **Anti-churn guards:** Updates push via `PUT /api/config/set` (`requires_restart: 0`) only when a box moves by
  `>= 2.5%` on any edge or `IoU < 0.92`, rate-limited to at most once every `15s` per camera.
- **Safe orphan cleanup:** When a mask clears, is removed from `config.yaml`, or switches to `frigate_mask: "none"`, the
  bridge deletes only orphaned `eufy_bridge_mask_*` keys (`""`) and never modifies user-defined masks or
  `eufy_bridge_card`.

## 5. `/ui/masks` Box Picker, Bearer Auth & `/api/masks*` HTTP API

The built-in HTTP server (`BRIDGE_HTTP_PORT`, default `8080`) exposes a read-only visual picker and JSON API:

| Method & Path                                   | Auth (`BRIDGE_HTTP_TOKEN`) | Purpose & Responses                                                                                      |
| :---------------------------------------------- | :------------------------: | :------------------------------------------------------------------------------------------------------- |
| `GET`/`HEAD /ui/masks` (`styles.css`, `app.js`) |  Open (static UI assets)   | Zero-dep HTML5 `<canvas>` box picker with strict CSP (contains zero camera names, snapshots, or tokens)  |
| `GET`/`HEAD /api/masks`                         |  Bearer required when set  | `200` JSON status (`state`, `masks`, `candidates`, `hints`, `backends`, `frigate_sync`, `debug_overlay`) |
| `GET`/`HEAD /api/masks/:cam/snapshot.jpg`       |  Bearer required when set  | `200` clean on-demand JPEG from `lastFrame` (`503` `SNAPSHOT_UNAVAILABLE` if absent)                     |
| `POST /api/masks/:cam/probe`                    |  Bearer required when set  | `200` runs immediate probe (`422` `UNSUPPORTED_OPERATION` if masks disabled on camera)                   |
| `POST /api/masks/:cam/debug`                    |  Bearer required when set  | `200` sets `mode` (`off\|outline\|grid\|full`) and `ttl_secs` (`0..86400`, default `600`)                |

### Using `/ui/masks`

1. Open `http://127.0.0.1:8080/ui/masks` in a browser. If `BRIDGE_HTTP_TOKEN` is set, `/api/masks` returns `401`
   (`UNAUTHORIZED`, `WWW-Authenticate: Bearer`) and the page displays a Bearer token bar stored only in `sessionStorage`
   for both JSON calls and authenticated snapshot blob fetches.
2. Select a camera to view its clean snapshot with yellow live tracked masks and slate dashed configured hints.
3. Switch between **Box** and **Polygon** modes above the canvas:
   - **Box mode:** drag empty canvas space to draw cyan rectangles, drag inside a box to move it, or drag its 4 corners
     or 4 edges to resize in place.
   - **Polygon mode:** click to place `>= 3` vertices, then click the first vertex, double-click, or press `Enter` to
     close (`Escape` cancels). Drag any vertex handle to reshape, drag inside the polygon to move it, double-click an
     edge to insert a vertex, or right-click / `Alt`+click a vertex to remove it (when `> 3` vertices).
   - Click **Load Configured** to pull existing configured `polygon` and `approx_box` masks into the editor. Copy the
     generated read-only `privacy_masks:` YAML snippet, paste it into `config.yaml`, and restart the bridge.
4. Use **Probe Now** (or toggle **Auto probe** for periodic polling while adjusting a camera), inspect live tracked
   masks, sub-threshold candidate previews, and Frigate sync state, or pick a debug mode (`off`, `outline`, `grid`,
   `full`) and click **Apply Debug** to verify alignment live.

### CLI Examples

```bash
curl -H "Authorization: Bearer changeme" "http://127.0.0.1:8080/api/masks"
```

```bash
curl -X POST -H "Authorization: Bearer changeme" "http://127.0.0.1:8080/api/masks/nursery_cam/probe"
```

```bash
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
