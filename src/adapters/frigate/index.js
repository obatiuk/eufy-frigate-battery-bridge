// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Concrete Frigate adapter facade re-exporting HTTP event/idle client and motion/object mask sync APIs.
 */
'use strict';

const {FRIGATE_CAMERA_STATES, configureFrigateClientHooks, frigateEvent, isFrigateCameraIdle} = require('./client');
const {
  configureFrigateMasksHooks,
  isFrigateConnected,
  getCameraPrivacyMaskSyncSummary,
  syncSingleFrigateMaskSection,
  syncFrigateMotionMasks,
  handleEncoderReconnectMaskSync,
  checkPeriodicMaskSync,
} = require('./masks');

module.exports = {
  FRIGATE_CAMERA_STATES,
  configureFrigateClientHooks,
  frigateEvent,
  isFrigateCameraIdle,
  configureFrigateMasksHooks,
  isFrigateConnected,
  getCameraPrivacyMaskSyncSummary,
  syncSingleFrigateMaskSection,
  syncFrigateMotionMasks,
  handleEncoderReconnectMaskSync,
  checkPeriodicMaskSync,
};
