// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Domain leaf tracking sustained direct-RTSP unreachability/flapping or HomeBase station disconnects
 * across `offline_grace_secs`.
 */
'use strict';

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

module.exports = {LinkOutageTracker};
