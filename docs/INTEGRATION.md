# Boundary Integration Suite (`INTEGRATION.md`)

Read when: changing real `ffmpeg` pipe decoding/encoding (`src/media/decoder.js`, `src/media/encoder.js`,
`src/media/ffmpeg-args.js`), loopback `HTTP` server routing/shutdown (`src/services/http-server.js`), or container
startup and `deploy/Dockerfile` `HEALTHCHECK` probes (`src/app.js`, `src/services/service-versions.js`), or editing
`test/integration/IT-01.test.js..IT-04.test.js`.
Related: [operations.md](operations.md), [media-pipeline.md](media-pipeline.md),
[upstream-integrations.md](upstream-integrations.md).

## 1. Scope & Execution Contract

Integration tests exercise real local operating-system boundaries that pure in-memory unit tests (`test/unit/`, which
forbids subprocesses and sockets) cannot verify:

- **Real `ffmpeg` Pipe Subprocesses (`IT-01`, `IT-02`):** Spawns local `ffmpeg` child processes with bursty Eufy
  `HomeBase 3` `P2P` video access units and sparse `AAC`/`PCM` audio chunks to catch pipe backpressure, demuxer probe
  stalls, in-band resolution shifts, and child reaping bugs that `PassThrough` mocks miss.
- **Loopback `127.0.0.1:0` `TCP` Sockets & Child Startup (`IT-03`, `IT-04`):** Binds ephemeral `127.0.0.1:0` sockets
  and spawns `src/app.js` with `deploy/Dockerfile` `HEALTHCHECK` shell probes and `SIGTERM` shutdown drains while
  mocked local upstreams hang, refuse connections, or report outdated versions.
- **Hermetic & Fast Gate (`make test-integration`):** Every file loads `test/helpers/test-env.js` before `src/`, makes
  zero external network calls, uses condition polling instead of fixed wall-clock sleeps, and runs in both `make check`
  and the `deploy/Dockerfile` `node:22-alpine3.23` builder stage (`< 1.5s` total).

## 2. Boundary Catalog (`IT-01` - `IT-04`, `1:1` `test/integration/IT-NN.test.js`)

Every row maps `1:1` to `test/integration/IT-NN.test.js` with a single `it('IT-NN: ...')` test matching the catalog
title (enforced by `make docs-check`).

| ID      | Boundary & Case                                                                                             | Verified OS / Pipe Contract                                                                                        |
| :------ | :---------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------- |
| `IT-01` | Real FFmpeg Live `P2P` Video & Standalone `AAC` Audio Pipe Decoding (`src/media/decoder.js`)                | Spawns video + audio `ffmpeg` children on keyframe, decodes bursty `H.264` + sparse `ADTS`, and reaps both on stop |
| `IT-02` | Real FFmpeg Persistent `YUV420p` & `PCM` Audio Pipe Encoding (`src/media/encoder.js`)                       | Spawns `ffmpeg` with `pipe:0` `YUV420p` + `pipe:3` `s16le`, muxes `MPEG-TS` (`0x47`), and reaps cleanly on stop    |
| `IT-03` | Loopback `TCP` `127.0.0.1:0` `HTTP` Routing, Method Guards & Shutdown Drain (`src/services/http-server.js`) | Binds `127.0.0.1:0`, serves `/healthz`, `/api/config`, `/api/status`, `/api/wake`, `405` `Allow`, and `503` drain  |
| `IT-04` | Child Process Startup, `Dockerfile` `HEALTHCHECK` & `SIGTERM` Probe Abort (`src/app.js`)                    | Spawns `src/app.js`, passes `Dockerfile` `HEALTHCHECK` while upstreams hang/warn, and aborts probes on `SIGTERM`   |
