// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Shared `<repo>/src/` CommonJS module-cache reload and temporary stub helpers for tests that
 * evaluate startup env singletons (`cfg`, `TRACE_ENABLED`) or inject collaborator module stubs.
 */
'use strict';

const path = require('node:path');
const {REPO_ROOT} = require('./test-env');

const SRC_PREFIX = path.join(REPO_ROOT, 'src') + path.sep;
/** @type {readonly string[]} */
const EMPTY_PATHS = Object.freeze([]);

/**
 * @typedef {{
 *   srcEntries: ReadonlyArray<readonly [string, NodeJS.Module]>,
 *   extraEntries: ReadonlyArray<readonly [string, NodeJS.Module|undefined]>,
 * }} ModuleCacheSnapshot
 */

/**
 * Returns true when `value` is a Promise/Thenable whose teardown must wait for settlement.
 *
 * @param {unknown} value - Candidate callback return value.
 * @returns {value is PromiseLike<unknown>}
 */
function isPromiseLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
    ? typeof (/** @type {{ then?: unknown }} */ (value).then) === 'function'
    : false;
}

/**
 * Snapshots all currently cached `<repo>/src/` modules plus any explicit non-`src/` module paths.
 *
 * @param {readonly string[]} [extraPaths=EMPTY_PATHS] - Additional resolved paths outside `<repo>/src/`.
 * @returns {ModuleCacheSnapshot}
 */
function snapshotModuleCache(extraPaths = EMPTY_PATHS) {
  /** @type {Array<readonly [string, NodeJS.Module]>} */
  const srcEntries = [];
  for (const [key, mod] of Object.entries(require.cache)) {
    if (key.startsWith(SRC_PREFIX) && mod !== undefined) {
      srcEntries.push([key, mod]);
    }
  }
  /** @type {Map<string, NodeJS.Module|undefined>} */
  const extraByPath = new Map();
  for (const modPath of extraPaths) {
    if (!modPath.startsWith(SRC_PREFIX) && !extraByPath.has(modPath)) {
      extraByPath.set(modPath, require.cache[modPath]);
    }
  }
  return Object.freeze({
    srcEntries: Object.freeze(srcEntries),
    extraEntries: Object.freeze([...extraByPath.entries()]),
  });
}

/**
 * Deletes either all `<repo>/src/` entries (`'src'`) or an explicit list of resolved module paths
 * from `require.cache`, plus any additional non-`src/` paths.
 *
 * @param {'src'|readonly string[]} [unload='src'] - Module paths to evict before running the test body.
 * @param {readonly string[]} [extraPaths=EMPTY_PATHS] - Additional resolved paths to evict.
 */
function unloadModuleCache(unload = 'src', extraPaths = EMPTY_PATHS) {
  if (unload === 'src') {
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(SRC_PREFIX)) {
        delete require.cache[key];
      }
    }
  } else {
    for (const modPath of unload) {
      delete require.cache[modPath];
    }
  }
  for (const modPath of extraPaths) {
    delete require.cache[modPath];
  }
}

/**
 * Restores `require.cache` under `<repo>/src/` (and any snapshotted extra paths) to the exact
 * pre-call `snapshot`, deleting any newly loaded `<repo>/src/` keys.
 *
 * @param {ModuleCacheSnapshot} snapshot - Snapshot captured by `snapshotModuleCache`.
 */
function restoreModuleCache(snapshot) {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(SRC_PREFIX)) {
      delete require.cache[key];
    }
  }
  for (const [key, mod] of snapshot.srcEntries) {
    require.cache[key] = mod;
  }
  for (const [modPath, prevMod] of snapshot.extraEntries) {
    if (prevMod !== undefined) {
      require.cache[modPath] = prevMod;
    } else {
      delete require.cache[modPath];
    }
  }
}

/**
 * Applies `envOverrides` to `process.env` (`undefined` deletes the variable) and returns the
 * previous values for deterministic restoration.
 *
 * @param {Readonly<Record<string, string|undefined>>} [envOverrides={}] - Environment overrides.
 * @returns {Array<readonly [string, string|undefined]>}
 */
function applyEnvOverrides(envOverrides = {}) {
  /** @type {Array<readonly [string, string|undefined]>} */
  const previous = [];
  for (const [key, nextVal] of Object.entries(envOverrides)) {
    previous.push([key, Object.hasOwn(process.env, key) ? process.env[key] : undefined]);
    if (nextVal === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = String(nextVal);
    }
  }
  return previous;
}

/**
 * Restores `process.env` keys captured by `applyEnvOverrides`.
 *
 * @param {ReadonlyArray<readonly [string, string|undefined]>} previousEnv - Saved `[key, prevVal]` pairs.
 */
function restoreEnvOverrides(previousEnv) {
  for (const [key, prevVal] of previousEnv) {
    if (prevVal === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = prevVal;
    }
  }
}

/**
 * Runs `fn()` and invokes `cleanup()` in `finally` (synchronously when `fn` returns or throws
 * synchronously, or after settlement when `fn` returns a Promise).
 *
 * @template T
 * @param {() => T} fn - Test callback (sync or async).
 * @param {() => void} cleanup - Restoration callback.
 * @returns {T}
 */
function runWithCleanup(fn, cleanup) {
  let asyncPending = false;
  try {
    const result = fn();
    if (isPromiseLike(result)) {
      asyncPending = true;
      return /** @type {T} */ (Promise.resolve(result).finally(cleanup));
    }
    return result;
  } finally {
    if (!asyncPending) {
      cleanup();
    }
  }
}

/**
 * Snapshots and purges every `require.cache` entry under `<repo>/src/`, applies `envOverrides`,
 * runs `fn()` (sync or async), and restores both `process.env` and the exact previous `<repo>/src/`
 * module cache in `finally`.
 *
 * @template T
 * @param {Readonly<Record<string, string|undefined>>} envOverrides - Environment overrides (`undefined` deletes).
 * @param {() => T} fn - Callback executed against freshly loaded `src/` modules.
 * @param {{ extraPaths?: readonly string[] }} [options={}] - Optional non-`src/` helper paths to reload too.
 * @returns {T}
 */
function withFreshSrcModules(envOverrides, fn, options = {}) {
  const extraPaths = options.extraPaths || EMPTY_PATHS;
  const snapshot = snapshotModuleCache(extraPaths);
  /** @type {Array<readonly [string, string|undefined]>} */
  let previousEnv = [];
  return runWithCleanup(
    () => {
      unloadModuleCache('src', extraPaths);
      previousEnv = applyEnvOverrides(envOverrides);
      return fn();
    },
    () => {
      restoreEnvOverrides(previousEnv);
      restoreModuleCache(snapshot);
    }
  );
}

/**
 * Snapshots every `require.cache` entry under `<repo>/src/`, unloads either all `<repo>/src/`
 * entries (`'src'`) or an explicit `options.unload` list, installs synthetic CommonJS cache
 * entries for `stubs`, runs `fn()` (sync or async), and restores the exact previous `<repo>/src/`
 * module cache in `finally`.
 *
 * @template T
 * @param {Readonly<Record<string, unknown>>} stubs - Map of `{[resolvedPath]: fakeExports}`.
 * @param {() => T} fn - Callback executed with `stubs` installed in `require.cache`.
 * @param {{ unload?: 'src'|readonly string[] }} [options={}] - Modules to unload before installing `stubs`.
 * @returns {T}
 */
function withModuleStubs(stubs, fn, options = {}) {
  const unload = options.unload !== undefined ? options.unload : 'src';
  const stubEntries = Object.entries(stubs);
  const extraPaths = [...stubEntries.map(([id]) => id), ...(unload === 'src' ? EMPTY_PATHS : unload)];
  const snapshot = snapshotModuleCache(extraPaths);
  return runWithCleanup(
    () => {
      unloadModuleCache(unload);
      for (const [id, exports] of stubEntries) {
        require.cache[id] = /** @type {NodeJS.Module} */ (
          /** @type {unknown} */ ({
            id,
            filename: id,
            loaded: true,
            exports,
          })
        );
      }
      return fn();
    },
    () => {
      restoreModuleCache(snapshot);
    }
  );
}

/**
 * Returns true when `resolvedPath` is currently present in `require.cache`.
 *
 * @param {string} resolvedPath - Resolved CommonJS module filename.
 * @returns {boolean}
 */
function isModuleCached(resolvedPath) {
  return Object.hasOwn(require.cache, resolvedPath);
}

module.exports = {
  withFreshSrcModules,
  withModuleStubs,
  isModuleCached,
};
