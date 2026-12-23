# Boundary Integration Suite (`INTEGRATION.md`)

Read when: changing `ffmpeg` pipes (`src/media/{decoder,encoder}/`, `src/infra/ffmpeg-args.js`), loopback `HTTP`/`ONVIF`
(`src/api/`), startup/`HEALTHCHECK` (`src/app.js`, `src/infra/service-versions.js`), Layer 2 `HTTP` mask probing
(`src/detection/locators/http-locator.js`), or `test/integration/IT-01..IT-07.test.js`.
Related: [operations.md](operations.md), [media-pipeline.md](media-pipeline.md),
[upstream-integrations.md](upstream-integrations.md).

## 1. Scope & Execution Contract

Real local OS boundaries outside `test/unit/`:

- **Real `ffmpeg` (`IT-01`, `IT-02`, `IT-07`):** Live `P2P` video, sparse `AAC`/`PCM`, loopback `eufy-sdk` streams, and
  MP4 demuxing (reaps children and temp spools).
- **Loopback `127.0.0.1:0` (`IT-03` - `IT-07`):** `/api/*`, `/onvif/*` `SOAP`, `src/app.js` `HEALTHCHECK`/`SIGTERM`, and
  Layer 2 `HTTP` mask probing.
- **Hermetic (`make test-integration`):** Loads `test/helpers/test-env.js`, zero external network, runs in `make check`
  and `deploy/Dockerfile`.

## 2. Boundary Catalog (`IT-01` - `IT-07`, `1:1` `test/integration/IT-NN.test.js`)

Maps `1:1` to `it('IT-NN: ...')` in `test/integration/IT-NN.test.js` (`make docs-check`).

| ID      | Boundary & Case                                                                                                               | Verified OS / Pipe Contract                                                                            |
| :------ | :---------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------- |
| `IT-01` | Real FFmpeg Live `P2P` Video & Standalone `AAC` Audio Pipe Decoding (`src/media/decoder/`)                                    | Video + audio children, `320x240->640x360` + sparse `ADTS`, reaps both                                 |
| `IT-02` | Real FFmpeg Persistent `YUV420p` & `PCM` Audio Pipe Encoding (`src/media/encoder/`)                                           | `pipe:0` `YUV420p` + `pipe:3` `s16le`, `H.264`+`AAC` `MPEG-TS` (`0x47`), reaps                         |
| `IT-03` | Loopback `TCP` `127.0.0.1:0` `HTTP` Routing, Method Guards & Shutdown Drain (`src/api/http-server.js`)                        | `/healthz`, `/api/{config,status,wake,masks}`, `/ui/masks`, `405` `Allow`, `503` drain                 |
| `IT-04` | Child Process Startup, `Dockerfile` `HEALTHCHECK` & `SIGTERM` Probe Abort (`src/app.js`)                                      | Passes `HEALTHCHECK` while upstreams hang/warn; aborts probes on `SIGTERM`                             |
| `IT-05` | Loopback `127.0.0.1:0` Layer 2 `HTTP` Mask Detector, Auth, Outage Hold & Fallbacks (`src/detection/locators/http-locator.js`) | POSTs `JPEG` v1 JSON + Bearer auth, holds/snaps on outage, routes fallbacks                            |
| `IT-06` | Loopback `127.0.0.1:0` Multi-Camera `ONVIF` Profile S `SOAP` & `POST /api/ptz/:camera` (`src/api/routes/onvif-soap.js`)       | 2 `PTZ` cameras via `PasswordDigest`/`XAddr`, `ACK`-steps `ContinuousMove`/`Stop`, `/api/ptz`          |
| `IT-07` | Loopback HTTP `eufy-sdk` Live Stream & MP4 Backfill Demux (`src/adapters/eufy/eufy-sdk/`)                                     | Annex-B/ADTS live & spools/demuxes H.264+AAC/silent MP4s via `p2p-decoder`, reaps children/temp spools |
