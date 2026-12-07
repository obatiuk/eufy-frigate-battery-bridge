// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * The offline encoder pause of one camera and the temporary snapshot seed window that lets Frigate pick up the last
 * cached snapshot of an offline camera before its persistent encoder is stopped.
 */
'use strict';

const {ManagedTimer} = require('../timers');

const MIN_SEED_WAIT_MS = 1;
const MS_PER_SECOND = 1000;
const SECS_PER_MINUTE = 60;

/**
 * Tracks sustained direct-RTSP unreachability/flapping or HomeBase station disconnects across `offline_grace_secs`.
 */
class LinkOutageTracker {
  /**
   * @param {number} offlineGraceMs - Grace window in ms before latching offline (`0` disables).
   * @param {boolean} usesEufyWs - True for Eufy WS / HomeBase cameras, false for direct `rtsp_url` cameras.
   */
  constructor(offlineGraceMs, usesEufyWs) {
    this.offlineGraceMs = offlineGraceMs;
    this.usesEufyWs = Boolean(usesEufyWs);
    this.downSince = 0;
    this.offline = false;
  }

  /** @returns {boolean} */
  isOffline() {
    return this.offline;
  }

  /** @returns {boolean} */
  isTracking() {
    return Boolean(this.downSince > 0 || this.offline);
  }

  /** @param {number} now - Current epoch timestamp in milliseconds. */
  markUnstable(now) {
    if (this.downSince <= 0) {
      this.downSince = now;
    }
  }

  /** @returns {boolean} True when transitioning out of sustained link offline. */
  markStable() {
    const wasOffline = this.offline;
    this.downSince = 0;
    this.offline = false;
    return wasOffline;
  }

  /**
   * Synchronizes HomeBase disconnect tracking with incoming service health flags, keeping encoders
   * running during `eufy-security-ws` outages.
   *
   * @param {{ wsConnected?: boolean, stationConnected?: boolean }} flags - Service health update flags.
   * @param {boolean} wsConnected - Current effective `wsConnected` flag.
   * @param {number} now - Current epoch timestamp in milliseconds.
   */
  syncEufyHealth(flags, wsConnected, now) {
    if (!this.usesEufyWs) {
      return;
    }
    if (flags.wsConnected === false && !this.offline) {
      this.downSince = 0;
    }
    if (flags.stationConnected === true) {
      this.downSince = 0;
      this.offline = false;
    } else if (flags.stationConnected === false && wsConnected && this.downSince <= 0) {
      this.downSince = now;
    }
  }

  /**
   * Latches sustained link offline once `now - downSince >= offlineGraceMs`.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {boolean} wsConnected - Current `wsConnected` state.
   * @param {boolean} stationConnected - Current `stationConnected` state.
   * @returns {boolean} True on transition into sustained link offline.
   */
  evaluateOffline(now, wsConnected, stationConnected) {
    if (this.offlineGraceMs <= 0 || this.offline || this.downSince <= 0) {
      return false;
    }
    if (this.usesEufyWs && (!wsConnected || stationConnected)) {
      return false;
    }
    if (now - this.downSince < this.offlineGraceMs) {
      return false;
    }
    this.offline = true;
    return true;
  }

  /** @returns {string} */
  formatOfflineReason() {
    const graceSecs = Math.max(1, Math.round(this.offlineGraceMs / MS_PER_SECOND));
    const durationLabel = graceSecs % SECS_PER_MINUTE === 0 ? graceSecs / SECS_PER_MINUTE + 'm' : graceSecs + 's';
    return this.usesEufyWs
      ? 'HomeBase station disconnected for >=' + durationLabel
      : 'direct RTSP unreachable for >=' + durationLabel;
  }
}

/**
 * Owns the offline encoder pause flag and the seed window timer, its callback, and the consumer-seen latch.
 */
class OfflineState {
  constructor() {
    /** True while the persistent encoder is intentionally stopped because the camera is offline. */
    this.encoderStopped = false;
    /** @type {ManagedTimer} Seed window timer, active while a snapshot is being seeded. */
    this.seedTimer = new ManagedTimer();
    /** True once the first go2rtc consumer connected during the active seed window. */
    this.seedConsumerSeen = false;
    /** @type {(() => void)|null} Callback that stops the encoder when the seed window ends. */
    this.seedExpireFn = null;
  }

  /**
   * Returns true while the persistent encoder is intentionally stopped for an offline camera.
   *
   * @returns {boolean}
   */
  isEncoderStopped() {
    return this.encoderStopped;
  }

  /**
   * Returns true while a seed window timer is active.
   *
   * @returns {boolean}
   */
  isSeeding() {
    return this.seedTimer.isActive();
  }

  /**
   * Marks the persistent encoder as intentionally stopped for an offline camera.
   */
  markEncoderStopped() {
    this.encoderStopped = true;
  }

  /**
   * Marks the persistent encoder as running again (a new encoder was attached). An active seed window continues.
   */
  markEncoderStarted() {
    this.encoderStopped = false;
  }

  /**
   * Records an offline pause and cancels any seed window.
   *
   * @param {boolean} hadEncoder - Whether an encoder process was still attached before the pause.
   * @returns {boolean} True if the encoder was already paused with no process, so the pause changed nothing.
   */
  pause(hadEncoder) {
    this.clearSeedTimer();
    const wasAlreadyPaused = this.encoderStopped && !hadEncoder;
    this.encoderStopped = true;
    return wasAlreadyPaused;
  }

  /**
   * Clears the offline pause and any seed window when the encoder restarts.
   *
   * @returns {boolean} True if the encoder had been paused for offline.
   */
  clearEncoderPause() {
    this.clearSeedTimer();
    const wasPaused = this.encoderStopped;
    this.encoderStopped = false;
    return wasPaused;
  }

  /**
   * Cancels the seed window timer and forgets its callback and consumer-seen latch.
   */
  clearSeedTimer() {
    this.seedTimer.clear();
    this.seedConsumerSeen = false;
    this.seedExpireFn = null;
  }

  /**
   * Starts (or restarts) the seed window: runs onExpire after seedDurationMs, then ends the window.
   *
   * @param {number} seedDurationMs - Window duration in milliseconds (at least 1).
   * @param {() => void} onExpire - Callback invoked when the window expires.
   */
  scheduleSeedStop(seedDurationMs, onExpire) {
    this.clearSeedTimer();
    this.seedExpireFn = onExpire;
    const waitMs = Math.max(MIN_SEED_WAIT_MS, Number(seedDurationMs) || MIN_SEED_WAIT_MS);
    this.seedTimer.after(waitMs, () => {
      this.seedConsumerSeen = false;
      this.seedExpireFn = null;
      onExpire();
    });
  }

  /**
   * Shortens the active seed window to the post-consumer hold the first time a consumer connects during it.
   *
   * @param {number} postConsumerHoldMs - Milliseconds to keep streaming after the consumer connected.
   * @returns {number} The hold applied in milliseconds, or 0 when no window is active or a consumer was already seen.
   */
  beginConsumerHold(postConsumerHoldMs) {
    if (!this.seedTimer.isActive() || this.seedConsumerSeen || !this.seedExpireFn) {
      return 0;
    }
    const expireFn = this.seedExpireFn;
    const holdMs = Math.max(MIN_SEED_WAIT_MS, Number(postConsumerHoldMs) || MIN_SEED_WAIT_MS);
    this.scheduleSeedStop(holdMs, expireFn);
    this.seedConsumerSeen = true;
    return holdMs;
  }
}

module.exports = {OfflineState, LinkOutageTracker};
