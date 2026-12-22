# Experimental Layer 2 Sidecar: YOLO-World FastAPI Detector

> [!WARNING]
> **Experimental:** Layer 2 external HTTP privacy-mask detection via `detector: "http"` and this example sidecar are
> experimental. Third-party `ultralytics` packages and pretrained YOLO-World weights are installed by you at sidecar
> build or runtime under their upstream AGPL-3.0 license and are never bundled into the MIT bridge image.

Minimal FastAPI sidecar implementing the `eufy-frigate-battery-bridge` v1 `POST /detect` JSON contract for
open-vocabulary text targets such as `"television screen"`, `"wall mirror"`, or `"bedroom window"`.

## 1. Build & Run

Create a writable model cache directory for rootless UID `65532` and start the sidecar:

```bash
mkdir -p models
chown 65532:65532 models
docker compose -f docker-compose.example.yml up -d --build
```

For Podman Quadlet deployments, build the local image first and then adapt
[mask-detector-yoloworld.container](mask-detector-yoloworld.container):

```bash
podman build -t localhost/mask-detector-yoloworld:latest .
```

## 2. Environment Variables

| Variable              |       Default        | Meaning                                                                            |
| :-------------------- | :------------------: | :--------------------------------------------------------------------------------- |
| `YOLOWORLD_MODEL`     | `yolov8s-worldv2.pt` | YOLO-World weight filename or mounted `/models/...` path                           |
| `YOLOWORLD_DEVICE`    |          -           | Inference device override (`cpu`, `0` for CUDA GPU, or empty for Ultralytics auto) |
| `MASK_DETECTOR_TOKEN` |          -           | Optional shared Bearer token matching `BRIDGE_MASK_DETECTOR_TOKEN` on the bridge   |

## 3. Connect the Bridge

Add the experimental Layer 2 environment variables to your bridge container in `docker-compose.yml`:

```yaml
environment:
  BRIDGE_MASK_DETECTOR_URL: http://mask-detector-yoloworld:8090/detect
  BRIDGE_MASK_DETECTOR_TOKEN: changeme
  BRIDGE_MASK_DETECTOR_TIMEOUT_MS: 5000
```

Then enable `detector: http` on a camera in `config.yaml`, following
[docs/privacy-masks.md](../../../../docs/privacy-masks.md#7-experimental-layer-2-external-http-detector-http):

```yaml
cameras:
  - name: playroom_cam
    mode: rtsp
    rtsp_url: rtsp://${RTSP_USER}:${RTSP_PASSWORD}@192.0.2.21:554/live0
    mask_tracking:
      detector: http
      fallback_detector: none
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

## 4. Quick Health Check

```bash
curl http://127.0.0.1:8090/healthz
```
