// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Domain leaf for Frigate camera activity check tri-state outcomes.
 */
'use strict';

/**
 * Enumerates the tri-state outcomes of an active Frigate object activity query.
 *
 * @readonly
 * @enum {string}
 */
const FRIGATE_CAMERA_STATES = Object.freeze({
  IDLE: 'idle',
  ACTIVE: 'active',
  UNKNOWN: 'unknown',
});

module.exports = {
  FRIGATE_CAMERA_STATES,
};
