// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Shared black-box acceptance scenario driver:
 *   - Feeds inbound Eufy WebSocket events, device property snapshots, go2rtc viewer tables, and HTTP requests
 *     through the real production entry points (`ws-transport`, `event-router`, `pollViewers`, `wakeCameraExternal`,
 *     `createHttpRequestHandler`).
 *   - Advances deterministic fake timers (`t.mock.timers`) and flushes microtasks/immediates without wall-clock sleeps.
 *   - Captures outbound Eufy WS RPCs, `go2rtc` FFmpeg encoder/decoder spawns, Frigate event/mask HTTP calls, and
 *     Home Assistant webhooks, and exposes `/api/status`, `/api/config`, and card frame selection for assertions.
 */
'use strict';

const {TEST_TMP_DIR} = require('../../helpers/test-env');
const {buildRealSessionPorts} = require('../../helpers/session-ports');
const {withFreshSrcModules} = require('../../helpers/fresh-modules');

const EventEmitter = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const {PassThrough} = require('node:stream');
const {flushAsync} = require('../../helpers/async');
const yuvCanvas = require('../../../src/overlay/yuv-canvas');
const {renderCameraCards} = require('../../../src/overlay/card-renderer');
const {rendererFor} = require('../../../src/overlay/themes');
const {configureUpstreamHealthHooks, resetUpstreamHealthHooks} = require('../../../src/infra/upstream-health');
const {
  configureEncoderHooks,
  pushFrameToEncoder,
  resumeOfflineEncoder,
  seedOfflineCameraSnapshot,
  seedOfflineCameraSnapshots,
  selectEncoderFrame,
  startEncoder,
  stopEncoder,
  stopMediaTickers,
} = require('../../../src/media/encoder');
const {
  configureDecoderHooks,
  setDecoderStopHandler,
  setRtspDropHandler,
  startRtspDecoder,
  stopDecoder,
  onVideo,
} = require('../../../src/media/decoder');
const {
  syncFrigateMotionMasks,
  handleEncoderReconnectMaskSync,
  isFrigateConnected,
  getCameraPrivacyMaskSyncSummary,
} = require('../../../src/adapters/frigate');
const {configureFrigateClientHooks, resetFrigateClientHooks} = require('../../../src/adapters/frigate/client');
const {configureFrigateMasksHooks, resetFrigateMasksHooks} = require('../../../src/adapters/frigate/masks');
const {
  configureGo2rtcViewerHooks,
  resetGo2rtcViewerHooks,
  pollViewers,
  isGo2rtcConnected,
} = require('../../../src/adapters/go2rtc/viewers');
const {
  defaultEufyWsPlatform,
  resetEufyWsSession,
  configureEufyClientHooks,
  ensureCameraEncodersStarted,
  connectWs,
  stopWsClient,
  stopTelemetryPoller,
  applyDeviceProperties,
  fetchAllCameraTelemetry,
  isWsReady,
  isInitialTelemetryLoaded,
} = require('../../../src/adapters/eufy/eufy-ws');
const {
  resetOrchestratorContext,
  configureOrchestratorPorts,
  initOrchestrator,
  wakeCameraExternal,
  trigger,
  stop,
  onEvent,
  runHousekeepingTick,
  stopHousekeepingLoop,
} = require('../../../src/session');
const {orchestratorContext} = require('../../../src/session/context');
const {logHousekeepingError} = require('../../../src/session/housekeeping');
const {createDetectionFeature} = require('../../../src/detection');
const {createHttpRequestHandler} = require('../../../src/api/http-server');
const {buildConfigPayload, buildStatusPayload} = require('../../../src/api/payloads');
const {stopUpstreamVersionChecks} = require('../../../src/infra/service-versions');
const {createSdkScenarioBackend} = require('./sdk-scenario-backend');

/** @typedef {import('../../../src/domain/camera').Camera} Camera */
/** @typedef {import('../../../src/adapters/eufy/eufy-ws/ws-transport').EufyWsEventPayload} EufyWsEventPayload */
/** @typedef {import('../../../src/domain/camera/camera-summaries').CameraStatusSummary} CameraStatusSummary */
/** @typedef {ReturnType<typeof buildStatusPayload>['stations'][number]} StationStatusSummary */

const DEFAULT_INITIAL_NOW_MS = 1_000_000;
const WS_SETTLE_PREWARM_MS = 15_000;
const DEFAULT_FLUSH_TURNS = 25;
const QUICK_FLUSH_TURNS = 6;
const DEFAULT_SCHEMA_VERSION = 21;
const DEFAULT_SERVER_VERSION = '1.9.9';
const FRAME_BYTES = 1_382_400;
const DEFAULT_FILL_BYTE = 0x50;
const SYNTHETIC_H264_KEYFRAME_BYTES = Object.freeze([0, 0, 0, 1, 0x67, 0x42, 0, 0x1f, 0, 0, 0, 1, 0x65, 0x88]);
const FRIGATE_CREATE_EVENT_RE = /\/api\/events\/([^/?#]+)\/([^/?#]+)\/create$/;
/** @type {import('../../../src/api/payloads').StatusSources} */
const SCENARIO_STATUS_SOURCES = Object.freeze({
  isEufyReady: isWsReady,
  isEufyTelemetryLoaded: isInitialTelemetryLoaded,
  isFrigateConnected,
  getCameraPrivacyMaskSyncSummary,
  isGo2rtcConnected,
});

/**
 * @typedef {{
 *   messageId: string,
 *   command: string,
 *   serialNumber: string,
 *   name: string,
 *   value: unknown,
 *   payload: Record<string, unknown>,
 * }} CapturedWsRpc
 */
/**
 * @typedef {{
 *   method: string,
 *   url: string,
 *   pathname: string,
 *   bodyText: string,
 *   bodyJson: Record<string, unknown>|unknown[]|null,
 * }} CapturedHttpCall
 */
/**
 * @typedef {{
 *   camera: string,
 *   label: string,
 *   url: string,
 *   body: Record<string, unknown>,
 * }} CapturedFrigateEventPost
 */
/**
 * @typedef {{
 *   url: string,
 *   body: Record<string, unknown>,
 * }} CapturedJsonPost
 */
/**
 * @typedef {{
 *   delayMs?: number,
 *   response?: Record<string, unknown>,
 * }} CustomWsReply
 */
/**
 * @typedef {(cmd: CapturedWsRpc) => CustomWsReply|null|undefined} WsCommandResponder
 */
/**
 * @typedef {{
 *   status?: number,
 *   ok?: boolean,
 *   body?: unknown,
 *   text?: string,
 * }} StubHttpReply
 */
/** @typedef {StubHttpReply|null|undefined} OptionalStubHttpReply */
/**
 * @typedef {(call: CapturedHttpCall) => Promise<OptionalStubHttpReply>|OptionalStubHttpReply} FetchResponder
 */
/**
 * @typedef {EventEmitter & {
 *   writable: boolean,
 *   writableNeedDrain: boolean,
 *   write: (chunk: Buffer|Uint8Array) => boolean,
 *   end: (chunk?: Buffer|Uint8Array) => void,
 * }} FakeWritablePipe
 */
/**
 * @typedef {EventEmitter & {
 *   closed: boolean,
 *   readableEnded: boolean,
 *   pause: () => void,
 *   resume: () => void,
 * }} FakeReadablePipe
 */
/**
 * @typedef {EventEmitter & {
 *   pid: number,
 *   args: readonly string[],
 *   cameraName: string,
 *   kind: 'encoder'|'rtsp'|'p2p-video'|'p2p-audio',
 *   killed: boolean,
 *   ignoreSigterm: boolean,
 *   signals: string[],
 *   exitCode: number|null,
 *   signalCode: string|null,
 *   framesWritten: number,
 *   lastFrame: Buffer|null,
 *   audioBytesWritten: number,
 *   stdinChunks: Buffer[],
 *   stdinEnded: boolean,
 *   stdoutPausedCount: number,
 *   stdoutResumedCount: number,
 *   stdin: FakeWritablePipe|null,
 *   stdout: FakeReadablePipe|null,
 *   stderr: FakeReadablePipe|null,
 *   stdio: Array<FakeWritablePipe|FakeReadablePipe|null|undefined>,
 *   kill: (signal?: string) => boolean,
 *   pushVideoFrame: (frameBuf: Buffer|Uint8Array) => void,
 *   pushAudioPcm: (pcmBuf: Buffer|Uint8Array) => void,
 *   emitExit: (code?: number|null, signal?: string|null) => void,
 * }} FakeMediaProcess
 */
/**
 * @typedef {{
 *   id: string,
 *   user_agent?: string,
 *   format_name?: string,
 * } & Record<string, unknown>} ViewerConsumerSpec
 */
/**
 * @typedef {{
 *   events?: ReadonlyArray<Record<string, unknown>>,
 *   reviews?: ReadonlyArray<Record<string, unknown>>,
 *   config?: Record<string, unknown>,
 *   createEventStatus?: number,
 *   createEventIdPrefix?: string,
 * }} FrigateStubPatch
 */
/**
 * @typedef {{
 *   ok?: boolean,
 *   error_code?: string,
 *   error?: string,
 *   unknown?: readonly string[],
 *   results?: ReadonlyArray<Record<string, unknown>>,
 *   services: Record<string, unknown>,
 *   summary?: Record<string, unknown>,
 *   cameras?: ReadonlyArray<Record<string, unknown>>,
 *   stations?: ReadonlyArray<Record<string, unknown>>,
 * } & Record<string, unknown>} ParsedHttpJson
 */
/**
 * @typedef {{
 *   adapter?: 'eufy-ws'|'eufy-sdk',
 *   now?: number,
 *   useFakeTimers?: boolean,
 *   startEncoders?: boolean,
 *   onWsCommand?: WsCommandResponder,
 *   onFetch?: FetchResponder,
 * }} ScenarioDriverOptions
 */

/**
 * Parses a JSON request body safely when present, returning null for empty or non-JSON bodies.
 *
 * @param {string} bodyText - Raw UTF-8 request body.
 * @returns {Record<string, unknown>|unknown[]|null}
 */
function tryParseJsonBody(bodyText) {
  if (!bodyText) {
    return null;
  }
  try {
    const parsed = JSON.parse(bodyText);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    // Non-JSON payloads (such as malformed /api/wake bodies) keep bodyJson=null.
    return null;
  }
}

/**
 * Builds a Response-compatible in-memory HTTP reply object for `global.fetch`.
 *
 * @param {StubHttpReply} spec - Status and body specification.
 * @returns {Response}
 */
function buildStubFetchResponse(spec) {
  const status = typeof spec.status === 'number' ? spec.status : 200;
  const ok = typeof spec.ok === 'boolean' ? spec.ok : status >= 200 && status < 300;
  const textBody = typeof spec.text === 'string' ? spec.text : spec.body !== undefined ? JSON.stringify(spec.body) : '';
  const jsonBody = spec.body !== undefined ? spec.body : tryParseJsonBody(textBody) || {};
  return /** @type {Response} */ (
    /** @type {unknown} */ ({
      ok,
      status,
      async json() {
        return jsonBody;
      },
      async text() {
        return textBody;
      },
    })
  );
}

/**
 * Extracts the target camera name from an RTSP publish URL (`rtsp://.../<name>`).
 *
 * @param {readonly string[]} args - FFmpeg CLI argument list.
 * @returns {string}
 */
function extractEncoderCameraName(args) {
  const lastArg = args.length > 0 ? String(args[args.length - 1] || '') : '';
  const slashIdx = lastArg.lastIndexOf('/');
  return slashIdx >= 0 ? lastArg.slice(slashIdx + 1) : '';
}

/**
 * Classifies a spawned decoder's role from its FFmpeg CLI arguments.
 *
 * @param {readonly string[]} args - FFmpeg CLI argument list.
 * @returns {'rtsp'|'p2p-video'|'p2p-audio'}
 */
function classifyDecoderSpawnKind(args) {
  if (args.includes('-rtsp_transport')) {
    return 'rtsp';
  }
  const fmtIdx = args.indexOf('-f');
  if (fmtIdx >= 0 && args[fmtIdx + 1] === 'aac') {
    return 'p2p-audio';
  }
  return 'p2p-video';
}

/**
 * Creates a fake FFmpeg encoder or decoder child process matching Node's `ChildProcess` pipe contract.
 *
 * @param {{
 *   pid: number,
 *   args: readonly string[],
 *   stdioSpec: ReadonlyArray<string>|undefined,
 *   kind: 'encoder'|'rtsp'|'p2p-video'|'p2p-audio',
 *   cameraName: string,
 * }} meta - Spawn metadata.
 * @returns {FakeMediaProcess}
 */
function createFakeMediaChild(meta) {
  const proc = /** @type {FakeMediaProcess} */ (new EventEmitter());
  proc.pid = meta.pid;
  proc.args = Object.freeze([...meta.args]);
  proc.cameraName = meta.cameraName;
  proc.kind = meta.kind;
  proc.killed = false;
  proc.ignoreSigterm = false;
  proc.signals = [];
  proc.exitCode = null;
  proc.signalCode = null;
  proc.framesWritten = 0;
  proc.lastFrame = null;
  proc.audioBytesWritten = 0;
  proc.stdinChunks = [];
  proc.stdinEnded = false;
  proc.stdoutPausedCount = 0;
  proc.stdoutResumedCount = 0;

  /** @returns {FakeWritablePipe} */
  const makeVideoStdin = () => {
    const pipe = /** @type {FakeWritablePipe} */ (new EventEmitter());
    pipe.writable = true;
    pipe.writableNeedDrain = false;
    pipe.write = (chunk) => {
      if (meta.kind === 'encoder') {
        proc.framesWritten += 1;
        proc.lastFrame = Buffer.from(chunk);
      } else {
        proc.stdinChunks.push(Buffer.from(chunk));
      }
      return !pipe.writableNeedDrain;
    };
    pipe.end = (chunk) => {
      if (chunk) {
        pipe.write(chunk);
      }
      proc.stdinEnded = true;
      pipe.writable = false;
    };
    return pipe;
  };

  /** @returns {FakeWritablePipe} */
  const makeAudioStdin = () => {
    const pipe = /** @type {FakeWritablePipe} */ (new EventEmitter());
    pipe.writable = true;
    pipe.writableNeedDrain = false;
    pipe.write = (chunk) => {
      proc.audioBytesWritten += chunk.byteLength;
      return !pipe.writableNeedDrain;
    };
    pipe.end = (chunk) => {
      if (chunk) {
        proc.audioBytesWritten += chunk.byteLength;
      }
      pipe.writable = false;
    };
    return pipe;
  };

  /** @returns {FakeReadablePipe} */
  const makeReadable = () => {
    const pipe = /** @type {FakeReadablePipe} */ (new EventEmitter());
    pipe.closed = false;
    pipe.readableEnded = false;
    pipe.pause = () => {
      proc.stdoutPausedCount += 1;
    };
    pipe.resume = () => {
      proc.stdoutResumedCount += 1;
    };
    return pipe;
  };

  const spec = Array.isArray(meta.stdioSpec) ? meta.stdioSpec : ['pipe', 'pipe', 'pipe'];
  proc.stdin = spec[0] === 'pipe' ? makeVideoStdin() : null;
  proc.stdout = spec[1] === 'pipe' ? makeReadable() : null;
  proc.stderr = spec[2] === 'pipe' ? makeReadable() : null;
  proc.stdio = [proc.stdin, proc.stdout, proc.stderr];
  if (spec.length > 3) {
    proc.stdio[3] = spec[3] === 'pipe' ? makeAudioStdin() : null;
  }
  if (spec.length > 4) {
    proc.stdio[4] = spec[4] === 'pipe' ? makeReadable() : null;
  }

  proc.emitExit = (code = 0, signal = null) => {
    if (proc.exitCode !== null) {
      return;
    }
    proc.exitCode = code;
    proc.signalCode = signal;
    if (proc.stdout) {
      proc.stdout.closed = true;
      proc.stdout.readableEnded = true;
      proc.stdout.emit('close');
    }
    if (proc.stderr) {
      proc.stderr.closed = true;
      proc.stderr.readableEnded = true;
      proc.stderr.emit('close');
    }
    proc.emit('exit', code, signal);
    proc.emit('close', code, signal);
  };

  proc.kill = (signal = 'SIGTERM') => {
    proc.signals.push(signal);
    if (proc.ignoreSigterm && signal === 'SIGTERM') {
      return true;
    }
    proc.killed = true;
    proc.emitExit(0, signal);
    return true;
  };

  proc.pushVideoFrame = (frameBuf) => {
    if (proc.stdout) {
      proc.stdout.emit('data', Buffer.isBuffer(frameBuf) ? frameBuf : Buffer.from(frameBuf));
    }
  };

  proc.pushAudioPcm = (pcmBuf) => {
    const out = proc.kind === 'p2p-audio' ? proc.stdout : proc.stdio[4];
    if (out) {
      out.emit('data', Buffer.isBuffer(pcmBuf) ? pcmBuf : Buffer.from(pcmBuf));
    }
  };

  return proc;
}

/**
 * Installs a deterministic black-box scenario driver over `cams` with fake timers, stubbed HTTP/WebSocket
 * transports, and in-memory FFmpeg child-process doubles.
 *
 * @param {import('node:test').TestContext|null} t - Node test context (enables `t.mock.timers` and `t.after` cleanup).
 * @param {Camera[]} cams - Configured Camera instances under test.
 * @param {ScenarioDriverOptions} [opts={}] - Optional clock, media, and responder settings.
 */
async function createScenarioDriver(t, cams, opts = {}) {
  const adapter = opts.adapter === 'eufy-sdk' ? 'eufy-sdk' : 'eufy-ws';
  const isSdkAdapter = adapter === 'eufy-sdk';
  const initialNow = typeof opts.now === 'number' ? opts.now : DEFAULT_INITIAL_NOW_MS;
  const useFakeTimers = opts.useFakeTimers !== false && Boolean(t && t.mock && t.mock.timers);
  let ownsFakeTimers = false;
  if (useFakeTimers && t) {
    try {
      t.mock.timers.enable({
        apis: ['Date', 'setTimeout', 'setInterval'],
        now: Math.max(0, initialNow - WS_SETTLE_PREWARM_MS),
      });
      ownsFakeTimers = true;
    } catch (err) {
      // Reuse caller-enabled `t.mock.timers` when the test already enabled mock timers before creating the driver.
      ownsFakeTimers = false;
    }
  }

  const origFetch = global.fetch;
  let disposed = false;
  let shuttingDown = false;
  let pidCounter = 20_000;
  let frigateEventCounter = 0;
  let activeDecoderSpawnCameraName = '';
  const isShuttingDown = () => shuttingDown;
  const bySerial = new Map(cams.filter((c) => c.usesEufyWs()).map((c) => [c.getSerial(), c]));

  /** @type {string[]} */
  const sentCommands = [];
  /** @type {string[]} */
  const setPropCalls = [];
  /** @type {CapturedWsRpc[]} */
  const sentRpc = [];
  /** @type {CapturedHttpCall[]} */
  const httpCalls = [];
  /** @type {CapturedFrigateEventPost[]} */
  const frigateEventPosts = [];
  /** @type {CapturedJsonPost[]} */
  const frigateMaskPuts = [];
  /** @type {CapturedJsonPost[]} */
  const haWebhooks = [];
  /** @type {CapturedHttpCall[]} */
  const go2rtcPolls = [];
  /** @type {FakeMediaProcess[]} */
  const spawnedEncoders = [];
  /** @type {FakeMediaProcess[]} */
  const spawnedDecoders = [];

  /** @type {Record<string, { consumers: ViewerConsumerSpec[] }>} */
  let go2rtcStreams = {};
  /** @type {ReadonlyArray<Record<string, unknown>>} */
  let frigateEvents = [];
  /** @type {ReadonlyArray<Record<string, unknown>>} */
  let frigateReviews = [];
  /** @type {Record<string, unknown>} */
  let frigateConfig = {cameras: {}};
  let frigateCreateStatus = 200;
  let frigateCreatePrefix = 'evt-mock';
  /** @type {WsCommandResponder|null} */
  let wsResponder = opts.onWsCommand || null;
  /** @type {FetchResponder|null} */
  let fetchResponder = opts.onFetch || null;

  class ScenarioWs {
    constructor() {
      this.readyState = 1;
      /** @type {Map<string, (...args: unknown[]) => unknown>} */
      this.handlers = new Map();
    }

    /**
     * @param {string} ev - Socket event name.
     * @param {(...args: unknown[]) => unknown} fn - Listener callback.
     */
    on(ev, fn) {
      this.handlers.set(ev, fn);
    }

    close() {
      this.readyState = 3;
      const closeHandler = this.handlers.get('close');
      if (closeHandler) {
        closeHandler();
      }
    }

    /**
     * @param {string} raw - Outbound serialized JSON RPC command.
     * @param {(err?: Error|null) => void} [cb] - Optional send callback.
     */
    send(raw, cb) {
      const msg = /** @type {Record<string, unknown>} */ (JSON.parse(raw));
      const command = String(msg.command || '');
      const serialNumber = typeof msg.serialNumber === 'string' ? msg.serialNumber : '';
      const propName = typeof msg.name === 'string' ? msg.name : '';
      /** @type {CapturedWsRpc} */
      const entry = {
        messageId: String(msg.messageId || ''),
        command,
        serialNumber,
        name: propName,
        value: msg.value,
        payload: msg,
      };
      sentCommands.push(command);
      sentRpc.push(entry);
      if (command === 'device.set_property') {
        setPropCalls.push(propName + '=' + String(msg.value));
      }
      if (cb) {
        cb(null);
      }
      const msgHandler = this.handlers.get('message');
      if (!msgHandler) {
        return;
      }
      const custom = wsResponder ? wsResponder(entry) : null;
      const defaultResult = command === 'start_listening' ? {state: {devices: []}} : {};
      const replyBody =
        custom && custom.response
          ? {type: 'result', messageId: entry.messageId, ...custom.response}
          : {type: 'result', messageId: entry.messageId, success: true, result: defaultResult};
      const deliver = () => {
        if (this.readyState === 1) {
          msgHandler(JSON.stringify(replyBody));
        }
      };
      if (custom && typeof custom.delayMs === 'number' && custom.delayMs > 0) {
        setTimeout(deliver, custom.delayMs);
      } else {
        queueMicrotask(deliver);
      }
    }
  }

  /** @type {ScenarioWs|null} */
  let activeSocket = null;

  global.fetch = /** @type {typeof fetch} */ (
    async (input, init = {}) => {
      const rawUrl = String(input);
      let pathname = rawUrl;
      try {
        pathname = new URL(rawUrl).pathname;
      } catch (err) {
        // Keep raw URL string when a test passes a relative path.
      }
      const method = String(init.method || 'GET').toUpperCase();
      const bodyText = typeof init.body === 'string' ? init.body : '';
      const bodyJson = tryParseJsonBody(bodyText);
      /** @type {CapturedHttpCall} */
      const callRecord = {method, url: rawUrl, pathname, bodyText, bodyJson};
      httpCalls.push(callRecord);

      const createMatch = method === 'POST' ? FRIGATE_CREATE_EVENT_RE.exec(pathname) : null;
      if (createMatch && bodyJson && !Array.isArray(bodyJson)) {
        frigateEventPosts.push({
          camera: decodeURIComponent(createMatch[1]),
          label: decodeURIComponent(createMatch[2]),
          url: rawUrl,
          body: bodyJson,
        });
      } else if ((method === 'PUT' || method === 'POST') && pathname.endsWith('/api/config/set')) {
        if (bodyJson && !Array.isArray(bodyJson)) {
          frigateMaskPuts.push({url: rawUrl, body: bodyJson});
        }
      } else if (method === 'GET' && pathname.endsWith('/api/streams')) {
        go2rtcPolls.push(callRecord);
      } else if (method === 'POST' && rawUrl.includes('webhook') && bodyJson && !Array.isArray(bodyJson)) {
        haWebhooks.push({url: rawUrl, body: bodyJson});
      }

      if (fetchResponder) {
        const customReply = await fetchResponder(callRecord);
        if (customReply) {
          return buildStubFetchResponse(customReply);
        }
      }
      if (createMatch) {
        frigateEventCounter += 1;
        return buildStubFetchResponse({
          status: frigateCreateStatus,
          body: {event_id: frigateCreatePrefix + '-' + frigateEventCounter},
        });
      }
      if (method === 'GET' && pathname.endsWith('/api/streams')) {
        return buildStubFetchResponse({status: 200, body: go2rtcStreams});
      }
      if (method === 'GET' && pathname.endsWith('/api/events')) {
        return buildStubFetchResponse({status: 200, body: frigateEvents});
      }
      if (method === 'GET' && pathname.endsWith('/api/review')) {
        return buildStubFetchResponse({status: 200, body: frigateReviews});
      }
      if (method === 'GET' && pathname.endsWith('/api/config')) {
        return buildStubFetchResponse({status: 200, body: frigateConfig});
      }
      return buildStubFetchResponse({status: 200, body: {}});
    }
  );

  /**
   * Resolves which configured camera is currently spawning an FFmpeg decoder.
   *
   * @param {readonly string[]} args - Decoder CLI arguments.
   * @returns {string}
   */
  const resolveDecoderCameraName = (args) => {
    if (activeDecoderSpawnCameraName) {
      return activeDecoderSpawnCameraName;
    }
    const activeSources = sdkBackend ? sdkBackend.statusSources : SCENARIO_STATUS_SOURCES;
    const statusList = buildStatusPayload(cams, {
      shuttingDown,
      now: Date.now(),
      statusSources: activeSources,
      eufyAdapter: adapter,
    }).cameras;
    const inputIdx = args.indexOf('-i');
    const inputUrl = inputIdx >= 0 ? String(args[inputIdx + 1] || '') : '';
    if (inputUrl && inputUrl !== 'pipe:0') {
      const byUrl = cams.find((cam) => inputUrl.includes(cam.getName()) || inputUrl.includes(cam.getSerial()));
      if (byUrl) {
        return byUrl.getName();
      }
    }
    const wakingOrLive = statusList.find((s) => s.active);
    return wakingOrLive ? wakingOrLive.name : cams.length === 1 ? cams[0].getName() : '';
  };

  /** @type {ReturnType<typeof createSdkScenarioBackend>|null} */
  let sdkBackend = null;
  const onWsClosedStop = (/** @type {Camera} */ cam) =>
    stop(cam, 'bridge lost Eufy backend connection', {
      preemptedByViewer: false,
      initiator: 'error/eufy-disconnect',
    });
  const onDeviceOfflineStop = (/** @type {Camera} */ cam) =>
    stop(cam, 'camera reported offline', {
      preemptedByViewer: false,
      initiator: 'error/device-offline',
    });
  const onDeviceOnlineResume = (/** @type {Camera} */ cam) => {
    if (opts.startEncoders) {
      startEncoder(cam);
    }
  };

  resetEufyWsSession();
  resetOrchestratorContext();
  initOrchestrator(cams, bySerial, isShuttingDown, buildRealSessionPorts());
  if (isSdkAdapter && cams.some((cam) => cam.usesEufyWs() || cam.usesEufyPtz())) {
    sdkBackend = createSdkScenarioBackend({
      cams,
      bySerial,
      isShuttingDown,
      sentCommands,
      setPropCalls,
      sentRpc,
      getWsResponder: () => wsResponder,
      onEvent,
      onWsClosedStop,
      onDeviceOfflineStop,
      onDeviceOnlineResume,
      onRenderCards: renderCameraCards,
      onPushFrame: pushFrameToEncoder,
      onStopEncoder: stopEncoder,
      onSeedOfflineSnapshot: seedOfflineCameraSnapshot,
      onStartRtspDecoder: startRtspDecoder,
      onStopDecoder: stopDecoder,
      setActiveDecoderCamera: (name) => {
        const prev = activeDecoderSpawnCameraName;
        activeDecoderSpawnCameraName = name;
        return () => {
          activeDecoderSpawnCameraName = prev;
        };
      },
    });
  }
  const activeStatusSources = sdkBackend ? sdkBackend.statusSources : SCENARIO_STATUS_SOURCES;
  configureOrchestratorPorts({
    eufyPlatform: sdkBackend
      ? sdkBackend.sessionPlatform
      : cams.some((cam) => cam.usesEufyWs())
        ? defaultEufyWsPlatform
        : null,
  });
  setDecoderStopHandler(stop);
  const detection = createDetectionFeature(cams, {
    isShuttingDown,
    renderCameraCards,
    syncFrigateMotionMasks,
    logError: logHousekeepingError,
  });
  orchestratorContext.setPrivacyMaskInspector(detection ? (detection.inspectCamera ?? null) : null);
  configureUpstreamHealthHooks({
    onRenderCards: renderCameraCards,
    onPushFrame: pushFrameToEncoder,
  });
  configureFrigateClientHooks({
    onPushFrame: pushFrameToEncoder,
    onEventPending: () => {},
    onEventCreated: () => {},
  });
  configureFrigateMasksHooks({
    onSeedOfflineSnapshots: seedOfflineCameraSnapshots,
  });
  configureGo2rtcViewerHooks({
    onPushFrame: pushFrameToEncoder,
    onSeedOfflineSnapshots: seedOfflineCameraSnapshots,
  });

  configureEncoderHooks({
    isShuttingDown,
    onEncoderDrop: () => handleEncoderReconnectMaskSync(cams, isShuttingDown),
    spawn: /** @type {typeof import('node:child_process').spawn} */ (
      /** @type {unknown} */ (
        (
          /** @type {string} */ _cmd,
          /** @type {readonly string[]} */ args,
          /** @type {{ stdio?: ReadonlyArray<string> }} */ spawnOpts = {}
        ) => {
          pidCounter += 1;
          const proc = createFakeMediaChild({
            pid: pidCounter,
            args,
            stdioSpec: spawnOpts.stdio,
            kind: 'encoder',
            cameraName: extractEncoderCameraName(args),
          });
          spawnedEncoders.push(proc);
          return proc;
        }
      )
    ),
  });

  configureDecoderHooks({
    spawn: /** @type {typeof import('node:child_process').spawn} */ (
      /** @type {unknown} */ (
        (
          /** @type {string} */ _cmd,
          /** @type {readonly string[]} */ args,
          /** @type {{ stdio?: ReadonlyArray<string> }} */ spawnOpts = {}
        ) => {
          pidCounter += 1;
          const kind = classifyDecoderSpawnKind(args);
          const proc = createFakeMediaChild({
            pid: pidCounter,
            args,
            stdioSpec: spawnOpts.stdio,
            kind,
            cameraName: resolveDecoderCameraName(args),
          });
          spawnedDecoders.push(proc);
          return proc;
        }
      )
    ),
  });

  if (!isSdkAdapter) {
    configureEufyClientHooks({
      cams,
      bySerial,
      isShuttingDown,
      onEvent,
      onWsClosedStop,
      onDeviceOfflineStop,
      onDeviceOnlineResume,
      onInitialTelemetryLoaded: () => {
        if (opts.startEncoders) {
          void syncFrigateMotionMasks(cams, {forceResync: false, shuttingDown});
        }
      },
      onRenderCards: renderCameraCards,
      onPushFrame: pushFrameToEncoder,
      onResumeOfflineEncoder: resumeOfflineEncoder,
      onStopEncoder: stopEncoder,
      onSeedOfflineSnapshot: seedOfflineCameraSnapshot,
      onStartRtspDecoder: startRtspDecoder,
      onStopDecoder: stopDecoder,
      WebSocket: /** @type {import('../../../src/adapters/eufy/eufy-ws/ws-transport').WsSocketConstructor} */ (
        /** @type {unknown} */ (
          function MockScenarioWs() {
            activeSocket = new ScenarioWs();
            return activeSocket;
          }
        )
      ),
    });
  }

  const completeWsHandshake = async (maxSchemaVersion = DEFAULT_SCHEMA_VERSION) => {
    if (!activeSocket) {
      return;
    }
    const msgHandler = activeSocket.handlers.get('message');
    if (msgHandler) {
      await msgHandler(
        JSON.stringify({
          type: 'version',
          serverVersion: DEFAULT_SERVER_VERSION,
          maxSchemaVersion,
        })
      );
    }
    await flushAsync(QUICK_FLUSH_TURNS);
  };

  if (sdkBackend) {
    await sdkBackend.connectAndHandshake();
    if (ownsFakeTimers && t) {
      t.mock.timers.tick(WS_SETTLE_PREWARM_MS);
      await flushAsync(QUICK_FLUSH_TURNS);
    }
  } else if (cams.some((cam) => cam.usesEufyWs())) {
    connectWs();
    await completeWsHandshake();
    if (ownsFakeTimers && t) {
      t.mock.timers.tick(WS_SETTLE_PREWARM_MS);
      await flushAsync(QUICK_FLUSH_TURNS);
    } else {
      configureEufyClientHooks({wsReadyAt: Date.now() - WS_SETTLE_PREWARM_MS});
    }
  }

  if (opts.startEncoders) {
    for (const cam of cams) {
      startEncoder(cam);
    }
  }

  const clearCaptures = () => {
    sentCommands.length = 0;
    setPropCalls.length = 0;
    sentRpc.length = 0;
    httpCalls.length = 0;
    frigateEventPosts.length = 0;
    frigateMaskPuts.length = 0;
    haWebhooks.length = 0;
    go2rtcPolls.length = 0;
  };
  clearCaptures();

  /**
   * Advances fake time deterministically in optional increments, flushing async promise chains around each step.
   *
   * @param {number} ms - Total milliseconds to advance.
   * @param {{ stepMs?: number, housekeeping?: boolean, turns?: number }} [stepOpts={}] - Step options.
   */
  const advance = async (ms, stepOpts = {}) => {
    const turns = typeof stepOpts.turns === 'number' ? stepOpts.turns : QUICK_FLUSH_TURNS;
    await flushAsync(turns);
    if (!t || !useFakeTimers || ms <= 0) {
      if (stepOpts.housekeeping) {
        runHousekeepingTick(Date.now());
      }
      await flushAsync(turns);
      return;
    }
    const rawStep = typeof stepOpts.stepMs === 'number' && stepOpts.stepMs > 0 ? stepOpts.stepMs : ms;
    let remaining = ms;
    while (remaining > 0) {
      const delta = remaining < rawStep ? remaining : rawStep;
      t.mock.timers.tick(delta);
      remaining -= delta;
      if (stepOpts.housekeeping) {
        runHousekeepingTick(Date.now());
      }
      await flushAsync(turns);
    }
  };

  /**
   * Delivers an inbound `{type: "event"}` frame over the active open mock WebSocket.
   *
   * @param {EufyWsEventPayload} eventPayload - Eufy WS event payload.
   */
  const emitWsEvent = (eventPayload) => {
    const serial = typeof eventPayload.serialNumber === 'string' ? eventPayload.serialNumber : '';
    const matchedCam = serial ? bySerial.get(serial) : undefined;
    const prevName = activeDecoderSpawnCameraName;
    activeDecoderSpawnCameraName = matchedCam ? matchedCam.getName() : '';
    try {
      const msgHandler = activeSocket && activeSocket.readyState === 1 ? activeSocket.handlers.get('message') : null;
      if (!msgHandler) {
        throw new Error('emitWsEvent requires an open mock WebSocket connection');
      }
      msgHandler(JSON.stringify({type: 'event', event: eventPayload}));
    } finally {
      activeDecoderSpawnCameraName = prevName;
    }
  };

  /**
   * Emits a device-scoped Eufy WS event for `cam`.
   *
   * @param {Camera} cam - Target camera.
   * @param {string} eventName - Eufy device event string (e.g. `'motion detected'`, `'livestream started'`).
   * @param {Record<string, unknown>} [extra={}] - Additional event fields (`state`, `name`, `value`, `buffer`, etc.).
   */
  const emitDeviceEvent = (cam, eventName, extra = {}) => {
    if (sdkBackend) {
      sdkBackend.emitDeviceEvent(cam, eventName, extra);
      return;
    }
    emitWsEvent({
      source: 'device',
      event: eventName,
      serialNumber: cam.getSerial(),
      ...extra,
    });
  };

  /**
   * Emits a station-scoped Eufy WS event for `stationSerial`.
   *
   * @param {string} stationSerial - HomeBase station serial number.
   * @param {string} eventName - Station event name (`'connect'`, `'close'`, `'database query by date'`, etc.).
   * @param {Record<string, unknown>} [extra={}] - Additional station event fields.
   */
  const emitStationEvent = (stationSerial, eventName, extra = {}) => {
    emitWsEvent({
      source: 'station',
      event: eventName,
      serialNumber: stationSerial,
      ...extra,
    });
  };

  /**
   * Returns the full `/api/status` payload for the configured cameras at `atNow`.
   *
   * @param {number} [atNow=Date.now()] - Evaluation timestamp in milliseconds.
   */
  const getStatus = (atNow = Date.now()) =>
    buildStatusPayload(cams, {
      shuttingDown,
      now: atNow,
      statusSources: activeStatusSources,
      eufyAdapter: adapter,
    });

  /**
   * Returns one camera's `/api/status` summary entry by `Camera` instance or camera `name`.
   *
   * @param {Camera|string} camOrName - Camera instance or configured camera name.
   * @param {number} [atNow=Date.now()] - Evaluation timestamp in milliseconds.
   * @returns {CameraStatusSummary}
   */
  const getCameraStatus = (camOrName, atNow = Date.now()) => {
    const targetName = typeof camOrName === 'string' ? camOrName : camOrName.getName();
    const found = getStatus(atNow).cameras.find((entry) => entry.name === targetName);
    if (!found) {
      throw new Error('Unknown scenario camera: ' + targetName);
    }
    return found;
  };

  /**
   * Returns one camera's non-null `/api/status` `session` slice, throwing when null.
   *
   * @param {Camera|string} camOrName - Camera instance or configured camera name.
   * @param {number} [atNow=Date.now()] - Evaluation timestamp in milliseconds.
   * @returns {NonNullable<CameraStatusSummary['session']>}
   */
  const getSessionStatus = (camOrName, atNow = Date.now()) => {
    const status = getCameraStatus(camOrName, atNow);
    if (!status.session) {
      throw new Error('Expected non-null session status for camera: ' + status.name);
    }
    return status.session;
  };

  /**
   * Returns one camera's non-null `/api/status` `backfill` slice, throwing when null.
   *
   * @param {Camera|string} camOrName - Camera instance or configured camera name.
   * @param {number} [atNow=Date.now()] - Evaluation timestamp in milliseconds.
   * @returns {NonNullable<CameraStatusSummary['backfill']>}
   */
  const getBackfillStatus = (camOrName, atNow = Date.now()) => {
    const status = getCameraStatus(camOrName, atNow);
    if (!status.backfill) {
      throw new Error('Expected non-null backfill status for camera: ' + status.name);
    }
    return status.backfill;
  };

  /**
   * Returns one camera's non-null `/api/status` `telemetry` slice, throwing when null.
   *
   * @param {Camera|string} camOrName - Camera instance or configured camera name.
   * @param {number} [atNow=Date.now()] - Evaluation timestamp in milliseconds.
   * @returns {NonNullable<CameraStatusSummary['telemetry']>}
   */
  const getTelemetryStatus = (camOrName, atNow = Date.now()) => {
    const status = getCameraStatus(camOrName, atNow);
    if (!status.telemetry) {
      throw new Error('Expected non-null telemetry status for camera: ' + status.name);
    }
    return status.telemetry;
  };

  /**
   * Returns one camera's non-null `/api/status` `encoder` slice, throwing when null.
   *
   * @param {Camera|string} camOrName - Camera instance or configured camera name.
   * @param {number} [atNow=Date.now()] - Evaluation timestamp in milliseconds.
   * @returns {NonNullable<CameraStatusSummary['encoder']>}
   */
  const getEncoderStatus = (camOrName, atNow = Date.now()) => {
    const status = getCameraStatus(camOrName, atNow);
    if (!status.encoder) {
      throw new Error('Expected non-null encoder status for camera: ' + status.name);
    }
    return status.encoder;
  };

  /**
   * Returns one HomeBase station's non-null `/api/status` summary entry, throwing when absent.
   *
   * @param {string} serial - Station serial number.
   * @param {number} [atNow=Date.now()] - Evaluation timestamp in milliseconds.
   * @returns {StationStatusSummary}
   */
  const getStationStatus = (serial, atNow = Date.now()) => {
    const found = getStatus(atNow).stations.find((entry) => entry.serial === serial);
    if (!found) {
      throw new Error('Unknown scenario station: ' + serial);
    }
    return found;
  };

  /**
   * Delivers one decoded YUV420p video frame (`1280x720`) through the camera's active spawned FFmpeg decoder stdout,
   * automatically feeding a starter Annex-B keyframe packet first if a P2P/download session has not spawned its
   * decoder yet.
   *
   * @param {Camera} cam - Target camera.
   * @param {number|Buffer|Uint8Array} [fillOrFrame=DEFAULT_FILL_BYTE] - Fill byte or full `FRAME_BYTES` buffer.
   */
  const pushDecodedFrame = (cam, fillOrFrame = DEFAULT_FILL_BYTE) => {
    const camName = cam.getName();
    const findActiveVideoDec = () => {
      for (let i = spawnedDecoders.length - 1; i >= 0; i--) {
        const candidate = spawnedDecoders[i];
        if (
          candidate.exitCode === null &&
          candidate.kind !== 'p2p-audio' &&
          (candidate.cameraName === camName || cams.length === 1)
        ) {
          return candidate;
        }
      }
      return null;
    };

    let videoDec = findActiveVideoDec();
    if (!videoDec) {
      if (sdkBackend) {
        const prevName = activeDecoderSpawnCameraName;
        activeDecoderSpawnCameraName = camName;
        try {
          onVideo(cam, {
            buffer: {data: [...SYNTHETIC_H264_KEYFRAME_BYTES]},
            metadata: {videoCodec: 'H264'},
          });
        } finally {
          activeDecoderSpawnCameraName = prevName;
        }
      } else {
        const camStatus = getCameraStatus(cam);
        const isDownload = camStatus.session?.active_mode === 'download';
        emitDeviceEvent(cam, isDownload ? 'download video data' : 'livestream video data', {
          buffer: {data: [...SYNTHETIC_H264_KEYFRAME_BYTES]},
          metadata: {videoCodec: 'H264'},
        });
      }
      videoDec = findActiveVideoDec();
    }
    if (!videoDec) {
      throw new Error('No active decoder process available for camera ' + camName);
    }
    const frameBuf =
      typeof fillOrFrame === 'number'
        ? Buffer.alloc(FRAME_BYTES, fillOrFrame)
        : Buffer.isBuffer(fillOrFrame)
          ? fillOrFrame
          : Buffer.from(fillOrFrame);
    videoDec.pushVideoFrame(frameBuf);
  };

  /**
   * Emits a diagnostic line on `cam`'s active spawned `'rtsp'` decoder stderr and exits it with `code`,
   * driving `handleRtspStreamDropped -> evaluateRtspDirectDrop`.
   *
   * @param {Camera} cam - Target RTSP camera.
   * @param {string} stderrLine - FFmpeg stderr diagnostic line (without trailing newline).
   * @param {number} [code=1] - Process exit code.
   */
  const failRtspProbe = (cam, stderrLine, code = 1) => {
    const camName = cam.getName();
    /** @type {FakeMediaProcess|null} */
    let rtspDec = null;
    for (let i = spawnedDecoders.length - 1; i >= 0; i--) {
      const candidate = spawnedDecoders[i];
      if (
        candidate.exitCode === null &&
        candidate.kind === 'rtsp' &&
        (candidate.cameraName === camName || cams.length === 1)
      ) {
        rtspDec = candidate;
        break;
      }
    }
    if (!rtspDec || !rtspDec.stderr) {
      throw new Error('No active RTSP decoder process available for camera ' + camName);
    }
    rtspDec.stderr.emit('data', Buffer.from(String(stderrLine) + '\n', 'utf8'));
    rtspDec.emitExit(code);
  };

  /**
   * Advances fake time through backfill settlement/recording wait, feeds a matching HomeBase
   * `'database query by date'` `.zxvideo` clip record, decodes one frame, emits `'download finished'`,
   * and advances past the post-playback hold so the pending BackfillJob completes cleanly.
   *
   * @param {Camera} cam - Target camera with a pending BackfillJob.
   * @param {{ stationSerial: string, triggerAt: number, slug: string }} clipSpec - Clip metadata.
   */
  const playBackfillClip = async (cam, clipSpec) => {
    const {stationSerial, triggerAt, slug} = clipSpec;
    await advance(36000, {stepMs: 6000, housekeeping: true});
    emitStationEvent(stationSerial, 'database query by date', {
      data: [
        {
          device_sn: cam.getSerial(),
          storage_path: '/media/mmcblk0p1/video/' + slug + '.zxvideo',
          cipher_id: 0,
          start_time: new Date(triggerAt + 1000).toISOString(),
        },
      ],
    });
    await advance(3000, {stepMs: 1000, housekeeping: true});
    pushDecodedFrame(cam, 0x44);
    emitDeviceEvent(cam, 'download finished');
    await advance(6000, {stepMs: 1000, housekeeping: true});
  };

  const httpHandler = createHttpRequestHandler(cams, {
    wakeCameraExternal,
    isShuttingDown,
    statusSources: activeStatusSources,
  });

  const dispose = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    shuttingDown = true;
    stopHousekeepingLoop();
    stopMediaTickers();
    stopTelemetryPoller();
    stopUpstreamVersionChecks();
    for (const cam of cams) {
      stopDecoder(cam);
      stop(cam, 'scenario dispose', {preemptedByViewer: false, initiator: 'bridge-test'});
    }
    for (const enc of spawnedEncoders) {
      enc.emitExit(0, 'SIGTERM');
    }
    if (sdkBackend) {
      sdkBackend.dispose();
    }
    stopWsClient();
    configureEncoderHooks({spawn: null, onEncoderDrop: null, isShuttingDown: () => false});
    configureDecoderHooks({spawn: null});
    setDecoderStopHandler(null);
    setRtspDropHandler(null);
    orchestratorContext.setPrivacyMaskInspector(null);
    resetFrigateClientHooks();
    resetFrigateMasksHooks();
    resetGo2rtcViewerHooks();
    resetUpstreamHealthHooks();
    resetEufyWsSession();
    resetOrchestratorContext();
    global.fetch = origFetch;
    if (ownsFakeTimers && t) {
      t.mock.timers.reset();
    }
  };

  if (t && typeof t.after === 'function') {
    t.after(dispose);
  }

  return Object.freeze({
    cams: Object.freeze([...cams]),
    sentCommands,
    setPropCalls,
    sentRpc,
    httpCalls,
    frigateEventPosts,
    frigateMaskPuts,
    haWebhooks,
    go2rtcPolls,
    spawnedEncoders,
    spawnedDecoders,
    now: () => Date.now(),
    flush: (turns = DEFAULT_FLUSH_TURNS) => flushAsync(turns),
    advance,
    clearCaptures,
    onWsCommand(/** @type {WsCommandResponder|null} */ responder) {
      wsResponder = responder;
    },
    onFetch(/** @type {FetchResponder|null} */ responder) {
      fetchResponder = responder;
    },
    setFrigateState(/** @type {FrigateStubPatch} */ patch) {
      if (patch.events !== undefined) {
        frigateEvents = patch.events;
      }
      if (patch.reviews !== undefined) {
        frigateReviews = patch.reviews;
      }
      if (patch.config !== undefined) {
        frigateConfig = patch.config;
      }
      if (typeof patch.createEventStatus === 'number') {
        frigateCreateStatus = patch.createEventStatus;
      }
      if (typeof patch.createEventIdPrefix === 'string' && patch.createEventIdPrefix) {
        frigateCreatePrefix = patch.createEventIdPrefix;
      }
    },
    setViewers(/** @type {Record<string, ViewerConsumerSpec[]|{ consumers?: ViewerConsumerSpec[] }>} */ viewerMap) {
      /** @type {Record<string, { consumers: ViewerConsumerSpec[] }>} */
      const next = {};
      for (const [camName, spec] of Object.entries(viewerMap)) {
        const list = Array.isArray(spec) ? spec : Array.isArray(spec.consumers) ? spec.consumers : [];
        next[camName] = {consumers: list.map((item) => ({...item}))};
      }
      go2rtcStreams = next;
    },
    async givenDeviceProperties(
      /** @type {Camera} */ cam,
      /** @type {Record<string, unknown>} */ props,
      /** @type {{ allowCardRebuild?: boolean, fullSync?: boolean, settle?: boolean }|boolean} */ syncOpts = false
    ) {
      const settle = typeof syncOpts === 'object' && syncOpts !== null ? syncOpts.settle !== false : true;
      const forwardOpts =
        typeof syncOpts === 'boolean'
          ? {allowCardRebuild: syncOpts, fullSync: true}
          : {allowCardRebuild: syncOpts.allowCardRebuild, fullSync: syncOpts.fullSync};
      if (sdkBackend) {
        sdkBackend.givenDeviceProperties(cam, props, forwardOpts);
      } else {
        applyDeviceProperties(cam, props, forwardOpts);
      }
      if (settle) {
        await flushAsync(DEFAULT_FLUSH_TURNS);
      }
    },
    emitWsEvent,
    emitDeviceEvent,
    emitStationEvent,
    setSdkRecordings(/** @type {string} */ serial, /** @type {ReadonlyArray<Record<string, unknown>>} */ records) {
      if (!sdkBackend) {
        throw new Error('setSdkRecordings requires adapter="eufy-sdk"');
      }
      sdkBackend.setRecordings(serial, records);
    },
    getPlatformCapabilities() {
      if (sdkBackend) {
        return sdkBackend.getCapabilities();
      }
      return cams.some((cam) => cam.usesEufyWs()) ? defaultEufyWsPlatform.getCapabilities() : null;
    },
    disconnectWs() {
      if (sdkBackend) {
        sdkBackend.disconnect();
        return;
      }
      if (activeSocket && activeSocket.readyState === 1) {
        activeSocket.close();
      }
    },
    async reconnectWs(maxSchemaVersion = DEFAULT_SCHEMA_VERSION) {
      if (sdkBackend) {
        await sdkBackend.reconnect();
        if (ownsFakeTimers && t) {
          t.mock.timers.tick(WS_SETTLE_PREWARM_MS);
          await flushAsync(QUICK_FLUSH_TURNS);
        }
        return;
      }
      connectWs();
      await completeWsHandshake(maxSchemaVersion);
      configureEufyClientHooks({wsReadyAt: Date.now() - WS_SETTLE_PREWARM_MS});
    },
    async pollViewers(/** @type {Partial<Parameters<typeof pollViewers>[1]>} */ hookOverrides = {}) {
      await pollViewers(cams, {
        isShuttingDown,
        fetchAllCameraTelemetry: sdkBackend ? () => sdkBackend.refreshAllTelemetry() : fetchAllCameraTelemetry,
        stopCam: stop,
        triggerCam: trigger,
        ...hookOverrides,
      });
      await flushAsync(QUICK_FLUSH_TURNS);
    },
    wakeCamera(/** @type {Camera} */ cam, /** @type {Parameters<typeof wakeCameraExternal>[1]} */ req) {
      return wakeCameraExternal(cam, req);
    },
    startEncoders() {
      if (sdkBackend) {
        const wsUp = sdkBackend.platform.isReady();
        for (const cam of cams) {
          const changed = cam.getTelemetry().updateServiceHealth({wsConnected: wsUp});
          if (changed) {
            renderCameraCards(cam);
          }
          startEncoder(cam);
        }
        return;
      }
      ensureCameraEncodersStarted({wsConnected: isWsReady()});
      for (const cam of cams) {
        startEncoder(cam);
      }
    },
    pushDecodedFrame,
    failRtspProbe,
    playBackfillClip,
    async requestHttp(/** @type {string} */ method, /** @type {string} */ url, /** @type {string|null} */ body = null) {
      const req = Object.assign(new PassThrough(), {
        method,
        url,
        headers: body !== null ? {'content-type': 'application/json'} : {},
      });
      /** @type {Record<string, string>} */
      const headers = {};
      let status = 0;
      let text = '';
      await new Promise((resolve) => {
        const res = {
          setHeader(/** @type {string} */ key, /** @type {string} */ val) {
            headers[String(key).toLowerCase()] = String(val);
          },
          writeHead(/** @type {number} */ code, /** @type {Record<string, string>} */ hdrs = {}) {
            status = code;
            for (const [key, val] of Object.entries(hdrs)) {
              headers[String(key).toLowerCase()] = String(val);
            }
          },
          end(/** @type {string|Buffer} */ chunk = '') {
            text += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
            resolve(undefined);
          },
        };
        void httpHandler(
          /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (req)),
          /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res))
        );
        req.end(body !== null ? body : undefined);
      });
      return {
        status,
        headers,
        text,
        json: /** @type {ParsedHttpJson} */ (text ? JSON.parse(text) : {}),
      };
    },
    getStatus,
    getCameraStatus,
    getSessionStatus,
    getBackfillStatus,
    getTelemetryStatus,
    getEncoderStatus,
    getStationStatus,
    getConfig: (/** @type {Parameters<typeof buildConfigPayload>[1]} */ cfgOpts) => buildConfigPayload(cams, cfgOpts),
    getSelectedFrame: (/** @type {Camera} */ cam, /** @type {number} */ atNow = Date.now()) =>
      selectEncoderFrame(cam, atNow),
    dispose,
  });
}

/**
 * @typedef {Readonly<{
 *   callCount: () => number,
 *   reset: () => void,
 *   restore: () => void,
 * }>} OverlayCallSpy
 */

/**
 * Attaches a `t.mock.method` spy onto `cam`'s bound card theme renderer `draw()` method.
 *
 * @param {import('node:test').TestContext} t - Node test context.
 * @param {Camera} cam - Camera whose layout-bound card renderer is spied on.
 * @returns {OverlayCallSpy}
 */
function spyCardDraw(t, cam) {
  const renderer = rendererFor(cam.getCard().getLayout());
  const spy = t.mock.method(renderer, 'draw');
  return Object.freeze({
    callCount: () => spy.mock.callCount(),
    reset: () => spy.mock.resetCalls(),
    restore: () => spy.mock.restore(),
  });
}

/**
 * Attaches a `t.mock.method` spy onto `yuvCanvas.drawHudSurface` to count frosted HUD backdrop computations.
 *
 * @param {import('node:test').TestContext} t - Node test context.
 * @returns {OverlayCallSpy}
 */
function spyHudBackdropDraw(t) {
  const spy = t.mock.method(yuvCanvas, 'drawHudSurface');
  return Object.freeze({
    callCount: () => spy.mock.callCount(),
    reset: () => spy.mock.resetCalls(),
    restore: () => spy.mock.restore(),
  });
}

/**
 * @typedef {{
 *   Camera: typeof import('../../../src/domain/camera').Camera,
 *   createScenarioDriver: typeof createScenarioDriver,
 *   stop: typeof import('../../../src/session').stop,
 *   stopDecoder: typeof import('../../../src/media/decoder').stopDecoder,
 * }} IsolatedBridgeModules
 */

/**
 * Evaluates `fn` against freshly loaded `src/` modules initialized from an isolated `config.yaml` string
 * (such as `audio: false`), disposing any created scenario drivers and restoring cached modules and
 * `process.env.BRIDGE_CONFIG` afterward.
 *
 * @template T
 * @param {string} rawConfigYaml - Complete `config.yaml` document for the isolated run.
 * @param {(mods: IsolatedBridgeModules) => Promise<T>|T} fn - Callback receiving the isolated entry points.
 * @returns {Promise<T>}
 */
async function withBridgeConfig(rawConfigYaml, fn) {
  const tmpDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'scenario-cfg-'));
  const cfgPath = path.join(tmpDir, 'config.yaml');
  fs.writeFileSync(cfgPath, rawConfigYaml, 'utf8');

  try {
    return await withFreshSrcModules(
      {BRIDGE_CONFIG: cfgPath},
      async () => {
        /** @type {Array<{ dispose: () => void }>} */
        const createdDrivers = [];
        try {
          const {Camera: IsolatedCamera} = /** @type {typeof import('../../../src/domain/camera')} */ (
            require('../../../src/domain/camera')
          );
          const {stopDecoder: isolatedStopDecoder} = /** @type {typeof import('../../../src/media/decoder')} */ (
            require('../../../src/media/decoder')
          );
          const {stop: isolatedStop} = /** @type {typeof import('../../../src/session')} */ (
            require('../../../src/session')
          );
          const {createScenarioDriver: rawCreateDriver} =
            /** @type {{ createScenarioDriver: typeof createScenarioDriver }} */ (require('./scenario-driver'));

          /** @type {typeof createScenarioDriver} */
          const trackedCreateDriver = async (t, cams, opts) => {
            const drv = await rawCreateDriver(t, cams, opts);
            createdDrivers.push(drv);
            return drv;
          };

          return await fn({
            Camera: IsolatedCamera,
            createScenarioDriver: trackedCreateDriver,
            stop: isolatedStop,
            stopDecoder: isolatedStopDecoder,
          });
        } finally {
          for (const drv of createdDrivers) {
            drv.dispose();
          }
        }
      },
      {extraPaths: [__filename, require.resolve('./sdk-scenario-backend')]}
    );
  } finally {
    fs.rmSync(tmpDir, {recursive: true, force: true});
  }
}

module.exports = {
  createScenarioDriver,
  spyCardDraw,
  spyHudBackdropDraw,
  withBridgeConfig,
};
