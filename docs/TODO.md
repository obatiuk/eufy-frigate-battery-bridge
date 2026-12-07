# TODO

## Open

Work order inside each section is suggested priority. Follow strict TDD (`Red -> Green -> make check`) for every code
item and never weaken a locked `AT-*` test. Cite functions and classes, not line numbers (they drift); find them with
`grep`.

## Dynamic Privacy Masks & Auto Object Tracking (`R-24`)

### Release 1 - Self-Contained Layer 1

- [ ] `M0` Run Apache-2.0 ONNX bake-off (`YOLOX-Nano` vs `NanoDet-Plus-m` on `onnxruntime-web` WASM SIMD) across
      daytime, monochrome IR night-vision, and turned-off TV frames; lock SHA-256-verified model URL for
      `deploy/Dockerfile`.
- [ ] `M1` Rename `auto_frigate_mask` to `card_frigate_mask` (updating `AT-17`, config examples, and docs) and add
      validated root/per-camera `mask_tracking`, `privacy_masks[]` (`frigate_mask: none|motion|objects|both`,
      auto-enabled defaults, inferred `detector`, default `cover: frost`), and `BRIDGE_MASK_MODEL_PATH`.
- [ ] `M2` Implement `src/domain/privacy-mask.js` (48x27 mask-excluded scene-change gate, hold-on-pan FSM, dark-IR
      grace, `max_instances` matcher, `/config/cache/` box persistence keyed by config fingerprint) and pluggable
      locator interface with `static` and `scene_shift` backends.
- [ ] `M3` Implement shared lazy `node:worker_threads` Layer 1 ONNX runner (`src/services/mask-detector/onnx-worker.js`)
      with pre-warm on `MOVING`, `worker_idle_unload_secs` (`300s`) unload, and pruned `onnxruntime-web` WASM SIMD +
      SHA-256-verified model packaging in `deploy/Dockerfile`.
- [ ] `M4` Add zero-allocation `black`, `frost` (4x downsample + temporal damping), `pixelate`, and `debug_overlay`
      (`outline`/`grid`/`full` + state pill) painters in `src/overlay/yuv-canvas.js`, wired into live frames and
      sleeping snapshot cards (`covers -> debug -> StatusCard`; clean `/config/cache/*.jpg`).
- [ ] `M5` Extend `src/services/frigate-masks.js` for dynamic `eufy_bridge_mask_<id>` sync (`motion`/`objects`/`both`,
      deadband + `>= 15s` cooldown, automatic orphan cleanup independent of `card_frigate_mask`), add `/api/masks*`
      endpoints, and ship the `/ui/masks` read-only box picker + Bearer `sessionStorage` auth flow.
- [ ] `M6` Add a new locked acceptance criterion + test, hot-path performance benchmarks, `docs/privacy-masks.md`,
      `README.md`, and `CHANGELOG.md`; verify `make check`, `make docs-check`, and `make perf`.

### Release 2 - Layer 2 External HTTP Detector

- [ ] `L2-1` Add `detector: http` (`BRIDGE_MASK_DETECTOR_URL`, `BRIDGE_MASK_DETECTOR_TOKEN`,
      `BRIDGE_MASK_DETECTOR_TIMEOUT_MS`) with fail-safe hold on outage and optional
      `fallback_detector: none|onnx|scene_shift` (default `none`).
- [ ] `L2-2` Add runnable example sidecars under `deploy/examples/mask-detector/` (`yoloworld-fastapi/` and
      `openai-vlm/`) and complete Layer 2 tutorials in `docs/privacy-masks.md`.
- [ ] `L2-3` Add loopback HTTP detector integration/acceptance coverage and verify `make check` and `make docs-check`.
