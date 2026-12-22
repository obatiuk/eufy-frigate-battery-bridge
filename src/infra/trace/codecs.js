// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Binary .ebtr trace record codecs, scene classification, and FFmpeg/WS/go2rtc tracers.
 */
'use strict';

const {extractFfmpegStderrLines} = require('../logger');
const {
  TRACE_ENABLED,
  TRACE_EVENTS,
  TRACE_FLAGS,
  SCENE_TAGS,
  hashYuvFrame64,
  traceEmit,
  internTraceString,
  triggerTraceWindow,
} = require('.');
const {clampTraceUint, createEncoderProgressState, consumeEncoderProgressChunk} = require('./progress-parser');

/**
 * @typedef {{
 *   hasFreshFrame(now: number, maxAgeMs: number): boolean,
 *   isFrameNew(): boolean,
 *   getLastFrame(): Uint8Array|null,
 *   getTraceCamId(): number,
 *   getBufferedLiveFrameCount(): number,
 *   isEncoderStdinBackpressured(): boolean,
 * }} TraceCameraFrames
 */

/**
 * @typedef {{
 *   isLiveCardSuppressed(): boolean,
 *   peekWakingBuffer(): Uint8Array|null,
 *   peekBusyBuffer(): Uint8Array|null,
 *   getAsleepBuffer(): Uint8Array,
 * }} TraceCameraCard
 */

/**
 * @typedef {{
 *   isSessionActive(): boolean,
 *   isBackfillPlayback(): boolean,
 *   hasBufferedBackfillFrames(): boolean,
 *   isSeedingOfflineSnapshot(): boolean,
 *   getFrames(): TraceCameraFrames,
 *   getCard(): TraceCameraCard,
 *   getSession(): { getId(): number },
 *   getBackfill(): { isFinished(): boolean, getPlayback(): { getBufferedFrames(): ReadonlyArray<Uint8Array> } },
 *   getTelemetry(): { isDeviceOffline(): boolean },
 * }} TraceCamera
 */

/**
 * @typedef {{
 *   failures: number,
 *   spawnMonoMs: number,
 *   lastWriteMonoMs: number,
 *   backpressureSinceMonoMs: number,
 * }} EncoderTraceTimingState
 */

/**
 * @typedef {{
 *   camId: number,
 *   sessionId: number,
 *   frameHash32: number,
 *   interWriteDeltaUs: number,
 *   sceneTag: number,
 *   meanY: number,
 *   overlayRenderUs: number,
 *   writeCallUs: number,
 *   backpressured: boolean,
 *   keyframe: boolean,
 * }} EncStdinWriteFields
 */

/**
 * @typedef {{
 *   frame: number,
 *   outTimeMs: number,
 *   totalSizeKB: number,
 *   qTenths: number,
 *   dropFrames: number,
 *   dupDropPacked: number,
 * }} EncProgressFields
 */

/**
 * @typedef {{
 *   lineBuf: Uint8Array,
 *   lineLen: number,
 *   lineOverflow: boolean,
 *   frame: number,
 *   outTimeUs: number,
 *   dropFrames: number,
 * }} DecoderProgressParserState
 */

/**
 * @typedef {{
 *   lineBuf: Uint8Array,
 *   lineLen: number,
 *   lineOverflow: boolean,
 *   hasBasePts: boolean,
 *   basePts: number,
 *   lastFrame: number,
 *   lastOutTimeMs: number,
 *   hasEmitted: boolean,
 *   lastEmitFrame: number,
 *   lastEmitOutTimeMs: number,
 *   lastEmitMonoMs: number,
 * }} RtspMuxStatsParserState
 */

/**
 * @typedef {{
 *   camId: number,
 *   sessionId: number,
 *   mode: number,
 *   frame: number,
 *   outTimeMs: number,
 *   dropFrames: number,
 * }} DecProgressFields
 */

/**
 * @typedef {{
 *   camId: number,
 *   sessionId: number,
 *   byteLength: number,
 *   nalMask: number,
 *   sourceFps: number,
 *   width: number,
 *   height: number,
 *   isKey: boolean,
 *   dropped: boolean,
 * }} P2pVideoPktFields
 */

/**
 * @typedef {{
 *   camId: number,
 *   corrId: number,
 *   rawBytes: number,
 *   parseUs: number,
 *   kindCode: number,
 *   ok: boolean,
 *   slowParse: boolean,
 * }} WsMsgInFields
 */

/**
 * @typedef {{
 *   camId: number,
 *   corrId: number,
 *   cmdCode: number,
 *   rttUs: number,
 *   ok: boolean,
 *   timedOut: boolean,
 *   inFlightCount: number,
 *   monoMs?: number,
 * }} WsRpcFields
 */

/**
 * @typedef {{
 *   camId: number,
 *   frigateIdHash: number,
 *   producerRecvKB: number,
 *   producerCount: number,
 *   frigateConsumerCount: number,
 *   humanConsumerCount: number,
 *   consumerStrId: number,
 *   frigateIdReset: boolean,
 * }} Go2rtcStreamObsFields
 */

const TRACE_EMIT_VEC_LEN = 7;
const TRACE_HASH_PAIR_LEN = 2;
const DEFAULT_TRACE_CAM_ID = 255;
const US_PER_MS = 1000;
const BYTES_PER_KB = 1024;
const TICK_JITTER_ANOMALY_US = 50000;
const WS_SLOW_PARSE_THRESHOLD_US = 15000;
const BYTE_MASK = 0xff;
const UINT16_MASK = 0xffff;
const BYTE_SHIFT_8 = 8;
const WORD_SHIFT_16 = 16;
const MAX_STDERR_TRACE_BUFFER_CHARS = 512;
const STDERR_LINE_SPLIT_REGEX = /\r\n|\r|\n/;
const DEC_STDERR_LINE_SPLIT_REGEX = /\r?\n/;
const DEC_TRACE_MODE_P2P = 1;
const DEC_TRACE_MODE_DOWNLOAD = 2;
const DEC_TRACE_MODE_RTSP = 3;
const PROGRESS_LINE_BUF_BYTES = 64;
const DECIMAL_RADIX = 10;
const RTSP_PTS_TICKS_PER_MS = 90;
const RTSP_PROGRESS_PERIOD_MS = 500;
const ASCII_LF = 0x0a;
const ASCII_CR = 0x0d;
const ASCII_SPACE = 0x20;
const ASCII_MINUS = 0x2d;
const ASCII_DIGIT_0 = 0x30;
const ASCII_DIGIT_9 = 0x39;
const PROGRESS_KEY_FRAME = Buffer.from('frame=', 'ascii');
const PROGRESS_KEY_OUT_TIME_US = Buffer.from('out_time_us=', 'ascii');
const PROGRESS_KEY_DROP_FRAMES = Buffer.from('drop_frames=', 'ascii');
const PROGRESS_KEY_END_MARKER = Buffer.from('progress=', 'ascii');
const DATABASE_QUERY_CMD_PREFIX = 'station.database_query_';
const WS_EVENT_TYPE = 'event';
const WS_RESULT_TYPE = 'result';
const INTERNAL_RECORDER_USER_AGENT_REGEX = /FFmpeg Frigate|^go2rtc/i;
const FRIGATE_RECORDER_USER_AGENT_REGEX = /FFmpeg Frigate/i;
const IPV4_LITERAL_REGEX = /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g;
const BRACKET_IPV6_REGEX = /\[[0-9a-f:]+\](?::\d+)?/gi;
const FNV1A_32_OFFSET_BASIS = -2128831035;
const FNV1A_32_PRIME = 16777619;

const WS_MSG_TRACE_KINDS = Object.freeze({
  OTHER: 0,
  VIDEO_DATA: 1,
  AUDIO_DATA: 2,
  PROPERTY_CHANGED: 3,
  RESULT: 4,
});

/** @type {Readonly<Record<string, number>>} */
const WS_EVENT_TRACE_KIND_MAP = Object.freeze({
  'livestream video data': WS_MSG_TRACE_KINDS.VIDEO_DATA,
  'download video data': WS_MSG_TRACE_KINDS.VIDEO_DATA,
  'livestream audio data': WS_MSG_TRACE_KINDS.AUDIO_DATA,
  'download audio data': WS_MSG_TRACE_KINDS.AUDIO_DATA,
  'property changed': WS_MSG_TRACE_KINDS.PROPERTY_CHANGED,
});

const WS_RPC_COMMANDS = Object.freeze({
  OTHER: 0,
  PING: 1,
  SET_API_SCHEMA: 2,
  START_LISTENING: 3,
  DRIVER_POLL_REFRESH: 4,
  DRIVER_CONNECT: 5,
  DRIVER_IS_CONNECTED: 6,
  STATION_CONNECT: 7,
  STATION_DISCONNECT: 8,
  STATION_IS_CONNECTED: 9,
  DATABASE_QUERY_BY_DATE: 10,
  DATABASE_QUERY_LATEST_INFO: 11,
  DATABASE_QUERY_OTHER: 12,
  START_LIVESTREAM: 13,
  STOP_LIVESTREAM: 14,
  START_RTSP_LIVESTREAM: 15,
  STOP_RTSP_LIVESTREAM: 16,
  START_DOWNLOAD: 17,
  CANCEL_DOWNLOAD: 18,
  GET_PROPERTIES: 19,
  GET_PROPERTIES_METADATA: 20,
  SET_PROPERTY: 21,
});

/** @type {Readonly<Record<string, number>>} */
const WS_RPC_COMMAND_MAP = Object.freeze({
  set_api_schema: WS_RPC_COMMANDS.SET_API_SCHEMA,
  start_listening: WS_RPC_COMMANDS.START_LISTENING,
  'driver.poll_refresh': WS_RPC_COMMANDS.DRIVER_POLL_REFRESH,
  'driver.connect': WS_RPC_COMMANDS.DRIVER_CONNECT,
  'driver.is_connected': WS_RPC_COMMANDS.DRIVER_IS_CONNECTED,
  'station.connect': WS_RPC_COMMANDS.STATION_CONNECT,
  'station.disconnect': WS_RPC_COMMANDS.STATION_DISCONNECT,
  'station.is_connected': WS_RPC_COMMANDS.STATION_IS_CONNECTED,
  'station.database_query_by_date': WS_RPC_COMMANDS.DATABASE_QUERY_BY_DATE,
  'station.database_query_latest_info': WS_RPC_COMMANDS.DATABASE_QUERY_LATEST_INFO,
  'device.start_livestream': WS_RPC_COMMANDS.START_LIVESTREAM,
  'device.stop_livestream': WS_RPC_COMMANDS.STOP_LIVESTREAM,
  'device.start_rtsp_livestream': WS_RPC_COMMANDS.START_RTSP_LIVESTREAM,
  'device.stop_rtsp_livestream': WS_RPC_COMMANDS.STOP_RTSP_LIVESTREAM,
  'device.start_download': WS_RPC_COMMANDS.START_DOWNLOAD,
  'device.cancel_download': WS_RPC_COMMANDS.CANCEL_DOWNLOAD,
  'device.get_properties': WS_RPC_COMMANDS.GET_PROPERTIES,
  'device.get_properties_metadata': WS_RPC_COMMANDS.GET_PROPERTIES_METADATA,
  'device.set_property': WS_RPC_COMMANDS.SET_PROPERTY,
});

const ENC_STDERR_BOILERPLATE_REGEX = new RegExp(
  '^\\s*(?:Conversion failed!|Error opening (?:input|output)(?:\\s+files?\\b|\\s*:)|' +
    '(?:frame|size)=\\s*\\S+|' +
    '\\[out#\\d+\\/[^\\]]+\\]\\s+(?:video:\\S+\\s+audio:\\S+.*muxing overhead:|' +
    'Nothing was written into output file\\b)|' +
    '(?:\\[vf#\\d+:\\d+\\]\\s+)?More than \\d+ frames duplicated\\b|' +
    'amdgpu:\\s+os_same_file_description\\b|' +
    'If they do, bad things may happen!)',
  'i'
);
const DEC_STDERR_BOILERPLATE_REGEX = new RegExp(
  '^\\s*(?:Conversion failed!|Error opening (?:input|output)(?:\\s+files?\\b|\\s*:)|' +
    '(?:frame|size)=\\s*\\S+|' +
    '\\[out#\\d+\\/[^\\]]+\\]\\s+(?:video:\\S+\\s+audio:\\S+.*muxing overhead:|' +
    'Nothing was written into output file\\b))',
  'i'
);
const STDERR_SECONDARY_WRAPPER_REGEX = new RegExp(
  '^(?:\\[(?:in|out)#\\d+(?:\\/[^\\s\\]]+)?\\s*@\\s*0x[0-9a-f]+\\]\\s*Error ' +
    '(?:opening (?:input|output)|muxing a packet)\\b|' +
    '\\[vf#\\d+:\\d+\\s*@\\s*0x[0-9a-f]+\\]\\s*Cannot determine format of input \\d+:\\d+ after EOF\\b|' +
    '\\[(?:vf|af|vost|aost|vist|aist)#[^\\]]+\\]\\s*(?:\\[(?:dec|enc):[^\\]]+\\]\\s*)?(?:Error ' +
    '(?:submitting a packet to the muxer|initializing output stream|decoding\\s*frames?)\\b|' +
    'Could not open encoder before EOF\\b))|\\b(?:Task finished with error code\\b|Terminating thread\\b)',
  'i'
);
const ENC_STDERR_ANOMALY_REGEX = new RegExp(
  [
    'non-monotonic dts',
    'vbv',
    'buffer underflow',
    'rc buffer',
    'queue input is backward',
    'vaapi',
    'qsv',
    'nvenc',
    'v4l2m2m',
    'hwupload',
    'init_hw_device',
    'AVHW(?:Device|Frames)Context',
    'Device creation failed',
  ].join('|'),
  'i'
);

const encoderTraceVec = TRACE_ENABLED ? new Int32Array(TRACE_EMIT_VEC_LEN) : null;
const encoderHashPair = TRACE_ENABLED ? new Int32Array(TRACE_HASH_PAIR_LEN) : null;
/** @type {WeakMap<TraceCamera, { lastFrameMonoMs: number, lastFrameSessionId: number }>|null} */
const decoderLastFrameStateByCam = TRACE_ENABLED ? new WeakMap() : null;
/** @type {WeakMap<TraceCamera, { frigateHash: number, humanCount: number }>|null} */
const go2rtcObsStateByCam = TRACE_ENABLED ? new WeakMap() : null;
const ignorePipeError = () => {};

/**
 * Returns true when value is a non-null, non-array plain object.
 *
 * @param {unknown} value - Candidate JSON value.
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' ? !Array.isArray(value) : false;
}
/** @type {EncStdinWriteFields} */
const stdinWriteScratch = {
  camId: 0,
  sessionId: 0,
  frameHash32: 0,
  interWriteDeltaUs: 0,
  sceneTag: 0,
  meanY: 0,
  overlayRenderUs: 0,
  writeCallUs: 0,
  backpressured: false,
  keyframe: false,
};

/**
 * Resolves the active session ID for a camera (`0` when idle so sleeping encoder frames do not inherit stale IDs).
 *
 * @param {TraceCamera} cam - Camera state object.
 * @returns {number}
 */
function resolveActiveSessionId(cam) {
  return cam.isSessionActive() ? cam.getSession().getId() : 0;
}

/**
 * Resolves the compact `SCENE_TAGS` code describing the selected encoder frame and live overlay state.
 *
 * @param {TraceCamera} cam - Camera state object.
 * @param {{
 *   frame: Uint8Array|null,
 *   outFrame: Uint8Array|null,
 *   isLive: boolean,
 *   now: number,
 *   freshFrameMaxAgeMs: number,
 * }} sel - Frame selection context.
 * @returns {number}
 */
function resolveEncoderSceneTag(cam, sel) {
  const {frame, outFrame, isLive, now, freshFrameMaxAgeMs} = sel;
  if (!frame) {
    return SCENE_TAGS.UNKNOWN;
  }
  const frames = cam.getFrames();
  const card = cam.getCard();
  if (isLive) {
    if (
      !frames.hasFreshFrame(now, freshFrameMaxAgeMs) ||
      (cam.isBackfillPlayback() &&
        cam.getBackfill().isFinished() &&
        !cam.hasBufferedBackfillFrames() &&
        !frames.isFrameNew())
    ) {
      return SCENE_TAGS.SNAPSHOT_FALLBACK;
    }
    return outFrame !== frame ? SCENE_TAGS.LIVE_CARD : SCENE_TAGS.RAW_LIVE;
  }
  if (card.isLiveCardSuppressed() && frame === frames.getLastFrame()) {
    return SCENE_TAGS.CARD_SUPPRESSED;
  }
  if (cam.isSeedingOfflineSnapshot()) {
    return SCENE_TAGS.SNAPSHOT_FALLBACK;
  }
  if (frame === card.peekWakingBuffer()) {
    return SCENE_TAGS.CARD_WAKING;
  }
  if (frame === card.peekBusyBuffer()) {
    return SCENE_TAGS.CARD_BUSY;
  }
  if (frame === card.getAsleepBuffer()) {
    return SCENE_TAGS.CARD_ASLEEP;
  }
  return SCENE_TAGS.UNKNOWN;
}

/**
 * Encodes `TRACE_EVENTS.ENC_STDIN_WRITE` fields into a caller-owned 7-slot `Int32Array`.
 *
 * @param {EncStdinWriteFields} fields - Frame write trace fields.
 * @param {Int32Array} outVec - Destination 7-slot `Int32Array`.
 * @returns {Int32Array}
 */
function encodeEncStdinWriteRecord(fields, outVec) {
  outVec[0] = fields.camId;
  outVec[1] =
    TRACE_FLAGS.OK |
    (fields.backpressured ? TRACE_FLAGS.BACKPRESSURED : TRACE_FLAGS.NONE) |
    (fields.keyframe ? TRACE_FLAGS.KEYFRAME : TRACE_FLAGS.NONE);
  outVec[2] = fields.sessionId | 0;
  outVec[3] = fields.frameHash32 | 0;
  outVec[4] = fields.interWriteDeltaUs | 0;
  outVec[5] = (fields.sceneTag & BYTE_MASK) | ((fields.meanY & BYTE_MASK) << BYTE_SHIFT_8);
  outVec[6] =
    clampTraceUint(fields.overlayRenderUs, UINT16_MASK) |
    (clampTraceUint(fields.writeCallUs, UINT16_MASK) << WORD_SHIFT_16) |
    0;
  return outVec;
}

/**
 * Unpacks a `TRACE_EVENTS.ENC_STDIN_WRITE` binary record into its constituent timing, hash, and scene fields.
 *
 * @param {{ flags: number, corrId: number, v0: number, v1: number, v2: number, v3: number }} rec - Parsed record.
 * @returns {Readonly<{
 *   sessionId: number,
 *   frameHash32: number,
 *   interWriteDeltaUs: number,
 *   sceneTag: number,
 *   meanY: number,
 *   overlayRenderUs: number,
 *   writeCallUs: number,
 *   backpressured: boolean,
 * }>}
 */
function unpackEncStdinWriteRecord(rec) {
  return Object.freeze({
    sessionId: rec.corrId >>> 0,
    frameHash32: rec.v0 | 0,
    interWriteDeltaUs: rec.v1 | 0,
    sceneTag: rec.v2 & BYTE_MASK,
    meanY: (rec.v2 >>> BYTE_SHIFT_8) & BYTE_MASK,
    overlayRenderUs: rec.v3 & UINT16_MASK,
    writeCallUs: (rec.v3 >>> WORD_SHIFT_16) & UINT16_MASK,
    backpressured: (rec.flags & TRACE_FLAGS.BACKPRESSURED) !== 0,
  });
}

/**
 * Encodes `TRACE_EVENTS.ENC_PROGRESS` fields into a caller-owned 7-slot `Int32Array`.
 *
 * @param {number} camId - Compact trace camera identifier.
 * @param {EncProgressFields} snap - Parsed encoder progress snapshot.
 * @param {Int32Array} outVec - Destination 7-slot `Int32Array`.
 * @returns {Int32Array}
 */
function encodeEncProgressRecord(camId, snap, outVec) {
  outVec[0] = camId;
  outVec[1] = snap.dropFrames > 0 ? TRACE_FLAGS.DROPPED : TRACE_FLAGS.OK;
  outVec[2] = snap.dupDropPacked | 0;
  outVec[3] = snap.frame | 0;
  outVec[4] = snap.outTimeMs | 0;
  outVec[5] = snap.totalSizeKB | 0;
  outVec[6] = snap.qTenths | 0;
  return outVec;
}

/**
 * Unpacks a `TRACE_EVENTS.ENC_PROGRESS` binary record into its constituent FFmpeg muxer progress metrics.
 *
 * @param {{ corrId: number, v0: number, v1: number, v2: number, v3: number }} rec - Parsed `.ebtr` record.
 * @returns {Readonly<{
 *   frame: number,
 *   outTimeMs: number,
 *   totalSizeKB: number,
 *   qTenths: number,
 *   dupDropPacked: number,
 *   dupFrames: number,
 *   dropFrames: number,
 * }>}
 */
function unpackEncProgressRecord(rec) {
  const packed = rec.corrId >>> 0;
  return Object.freeze({
    frame: rec.v0 | 0,
    outTimeMs: rec.v1 | 0,
    totalSizeKB: rec.v2 | 0,
    qTenths: rec.v3 | 0,
    dupDropPacked: packed,
    dupFrames: (packed >>> WORD_SHIFT_16) & UINT16_MASK,
    dropFrames: packed & UINT16_MASK,
  });
}

/**
 * Emits a ticker scheduling jitter trace event (`TICK_VIDEO`, `TICK_CATCHUP`, `TICK_DRAIN`, `TICK_AUDIO`) and opens
 * the adaptive trace window when `jitterUs >= 50_000`.
 *
 * @param {number} eventId - Ticker `TRACE_EVENTS` identifier.
 * @param {number} monoMs - Observed wakeup monotonic timestamp in milliseconds.
 * @param {{ camId: number, corrId: number, expectedMonoMs: number, intervalUs: number, auxCount: number }} meta
 *   - Expected schedule metadata.
 */
function emitTickerJitterTrace(eventId, monoMs, meta) {
  if (!encoderTraceVec) {
    return;
  }
  const jitterUs = Math.max(0, Math.round((monoMs - meta.expectedMonoMs) * US_PER_MS));
  const isAnomaly = jitterUs >= TICK_JITTER_ANOMALY_US;
  if (isAnomaly) {
    triggerTraceWindow(monoMs);
  }
  encoderTraceVec[0] = meta.camId;
  encoderTraceVec[1] = isAnomaly ? TRACE_FLAGS.ANOMALY : TRACE_FLAGS.OK;
  encoderTraceVec[2] = meta.corrId;
  encoderTraceVec[3] = jitterUs;
  encoderTraceVec[4] = meta.intervalUs;
  encoderTraceVec[5] = meta.auxCount;
  encoderTraceVec[6] = 0;
  traceEmit(eventId, encoderTraceVec, monoMs);
}

/**
 * Emits `TRACE_EVENTS.ENC_FRAME_SKIP` when an encoder frame write is skipped while active or backpressured.
 *
 * @param {TraceCamera} cam - Camera state object.
 * @param {{ reason: number, flags: number, monoMs?: number }} skipMeta - Skip reason and bitmask flags.
 */
function emitEncFrameSkipTrace(cam, skipMeta) {
  if (!encoderTraceVec) {
    return;
  }
  const frames = cam.getFrames();
  encoderTraceVec[0] = frames.getTraceCamId();
  encoderTraceVec[1] = skipMeta.flags;
  encoderTraceVec[2] = resolveActiveSessionId(cam);
  encoderTraceVec[3] = 0;
  encoderTraceVec[4] = frames.getBufferedLiveFrameCount();
  encoderTraceVec[5] = cam.getBackfill().getPlayback().getBufferedFrames().length;
  encoderTraceVec[6] = skipMeta.reason;
  traceEmit(TRACE_EVENTS.ENC_FRAME_SKIP, encoderTraceVec, skipMeta.monoMs);
}

/**
 * Records frame timing, YUV420p hash, sceneTag, and backpressure state for a single `ENC_STDIN_WRITE`.
 *
 * @param {TraceCamera} cam - Camera state object.
 * @param {EncoderTraceTimingState} retryState - Per-camera encoder timing state.
 * @param {{
 *   frame: Uint8Array|null,
 *   outFrame: Uint8Array,
 *   isLive: boolean,
 *   inBurst: boolean,
 *   isFirstWrite: boolean,
 *   now: number,
 *   overlayRenderUs: number,
 *   writeStartMonoMs: number,
 *   writeEndMonoMs: number,
 *   lumaBytes: number,
 *   freshFrameMaxAgeMs: number,
 * }} ctx - Frame write context.
 */
function emitEncStdinWriteTrace(cam, retryState, ctx) {
  if (!encoderTraceVec || !encoderHashPair) {
    return;
  }
  const frames = cam.getFrames();
  if (retryState.spawnMonoMs <= 0) {
    retryState.spawnMonoMs = ctx.writeStartMonoMs;
  }
  const interWriteDeltaUs =
    !ctx.isFirstWrite && retryState.lastWriteMonoMs > 0
      ? Math.max(0, Math.round((ctx.writeStartMonoMs - retryState.lastWriteMonoMs) * US_PER_MS))
      : 0;
  retryState.lastWriteMonoMs = ctx.writeStartMonoMs;

  const backpressured = frames.isEncoderStdinBackpressured();
  if (backpressured) {
    if (retryState.backpressureSinceMonoMs <= 0) {
      retryState.backpressureSinceMonoMs = ctx.writeEndMonoMs;
    }
  } else {
    retryState.backpressureSinceMonoMs = 0;
  }
  const writeCallUs = Math.max(0, Math.round((ctx.writeEndMonoMs - ctx.writeStartMonoMs) * US_PER_MS));
  const sceneTag = resolveEncoderSceneTag(cam, {
    frame: ctx.frame,
    outFrame: ctx.outFrame,
    isLive: ctx.isLive,
    now: ctx.now,
    freshFrameMaxAgeMs: ctx.freshFrameMaxAgeMs,
  });
  hashYuvFrame64(ctx.outFrame, ctx.lumaBytes, encoderHashPair);

  stdinWriteScratch.camId = frames.getTraceCamId();
  stdinWriteScratch.sessionId = resolveActiveSessionId(cam);
  stdinWriteScratch.frameHash32 = encoderHashPair[0];
  stdinWriteScratch.interWriteDeltaUs = interWriteDeltaUs;
  stdinWriteScratch.sceneTag = sceneTag;
  stdinWriteScratch.meanY = encoderHashPair[1];
  stdinWriteScratch.overlayRenderUs = ctx.overlayRenderUs;
  stdinWriteScratch.writeCallUs = writeCallUs;
  stdinWriteScratch.backpressured = backpressured;
  stdinWriteScratch.keyframe = ctx.inBurst;
  encodeEncStdinWriteRecord(stdinWriteScratch, encoderTraceVec);
  traceEmit(TRACE_EVENTS.ENC_STDIN_WRITE, encoderTraceVec, ctx.writeStartMonoMs);
}

/**
 * Emits `TRACE_EVENTS.ENC_STDIN_DRAIN` recording backpressure wait duration and queue depths.
 *
 * @param {TraceCamera} cam - Camera state object.
 * @param {EncoderTraceTimingState} retryState - Per-camera encoder timing state.
 * @param {number} drainMonoMs - Monotonic timestamp when `stdin` emitted `'drain'`.
 */
function emitEncStdinDrainTrace(cam, retryState, drainMonoMs) {
  if (!encoderTraceVec) {
    return;
  }
  const frames = cam.getFrames();
  const blockedUs =
    retryState.backpressureSinceMonoMs > 0
      ? Math.max(0, Math.round((drainMonoMs - retryState.backpressureSinceMonoMs) * US_PER_MS))
      : 0;
  retryState.backpressureSinceMonoMs = 0;
  const isAnomaly = blockedUs >= TICK_JITTER_ANOMALY_US;
  if (isAnomaly) {
    triggerTraceWindow(drainMonoMs);
  }
  encoderTraceVec[0] = frames.getTraceCamId();
  encoderTraceVec[1] = isAnomaly ? TRACE_FLAGS.OK | TRACE_FLAGS.ANOMALY : TRACE_FLAGS.OK;
  encoderTraceVec[2] = resolveActiveSessionId(cam);
  encoderTraceVec[3] = blockedUs;
  encoderTraceVec[4] = frames.getBufferedLiveFrameCount();
  encoderTraceVec[5] = cam.getBackfill().getPlayback().getBufferedFrames().length;
  encoderTraceVec[6] = 0;
  traceEmit(TRACE_EVENTS.ENC_STDIN_DRAIN, encoderTraceVec, drainMonoMs);
}

/**
 * Emits `TRACE_EVENTS.AUDIO_TICK_OUT` recording PCM-vs-wallclock drift and queue depth.
 *
 * @param {TraceCamera} cam - Camera state object.
 * @param {{
 *   monoMs: number,
 *   written: boolean,
 *   usedSilence: boolean,
 *   audioMediaMs: number,
 *   wallElapsedMs: number,
 *   driftMs: number,
 *   queuedAudioBytes: number,
 * }} meta - Audio tick telemetry fields.
 */
function emitAudioTickOutTrace(cam, meta) {
  if (!encoderTraceVec) {
    return;
  }
  encoderTraceVec[0] = cam.getFrames().getTraceCamId();
  encoderTraceVec[1] =
    (meta.written ? TRACE_FLAGS.OK : TRACE_FLAGS.BACKPRESSURED) |
    (meta.usedSilence ? TRACE_FLAGS.SILENCE : TRACE_FLAGS.NONE);
  encoderTraceVec[2] = resolveActiveSessionId(cam);
  encoderTraceVec[3] = meta.audioMediaMs;
  encoderTraceVec[4] = meta.wallElapsedMs;
  encoderTraceVec[5] = meta.driftMs;
  encoderTraceVec[6] = meta.queuedAudioBytes;
  traceEmit(TRACE_EVENTS.AUDIO_TICK_OUT, encoderTraceVec, meta.monoMs);
}

/**
 * Emits `TRACE_EVENTS.ENC_SPAWN` when a persistent FFmpeg encoder child is spawned.
 *
 * @param {TraceCamera} cam - Camera state object.
 * @param {{ monoMs: number, pid: number, hwMode: string, allowOfflineSeed: boolean }} spawnMeta - Spawn metadata.
 */
function emitEncoderSpawnTrace(cam, spawnMeta) {
  if (!encoderTraceVec) {
    return;
  }
  encoderTraceVec[0] = cam.getFrames().getTraceCamId();
  encoderTraceVec[1] = TRACE_FLAGS.OK;
  encoderTraceVec[2] = resolveActiveSessionId(cam);
  encoderTraceVec[3] = spawnMeta.pid;
  encoderTraceVec[4] = spawnMeta.hwMode ? 1 : 0;
  encoderTraceVec[5] = spawnMeta.allowOfflineSeed ? 1 : 0;
  encoderTraceVec[6] = 0;
  traceEmit(TRACE_EVENTS.ENC_SPAWN, encoderTraceVec, spawnMeta.monoMs);
}

/**
 * Emits `TRACE_EVENTS.ENC_EXIT` when a managed FFmpeg encoder child terminates or fails to spawn.
 *
 * @param {TraceCamera} cam - Camera state object.
 * @param {EncoderTraceTimingState|undefined} retryState - Per-camera encoder timing state.
 * @param {{ code: number|null, spawnErr: Error|null, isShuttingDown: boolean }} exitInfo - Process exit metadata.
 */
function emitEncoderExitTrace(cam, retryState, exitInfo) {
  if (!encoderTraceVec) {
    return;
  }
  const frames = cam.getFrames();
  const telemetry = cam.getTelemetry();
  const exitMonoMs = performance.now();
  const exitCode = exitInfo.spawnErr ? -1 : typeof exitInfo.code === 'number' ? exitInfo.code : -1;
  const spawnMono = retryState && retryState.spawnMonoMs > 0 ? retryState.spawnMonoMs : exitMonoMs;
  const traceUptimeMs = Math.max(0, Math.round(exitMonoMs - spawnMono));
  const pausedOffline = telemetry.isDeviceOffline() && !cam.isSeedingOfflineSnapshot();
  const unexpectedExit = !exitInfo.isShuttingDown && !pausedOffline && exitCode !== 0;
  if (unexpectedExit) {
    triggerTraceWindow(exitMonoMs);
  }
  encoderTraceVec[0] = frames.getTraceCamId();
  encoderTraceVec[1] = unexpectedExit ? TRACE_FLAGS.ANOMALY : exitCode === 0 ? TRACE_FLAGS.OK : TRACE_FLAGS.NONE;
  encoderTraceVec[2] = resolveActiveSessionId(cam);
  encoderTraceVec[3] = exitCode;
  encoderTraceVec[4] = traceUptimeMs;
  encoderTraceVec[5] = retryState ? retryState.failures : 0;
  encoderTraceVec[6] = 0;
  traceEmit(TRACE_EVENTS.ENC_EXIT, encoderTraceVec, exitMonoMs);
}

/**
 * Attaches an in-place `-progress pipe:4` listener onto `progressStream` emitting `TRACE_EVENTS.ENC_PROGRESS`.
 *
 * @param {TraceCamera} cam - Camera state object.
 * @param {import("node:events").EventEmitter|null} progressStream - Progress stdio pipe.
 */
function attachEncoderProgressTracer(cam, progressStream) {
  if (!progressStream || typeof progressStream.on !== 'function') {
    return;
  }
  progressStream.on('error', ignorePipeError);
  const progressState = createEncoderProgressState();
  const frames = cam.getFrames();
  progressStream.on('data', (/** @type {Uint8Array} */ chunk) => {
    consumeEncoderProgressChunk(chunk, progressState, (snap) => {
      if (!encoderTraceVec) {
        return;
      }
      encodeEncProgressRecord(frames.getTraceCamId(), snap, encoderTraceVec);
      traceEmit(TRACE_EVENTS.ENC_PROGRESS, encoderTraceVec);
    });
  });
}

/**
 * Interns non-boilerplate FFmpeg encoder `stderr` lines (`Non-monotonic DTS`, VBV, `hwaccel`, etc.) into `ENC_STDERR`.
 *
 * @param {TraceCamera} cam - Camera state object.
 * @param {import("node:child_process").ChildProcess} enc - Spawned encoder process.
 * @param {string} hwMode - Active hardware acceleration mode (`''` for software).
 */
function attachEncoderStderrTracer(cam, enc, hwMode) {
  if (!enc || !enc.stderr || typeof enc.stderr.on !== 'function') {
    return;
  }
  const frames = cam.getFrames();
  const hwFlag = hwMode ? 1 : 0;
  let pendingLine = '';
  const flushStderrLine = (/** @type {string} */ rawLine) => {
    if (ENC_STDERR_BOILERPLATE_REGEX.test(rawLine)) {
      return;
    }
    const trimmed = rawLine.trim();
    if (!trimmed || ENC_STDERR_BOILERPLATE_REGEX.test(trimmed) || STDERR_SECONDARY_WRAPPER_REGEX.test(trimmed)) {
      return;
    }
    const cleanedLines = extractFfmpegStderrLines(trimmed);
    for (const cleanLine of cleanedLines) {
      if (
        !ENC_STDERR_BOILERPLATE_REGEX.test(cleanLine) &&
        !STDERR_SECONDARY_WRAPPER_REGEX.test(cleanLine) &&
        encoderTraceVec
      ) {
        const monoMs = performance.now();
        const isAnomaly = ENC_STDERR_ANOMALY_REGEX.test(cleanLine);
        if (isAnomaly) {
          triggerTraceWindow(monoMs);
        }
        const strId = internTraceString(cleanLine);
        encoderTraceVec[0] = frames.getTraceCamId();
        encoderTraceVec[1] = isAnomaly ? TRACE_FLAGS.ANOMALY : TRACE_FLAGS.NONE;
        encoderTraceVec[2] = resolveActiveSessionId(cam);
        encoderTraceVec[3] = strId;
        encoderTraceVec[4] = hwFlag;
        encoderTraceVec[5] = 0;
        encoderTraceVec[6] = 0;
        traceEmit(TRACE_EVENTS.ENC_STDERR, encoderTraceVec, monoMs);
      }
    }
  };
  enc.stderr.on('data', (/** @type {Buffer|string} */ chunk) => {
    const combined = pendingLine + String(chunk);
    const parts = combined.split(STDERR_LINE_SPLIT_REGEX);
    const tail = parts.pop() || '';
    for (const line of parts) {
      flushStderrLine(line);
    }
    pendingLine = tail.length > MAX_STDERR_TRACE_BUFFER_CHARS ? tail.slice(0, MAX_STDERR_TRACE_BUFFER_CHARS) : tail;
  });
  if (typeof enc.stderr.once === 'function') {
    enc.stderr.once('close', () => {
      if (pendingLine) {
        flushStderrLine(pendingLine);
        pendingLine = '';
      }
    });
  }
}

/**
 * Packs `(width, height)` into a single 32-bit integer (`(width << 16) | height`).
 *
 * @param {number} width - Video width in pixels.
 * @param {number} height - Video height in pixels.
 * @returns {number}
 */
function packDimensions(width, height) {
  return ((width & UINT16_MASK) << WORD_SHIFT_16) | (height & UINT16_MASK);
}

/**
 * Allocates a reusable in-place decoder `-progress` parser state (`64 B` scratch line buffer, `0` per-chunk allocs).
 *
 * @returns {DecoderProgressParserState}
 */
function createProgressParserState() {
  return {
    lineBuf: new Uint8Array(PROGRESS_LINE_BUF_BYTES),
    lineLen: 0,
    lineOverflow: false,
    frame: 0,
    outTimeUs: 0,
    dropFrames: 0,
  };
}

/**
 * Returns true when `lineBuf[0..lineLen)` begins with `keyBytes` and has at least 1 value byte after `=`.
 *
 * @param {Uint8Array} lineBuf - Scratch line buffer.
 * @param {number} lineLen - Populated byte count in `lineBuf`.
 * @param {Uint8Array} keyBytes - ASCII key prefix ending with `=`.
 * @returns {boolean}
 */
function matchesAsciiPrefix(lineBuf, lineLen, keyBytes) {
  const keyLen = keyBytes.length;
  if (lineLen <= keyLen) {
    return false;
  }
  for (let i = 0; i < keyLen; i++) {
    if (lineBuf[i] !== keyBytes[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Parses an optional-space, optional-minus decimal integer from `lineBuf[startIdx..lineLen)` without allocating.
 * Returns `NaN` when no digits follow `=` (such as `out_time_us=N/A`).
 *
 * @param {Uint8Array} lineBuf - Scratch line buffer.
 * @param {number} startIdx - Index immediately following `=`.
 * @param {number} lineLen - Populated byte count in `lineBuf`.
 * @returns {number}
 */
function parseSignedAsciiInt(lineBuf, startIdx, lineLen) {
  let idx = startIdx;
  while (idx < lineLen && lineBuf[idx] === ASCII_SPACE) {
    idx++;
  }
  let sign = 1;
  if (idx < lineLen && lineBuf[idx] === ASCII_MINUS) {
    sign = -1;
    idx++;
  }
  let value = 0;
  let digits = 0;
  while (idx < lineLen) {
    const ch = lineBuf[idx];
    if (ch < ASCII_DIGIT_0 || ch > ASCII_DIGIT_9) {
      break;
    }
    value = value * DECIMAL_RADIX + (ch - ASCII_DIGIT_0);
    digits++;
    idx++;
  }
  return digits > 0 ? sign * value : Number.NaN;
}

/**
 * Updates decoder `state` from one completed `-progress` line while retaining prior `outTimeUs`/`dropFrames` on `N/A`.
 *
 * @param {DecoderProgressParserState} state - Mutable progress parser state.
 * @returns {boolean}
 */
function applyDecoderProgressLine(state) {
  const {lineBuf, lineLen} = state;
  if (matchesAsciiPrefix(lineBuf, lineLen, PROGRESS_KEY_FRAME)) {
    const parsed = parseSignedAsciiInt(lineBuf, PROGRESS_KEY_FRAME.length, lineLen);
    if (!Number.isNaN(parsed)) {
      state.frame = parsed;
    }
    return false;
  }
  if (matchesAsciiPrefix(lineBuf, lineLen, PROGRESS_KEY_OUT_TIME_US)) {
    const parsed = parseSignedAsciiInt(lineBuf, PROGRESS_KEY_OUT_TIME_US.length, lineLen);
    if (!Number.isNaN(parsed) && parsed >= 0) {
      state.outTimeUs = parsed;
    }
    return false;
  }
  if (matchesAsciiPrefix(lineBuf, lineLen, PROGRESS_KEY_DROP_FRAMES)) {
    const parsed = parseSignedAsciiInt(lineBuf, PROGRESS_KEY_DROP_FRAMES.length, lineLen);
    if (!Number.isNaN(parsed)) {
      state.dropFrames = parsed;
    }
    return false;
  }
  return matchesAsciiPrefix(lineBuf, lineLen, PROGRESS_KEY_END_MARKER);
}

/**
 * Parses arbitrary FFmpeg decoder `-progress` byte chunks in place with zero heap allocations, invoking `onBlock`
 * once per completed `progress=` block with `(frame, outTimeMs, dropFrames)`.
 *
 * @param {Uint8Array} chunk - Raw `-progress` pipe chunk.
 * @param {DecoderProgressParserState} state - Per-decoder parser state from `createProgressParserState()`.
 * @param {(frame: number, outTimeMs: number, dropFrames: number) => void} onBlock - Block completion callback.
 * @returns {number} Number of completed blocks emitted from `chunk`.
 */
function consumeDecoderProgressChunk(chunk, state, onBlock) {
  let completedBlocks = 0;
  const len = chunk ? chunk.length : 0;
  for (let i = 0; i < len; i++) {
    const ch = chunk[i];
    if (ch === ASCII_CR) {
      continue;
    }
    if (ch !== ASCII_LF) {
      if (!state.lineOverflow) {
        if (state.lineLen < PROGRESS_LINE_BUF_BYTES) {
          state.lineBuf[state.lineLen++] = ch;
        } else {
          state.lineOverflow = true;
        }
      }
      continue;
    }
    if (!state.lineOverflow && state.lineLen > 0 && applyDecoderProgressLine(state)) {
      completedBlocks++;
      onBlock(state.frame, Math.round(state.outTimeUs / US_PER_MS), state.dropFrames);
    }
    state.lineLen = 0;
    state.lineOverflow = false;
  }
  return completedBlocks;
}

/**
 * Allocates a reusable in-place RTSP `-stats_mux_pre:v:0` `{n} {pts}` parser state (`0` per-chunk allocs).
 *
 * @returns {RtspMuxStatsParserState}
 */
function createRtspMuxStatsState() {
  return {
    lineBuf: new Uint8Array(PROGRESS_LINE_BUF_BYTES),
    lineLen: 0,
    lineOverflow: false,
    hasBasePts: false,
    basePts: 0,
    lastFrame: 0,
    lastOutTimeMs: 0,
    hasEmitted: false,
    lastEmitFrame: 0,
    lastEmitOutTimeMs: 0,
    lastEmitMonoMs: 0,
  };
}

/**
 * Parses one `{n} {pts}` (`90 kHz`) line in `state.lineBuf[0..state.lineLen)` without allocating,
 * rebasing `basePts` on the first frame of the spawn and returning true when `DEC_PROGRESS` is due.
 *
 * @param {RtspMuxStatsParserState} state - Mutable per-spawn RTSP stats parser state.
 * @param {number} monoMs - Current `performance.now()` timestamp in milliseconds.
 * @returns {boolean}
 */
function applyRtspMuxStatsLine(state, monoMs) {
  const {lineBuf, lineLen} = state;
  let idx = 0;
  while (idx < lineLen && lineBuf[idx] === ASCII_SPACE) {
    idx++;
  }
  const nStart = idx;
  while (idx < lineLen && lineBuf[idx] >= ASCII_DIGIT_0 && lineBuf[idx] <= ASCII_DIGIT_9) {
    idx++;
  }
  if (idx === nStart || idx >= lineLen || lineBuf[idx] !== ASCII_SPACE) {
    return false;
  }
  const frameIdx = parseSignedAsciiInt(lineBuf, nStart, idx);
  const pts = parseSignedAsciiInt(lineBuf, idx + 1, lineLen);
  if (Number.isNaN(frameIdx) || Number.isNaN(pts)) {
    return false;
  }
  if (!state.hasBasePts) {
    state.basePts = pts;
    state.hasBasePts = true;
  }
  const frame = frameIdx + 1;
  const outTimeMs = Math.max(0, Math.round((pts - state.basePts) / RTSP_PTS_TICKS_PER_MS));
  state.lastFrame = frame;
  state.lastOutTimeMs = outTimeMs;
  if (
    state.hasEmitted &&
    frameIdx !== 0 &&
    outTimeMs - state.lastEmitOutTimeMs < RTSP_PROGRESS_PERIOD_MS &&
    monoMs - state.lastEmitMonoMs < RTSP_PROGRESS_PERIOD_MS
  ) {
    return false;
  }
  state.hasEmitted = true;
  state.lastEmitFrame = frame;
  state.lastEmitOutTimeMs = outTimeMs;
  state.lastEmitMonoMs = monoMs;
  return true;
}

/**
 * Consumes a raw RTSP `-stats_mux_pre:v:0` byte chunk in place (`0` allocs), invoking `onSample`
 * on frame `0` and every `>= 500 ms`.
 *
 * @param {Uint8Array} chunk - Raw `pipe:5` byte chunk.
 * @param {RtspMuxStatsParserState} state - Per-spawn parser state.
 * @param {(frame: number, outTimeMs: number) => void} onSample - Sample callback.
 */
function consumeRtspMuxStatsChunk(chunk, state, onSample) {
  const len = chunk ? chunk.length : 0;
  if (len <= 0) {
    return;
  }
  const monoMs = performance.now();
  for (let i = 0; i < len; i++) {
    const ch = chunk[i];
    if (ch === ASCII_CR) {
      continue;
    }
    if (ch !== ASCII_LF) {
      if (!state.lineOverflow) {
        if (state.lineLen < PROGRESS_LINE_BUF_BYTES) {
          state.lineBuf[state.lineLen++] = ch;
        } else {
          state.lineOverflow = true;
        }
      }
      continue;
    }
    if (!state.lineOverflow && state.lineLen > 0 && applyRtspMuxStatsLine(state, monoMs)) {
      onSample(state.lastFrame, state.lastOutTimeMs);
    }
    state.lineLen = 0;
    state.lineOverflow = false;
  }
}

/**
 * Encodes `TRACE_EVENTS.DEC_PROGRESS` fields into a caller-owned 7-slot `Int32Array`.
 *
 * @param {DecProgressFields} fields - Decoder progress trace fields.
 * @param {Int32Array} outVec - Destination 7-slot `Int32Array`.
 * @returns {Int32Array}
 */
function encodeDecProgressRecord(fields, outVec) {
  outVec[0] = fields.camId;
  outVec[1] = fields.dropFrames > 0 ? TRACE_FLAGS.DROPPED : TRACE_FLAGS.OK;
  outVec[2] = fields.sessionId | 0;
  outVec[3] = fields.frame | 0;
  outVec[4] = fields.outTimeMs | 0;
  outVec[5] = fields.dropFrames | 0;
  outVec[6] = fields.mode | 0;
  return outVec;
}

/**
 * Unpacks a `TRACE_EVENTS.DEC_PROGRESS` binary record into frame, timing, drop, and mode fields.
 *
 * @param {{ flags: number, corrId: number, v0: number, v1: number, v2: number, v3: number }} rec - Parsed record.
 * @returns {Readonly<{
 *   sessionId: number,
 *   frame: number,
 *   outTimeMs: number,
 *   dropFrames: number,
 *   mode: number,
 *   dropped: boolean,
 * }>}
 */
function unpackDecProgressRecord(rec) {
  return Object.freeze({
    sessionId: rec.corrId >>> 0,
    frame: rec.v0 | 0,
    outTimeMs: rec.v1 | 0,
    dropFrames: rec.v2 | 0,
    mode: rec.v3 | 0,
    dropped: (rec.flags & TRACE_FLAGS.DROPPED) !== 0,
  });
}

/**
 * Encodes `TRACE_EVENTS.P2P_VIDEO_PKT` fields into a caller-owned 7-slot `Int32Array`.
 *
 * @param {P2pVideoPktFields} fields - Video packet trace fields.
 * @param {Int32Array} outVec - Destination 7-slot `Int32Array`.
 * @returns {Int32Array}
 */
function encodeP2pVideoPktRecord(fields, outVec) {
  outVec[0] = fields.camId;
  outVec[1] =
    (fields.dropped ? TRACE_FLAGS.DROPPED : TRACE_FLAGS.OK) | (fields.isKey ? TRACE_FLAGS.KEYFRAME : TRACE_FLAGS.NONE);
  outVec[2] = fields.sessionId | 0;
  outVec[3] = fields.byteLength | 0;
  outVec[4] = fields.nalMask | 0;
  outVec[5] = Math.round(fields.sourceFps) | 0;
  outVec[6] = packDimensions(fields.width, fields.height) | 0;
  return outVec;
}

/**
 * Unpacks a `TRACE_EVENTS.P2P_VIDEO_PKT` binary record into packet size, NAL mask, FPS, dimensions, and flags.
 *
 * @param {{ flags: number, corrId: number, v0: number, v1: number, v2: number, v3: number }} rec - Parsed record.
 * @returns {Readonly<{
 *   sessionId: number,
 *   byteLength: number,
 *   nalMask: number,
 *   sourceFps: number,
 *   width: number,
 *   height: number,
 *   keyframe: boolean,
 *   dropped: boolean,
 * }>}
 */
function unpackP2pVideoPktRecord(rec) {
  const dims = rec.v3 >>> 0;
  return Object.freeze({
    sessionId: rec.corrId >>> 0,
    byteLength: rec.v0 | 0,
    nalMask: rec.v1 | 0,
    sourceFps: rec.v2 | 0,
    width: (dims >>> WORD_SHIFT_16) & UINT16_MASK,
    height: dims & UINT16_MASK,
    keyframe: (rec.flags & TRACE_FLAGS.KEYFRAME) !== 0,
    dropped: (rec.flags & TRACE_FLAGS.DROPPED) !== 0,
  });
}

/**
 * Emits `TRACE_EVENTS.DEC_SPAWN` for a newly spawned P2P, backfill, or RTSP FFmpeg decoder child.
 *
 * @param {TraceCamera} cam - Camera state object.
 * @param {number} mode - Numeric decoder trace mode (`DEC_TRACE_MODE_*`).
 * @param {number} pid - Child process PID (`0` when unavailable).
 */
function emitDecSpawnTrace(cam, mode, pid) {
  if (!encoderTraceVec) {
    return;
  }
  encoderTraceVec[0] = cam.getFrames().getTraceCamId();
  encoderTraceVec[1] = TRACE_FLAGS.OK;
  encoderTraceVec[2] = cam.getSession().getId();
  encoderTraceVec[3] = mode;
  encoderTraceVec[4] = pid | 0;
  encoderTraceVec[5] = 0;
  encoderTraceVec[6] = 0;
  traceEmit(TRACE_EVENTS.DEC_SPAWN, encoderTraceVec);
}

/**
 * Emits `TRACE_EVENTS.DEC_EXIT` for a P2P, backfill download, or RTSP decoder process.
 *
 * @param {TraceCamera} cam - Camera state object.
 * @param {number} sessionId - Exiting decoder session ID.
 * @param {{
 *   mode: number,
 *   code: number|null|undefined,
 *   uptimeMs?: number,
 *   frames?: number,
 * }} exitInfo - Decoder mode, exit code, uptime in milliseconds, and decoded frame count.
 */
function emitDecExitTrace(cam, sessionId, exitInfo) {
  if (!encoderTraceVec) {
    return;
  }
  const {mode, code: rawCode, uptimeMs: rawUp = 0, frames: rawFrames = 0} = exitInfo;
  const code = typeof rawCode === 'number' ? rawCode : -1;
  encoderTraceVec[0] = cam.getFrames().getTraceCamId();
  encoderTraceVec[1] = code === 0 ? TRACE_FLAGS.OK : TRACE_FLAGS.NONE;
  encoderTraceVec[2] = sessionId;
  encoderTraceVec[3] = mode;
  encoderTraceVec[4] = code;
  encoderTraceVec[5] = clampTraceUint(rawUp, Number.MAX_SAFE_INTEGER);
  encoderTraceVec[6] = clampTraceUint(rawFrames, Number.MAX_SAFE_INTEGER);
  traceEmit(TRACE_EVENTS.DEC_EXIT, encoderTraceVec);
}

/**
 * Computes inter-frame microseconds within `meta.sessionId` and emits `TRACE_EVENTS.DEC_FRAME_OUT`.
 *
 * @param {TraceCamera} cam - Camera state object.
 * @param {Uint8Array} frameBuf - Decoded YUV420p frame buffer.
 * @param {{ sessionId: number, mode: number, lumaBytes: number }} meta - Frame trace context.
 */
function emitDecodedFrameTrace(cam, frameBuf, meta) {
  if (!encoderTraceVec || !encoderHashPair || !decoderLastFrameStateByCam) {
    return;
  }
  const monoMs = performance.now();
  let state = decoderLastFrameStateByCam.get(cam);
  if (!state) {
    state = {lastFrameMonoMs: 0, lastFrameSessionId: -1};
    decoderLastFrameStateByCam.set(cam, state);
  }
  const interFrameUs =
    state.lastFrameSessionId === meta.sessionId && state.lastFrameMonoMs > 0
      ? Math.max(0, Math.round((monoMs - state.lastFrameMonoMs) * US_PER_MS))
      : 0;
  state.lastFrameSessionId = meta.sessionId;
  state.lastFrameMonoMs = monoMs;
  hashYuvFrame64(frameBuf, meta.lumaBytes, encoderHashPair);
  encoderTraceVec[0] = cam.getFrames().getTraceCamId();
  encoderTraceVec[1] = TRACE_FLAGS.OK;
  encoderTraceVec[2] = meta.sessionId;
  encoderTraceVec[3] = encoderHashPair[0];
  encoderTraceVec[4] = encoderHashPair[1];
  encoderTraceVec[5] = interFrameUs;
  encoderTraceVec[6] = meta.mode;
  traceEmit(TRACE_EVENTS.DEC_FRAME_OUT, encoderTraceVec, monoMs);
}

/**
 * Emits `TRACE_EVENTS.P2P_VIDEO_PKT` for an incoming compressed P2P video packet.
 *
 * @param {TraceCamera} cam - Camera state object.
 * @param {Omit<P2pVideoPktFields, 'camId'>} pktMeta - Packet trace metadata.
 */
function emitP2pVideoPktTrace(cam, pktMeta) {
  if (!encoderTraceVec) {
    return;
  }
  encodeP2pVideoPktRecord(
    {
      camId: cam.getFrames().getTraceCamId(),
      sessionId: pktMeta.sessionId,
      byteLength: pktMeta.byteLength,
      nalMask: pktMeta.nalMask,
      sourceFps: pktMeta.sourceFps,
      width: pktMeta.width,
      height: pktMeta.height,
      isKey: pktMeta.isKey,
      dropped: pktMeta.dropped,
    },
    encoderTraceVec
  );
  traceEmit(TRACE_EVENTS.P2P_VIDEO_PKT, encoderTraceVec);
}

/**
 * Emits `TRACE_EVENTS.P2P_AUDIO_PKT` for an incoming compressed P2P audio packet.
 *
 * @param {TraceCamera} cam - Camera state object.
 * @param {number} sessionId - Active session ID.
 * @param {number} byteLength - Raw audio packet byte count.
 */
function emitP2pAudioPktTrace(cam, sessionId, byteLength) {
  if (!encoderTraceVec) {
    return;
  }
  encoderTraceVec[0] = cam.getFrames().getTraceCamId();
  encoderTraceVec[1] = TRACE_FLAGS.OK;
  encoderTraceVec[2] = sessionId;
  encoderTraceVec[3] = byteLength;
  encoderTraceVec[4] = 0;
  encoderTraceVec[5] = 0;
  encoderTraceVec[6] = 0;
  traceEmit(TRACE_EVENTS.P2P_AUDIO_PKT, encoderTraceVec);
}

/**
 * Attaches an in-place progress/stats pipe listener (`pipe:3` `-progress` on P2P, `pipe:5` `{n} {pts}` on RTSP)
 * emitting `DEC_PROGRESS`.
 *
 * @param {TraceCamera} cam - Camera state object.
 * @param {import("node:events").EventEmitter|null} progressStream - Progress stdio pipe.
 * @param {{ sessionId: number, isRtsp: boolean, traceMode: number }} meta - Session and mode metadata.
 */
function attachDecoderProgressPipeTracer(cam, progressStream, meta) {
  if (!progressStream || typeof progressStream.on !== 'function') {
    return;
  }
  progressStream.on('error', ignorePipeError);
  const frames = cam.getFrames();
  if (!meta.isRtsp) {
    const progressState = createProgressParserState();
    progressStream.on('data', (/** @type {Uint8Array} */ chunk) => {
      consumeDecoderProgressChunk(chunk, progressState, (frame, outTimeMs, dropFrames) => {
        if (!encoderTraceVec) {
          return;
        }
        encodeDecProgressRecord(
          {
            camId: frames.getTraceCamId(),
            sessionId: meta.sessionId,
            mode: meta.traceMode,
            frame,
            outTimeMs,
            dropFrames,
          },
          encoderTraceVec
        );
        traceEmit(TRACE_EVENTS.DEC_PROGRESS, encoderTraceVec);
      });
    });
    return;
  }

  const rtspState = createRtspMuxStatsState();
  const emitRtspSample = (/** @type {number} */ frame, /** @type {number} */ outTimeMs) => {
    if (!encoderTraceVec) {
      return;
    }
    encodeDecProgressRecord(
      {
        camId: frames.getTraceCamId(),
        sessionId: meta.sessionId,
        mode: DEC_TRACE_MODE_RTSP,
        frame,
        outTimeMs,
        dropFrames: 0,
      },
      encoderTraceVec
    );
    traceEmit(TRACE_EVENTS.DEC_PROGRESS, encoderTraceVec);
  };
  progressStream.on('data', (/** @type {Uint8Array} */ chunk) => {
    consumeRtspMuxStatsChunk(chunk, rtspState, emitRtspSample);
  });
  const flushOnClose = () => {
    if (!rtspState.lineOverflow && rtspState.lineLen > 0) {
      if (applyRtspMuxStatsLine(rtspState, performance.now())) {
        emitRtspSample(rtspState.lastFrame, rtspState.lastOutTimeMs);
      }
      rtspState.lineLen = 0;
    }
    if (rtspState.lastFrame > 0 && (!rtspState.hasEmitted || rtspState.lastFrame !== rtspState.lastEmitFrame)) {
      rtspState.hasEmitted = true;
      rtspState.lastEmitFrame = rtspState.lastFrame;
      emitRtspSample(rtspState.lastFrame, rtspState.lastOutTimeMs);
    }
  };
  if (typeof progressStream.once === 'function') {
    progressStream.once('close', flushOnClose);
  } else {
    progressStream.on('close', flushOnClose);
  }
}

/**
 * Interns non-boilerplate FFmpeg decoder `stderr` lines and emits `TRACE_EVENTS.DEC_STDERR`.
 *
 * @param {TraceCamera} cam - Camera state object.
 * @param {{ stderr?: import("node:events").EventEmitter|null }|null|undefined} stderrSource - Process stderr carrier.
 * @param {{ sessionId: number, traceMode: number }} meta - Session and mode metadata.
 */
function attachDecoderStderrLineTracer(cam, stderrSource, meta) {
  if (!stderrSource || !stderrSource.stderr || typeof stderrSource.stderr.on !== 'function') {
    return;
  }
  const frames = cam.getFrames();
  let pendingLine = '';
  const flushStderrLine = (/** @type {string} */ rawLine) => {
    if (DEC_STDERR_BOILERPLATE_REGEX.test(rawLine)) {
      return;
    }
    const trimmed = rawLine.trim();
    if (!trimmed || DEC_STDERR_BOILERPLATE_REGEX.test(trimmed) || STDERR_SECONDARY_WRAPPER_REGEX.test(trimmed)) {
      return;
    }
    const cleanedLines = extractFfmpegStderrLines(trimmed);
    for (const cleanLine of cleanedLines) {
      if (
        !DEC_STDERR_BOILERPLATE_REGEX.test(cleanLine) &&
        !STDERR_SECONDARY_WRAPPER_REGEX.test(cleanLine) &&
        encoderTraceVec
      ) {
        const strId = internTraceString(cleanLine);
        encoderTraceVec[0] = frames.getTraceCamId();
        encoderTraceVec[1] = TRACE_FLAGS.NONE;
        encoderTraceVec[2] = meta.sessionId;
        encoderTraceVec[3] = strId;
        encoderTraceVec[4] = meta.traceMode;
        encoderTraceVec[5] = 0;
        encoderTraceVec[6] = 0;
        traceEmit(TRACE_EVENTS.DEC_STDERR, encoderTraceVec);
      }
    }
  };
  stderrSource.stderr.on('data', (/** @type {Buffer|string} */ chunk) => {
    const combined = pendingLine + String(chunk);
    const parts = combined.split(DEC_STDERR_LINE_SPLIT_REGEX);
    const tail = parts.pop() || '';
    for (const line of parts) {
      flushStderrLine(line);
    }
    pendingLine = tail.length > MAX_STDERR_TRACE_BUFFER_CHARS ? tail.slice(0, MAX_STDERR_TRACE_BUFFER_CHARS) : tail;
  });
  if (typeof stderrSource.stderr.once === 'function') {
    stderrSource.stderr.once('close', () => {
      if (pendingLine) {
        flushStderrLine(pendingLine);
        pendingLine = '';
      }
    });
  }
}

/**
 * Computes the UTF-8 or binary byte length of an inbound WebSocket frame without heap copies.
 *
 * @param {unknown} rawFrame - Raw UTF-8 string or Buffer/TypedArray frame from `ws`.
 * @returns {number}
 */
function measureWsFrameByteLength(rawFrame) {
  if (rawFrame === null || rawFrame === undefined) {
    return 0;
  }
  if (typeof rawFrame === 'string') {
    return Buffer.byteLength(rawFrame, 'utf8');
  }
  if (ArrayBuffer.isView(rawFrame) || rawFrame instanceof ArrayBuffer) {
    return rawFrame.byteLength;
  }
  return Buffer.byteLength(String(rawFrame), 'utf8');
}

/**
 * Classifies a decoded WebSocket JSON payload into a compact `WS_MSG_TRACE_KINDS` integer code.
 *
 * @param {Record<string, unknown>|string} decoded - Decoded JSON object or error message string.
 * @returns {number}
 */
function classifyWsInboundKindCode(decoded) {
  if (typeof decoded === 'string') {
    return WS_MSG_TRACE_KINDS.OTHER;
  }
  if (decoded.type === WS_RESULT_TYPE) {
    return WS_MSG_TRACE_KINDS.RESULT;
  }
  if (decoded.type === WS_EVENT_TYPE && isPlainObject(decoded.event)) {
    const evName = typeof decoded.event.event === 'string' ? decoded.event.event : '';
    return evName && Object.hasOwn(WS_EVENT_TRACE_KIND_MAP, evName)
      ? WS_EVENT_TRACE_KIND_MAP[evName]
      : WS_MSG_TRACE_KINDS.OTHER;
  }
  return WS_MSG_TRACE_KINDS.OTHER;
}

/**
 * Classifies an outbound JSON-RPC command payload into a compact `WS_RPC_COMMANDS` integer code.
 *
 * @param {Record<string, unknown>} commandPayload - Outbound command dictionary.
 * @returns {number}
 */
function classifyWsRpcCommandCode(commandPayload) {
  const rawCmd = commandPayload && typeof commandPayload.command === 'string' ? commandPayload.command : '';
  if (!rawCmd) {
    return WS_RPC_COMMANDS.OTHER;
  }
  if (Object.hasOwn(WS_RPC_COMMAND_MAP, rawCmd)) {
    return WS_RPC_COMMAND_MAP[rawCmd];
  }
  return rawCmd.startsWith(DATABASE_QUERY_CMD_PREFIX) ? WS_RPC_COMMANDS.DATABASE_QUERY_OTHER : WS_RPC_COMMANDS.OTHER;
}

/**
 * Encodes `TRACE_EVENTS.WS_MSG_IN` fields into a caller-owned 7-slot `Int32Array`.
 *
 * @param {WsMsgInFields} fields - Inbound WebSocket frame trace fields.
 * @param {Int32Array} outVec - Destination 7-slot `Int32Array`.
 * @returns {Int32Array}
 */
function encodeWsMsgInRecord(fields, outVec) {
  outVec[0] = fields.camId;
  outVec[1] =
    (fields.ok ? TRACE_FLAGS.OK : TRACE_FLAGS.NONE) | (fields.slowParse ? TRACE_FLAGS.ANOMALY : TRACE_FLAGS.NONE);
  outVec[2] = fields.corrId | 0;
  outVec[3] = fields.rawBytes | 0;
  outVec[4] = fields.parseUs | 0;
  outVec[5] = fields.kindCode | 0;
  outVec[6] = 0;
  return outVec;
}

/**
 * Unpacks a `TRACE_EVENTS.WS_MSG_IN` binary record into byte length, `JSON.parse` duration, and kind fields.
 *
 * @param {{ flags: number, v0: number, v1: number, v2: number }} rec - Parsed `.ebtr` record.
 * @returns {Readonly<{
 *   rawBytes: number,
 *   parseUs: number,
 *   kindCode: number,
 *   slowParse: boolean,
 * }>}
 */
function unpackWsMsgInRecord(rec) {
  return Object.freeze({
    rawBytes: rec.v0 | 0,
    parseUs: rec.v1 | 0,
    kindCode: rec.v2 | 0,
    slowParse: (rec.flags & TRACE_FLAGS.ANOMALY) !== 0,
  });
}

/**
 * Encodes `TRACE_EVENTS.WS_RPC` fields into a caller-owned 7-slot `Int32Array`.
 *
 * @param {WsRpcFields} fields - Outbound RPC timing and status fields.
 * @param {Int32Array} outVec - Destination 7-slot `Int32Array`.
 * @returns {Int32Array}
 */
function encodeWsRpcRecord(fields, outVec) {
  outVec[0] = fields.camId;
  outVec[1] =
    (fields.ok ? TRACE_FLAGS.OK : TRACE_FLAGS.NONE) | (fields.timedOut ? TRACE_FLAGS.ANOMALY : TRACE_FLAGS.NONE);
  outVec[2] = fields.corrId | 0;
  outVec[3] = fields.cmdCode | 0;
  outVec[4] = fields.rttUs | 0;
  outVec[5] = fields.ok ? 1 : 0;
  outVec[6] = fields.inFlightCount | 0;
  return outVec;
}

/**
 * Unpacks a `TRACE_EVENTS.WS_RPC` binary record into command code, RTT `us`, success, and concurrency fields.
 *
 * @param {{ corrId: number, v0: number, v1: number, v2: number, v3: number }} rec - Parsed `.ebtr` record.
 * @returns {Readonly<{
 *   cmdCode: number,
 *   rttUs: number,
 *   success: number,
 *   inFlightRpcCount: number,
 *   rpcSeq: number,
 * }>}
 */
function unpackWsRpcRecord(rec) {
  return Object.freeze({
    cmdCode: rec.v0 | 0,
    rttUs: rec.v1 | 0,
    success: rec.v2 | 0,
    inFlightRpcCount: rec.v3 | 0,
    rpcSeq: rec.corrId >>> 0,
  });
}

/**
 * Emits a `TRACE_EVENTS.WS_RPC` binary record for an outbound JSON-RPC call or WebSocket keepalive ping.
 *
 * @param {WsRpcFields & { monoMs: number }} meta - RPC timing and status metadata.
 */
function emitWsRpcTrace(meta) {
  if (!encoderTraceVec) {
    return;
  }
  if (meta.timedOut) {
    triggerTraceWindow(meta.monoMs);
  }
  encodeWsRpcRecord(meta, encoderTraceVec);
  traceEmit(TRACE_EVENTS.WS_RPC, encoderTraceVec, meta.monoMs);
}

/**
 * Decodes an inbound WebSocket frame while recording `TRACE_EVENTS.WS_MSG_IN` (`rawBytes`, `parseUs`, `kindCode`)
 * and opening the adaptive capture window when `parseUs >= 15_000`.
 *
 * @param {unknown} rawFrame - Raw UTF-8 string or Buffer frame from `ws`.
 * @param {{
 *   decodeFn: (raw: unknown) => Record<string, unknown>|string,
 *   bySerial: ReadonlyMap<string, TraceCamera>,
 * }} ctx - JSON decoder callback and camera lookup map.
 * @returns {Record<string, unknown>|string}
 */
function decodeAndTraceWsMessage(rawFrame, ctx) {
  const rawBytes = measureWsFrameByteLength(rawFrame);
  const startMonoMs = performance.now();
  const decoded = ctx.decodeFn(rawFrame);
  const endMonoMs = performance.now();
  const parseUs = Math.max(0, Math.round((endMonoMs - startMonoMs) * US_PER_MS));
  const isSlowParse = parseUs >= WS_SLOW_PARSE_THRESHOLD_US;
  if (isSlowParse) {
    triggerTraceWindow(endMonoMs);
  }
  if (encoderTraceVec) {
    let camId = DEFAULT_TRACE_CAM_ID;
    let corrId = 0;
    if (typeof decoded !== 'string' && decoded.type === WS_EVENT_TYPE && isPlainObject(decoded.event)) {
      const ev = decoded.event;
      const serial =
        typeof ev.serialNumber === 'string' && ev.serialNumber
          ? ev.serialNumber
          : isPlainObject(ev.device) && typeof ev.device.serialNumber === 'string'
            ? ev.device.serialNumber
            : '';
      const cam = serial ? ctx.bySerial.get(serial) : undefined;
      if (cam) {
        camId = cam.getFrames().getTraceCamId();
        corrId = cam.isSessionActive() ? cam.getSession().getId() : 0;
      }
    }
    encodeWsMsgInRecord(
      {
        camId,
        corrId,
        rawBytes,
        parseUs,
        kindCode: classifyWsInboundKindCode(decoded),
        ok: typeof decoded !== 'string',
        slowParse: isSlowParse,
      },
      encoderTraceVec
    );
    traceEmit(TRACE_EVENTS.WS_MSG_IN, encoderTraceVec, endMonoMs);
  }
  return decoded;
}

/**
 * Hashes a string deterministically via 32-bit FNV-1a onto `seedHash`.
 *
 * @param {string} text - Input identifier string.
 * @param {number} [seedHash=FNV1A_32_OFFSET_BASIS] - Initial FNV-1a 32-bit state.
 * @returns {number}
 */
function hashStringFnv1a32(text, seedHash = FNV1A_32_OFFSET_BASIS) {
  let hash = seedHash | 0;
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), FNV1A_32_PRIME);
  }
  return hash === 0 ? 1 : hash | 0;
}

/**
 * Formats a Zero-PII `format_name:User-Agent` label for a non-Frigate go2rtc consumer, strictly excluding
 * `remote_addr` and scrubbing any literal IPv4/IPv6 tokens embedded in custom User-Agent headers.
 *
 * @param {Record<string, unknown>} rawConsumer - Raw consumer object from go2rtc `/api/streams`.
 * @returns {string}
 */
function formatSanitizedConsumerLabel(rawConsumer) {
  const rawFormat =
    typeof rawConsumer.format_name === 'string' && rawConsumer.format_name
      ? rawConsumer.format_name
      : typeof rawConsumer.protocol === 'string'
        ? rawConsumer.protocol
        : '';
  const rawUa = typeof rawConsumer.user_agent === 'string' ? rawConsumer.user_agent : '';
  const cleanFormat = rawFormat.replace(IPV4_LITERAL_REGEX, '').replace(BRACKET_IPV6_REGEX, '').trim();
  const cleanUa = rawUa.replace(IPV4_LITERAL_REGEX, '').replace(BRACKET_IPV6_REGEX, '').trim();
  if (cleanFormat && cleanUa) {
    return cleanFormat + ':' + cleanUa;
  }
  return cleanFormat || cleanUa;
}

/**
 * Accumulates Frigate recorder count/hash, human viewer count, and sanitized non-Frigate consumer labels.
 *
 * @param {unknown} rawConsumers - Candidate `consumers` array from go2rtc `/api/streams`.
 * @returns {{
 *   frigateConsumerCount: number,
 *   frigateIdHash: number,
 *   humanConsumerCount: number,
 *   nonFrigateLabel: string,
 * }}
 */
function summarizeGo2rtcConsumers(rawConsumers) {
  if (!Array.isArray(rawConsumers)) {
    return {frigateConsumerCount: 0, frigateIdHash: 0, humanConsumerCount: 0, nonFrigateLabel: ''};
  }
  let frigateConsumerCount = 0;
  let frigateIdHash = 0;
  let humanConsumerCount = 0;
  let nonFrigateLabel = '';
  for (let i = 0; i < rawConsumers.length; i++) {
    const cons = rawConsumers[i];
    if (!isPlainObject(cons)) {
      continue;
    }
    const ua = typeof cons.user_agent === 'string' ? cons.user_agent : '';
    if (FRIGATE_RECORDER_USER_AGENT_REGEX.test(ua)) {
      frigateConsumerCount += 1;
      const idToken =
        typeof cons.id === 'string' || typeof cons.id === 'number' ? String(cons.id) : String(frigateConsumerCount);
      frigateIdHash = hashStringFnv1a32(idToken, frigateConsumerCount === 1 ? FNV1A_32_OFFSET_BASIS : frigateIdHash);
      continue;
    }
    if (!INTERNAL_RECORDER_USER_AGENT_REGEX.test(ua)) {
      humanConsumerCount += 1;
    }
    const label = formatSanitizedConsumerLabel(cons);
    if (label) {
      nonFrigateLabel = nonFrigateLabel ? nonFrigateLabel + ' | ' + label : label;
    }
  }
  return {frigateConsumerCount, frigateIdHash, humanConsumerCount, nonFrigateLabel};
}

/**
 * Encodes `TRACE_EVENTS.GO2RTC_STREAM_OBS` fields into a caller-owned 7-slot `Int32Array`.
 *
 * @param {Go2rtcStreamObsFields} fields - go2rtc stream observation fields.
 * @param {Int32Array} outVec - Destination 7-slot `Int32Array`.
 * @returns {Int32Array}
 */
function encodeGo2rtcStreamObsRecord(fields, outVec) {
  const clampedProd = Math.min(UINT16_MASK, fields.producerCount);
  const clampedFrigate = Math.min(UINT16_MASK, fields.frigateConsumerCount);
  outVec[0] = fields.camId;
  outVec[1] =
    (fields.producerCount > 0 && fields.frigateConsumerCount > 0 ? TRACE_FLAGS.OK : TRACE_FLAGS.NONE) |
    (fields.frigateIdReset ? TRACE_FLAGS.ANOMALY : TRACE_FLAGS.NONE);
  outVec[2] = fields.frigateIdHash | 0;
  outVec[3] = fields.producerRecvKB | 0;
  outVec[4] = ((clampedProd & UINT16_MASK) << WORD_SHIFT_16) | (clampedFrigate & UINT16_MASK);
  outVec[5] = fields.humanConsumerCount | 0;
  outVec[6] = fields.consumerStrId | 0;
  return outVec;
}

/**
 * Unpacks a `TRACE_EVENTS.GO2RTC_STREAM_OBS` binary record into producer, Frigate, and human consumer metrics.
 *
 * @param {{ flags: number, corrId: number, v0: number, v1: number, v2: number, v3: number }} rec - Parsed record.
 * @returns {Readonly<{
 *   producerCount: number,
 *   producerRecvKB: number,
 *   frigateConsumerCount: number,
 *   frigateConsumerIdHash: number,
 *   humanConsumerCount: number,
 *   consumerStrId: number,
 *   frigateIdReset: boolean,
 * }>}
 */
function unpackGo2rtcStreamObsRecord(rec) {
  return Object.freeze({
    producerCount: (rec.v1 >>> WORD_SHIFT_16) & UINT16_MASK,
    producerRecvKB: rec.v0 | 0,
    frigateConsumerCount: rec.v1 & UINT16_MASK,
    frigateConsumerIdHash: rec.corrId >>> 0,
    humanConsumerCount: rec.v2 | 0,
    consumerStrId: rec.v3 | 0,
    frigateIdReset: (rec.flags & TRACE_FLAGS.ANOMALY) !== 0,
  });
}

/**
 * Inspects one camera's raw `json[streamName]` go2rtc entry (`0` extra HTTP calls) and emits `GO2RTC_STREAM_OBS`.
 *
 * @param {TraceCamera} cam - Camera whose go2rtc stream was polled.
 * @param {unknown} rawStreamEntry - Raw `json[streamName]` object from `GET /api/streams`.
 * @param {{ producerCount: number, totalRecvBytes: number }} producerSummary - Precomputed producer summary.
 */
function emitGo2rtcStreamObsTrace(cam, rawStreamEntry, producerSummary) {
  if (!encoderTraceVec || !go2rtcObsStateByCam) {
    return;
  }
  const entryObj = isPlainObject(rawStreamEntry) ? rawStreamEntry : null;
  const {producerCount, totalRecvBytes} = producerSummary;
  const {frigateConsumerCount, frigateIdHash, humanConsumerCount, nonFrigateLabel} = summarizeGo2rtcConsumers(
    entryObj ? entryObj.consumers : null
  );

  const monoMs = performance.now();
  let obsState = go2rtcObsStateByCam.get(cam);
  let frigateIdReset = false;
  let humanAttached = false;
  if (!obsState) {
    obsState = {frigateHash: frigateIdHash, humanCount: humanConsumerCount};
    go2rtcObsStateByCam.set(cam, obsState);
    humanAttached = humanConsumerCount > 0;
  } else {
    frigateIdReset = obsState.frigateHash !== 0 && frigateIdHash !== obsState.frigateHash;
    humanAttached = humanConsumerCount > obsState.humanCount;
    obsState.frigateHash = frigateIdHash;
    obsState.humanCount = humanConsumerCount;
  }
  if (frigateIdReset || humanAttached) {
    triggerTraceWindow(monoMs);
  }

  encodeGo2rtcStreamObsRecord(
    {
      camId: cam.getFrames().getTraceCamId(),
      frigateIdHash,
      producerRecvKB: totalRecvBytes > 0 ? Math.round(totalRecvBytes / BYTES_PER_KB) : 0,
      producerCount,
      frigateConsumerCount,
      humanConsumerCount,
      consumerStrId: nonFrigateLabel ? internTraceString(nonFrigateLabel) : 0,
      frigateIdReset,
    },
    encoderTraceVec
  );
  traceEmit(TRACE_EVENTS.GO2RTC_STREAM_OBS, encoderTraceVec, monoMs);
}

module.exports = {
  encodeEncStdinWriteRecord,
  unpackEncStdinWriteRecord,
  encodeEncProgressRecord,
  unpackEncProgressRecord,
  resolveEncoderSceneTag,
  attachEncoderProgressTracer,
  attachEncoderStderrTracer,
  emitTickerJitterTrace,
  emitEncFrameSkipTrace,
  emitEncStdinWriteTrace,
  emitEncStdinDrainTrace,
  emitAudioTickOutTrace,
  emitEncoderSpawnTrace,
  emitEncoderExitTrace,
  DEC_TRACE_MODE_P2P,
  DEC_TRACE_MODE_DOWNLOAD,
  DEC_TRACE_MODE_RTSP,
  packDimensions,
  encodeDecProgressRecord,
  unpackDecProgressRecord,
  encodeP2pVideoPktRecord,
  unpackP2pVideoPktRecord,
  createProgressParserState,
  consumeDecoderProgressChunk,
  emitDecSpawnTrace,
  emitDecExitTrace,
  emitDecodedFrameTrace,
  emitP2pVideoPktTrace,
  emitP2pAudioPktTrace,
  attachDecoderProgressPipeTracer,
  attachDecoderStderrLineTracer,
  DEFAULT_TRACE_CAM_ID,
  WS_MSG_TRACE_KINDS,
  WS_RPC_COMMANDS,
  classifyWsRpcCommandCode,
  encodeWsMsgInRecord,
  unpackWsMsgInRecord,
  encodeWsRpcRecord,
  unpackWsRpcRecord,
  emitWsRpcTrace,
  decodeAndTraceWsMessage,
  INTERNAL_RECORDER_USER_AGENT_REGEX,
  encodeGo2rtcStreamObsRecord,
  unpackGo2rtcStreamObsRecord,
  emitGo2rtcStreamObsTrace,
};
