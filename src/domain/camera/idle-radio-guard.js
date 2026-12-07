// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Idle P2P radio and spotlight conservation guard of one camera: 3s post-sleep trailing-event guard, debounced
 * unsolicited video stop evaluation, wedged-radio idle RSSI churn detection, and experimental stuck-spotlight grace.
 */
'use strict';

const MS_PER_SECOND = 1000;
const DEFAULT_UNSOLICITED_VIDEO_DELAY_MS = 3000;
const IDLE_WEDGED_RSSI_THRESHOLD = 4;
const IDLE_WEDGED_RSSI_WINDOW_MS = 60000;
const IDLE_WEDGED_MIN_STOPPED_MS = 15000;
const IDLE_WEDGED_STOP_COOLDOWN_MS = 60000;
// Must exceed BACKFILL_MAX_TOTAL_RECORDING_WAIT_MS (124s) so a spotlight lighting an active hardware clip is kept on.
const STUCK_LIGHT_GRACE_MS = 130000;

/**
 * Returns true when an idle RSSI update should reset rather than increment the wedged-radio counter.
 *
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @param {number} lastWedgedStopAt - Epoch timestamp of the last wedged-radio stop command.
 * @param {{
 *   rtspCapable: boolean,
 *   isSessionActive: boolean,
 *   stoppingP2p: boolean,
 *   hasActiveTriggers: boolean,
 *   isBackfillRecording: boolean,
 *   stoppedRef: number,
 *   hasStuckIdleLight: boolean,
 * }} state - Combined camera and radio guard activity flags.
 * @returns {boolean}
 */
function shouldResetIdleRssiWindow(now, lastWedgedStopAt, state) {
  if (state.isSessionActive || state.stoppingP2p || state.hasActiveTriggers || state.isBackfillRecording) {
    return true;
  }
  if ((state.rtspCapable || state.stoppedRef <= 0) && !state.hasStuckIdleLight) {
    return true;
  }
  const alreadyStoppedForSleep =
    state.stoppedRef > 0 && lastWedgedStopAt >= state.stoppedRef && !state.hasStuckIdleLight;
  const withinPostStopGrace = state.stoppedRef > 0 && now - state.stoppedRef <= IDLE_WEDGED_MIN_STOPPED_MS;
  const withinStopCooldown = lastWedgedStopAt > 0 && now - lastWedgedStopAt < IDLE_WEDGED_STOP_COOLDOWN_MS;
  return alreadyStoppedForSleep || withinPostStopGrace || withinStopCooldown;
}

/**
 * Owns per-camera P2P stop-in-flight state, unsolicited video debounce, idle RSSI churn window, and spotlight grace.
 */
class IdleRadioGuard {
  /**
   * @param {{ trackStuckSpotlight?: boolean }} [opts={}] - Experimental stuck-spotlight configuration.
   */
  constructor(opts = {}) {
    this.trackStuckSpotlight = Boolean(opts.trackStuckSpotlight);
    this.stoppingP2p = false;
    this.turningOffLight = false;
    this.lastUnsolicitedStopAt = 0;
    this.idleRssiChangeCount = 0;
    this.idleRssiWindowStartAt = 0;
    this.lastWedgedRadioStopAt = 0;
  }

  /**
   * Returns true while a P2P stop_livestream command (or wedged-radio stop pulse) is in flight.
   *
   * @returns {boolean}
   */
  isStoppingP2p() {
    return Boolean(this.stoppingP2p);
  }

  /**
   * Returns true when experimental stuck-spotlight tracking is enabled for this camera.
   *
   * @returns {boolean}
   */
  hasStuckSpotlightTracking() {
    return this.trackStuckSpotlight;
  }

  /**
   * Returns true when stuck-spotlight tracking is enabled and light has stayed on past idleGraceMs.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{ lightOn: boolean, lightOnAt: number }} lightState - Telemetry spotlight flags.
   * @param {number} [idleGraceMs=STUCK_LIGHT_GRACE_MS] - Required spotlight-on grace duration in ms.
   * @returns {boolean}
   */
  hasStuckLightPastGrace(now, lightState, idleGraceMs = STUCK_LIGHT_GRACE_MS) {
    const lightOnAt = lightState.lightOnAt || 0;
    return this.trackStuckSpotlight && lightState.lightOn
      ? lightOnAt <= 0 || now < lightOnAt || now - lightOnAt > idleGraceMs
      : false;
  }

  /**
   * Pure predicate returning true when an idle camera's spotlight has stayed on past idleGraceMs since last activity.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{ lightOn: boolean, isIdle: boolean, lastActiveAt: number }} ctx - Idle and activity timestamps.
   * @param {number} [idleGraceMs=STUCK_LIGHT_GRACE_MS] - Required idle grace duration in ms.
   * @returns {boolean}
   */
  canTurnOffStuckLight(now, ctx, idleGraceMs = STUCK_LIGHT_GRACE_MS) {
    return Boolean(
      this.trackStuckSpotlight &&
      !this.turningOffLight &&
      ctx.lightOn &&
      ctx.isIdle &&
      !this.stoppingP2p &&
      ctx.lastActiveAt > 0 &&
      now - ctx.lastActiveAt > idleGraceMs
    );
  }

  /**
   * Returns true while stoppingP2p is active or stoppedRef is within guardMs.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} stoppedRef - Latest sleep or session-stop timestamp in milliseconds.
   * @param {number} [guardMs=DEFAULT_UNSOLICITED_VIDEO_DELAY_MS] - Post-stop guard window in ms.
   * @returns {boolean}
   */
  isWithinPostSleepGuard(now, stoppedRef, guardMs = DEFAULT_UNSOLICITED_VIDEO_DELAY_MS) {
    return Boolean(this.stoppingP2p || (stoppedRef > 0 && now - stoppedRef <= guardMs));
  }

  /**
   * Clears stoppingP2p and resets the idle RSSI churn window when a session begins.
   */
  onSessionBegin() {
    this.stoppingP2p = false;
    this.turningOffLight = false;
    this.resetIdleRssiWindow();
  }

  /**
   * Resets the idle RSSI churn counter and window start timestamp.
   */
  resetIdleRssiWindow() {
    this.idleRssiChangeCount = 0;
    this.idleRssiWindowStartAt = 0;
  }

  /**
   * Updates whether a P2P stop_livestream command is currently in flight.
   *
   * @param {boolean} stopping - In-flight flag.
   */
  setStoppingP2p(stopping) {
    this.stoppingP2p = Boolean(stopping);
  }

  /**
   * Updates whether an asynchronous light=false stuck-spotlight RPC is currently in flight.
   *
   * @param {boolean} inFlight - In-flight flag.
   */
  setTurningOffStuckLight(inFlight) {
    this.turningOffLight = Boolean(inFlight);
  }

  /**
   * Pure evaluation of whether unsolicited P2P video packets arriving while idle warrant a forced stop_livestream.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {number} stoppedRef - Latest sleep or session-stop timestamp in milliseconds.
   * @param {number} [delayMs=DEFAULT_UNSOLICITED_VIDEO_DELAY_MS] - Minimum delay since last stop in ms.
   * @returns {Readonly<{ shouldStop: boolean, sleptAgo: string }>}
   */
  evaluateUnsolicitedVideo(now, stoppedRef, delayMs = DEFAULT_UNSOLICITED_VIDEO_DELAY_MS) {
    if (now - stoppedRef <= delayMs || now - this.lastUnsolicitedStopAt <= delayMs) {
      return Object.freeze({shouldStop: false, sleptAgo: '0s'});
    }
    const sleptAgo = stoppedRef ? Math.round((now - stoppedRef) / MS_PER_SECOND) + 's' : 'never';
    return Object.freeze({shouldStop: true, sleptAgo});
  }

  /**
   * Records that a forced unsolicited-video stop_livestream command was dispatched at now.
   *
   * @param {number} [now=Date.now()] - Current epoch timestamp in milliseconds.
   */
  markUnsolicitedStop(now = Date.now()) {
    this.lastUnsolicitedStopAt = now;
  }

  /**
   * Records an idle wifiRssi change and returns true when >= 4 updates within 60s indicate a wedged P2P radio.
   *
   * @param {number} now - Current epoch timestamp in milliseconds.
   * @param {{
   *   rtspCapable: boolean,
   *   isSessionActive: boolean,
   *   hasActiveTriggers: boolean,
   *   isBackfillRecording: boolean,
   *   stoppedRef: number,
   *   hasStuckIdleLight: boolean,
   * }} ctx - Camera session, trigger, and stuck-light state.
   * @returns {boolean}
   */
  recordIdleRssiChange(now, ctx) {
    if (shouldResetIdleRssiWindow(now, this.lastWedgedRadioStopAt, {...ctx, stoppingP2p: this.stoppingP2p})) {
      this.resetIdleRssiWindow();
      return false;
    }
    if (!this.idleRssiWindowStartAt || now - this.idleRssiWindowStartAt > IDLE_WEDGED_RSSI_WINDOW_MS) {
      this.idleRssiWindowStartAt = now;
      this.idleRssiChangeCount = 1;
      return false;
    }
    this.idleRssiChangeCount++;
    if (this.idleRssiChangeCount >= IDLE_WEDGED_RSSI_THRESHOLD) {
      this.resetIdleRssiWindow();
      this.lastWedgedRadioStopAt = now;
      return true;
    }
    return false;
  }

  /**
   * Returns the current idle RSSI churn count inside the active 60s window.
   *
   * @returns {number}
   */
  getIdleRssiChangeCount() {
    return this.idleRssiChangeCount;
  }

  /**
   * Sets the epoch timestamp of the last unsolicited P2P stop command.
   *
   * @param {number} ts - Epoch timestamp in milliseconds.
   */
  setLastUnsolicitedStopAt(ts) {
    this.lastUnsolicitedStopAt = ts;
  }

  /**
   * Sets the epoch timestamp of the last idle wedged-radio stop command.
   *
   * @param {number} ts - Epoch timestamp in milliseconds.
   */
  setLastWedgedRadioStopAt(ts) {
    this.lastWedgedRadioStopAt = ts;
  }
}

module.exports = {
  STUCK_LIGHT_GRACE_MS,
  DEFAULT_UNSOLICITED_VIDEO_DELAY_MS,
  IdleRadioGuard,
};
