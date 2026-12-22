# Boundary Integration Suite (`INTEGRATION.md`)

Read when: changing real `ffmpeg` pipe decoding/encoding (`src/media/decoder/`, `src/media/encoder/`,
`src/infra/ffmpeg-args.js`), loopback `HTTP` server routing/shutdown (`src/api/http-server.js`), or container
startup and `deploy/Dockerfile` `HEALTHCHECK` probes (`src/app.js`, `src/infra/service-versions.js`), Layer 2
`HTTP` mask detector probing (`src/detection/locators/http-locator.js`), or editing
`test/integration/IT-01.test.js..IT-05.test.js`.
Related: [operations.md](operations.md), [media-pipeline.md](media-pipeline.md),
[upstream-integrations.md](upstream-integrations.md).

## 1. Scope & Execution Contract

Integration tests exercise real local operating-system boundaries that pure in-memory unit tests (`test/unit/`, which
forbids subprocesses and sockets) cannot verify:

- **Real `ffmpeg` Pipe Subprocesses (`IT-01`, `IT-02`):** Spawns local `ffmpeg` child processes with bursty Eufy
  `HomeBase 3` `P2P` video access units and sparse `AAC`/`PCM` audio chunks to catch pipe backpressure, demuxer probe
  stalls, in-band resolution shifts, and child reaping bugs that `PassThrough` mocks miss.
- **Loopback `127.0.0.1:0` `TCP` Sockets & Child Startup (`IT-03` - `IT-05`):** Binds ephemeral `127.0.0.1:0` sockets
  for `/api/*` routing, `src/app.js` `Dockerfile` `HEALTHCHECK`/`SIGTERM` probes, and the Layer 2 `HTTP` mask detector
  (real `ffmpeg` `JPEG` encoding, Bearer auth, timeout/`5xx` hold/recovery, and `scene_shift`/`onnx` fallbacks).
- **Hermetic & Fast Gate (`make test-integration`):** Every file loads `test/helpers/test-env.js` before `src/`, makes
  zero external network calls, uses condition polling instead of fixed wall-clock sleeps, and runs in both `make check`
  and the `deploy/Dockerfile` `node:22-alpine3.23` builder stage.

## 2. Boundary Catalog (`IT-01` - `IT-05`, `1:1` `test/integration/IT-NN.test.js`)

Every row maps `1:1` to `test/integration/IT-NN.test.js` with a single `it('IT-NN: ...')` test matching the catalog
title (enforced by `make docs-check`).

| ID      | Boundary & Case                                                                                                               | Verified OS / Pipe Contract                                                                                           |
| :------ | :---------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------- |
| `IT-01` | Real FFmpeg Live `P2P` Video & Standalone `AAC` Audio Pipe Decoding (`src/media/decoder/`)                                    | Spawns video + audio children on keyframe, shifts `320x240->640x360` + sparse `ADTS`, and reaps both                  |
| `IT-02` | Real FFmpeg Persistent `YUV420p` & `PCM` Audio Pipe Encoding (`src/media/encoder/`)                                           | Spawns `pipe:0` `YUV420p` + `pipe:3` `s16le` `ffmpeg`, muxes `H.264` + `AAC` `MPEG-TS` (`0x47`), and reaps on stop    |
| `IT-03` | Loopback `TCP` `127.0.0.1:0` `HTTP` Routing, Method Guards & Shutdown Drain (`src/api/http-server.js`)                        | Serves `/healthz`, `/api/{config,status,wake,masks}`, `/ui/masks`, `405` `Allow`, and in-flight `503` drain           |
| `IT-04` | Child Process Startup, `Dockerfile` `HEALTHCHECK` & `SIGTERM` Probe Abort (`src/app.js`)                                      | Spawns `src/app.js`, passes `Dockerfile` `HEALTHCHECK` while upstreams hang/warn, and aborts probes on `SIGTERM`      |
| `IT-05` | Loopback `127.0.0.1:0` Layer 2 `HTTP` Mask Detector, Auth, Outage Hold & Fallbacks (`src/detection/locators/http-locator.js`) | Binds `127.0.0.1:0`, POSTs real `ffmpeg` `JPEG` v1 JSON with Bearer auth, holds/snaps on outage, and routes fallbacks |
