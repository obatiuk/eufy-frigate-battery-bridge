// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Shared performance suite fixtures on the Camera API:
 *   - Keeps all src/ require() calls lazy inside setup functions so PT-01 measures genuine cold module load.
 *   - Provides a 6-camera topology, deterministic YUV420p backdrop frame, non-spawning mock encoder
 *     and decoder handles, and behavioral idle, live P2P, and backfill download Camera builders.
 */
'use strict';

const BASE_NOW_MS = 1_700_000_000_000;
const LIVE_TICK_MS = 67;
const IDLE_TICK_MS = 200;
const STEADY_IDLE_OFFSET_MS = 10_000;
const CARD_WARMUP_WAKE_OFFSET_MS = 100;
const CARD_WARMUP_STOP_OFFSET_MS = 200;
const CARD_WARMUP_COOLDOWN_OFFSET_MS = 5_000;
const CARD_WARMUP_BACKFILL_OFFSET_MS = 5_100;

const POST_WAKE_START_OFFSET_MS = 1_000;
const POST_WAKE_FRAME_OFFSET_MS = 1_300;
const POST_WAKE_FILED_OFFSET_MS = 1_400;
const POST_WAKE_CLEAR_OFFSET_MS = 2_000;
const POST_WAKE_STOP_OFFSET_MS = 3_000;
const POST_WAKE_IDLE_OFFSET_MS = 60_000;

const LIVE_HOLD_MS = 60_000;
const MOTION_HOLD_MS = 15_000;
const MOTION_PRIORITY = 10;

const DEFAULT_POOLED_BUFFERS = 8;
const DEFAULT_PREBUFFERED_FRAMES = 4;
const BURST_STEP_MS = 10;
const SYNTHETIC_CLIP_MS = 15_000;

const LUMA_X_STRIDE = 3;
const LUMA_Y_STRIDE = 5;
const BYTE_MASK = 0xff;
const CHROMA_HALF_DIVISOR = 2;
const CHROMA_PLANE_DIVISOR = 4;
const CHROMA_U_BASE = 0x60;
const CHROMA_V_BASE = 0xa0;
const CHROMA_GRADIENT_MASK = 0x3f;
const DEFAULT_STATION_SERIAL = 'SN0000000100';
const DEFAULT_LAST_SEEN = '14:30';

/**
 * @typedef {{
 *   id: string,
 *   title: string,
 *   group: 'startup'|'in-memory'|'media'|'digest',
 *   kind: 'startup'|'in-memory'|'media'|'digest',
 *   iterations: number,
 *   warmup: number,
 *   isAsync?: boolean,
 *   metricKeys?: readonly string[],
 *   extraMetricKeys?: readonly string[],
 *   setup?: () => unknown,
 *   run?: (ctx: never, i: number) => unknown,
 *   runStartup?: () => Record<string, number>,
 *   runMedia?: (opts?: Record<string, unknown>) => Promise<Record<string, unknown>>,
 *   teardown?: (ctx: never) => void,
 *   collectExtraMetrics?: (ctx: never) => Record<string, number>,
 *   computeDigests?: () => Readonly<Record<string, string>>,
 * }} PerfScenarioSpec
 */

const PERF_CONFIG_YAML = [
  'width: 1280',
  'height: 720',
  'live_fps: 15',
  'idle_fps: 5',
  'audio: true',
  'card_show_on_live: true',
  'cameras:',
  '  - name: porch_doorbell',
  '    serial: SN0000000001',
  '    station_serial: SN0000000100',
  '    mode: backfill',
  '    card_theme: glance',
  '  - name: driveway_cam',
  '    serial: SN0000000002',
  '    station_serial: SN0000000100',
  '    mode: rtsp',
  '    card_theme: pebbles',
  '  - name: backyard_cam',
  '    serial: SN0000000003',
  '    station_serial: SN0000000100',
  '    mode: auto',
  '    card_theme: minimal',
  '  - name: side_gate_cam',
  '    serial: SN0000000004',
  '    station_serial: SN0000000100',
  '    mode: p2p',
  '    card_theme: hud',
  '  - name: patio_cam',
  '    serial: SN0000000005',
  '    station_serial: SN0000000100',
  '    mode: backfill',
  '    card_theme: glance',
  '    track_stuck_spotlight: true',
  '  - name: garage_direct',
  '    rtsp_url: rtsp://viewer:changeme@192.0.2.50:554/stream1',
  '    card_theme: minimal',
  '',
].join('\n');

const SIX_CAM_RAW_CONFIGS = Object.freeze([
  Object.freeze({
    name: 'porch_doorbell',
    serial: 'SN0000000001',
    station_serial: DEFAULT_STATION_SERIAL,
    mode: 'backfill',
    card_theme: 'glance',
  }),
  Object.freeze({
    name: 'driveway_cam',
    serial: 'SN0000000002',
    station_serial: DEFAULT_STATION_SERIAL,
    mode: 'rtsp',
    card_theme: 'pebbles',
  }),
  Object.freeze({
    name: 'backyard_cam',
    serial: 'SN0000000003',
    station_serial: DEFAULT_STATION_SERIAL,
    mode: 'auto',
    card_theme: 'minimal',
  }),
  Object.freeze({
    name: 'side_gate_cam',
    serial: 'SN0000000004',
    station_serial: DEFAULT_STATION_SERIAL,
    mode: 'p2p',
    card_theme: 'hud',
  }),
  Object.freeze({
    name: 'patio_cam',
    serial: 'SN0000000005',
    station_serial: DEFAULT_STATION_SERIAL,
    mode: 'backfill',
    card_theme: 'glance',
    track_stuck_spotlight: true,
  }),
  Object.freeze({
    name: 'garage_direct',
    rtsp_url: 'rtsp://viewer:changeme@192.0.2.50:554/stream1',
    card_theme: 'minimal',
  }),
]);

const ALL_TELEMETRY_CONFIG = Object.freeze({
  battery: true,
  power_source: true,
  wifi: true,
  rssi: true,
  temperature: true,
  last_seen: true,
});

const SEEDED_EUFY_TELEMETRY = Object.freeze({
  state: 1,
  battery: 84,
  chargingStatus: 4,
  wifiSignalLevel: 3,
  wifiRssi: -63,
  batteryTemperature: 22,
  light: false,
  powerWorkingMode: 0,
  recordingClipLength: 20,
  recordingEndClipMotionStops: true,
  videoStreamingQuality: 3,
  motionDetection: true,
  motionDetectionTypeHuman: true,
  rtspStream: true,
  rtspStreamUrl: 'rtsp://viewer:changeme@192.0.2.10:554/live0',
  stationSerialNumber: DEFAULT_STATION_SERIAL,
});

let syntheticSerialCounter = 10;

/**
 * Allocates a deterministic YUV420p backdrop frame with luma and U/V chroma gradients.
 *
 * @param {{ frameBytes?: number, width?: number, height?: number }} [opts={}] - Optional geometry override.
 * @returns {Buffer}
 */
function createBackdropFrame(opts = {}) {
  const cfg = require('../../../src/infra/config');
  const frameBytes = opts.frameBytes ?? cfg.FRAME;
  const width = opts.width ?? cfg.W;
  const height = opts.height ?? cfg.H;
  const lumaBytes = width * height;
  const chromaWidth = Math.floor(width / CHROMA_HALF_DIVISOR);
  const chromaHeight = Math.floor(height / CHROMA_HALF_DIVISOR);
  const chromaPlaneBytes = Math.floor(lumaBytes / CHROMA_PLANE_DIVISOR);

  const buf = Buffer.alloc(frameBytes);
  for (let y = 0; y < height; y++) {
    const rowOffset = y * width;
    for (let x = 0; x < width; x++) {
      buf[rowOffset + x] = (x * LUMA_X_STRIDE + y * LUMA_Y_STRIDE) & BYTE_MASK;
    }
  }
  for (let y = 0; y < chromaHeight; y++) {
    const rowOffset = y * chromaWidth;
    for (let x = 0; x < chromaWidth; x++) {
      buf[lumaBytes + rowOffset + x] = CHROMA_U_BASE + (x & CHROMA_GRADIENT_MASK);
      buf[lumaBytes + chromaPlaneBytes + rowOffset + x] = CHROMA_V_BASE - (y & CHROMA_GRADIENT_MASK);
    }
  }
  return buf;
}

/**
 * Creates a non-spawning mock FFmpeg encoder handle for Camera.attachEncoder.
 *
 * @param {{ videoWrites: number, audioWrites: number }} [stats] - Optional write counters for tests.
 * @returns {import('node:child_process').ChildProcess}
 */
function createMockEncoderHandle(stats = undefined) {
  const videoSink = {
    writable: true,
    writableNeedDrain: false,
    write: stats
      ? () => {
          stats.videoWrites++;
          return true;
        }
      : () => true,
    on() {},
    once() {},
    end() {},
  };
  const audioSink = {
    writable: true,
    writableNeedDrain: false,
    write: stats
      ? () => {
          stats.audioWrites++;
          return true;
        }
      : () => true,
    on() {},
    once() {},
    end() {},
  };
  return /** @type {import('node:child_process').ChildProcess} */ (
    /** @type {unknown} */ ({
      pid: undefined,
      exitCode: 0,
      killed: true,
      stdin: videoSink,
      stdio: [videoSink, null, null, audioSink],
      kill() {
        return true;
      },
      on() {
        return this;
      },
      once() {
        return this;
      },
      removeListener() {
        return this;
      },
    })
  );
}

/**
 * Creates a non-spawning mock FFmpeg decoder ChildProcess for configureDecoderHooks({spawn}).
 *
 * @param {{ videoPacketsWritten: number }} [stats] - Optional packet write counter.
 * @returns {import('node:child_process').ChildProcess}
 */
function createMockDecoderChild(stats = undefined) {
  const stdinSink = {
    writable: true,
    writableNeedDrain: false,
    write: stats
      ? () => {
          stats.videoPacketsWritten++;
          return true;
        }
      : () => true,
    on() {
      return this;
    },
    once() {
      return this;
    },
    end() {},
  };
  const noopReadable = {
    closed: true,
    readableEnded: true,
    on() {
      return this;
    },
    once() {
      return this;
    },
    pause() {},
    resume() {},
  };
  return /** @type {import('node:child_process').ChildProcess} */ (
    /** @type {unknown} */ ({
      pid: undefined,
      exitCode: null,
      signalCode: null,
      stdin: stdinSink,
      stdout: noopReadable,
      stderr: noopReadable,
      stdio: [stdinSink, noopReadable, noopReadable],
      kill() {
        return true;
      },
      on() {
        return this;
      },
      once() {
        return this;
      },
      removeListener() {
        return this;
      },
    })
  );
}

/**
 * Generates a deterministic placeholder serial number when a single-camera fixture omits one.
 *
 * @returns {string}
 */
function nextFixtureSerial() {
  const idx = syntheticSerialCounter++;
  return 'SN000000' + String(idx).padStart(4, '0');
}

/**
 * Constructs a seeded Camera in steady-state IDLE past startup keyframe bursts, optionally warming
 * waking and busy card buffers via public behavioral lifecycle transitions.
 *
 * @param {{
 *   theme?: string,
 *   name?: string,
 *   serial?: string,
 *   stationSerial?: string,
 *   mode?: string,
 *   backdropFrame?: Buffer,
 *   now?: number,
 *   attachEncoder?: boolean,
 *   initializeAllCardStates?: boolean,
 *   extraConfig?: Record<string, unknown>,
 * }} [opts={}] - Idle camera fixture options.
 * @returns {{
 *   cam: import('../../../src/domain/camera').Camera,
 *   backdropFrame: Buffer,
 *   encoder: import('node:child_process').ChildProcess|null,
 *   encoderStats: { videoWrites: number, audioWrites: number },
 *   startNow: number,
 * }}
 */
function createIdleCamera(opts = {}) {
  const {Camera} = require('../../../src/domain/camera');
  const {stations} = require('../../../src/domain/station');
  const {renderCameraCards} = require('../../../src/overlay/card-renderer');
  const {pushFrameToEncoder} = require('../../../src/media/encoder');

  const now = opts.now ?? BASE_NOW_MS;
  const theme = opts.theme || 'minimal';
  const serial = opts.serial || nextFixtureSerial();
  const stationSerial = opts.stationSerial || DEFAULT_STATION_SERIAL;
  const backdropFrame = opts.backdropFrame || createBackdropFrame();
  stations.get(stationSerial).markKnown();

  const rawCfg = {
    name: opts.name || 'perf_' + theme + '_' + serial.toLowerCase(),
    serial,
    station_serial: stationSerial,
    mode: opts.mode || 'p2p',
    card_theme: theme,
    card_show_on_live: true,
    telemetry: ALL_TELEMETRY_CONFIG,
    ...(opts.extraConfig || {}),
  };

  const cam = new Camera(rawCfg, {frame: backdropFrame, lastSeen: DEFAULT_LAST_SEEN}, renderCameraCards);
  if (cam.usesEufyWs()) {
    cam.applyTelemetryProperties(SEEDED_EUFY_TELEMETRY, false, now);
  }

  const encoderStats = {videoWrites: 0, audioWrites: 0};
  const shouldAttachEncoder = opts.attachEncoder !== false;
  const encoder = shouldAttachEncoder ? createMockEncoderHandle(encoderStats) : null;
  if (encoder) {
    cam.attachEncoder(encoder, now);
  }

  if (opts.initializeAllCardStates) {
    const wakeAt = now + CARD_WARMUP_WAKE_OFFSET_MS;
    cam.beginSession('p2p', wakeAt, false);
    cam.selectEncoderFrame(wakeAt);
    cam.terminateSession(now + CARD_WARMUP_STOP_OFFSET_MS, 'card warmup');
    cam.clearP2pStopInFlight();
    cam.advanceSessionCooldown(now + CARD_WARMUP_COOLDOWN_OFFSET_MS);

    const bfAt = now + CARD_WARMUP_BACKFILL_OFFSET_MS;
    cam.queueEventBackfill(bfAt, {
      eventName: 'motion detected',
      reason: 'motion detected',
      evPriority: MOTION_PRIORITY,
      recordingActive: true,
    });
    cam.selectEncoderFrame(bfAt);
    cam.clearPendingBackfill();
  }

  renderCameraCards(cam);
  const startNow = now + STEADY_IDLE_OFFSET_MS;
  if (encoder) {
    pushFrameToEncoder(cam, startNow - IDLE_TICK_MS);
  }

  return {cam, backdropFrame, encoder, encoderStats, startNow};
}

/**
 * Constructs a Camera in an active live P2P session using public behavioral wake and frame entry points.
 *
 * @param {{
 *   theme?: string,
 *   withFirstFrame?: boolean,
 *   backdropFrame?: Buffer,
 *   now?: number,
 * }} [opts={}] - Live P2P camera fixture options.
 * @returns {{
 *   cam: import('../../../src/domain/camera').Camera,
 *   backdropFrame: Buffer,
 *   encoder: import('node:child_process').ChildProcess,
 *   encoderStats: { videoWrites: number, audioWrites: number },
 *   startNow: number,
 * }}
 */
function createLiveP2pCamera(opts = {}) {
  const {handleDecodedP2pFrame} = require('../../../src/media/decoder');

  const base = createIdleCamera({
    theme: opts.theme || 'minimal',
    mode: 'p2p',
    backdropFrame: opts.backdropFrame,
    now: opts.now,
    attachEncoder: true,
  });
  const wakeAt = base.startNow;
  base.cam.beginSession('p2p', wakeAt, true);
  base.cam.applyMotionTrigger(wakeAt, {reason: 'motion detected', ms: LIVE_HOLD_MS});
  if (opts.withFirstFrame !== false) {
    base.cam.markP2pVideoPacketReceived(wakeAt + LIVE_TICK_MS);
    handleDecodedP2pFrame(base.cam, base.backdropFrame, wakeAt + LIVE_TICK_MS);
  }
  return {
    cam: base.cam,
    backdropFrame: base.backdropFrame,
    encoder: /** @type {import('node:child_process').ChildProcess} */ (base.encoder),
    encoderStats: base.encoderStats,
    startNow: wakeAt + IDLE_TICK_MS,
  };
}

/**
 * Constructs a Camera in active HomeBase clip backfill playback with warm downloadFramePool buffers.
 *
 * @param {{
 *   theme?: string,
 *   pooledBuffers?: number,
 *   prebufferedFrames?: number,
 *   backdropFrame?: Buffer,
 *   now?: number,
 * }} [opts={}] - Backfill camera fixture options.
 * @returns {{
 *   cam: import('../../../src/domain/camera').Camera,
 *   backdropFrame: Buffer,
 *   encoder: import('node:child_process').ChildProcess,
 *   encoderStats: { videoWrites: number, audioWrites: number },
 *   startNow: number,
 * }}
 */
function createBackfillCamera(opts = {}) {
  const {handleDecodedP2pFrame} = require('../../../src/media/decoder');
  const {pushFrameToEncoder} = require('../../../src/media/encoder');

  const base = createIdleCamera({
    theme: opts.theme || 'minimal',
    mode: 'backfill',
    backdropFrame: opts.backdropFrame,
    now: opts.now,
    attachEncoder: true,
  });
  const dlStartAt = base.startNow;
  const clip = Object.freeze({
    storagePath: '/media/mmcblk0p1/video/20261128/clip001.zxvideo',
    cipherId: 1,
    clipMs: SYNTHETIC_CLIP_MS,
    event: 'motion detected',
    personName: '',
    reason: 'motion detected',
  });
  base.cam.beginBackfillDownload(clip, dlStartAt);
  base.cam.markP2pVideoPacketReceived(dlStartAt);
  handleDecodedP2pFrame(base.cam, base.backdropFrame, dlStartAt);

  const pooledBuffers = opts.pooledBuffers ?? DEFAULT_POOLED_BUFFERS;
  const prebufferedFrames = opts.prebufferedFrames ?? DEFAULT_PREBUFFERED_FRAMES;
  const burstTotal = pooledBuffers + prebufferedFrames;
  for (let idx = 1; idx <= burstTotal; idx++) {
    handleDecodedP2pFrame(base.cam, base.backdropFrame, dlStartAt + idx * BURST_STEP_MS);
  }
  let cursorNow = dlStartAt;
  for (let tick = 1; tick <= pooledBuffers; tick++) {
    cursorNow = dlStartAt + tick * LIVE_TICK_MS;
    pushFrameToEncoder(base.cam, cursorNow);
  }

  return {
    cam: base.cam,
    backdropFrame: base.backdropFrame,
    encoder: /** @type {import('node:child_process').ChildProcess} */ (base.encoder),
    encoderStats: base.encoderStats,
    startNow: cursorNow,
  };
}

/**
 * Constructs and seeds the 6-camera topology in fresh_boot or post_wake_idle state.
 *
 * @param {{ postWake?: boolean, now?: number }} [opts={}] - Topology seeding options.
 * @returns {{
 *   cams: import('../../../src/domain/camera').Camera[],
 *   bySerial: Map<string, import('../../../src/domain/camera').Camera>,
 *   backdropFrame: Buffer,
 *   statusOpts: Readonly<{
 *     now: number,
 *     startMs: number,
 *     wsConnected: boolean,
 *     initialTelemetryLoaded: boolean,
 *   }>,
 * }}
 */
function createSixCameraTopology(opts = {}) {
  const {Camera} = require('../../../src/domain/camera');
  const {stations} = require('../../../src/domain/station');
  const {renderCameraCards} = require('../../../src/overlay/card-renderer');
  const {handleDecodedP2pFrame} = require('../../../src/media/decoder');

  const baseNow = opts.now ?? BASE_NOW_MS;
  const postWake = Boolean(opts.postWake);
  stations.get(DEFAULT_STATION_SERIAL).markKnown();
  const backdropFrame = createBackdropFrame();
  /** @type {Map<string, import('../../../src/domain/camera').Camera>} */
  const bySerial = new Map();

  const cams = SIX_CAM_RAW_CONFIGS.map((rawCfg) => {
    const cam = new Camera({...rawCfg}, {frame: backdropFrame, lastSeen: DEFAULT_LAST_SEEN}, renderCameraCards);
    if (cam.usesEufyWs()) {
      cam.applyTelemetryProperties(SEEDED_EUFY_TELEMETRY, false, baseNow);
      bySerial.set(cam.getSerial(), cam);
    }
    cam.attachEncoder(createMockEncoderHandle(), baseNow);
    renderCameraCards(cam);

    if (postWake && cam.usesEufyWs()) {
      const wakeAt = baseNow + POST_WAKE_START_OFFSET_MS;
      cam.queueEventBackfill(wakeAt, {
        eventName: 'motion detected',
        reason: 'motion detected',
        evPriority: MOTION_PRIORITY,
        recordingActive: true,
      });
      cam.beginSession('p2p', wakeAt, false);
      cam.applyMotionTrigger(wakeAt, {reason: 'motion detected', ms: MOTION_HOLD_MS});
      cam.markP2pVideoPacketReceived(baseNow + POST_WAKE_FRAME_OFFSET_MS);
      handleDecodedP2pFrame(cam, backdropFrame, baseNow + POST_WAKE_FRAME_OFFSET_MS);
      cam.tryUpgradeOrQueueFrigateEvent('motion', '', baseNow + POST_WAKE_FRAME_OFFSET_MS);
      cam.completeFrigateEventFiling(baseNow + POST_WAKE_FILED_OFFSET_MS);
      cam.getEventFiling().recordCreatedId('evt-' + cam.getName());
      cam.recordMotionCleared(baseNow + POST_WAKE_CLEAR_OFFSET_MS, {eventName: 'motion detected'});
      cam.terminateSession(baseNow + POST_WAKE_STOP_OFFSET_MS, 'motion hold expired');
      cam.clearP2pStopInFlight();
      cam.advanceSessionCooldown(baseNow + POST_WAKE_IDLE_OFFSET_MS);
      cam.getEventFiling().refresh(baseNow + POST_WAKE_IDLE_OFFSET_MS);
      renderCameraCards(cam);
    }
    return cam;
  });

  const statusOpts = Object.freeze({
    now: baseNow + POST_WAKE_IDLE_OFFSET_MS,
    startMs: baseNow,
    wsConnected: true,
    initialTelemetryLoaded: true,
  });

  return {cams, bySerial, backdropFrame, statusOpts};
}

module.exports = {
  BASE_NOW_MS,
  LIVE_TICK_MS,
  IDLE_TICK_MS,
  PERF_CONFIG_YAML,
  createBackdropFrame,
  createMockDecoderChild,
  createIdleCamera,
  createLiveP2pCamera,
  createBackfillCamera,
  createSixCameraTopology,
};
