// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Shared privacy-mask locator contract `@typedef`s (`static`, `scene_shift`, `onnx`, `http`).
 * Zero runtime overhead.
 */
'use strict';

/** @typedef {import('../../infra/config/camera-config').PrivacyMaskConfig} PrivacyMaskConfig */
/** @typedef {readonly [number, number, number, number]} NormalizedBox */

/**
 * @typedef {Readonly<{
 *   id?: string,
 *   target?: string,
 *   box: NormalizedBox,
 *   score: number,
 *   detector?: string,
 * }>} MaskDetection
 */

/**
 * @typedef {Readonly<{
 *   cameraName: string,
 *   frame: Uint8Array,
 *   width: number,
 *   height: number,
 *   masks: ReadonlyArray<PrivacyMaskConfig>,
 *   lockedBoxes: ReadonlyMap<string, ReadonlyArray<NormalizedBox>>,
 *   now: number,
 *   deferFallbackRebase?: boolean,
 * }>} MaskLocateRequest
 */

/**
 * @typedef {Readonly<{
 *   detector: string,
 *   detections: ReadonlyArray<MaskDetection>,
 *   durationMs: number,
 *   ok: boolean,
 *   error?: string,
 *   topScores?: Readonly<Record<string, number>>,
 *   candidates?: ReadonlyArray<MaskDetection>,
 * }>} MaskLocateResult
 */

/**
 * @typedef {{
 *   readonly name: string,
 *   locate: (req: MaskLocateRequest) => Promise<MaskLocateResult>,
 *   prewarm?: () => void,
 *   reset?: (cameraName?: string) => void,
 *   rebaseReference?: (cameraName: string, req: MaskLocateRequest) => void,
 * }} MaskLocatorBackend
 */

/**
 * @typedef {{
 *   get: (name: string) => MaskLocatorBackend|undefined,
 * }} MaskLocatorLookup
 */

const REQUIRED_LOCATOR_METHODS = Object.freeze(['locate']);

/**
 * Validates once at registration time that a locator backend exposes its name and required methods.
 *
 * @param {MaskLocatorBackend} backend - Candidate locator backend implementation.
 * @returns {MaskLocatorBackend}
 */
function assertMaskLocatorBackend(backend) {
  if (!backend || typeof backend.name !== 'string' || !backend.name) {
    throw new TypeError('Mask locator backend missing non-empty name');
  }
  for (const methodName of REQUIRED_LOCATOR_METHODS) {
    if (typeof Reflect.get(backend, methodName) !== 'function') {
      throw new TypeError('Mask locator backend "' + backend.name + '" missing required method: ' + methodName);
    }
  }
  return backend;
}

module.exports = {
  assertMaskLocatorBackend,
};
