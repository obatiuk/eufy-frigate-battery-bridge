// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Domain leaf for privacy-mask tracking finite-state enums, individual mask box lifecycle statuses,
 * 48x27 scene-change grid dimensions, and shared privacy-mask JSDoc contracts.
 */
'use strict';

/** @typedef {readonly [number, number, number, number]} NormalizedBox */
/** @typedef {ReadonlyArray<readonly [number, number]>} NormalizedPolygon */

/**
 * @typedef {Readonly<{
 *   id: string,
 *   instanceIndex: number,
 *   frigateKey: string,
 *   target: string,
 *   detector: string,
 *   cover: 'none'|'black'|'frost'|'pixelate',
 *   frigateMask: 'none'|'motion'|'objects'|'both',
 *   status: string,
 *   box: NormalizedBox,
 *   coverBox: NormalizedBox,
 *   frigateBox: NormalizedBox,
 *   polygon: NormalizedPolygon,
 *   coverPolygon: NormalizedPolygon,
 *   frigatePolygon: NormalizedPolygon,
 *   score: number,
 *   missCount: number,
 *   updatedAt: number,
 * }>} ActivePrivacyMask
 */

/**
 * @typedef {Readonly<{
 *   id: string,
 *   target: string,
 *   detector: string,
 *   box: NormalizedBox,
 *   polygon: NormalizedPolygon,
 *   score: number,
 *   minConfidence: number,
 * }>} CandidatePrivacyMask
 */

/**
 * @typedef {Readonly<{
 *   id: string,
 *   approxBox: NormalizedBox,
 *   polygon: NormalizedPolygon|null,
 * }>} ConfiguredMaskHint
 */

/**
 * @typedef {Readonly<{
 *   id: string,
 *   status: string,
 *   missCount: number,
 *   instanceCount: number,
 * }>} MaskStateSummary
 */

/**
 * @typedef {Readonly<{
 *   applied: boolean,
 *   boxesChanged: boolean,
 *   stale: boolean,
 *   error?: string,
 *   topScores?: Readonly<Record<string, number>>,
 * }>} MaskProbeSummary
 */

/**
 * @typedef {{
 *   hasDynamicMasks(): boolean,
 *   hasActiveCovers(): boolean,
 *   hasActiveDebugOverlay(now?: number): boolean,
 *   hasActiveOverlay(now?: number): boolean,
 *   isDebugOverlayExpired(now?: number): boolean,
 *   getState(): string,
 *   getStateChangedAt(): number,
 *   getSettlingRemainingMs(now?: number): number,
 *   getDebugColor(): 'yellow'|'magenta'|'cyan',
 *   getEffectiveDebugOverlay(now?: number): 'off'|'outline'|'grid'|'full',
 *   getDebugOverlayRemainingMs(now?: number): number,
 *   setDebugOverlayOverride(mode: 'off'|'outline'|'grid'|'full'|null, ttlMs?: number, now?: number): void,
 *   clearDebugOverlayOverride(): void,
 *   expireDebugOverlay(now?: number): boolean,
 *   getChangedTiles(): Uint8Array,
 *   getConfiguredHints(): ReadonlyArray<ConfiguredMaskHint>,
 *   getActiveMasks(): ReadonlyArray<ActivePrivacyMask>,
 *   getCandidateMasks(): ReadonlyArray<CandidatePrivacyMask>,
 *   getMaskStates(): ReadonlyArray<MaskStateSummary>,
 *   transitionTo(nextState: string, reason?: string, now?: number): boolean,
 *   evaluateFrame(
 *     yuvFrame: Uint8Array,
 *     now?: number
 *   ): { state: string, moved: boolean, shouldProbe: boolean, changedFraction: number },
 *   runProbe(yuvFrame: Uint8Array, now?: number): Promise<MaskProbeSummary>,
 *   formatStartupLogs(): Readonly<{ summary: string, details: ReadonlyArray<string> }>,
 *   loadPersistedBoxes(): Promise<boolean>,
 *   savePersistedBoxes(now?: number): Promise<void>,
 *   waitForPendingSaves(): Promise<void>,
 * }} PrivacyMaskTrackerPort
 */

/**
 * Enumerates the finite states of the privacy-mask scene-tracking state machine.
 *
 * @readonly
 * @enum {string}
 */
const MASK_TRACKER_STATES = Object.freeze({
  STABLE: 'stable',
  MOVING: 'moving',
  SETTLING: 'settling',
  PROBING: 'probing',
});

/**
 * Lifecycle status of an individual configured privacy mask entry.
 *
 * @readonly
 * @enum {string}
 */
const MASK_BOX_STATUSES = Object.freeze({
  UNINITIALIZED: 'uninitialized',
  PROVISIONAL: 'provisional',
  LOCKED: 'locked',
  GRACE: 'grace',
  CLEARED: 'cleared',
});

const SCENE_GRID_W = 48;
const SCENE_GRID_H = 27;
const SCENE_GRID_CELLS = SCENE_GRID_W * SCENE_GRID_H;

module.exports = {
  MASK_TRACKER_STATES,
  MASK_BOX_STATUSES,
  SCENE_GRID_W,
  SCENE_GRID_H,
  SCENE_GRID_CELLS,
};
