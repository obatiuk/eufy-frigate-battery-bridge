# TODO

## Open

Work order inside each section is suggested priority. Follow strict TDD (`Red -> Green -> make check`) for every code
item and never weaken a locked `AT-*` test. Cite functions and classes, not line numbers (they drift); find them with
`grep`.

## Dynamic Privacy Masks & Auto Object Tracking (`R-24`)

### Release 2 - Layer 2 External HTTP Detector

- [ ] `L2-1` Add `detector: http` (`BRIDGE_MASK_DETECTOR_URL`, `BRIDGE_MASK_DETECTOR_TOKEN`,
      `BRIDGE_MASK_DETECTOR_TIMEOUT_MS`) with fail-safe hold on outage and optional
      `fallback_detector: none|onnx|scene_shift` (default `none`).
- [ ] `L2-2` Add runnable example sidecars under `deploy/examples/mask-detector/` (`yoloworld-fastapi/` and
      `openai-vlm/`) and complete Layer 2 tutorials in `docs/privacy-masks.md`.
- [ ] `L2-3` Add loopback HTTP detector integration/acceptance coverage and verify `make check` and `make docs-check`.
