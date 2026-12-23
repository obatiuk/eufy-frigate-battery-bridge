// @ts-check
/**
 * Zero-dependency module DAG, allowlist layer matrix, slice-order, camera-internal, purity, code-line, and
 * hook/global/singleton ratchet checker run by `make check`.
 * Parses CommonJS `require(...)` literals and JSDoc `import(...)` type references across `src/` and fails on circular
 * runtime dependencies, unresolved relative `require(...)` or JSDoc `import(...)` specifiers, unclassified layers,
 * disallowed cross-layer or adapter-containment (`eufy-ws`, `eufy-sdk`, `frigate -> notifier/go2rtc`) edges (with `0`
 * allowlist exemptions on JSDoc `import(...)`), intra-layer slice-order or `Camera` sub-model runtime boundary
 * violations, impure Node I/O imports in `domain/` or `overlay/`, files exceeding `MAX_CODE_LINES` (non-comment,
 * non-blank), or new `configure*Hooks`, module-level `let`, or stateful singleton declarations outside `src/app/`.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SRC_ROOT = path.join(ROOT, 'src');
const JS_EXT = '.js';
const INDEX_FILE = 'index.js';
const MAX_CODE_LINES = 750;
const REQUIRE_LITERAL_REGEX = /(?<![A-Za-z0-9_.$])require\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/g;
const JSDOC_IMPORT_REGEX = /\bimport\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/g;
const CONFIGURE_HOOKS_REGEX = /\b(?:function|const)\s+configure[A-Za-z0-9_]*Hooks\b/;
const MODULE_LET_REGEX = /^let\s+[A-Za-z_$]/;
const STATEFUL_SINGLETON_REGEX = new RegExp(
  '^const\\s+[A-Za-z_$][A-Za-z0-9_$]*\\s*=\\s*new\\s+' +
    '(?:(?:Map|Set)\\s*\\(\\s*\\)|' +
    '(?:ManagedTimer|UpstreamHealthTracker|EpisodeLogGate|' +
    '[A-Z][A-Za-z0-9_$]*Context|[A-Z][A-Za-z0-9_$]*Session)\\s*\\()'
);

const CAMERA_ROOT_MODULE = 'domain/camera.js';
const CAMERA_INTERNAL_PREFIX = 'domain/camera/';
const PUBLIC_CAMERA_INTERNALS = Object.freeze(new Set(['domain/camera/states.js', 'domain/camera/frame-pipeline.js']));

const PURE_LAYERS = Object.freeze(new Set(['domain', 'overlay']));
const IMPURE_NODE_MODULES = Object.freeze(
  new Set([
    'node:fs',
    'node:fs/promises',
    'node:child_process',
    'node:net',
    'node:http',
    'node:https',
    'node:dgram',
    'node:worker_threads',
  ])
);

/**
 * Acyclic cross-layer runtime `require(...)` allowlist (same-layer imports are allowed subject to `SLICE_ORDER`).
 *
 * @type {Readonly<Record<string, ReadonlySet<string>>>}
 */
const ALLOWED_LAYER_DEPS = Object.freeze({
  root: Object.freeze(new Set(['session', 'api', 'detection', 'media', 'overlay', 'adapters', 'domain', 'infra'])),
  session: Object.freeze(new Set(['domain', 'infra'])),
  api: Object.freeze(new Set(['domain', 'infra'])),
  detection: Object.freeze(new Set(['overlay', 'domain', 'infra'])),
  media: Object.freeze(new Set(['overlay', 'domain', 'infra'])),
  overlay: Object.freeze(new Set(['domain', 'infra'])),
  adapters: Object.freeze(new Set(['domain', 'infra'])),
  domain: Object.freeze(new Set(['infra'])),
  infra: Object.freeze(new Set()),
});

/**
 * Intra-layer slice tiers from lowest foundation tier to highest facade tier.
 * Lower tiers may not import higher tiers, and sibling slices in the same tier may not import each other.
 *
 * @type {Readonly<Record<string, readonly (readonly string[])[]>>}
 */
const SLICE_ORDER = Object.freeze({
  infra: Object.freeze([
    Object.freeze(['logger', 'timers', 'upstream-health']),
    Object.freeze(['config']),
    Object.freeze(['ffmpeg-args', 'service-versions', 'trace']),
    Object.freeze(['snapshot-cache']),
  ]),
  domain: Object.freeze([
    Object.freeze([
      'backfill-job',
      'frigate-states',
      'link-outage',
      'mask-states',
      'ptz',
      'station',
      'status-card',
      'telemetry-visuals',
    ]),
    Object.freeze(['telemetry']),
    Object.freeze(['camera']),
  ]),
  overlay: Object.freeze([
    Object.freeze(['yuv-canvas', 'privacy-geometry']),
    Object.freeze(['ui-glyphs', 'privacy-frost', 'privacy-debug']),
    Object.freeze(['card-glyphs', 'privacy-painter']),
    Object.freeze(['themes']),
    Object.freeze(['card-renderer']),
  ]),
  adapters: Object.freeze([Object.freeze(['eufy', 'frigate', 'go2rtc', 'notifier'])]),
  media: Object.freeze([Object.freeze(['encoder']), Object.freeze(['decoder'])]),
  detection: Object.freeze([
    Object.freeze(['geometry', 'guards']),
    Object.freeze(['scene-change-gate']),
    Object.freeze(['mask-matching', 'box-store']),
    Object.freeze(['tracker']),
    Object.freeze(['locators', 'probe-runner']),
    Object.freeze(['ui']),
    Object.freeze(['index']),
  ]),
  session: Object.freeze([
    Object.freeze(['context']),
    Object.freeze(['wake']),
    Object.freeze(['arbitrator']),
    Object.freeze(['backfill']),
    Object.freeze(['livestream-events', 'download-events']),
    Object.freeze(['event-router']),
    Object.freeze(['housekeeping']),
    Object.freeze(['ptz']),
    Object.freeze(['manager']),
    Object.freeze(['index']),
  ]),
  api: Object.freeze([
    Object.freeze(['responses']),
    Object.freeze(['payloads']),
    Object.freeze(['routes']),
    Object.freeze(['http-server']),
  ]),
  root: Object.freeze([
    Object.freeze(['shutdown']),
    Object.freeze(['wiring']),
    Object.freeze(['bootstrap']),
    Object.freeze(['app']),
  ]),
});

/**
 * Explicit cross-layer / adapter containment allowlist (strictly shrinking; fails on stale entries).
 * Cycles, slice orders, camera internals, and purity rules are never allowlisted.
 *
 * @type {Readonly<Record<string, readonly string[]>>}
 */
const TRANSITION_ALLOWLIST = Object.freeze({});

/**
 * Frozen shrinking ceiling of non-comment, non-blank lines for legacy files above `MAX_CODE_LINES`.
 * Any file not listed fails above `MAX_CODE_LINES`; listed files fail if they grow or drop to `<= MAX_CODE_LINES`.
 *
 * @type {Readonly<Record<string, number>>}
 */
const CODE_LINE_ALLOWLIST = Object.freeze({
  'adapters/eufy/eufy-ws/telemetry-sync.js': 771,
  'adapters/eufy/eufy-ws/ws-transport.js': 1000,
  'detection/ui/app.js': 1493,
  'domain/camera.js': 2025,
  'domain/camera/backfill-state.js': 796,
  'domain/camera/frame-pipeline.js': 793,
  'domain/camera/stream-session.js': 906,
  'domain/telemetry.js': 1498,
  'infra/config/constants.js': 761,
  'infra/config/resolvers.js': 1500,
  'infra/trace/codecs.js': 1218,
  'infra/trace/index.js': 1497,
  'media/decoder/p2p-decoder.js': 845,
  'overlay/yuv-canvas.js': 906,
});

/**
 * Frozen shrinking ceiling of `configure*Hooks` declarations outside `src/app/`.
 *
 * @type {Readonly<Record<string, number>>}
 */
const HOOK_ALLOWLIST = Object.freeze({
  'adapters/eufy/eufy-ws/ws-transport.js': 1,
  'adapters/frigate/client.js': 1,
  'adapters/frigate/masks.js': 1,
  'adapters/go2rtc/viewers.js': 1,
  'infra/upstream-health.js': 1,
  'media/decoder/p2p-decoder.js': 1,
  'media/encoder/supervisor.js': 1,
});

/**
 * Frozen shrinking ceiling of top-level mutable `let` declarations outside `src/app/`.
 *
 * @type {Readonly<Record<string, number>>}
 */
const MODULE_LET_ALLOWLIST = Object.freeze({
  'adapters/frigate/client.js': 3,
  'adapters/frigate/masks.js': 3,
  'adapters/go2rtc/viewers.js': 5,
  'api/http-server.js': 1,
  'infra/config/resolvers.js': 3,
  'infra/logger.js': 1,
  'infra/service-versions.js': 1,
  'infra/trace/index.js': 2,
  'infra/trace/storage.js': 1,
  'media/decoder/p2p-decoder.js': 4,
  'media/decoder/rtsp-decoder.js': 2,
  'media/encoder/supervisor.js': 5,
  'media/encoder/tickers.js': 1,
  'overlay/yuv-canvas.js': 2,
});

/**
 * Frozen shrinking ceiling of top-level stateful singleton instances outside `src/app/`.
 *
 * @type {Readonly<Record<string, number>>}
 */
const STATEFUL_SINGLETON_ALLOWLIST = Object.freeze({
  'adapters/eufy/eufy-ws/ws-transport.js': 1,
  'adapters/frigate/masks.js': 4,
  'adapters/go2rtc/viewers.js': 4,
  'infra/service-versions.js': 2,
  'infra/snapshot-cache.js': 1,
  'media/encoder/supervisor.js': 1,
  'media/encoder/tickers.js': 2,
  'overlay/themes/minimal.js': 1,
  'overlay/themes/pebbles.js': 2,
  'overlay/ui-glyphs.js': 1,
  'session/context.js': 1,
});

/**
 * Normalizes a filesystem path to a POSIX-style path relative to `SRC_ROOT`.
 *
 * @param {string} absPath - Absolute path under `SRC_ROOT`.
 * @returns {string}
 */
function toSrcRel(absPath) {
  return path.relative(SRC_ROOT, absPath).split(path.sep).join('/');
}

/**
 * Returns true when `filePath` exists and is a regular file.
 *
 * @param {string} filePath - Candidate filesystem path.
 * @returns {boolean}
 */
function isRegularFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    // Missing path or unreadable entry simply means the candidate module does not exist.
    return false;
  }
}

/**
 * Lists all `.js` files below `dir` in sorted POSIX order.
 *
 * @param {string} dir - Absolute directory path.
 * @returns {string[]}
 */
function listJsFiles(dir) {
  const entries = fs.readdirSync(dir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name));
  return entries.flatMap((entry) => {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return listJsFiles(abs);
    }
    return entry.name.endsWith(JS_EXT) ? [abs] : [];
  });
}

/**
 * Strips full-line and block comment lines so commented-out examples cannot add phantom edges.
 *
 * @param {string} source - Raw JavaScript source text.
 * @returns {string}
 */
function stripCommentLines(source) {
  const lines = source.split(/\r?\n/);
  let inBlockComment = false;
  return lines
    .map((line) => {
      const trimmed = line.trimStart();
      if (inBlockComment) {
        const closeIdx = trimmed.indexOf('*/');
        if (closeIdx === -1) {
          return '';
        }
        inBlockComment = false;
        return trimmed.slice(closeIdx + 2);
      }
      if (trimmed.startsWith('//')) {
        return '';
      }
      if (trimmed.startsWith('/*')) {
        const closeIdx = trimmed.indexOf('*/', 2);
        if (closeIdx === -1) {
          inBlockComment = true;
          return '';
        }
        return trimmed.slice(closeIdx + 2);
      }
      return line;
    })
    .join('\n');
}

/**
 * Extracts unique CommonJS `require(...)` specifiers from comment-stripped source text.
 *
 * @param {string} strippedSource - Source text with comment lines removed.
 * @returns {string[]}
 */
function extractRequires(strippedSource) {
  /** @type {Set<string>} */
  const specifiers = new Set();
  for (const match of strippedSource.matchAll(REQUIRE_LITERAL_REGEX)) {
    specifiers.add(match[2]);
  }
  return [...specifiers];
}

/**
 * Extracts unique JSDoc `import(...)` specifiers from raw source text.
 *
 * @param {string} rawSource - Raw JavaScript source text.
 * @returns {string[]}
 */
function extractJsdocImports(rawSource) {
  /** @type {Set<string>} */
  const specifiers = new Set();
  for (const match of rawSource.matchAll(JSDOC_IMPORT_REGEX)) {
    specifiers.add(match[2]);
  }
  return [...specifiers];
}

/**
 * Resolves a relative CommonJS specifier from `fromAbs` to a `.js` file path using Node's
 * file, `.js`, and `/index.js` lookup order.
 *
 * @param {string} fromAbs - Absolute path of the importing file.
 * @param {string} spec - Relative module specifier.
 * @returns {string|null}
 */
function resolveRelativeModule(fromAbs, spec) {
  const base = path.resolve(path.dirname(fromAbs), spec);
  const candidates = [base, base + JS_EXT, path.join(base, INDEX_FILE)];
  for (const cand of candidates) {
    if (isRegularFile(cand)) {
      return cand;
    }
  }
  return null;
}

/**
 * Builds a `src/`-relative dependency graph from module specifiers and records unresolved relative imports.
 *
 * @param {string[]} absFiles - Sorted absolute `.js` file paths under `SRC_ROOT`.
 * @param {{ specsByFile: Map<string, string[]>, specifierLabel: string }} source - Specifier map and error label.
 * @param {string[]} errors - Error accumulator.
 * @returns {Map<string, string[]>}
 */
function buildRelativeGraph(absFiles, {specsByFile, specifierLabel}, errors) {
  /** @type {Map<string, string[]>} */
  const graph = new Map();
  for (const absFile of absFiles) {
    const fromRel = toSrcRel(absFile);
    const specs = specsByFile.get(fromRel) || [];
    /** @type {Set<string>} */
    const deps = new Set();
    for (const spec of specs) {
      if (!spec.startsWith('.')) {
        continue;
      }
      const resolved = resolveRelativeModule(absFile, spec);
      if (!resolved) {
        errors.push(fromRel + ': unresolved relative ' + specifierLabel + '("' + spec + '")');
        continue;
      }
      if (!resolved.endsWith(JS_EXT)) {
        continue;
      }
      const toRel = toSrcRel(resolved);
      if (toRel.startsWith('..')) {
        continue;
      }
      deps.add(toRel);
    }
    graph.set(fromRel, [...deps].sort());
  }
  return graph;
}

/**
 * Builds the runtime `require(...)` `src/`-relative dependency graph and records unresolved relative imports.
 *
 * @param {string[]} absFiles - Sorted absolute `.js` file paths under `SRC_ROOT`.
 * @param {Map<string, string[]>} requiresByFile - Unique `require(...)` specifiers keyed by `src/`-relative path.
 * @param {string[]} errors - Error accumulator.
 * @returns {Map<string, string[]>}
 */
function buildDependencyGraph(absFiles, requiresByFile, errors) {
  return buildRelativeGraph(absFiles, {specsByFile: requiresByFile, specifierLabel: 'require'}, errors);
}

/**
 * Builds the JSDoc `import(...)` `src/`-relative dependency graph and records unresolved relative imports.
 *
 * @param {string[]} absFiles - Sorted absolute `.js` file paths under `SRC_ROOT`.
 * @param {Map<string, string[]>} jsdocImportsByFile - Unique JSDoc `import(...)` specifiers keyed by `src/` path.
 * @param {string[]} errors - Error accumulator.
 * @returns {Map<string, string[]>}
 */
function buildJsdocDependencyGraph(absFiles, jsdocImportsByFile, errors) {
  return buildRelativeGraph(absFiles, {specsByFile: jsdocImportsByFile, specifierLabel: 'JSDoc import'}, errors);
}

/**
 * Classifies a `src/`-relative file into its architectural layer.
 *
 * @param {string} rel - POSIX path relative to `SRC_ROOT`.
 * @returns {string}
 */
function classifyLayer(rel) {
  if (rel === 'app.js' || rel.startsWith('app/')) {
    return 'root';
  }
  if (rel.startsWith('infra/')) {
    return 'infra';
  }
  if (rel.startsWith('domain/')) {
    return 'domain';
  }
  if (rel.startsWith('media/')) {
    return 'media';
  }
  if (rel.startsWith('overlay/')) {
    return 'overlay';
  }
  if (rel.startsWith('adapters/')) {
    return 'adapters';
  }
  if (rel.startsWith('detection/')) {
    return 'detection';
  }
  if (rel.startsWith('api/')) {
    return 'api';
  }
  if (rel.startsWith('session/')) {
    return 'session';
  }
  return 'other';
}

/**
 * Returns the first path segment below `layer/` with `.js` stripped (mapping `root` `app.js` to `app` and stripping
 * `app/` for `app/*`).
 *
 * @param {string} layer - Owning layer name.
 * @param {string} rel - POSIX path relative to `SRC_ROOT`.
 * @returns {string}
 */
function getLayerSlice(layer, rel) {
  if (layer === 'root') {
    if (rel === 'app.js') {
      return 'app';
    }
    const rootSegment = rel.slice('app/'.length).split('/')[0];
    return rootSegment.endsWith(JS_EXT) ? rootSegment.slice(0, -JS_EXT.length) : rootSegment;
  }
  const subPath = rel.slice(layer.length + 1);
  const firstSegment = subPath.split('/')[0];
  return firstSegment.endsWith(JS_EXT) ? firstSegment.slice(0, -JS_EXT.length) : firstSegment;
}

/**
 * Returns true when `rel` belongs to the Frigate adapter slice.
 *
 * @param {string} rel - POSIX path relative to `SRC_ROOT`.
 * @returns {boolean}
 */
function isFrigateModule(rel) {
  return rel.startsWith('adapters/frigate/');
}

/**
 * Returns true when `rel` belongs to the go2rtc adapter slice.
 *
 * @param {string} rel - POSIX path relative to `SRC_ROOT`.
 * @returns {boolean}
 */
function isGo2rtcModule(rel) {
  return rel.startsWith('adapters/go2rtc/');
}

/**
 * Returns true when `rel` belongs to the Home Assistant notifier adapter slice.
 *
 * @param {string} rel - POSIX path relative to `SRC_ROOT`.
 * @returns {boolean}
 */
function isNotifierModule(rel) {
  return rel.startsWith('adapters/notifier/');
}

/**
 * Returns true when `rel` belongs to the Eufy adapter slice (`adapters/eufy/**`).
 *
 * @param {string} rel - POSIX path relative to `SRC_ROOT`.
 * @returns {boolean}
 */
function isEufyAdapterModule(rel) {
  return rel.startsWith('adapters/eufy/');
}

/**
 * Returns true when `rel` belongs to the concrete `eufy-security-ws` adapter slice.
 *
 * @param {string} rel - POSIX path relative to `SRC_ROOT`.
 * @returns {boolean}
 */
function isEufyWsModule(rel) {
  return rel.startsWith('adapters/eufy/eufy-ws/');
}

/**
 * Returns true when `rel` belongs to the concrete `eufy-sdk` adapter slice.
 *
 * @param {string} rel - POSIX path relative to `SRC_ROOT`.
 * @returns {boolean}
 */
function isEufySdkModule(rel) {
  return rel.startsWith('adapters/eufy/eufy-sdk/');
}

/**
 * Returns true when `rel` is `domain/camera.js` or a `domain/camera/*` sub-model.
 *
 * @param {string} rel - POSIX path relative to `SRC_ROOT`.
 * @returns {boolean}
 */
function isCameraAggregateModule(rel) {
  return rel === CAMERA_ROOT_MODULE || rel.startsWith(CAMERA_INTERNAL_PREFIX);
}

/**
 * Returns true when `from` is allowed to import a `domain/camera/*` sub-model `to`.
 *
 * @param {string} from - Importing `src/`-relative path.
 * @param {string} to - Target `domain/camera/*` path.
 * @returns {boolean}
 */
function isAllowedCameraInternalImport(from, to) {
  return isCameraAggregateModule(from) || PUBLIC_CAMERA_INTERNALS.has(to);
}

/**
 * Returns a canonical rotated cycle string so identical cycles found from different entry nodes deduplicate cleanly.
 *
 * @param {string[]} cycleNodes - Cycle nodes without the closing repeat node.
 * @returns {string}
 */
function formatCanonicalCycle(cycleNodes) {
  let minIdx = 0;
  for (let i = 1; i < cycleNodes.length; i++) {
    if (cycleNodes[i] < cycleNodes[minIdx]) {
      minIdx = i;
    }
  }
  const rotated = [...cycleNodes.slice(minIdx), ...cycleNodes.slice(0, minIdx), cycleNodes[minIdx]];
  return rotated.join(' -> ');
}

/**
 * Finds circular dependency chains via 3-color DFS and returns formatted canonical chains.
 *
 * @param {Map<string, string[]>} graph - Dependency adjacency map.
 * @returns {string[]}
 */
function findCycles(graph) {
  /** @type {Map<string, number>} */
  const activeIndex = new Map();
  /** @type {Set<string>} */
  const finished = new Set();
  /** @type {Set<string>} */
  const seenCycles = new Set();
  /** @type {string[]} */
  const stack = [];
  /** @type {string[]} */
  const cycles = [];

  /** @param {string} node */
  const visit = (node) => {
    activeIndex.set(node, stack.length);
    stack.push(node);
    const deps = graph.get(node) || [];
    for (const dep of deps) {
      const cycleStart = activeIndex.get(dep);
      if (cycleStart !== undefined) {
        const formatted = formatCanonicalCycle(stack.slice(cycleStart));
        if (!seenCycles.has(formatted)) {
          seenCycles.add(formatted);
          cycles.push(formatted);
        }
        continue;
      }
      if (!finished.has(dep) && graph.has(dep)) {
        visit(dep);
      }
    }
    stack.pop();
    activeIndex.delete(node);
    finished.add(node);
  };

  for (const node of graph.keys()) {
    if (!finished.has(node)) {
      visit(node);
    }
  }
  return cycles;
}

/**
 * Validates that `ALLOWED_LAYER_DEPS` is itself a closed DAG and builds per-layer slice tier maps from `SLICE_ORDER`.
 *
 * @param {string[]} errors - Error accumulator.
 * @returns {Map<string, Map<string, number>>}
 */
function validateRulesAndBuildSliceTiers(errors) {
  /** @type {Map<string, string[]>} */
  const matrixGraph = new Map();
  for (const [layer, targets] of Object.entries(ALLOWED_LAYER_DEPS)) {
    for (const target of targets) {
      if (!Object.hasOwn(ALLOWED_LAYER_DEPS, target)) {
        errors.push('ALLOWED_LAYER_DEPS references unknown layer "' + target + '" from "' + layer + '"');
      } else if (target === layer) {
        errors.push('ALLOWED_LAYER_DEPS contains self-edge: ' + layer + ' -> ' + target);
      }
    }
    matrixGraph.set(layer, [...targets].sort());
  }
  for (const cycle of findCycles(matrixGraph)) {
    errors.push('ALLOWED_LAYER_DEPS circular dependency: ' + cycle);
  }

  /** @type {Map<string, Map<string, number>>} */
  const sliceTierMaps = new Map();
  for (const [layer, tiers] of Object.entries(SLICE_ORDER)) {
    if (!Object.hasOwn(ALLOWED_LAYER_DEPS, layer)) {
      errors.push('SLICE_ORDER references unknown layer: ' + layer);
      continue;
    }
    /** @type {Map<string, number>} */
    const tierBySlice = new Map();
    tiers.forEach((slices, tierIndex) => {
      for (const slice of slices) {
        if (tierBySlice.has(slice)) {
          errors.push('SLICE_ORDER duplicate slice "' + slice + '" in layer "' + layer + '"');
          continue;
        }
        tierBySlice.set(slice, tierIndex);
      }
    });
    sliceTierMaps.set(layer, tierBySlice);
  }
  return sliceTierMaps;
}

/**
 * Checks module dependency cycles and records any formatted chains.
 *
 * @param {Map<string, string[]>} graph - Dependency adjacency map.
 * @param {string[]} errors - Error accumulator.
 */
function checkCycles(graph, errors) {
  for (const cycle of findCycles(graph)) {
    errors.push('circular dependency: ' + cycle);
  }
}

/**
 * Fails when any file under `src/` falls outside the known architectural layers (`other`).
 *
 * @param {Map<string, string[]>} graph - Dependency adjacency map.
 * @param {string[]} errors - Error accumulator.
 */
function checkClassifiedLayers(graph, errors) {
  for (const rel of graph.keys()) {
    const layer = classifyLayer(rel);
    if (!Object.hasOwn(ALLOWED_LAYER_DEPS, layer)) {
      errors.push('unclassified module layer (' + layer + '): ' + rel);
    }
  }
}

/**
 * Returns a human-readable rule label when edge `from -> to` violates the allowlist layer matrix or adapter
 * containment rules, or `''` when allowed.
 *
 * @param {string} from - Importing `src/`-relative path.
 * @param {string} to - Target `src/`-relative path.
 * @returns {string}
 */
function getForbiddenEdgeReason(from, to) {
  const fromLayer = classifyLayer(from);
  const toLayer = classifyLayer(to);
  if (!Object.hasOwn(ALLOWED_LAYER_DEPS, fromLayer) || !Object.hasOwn(ALLOWED_LAYER_DEPS, toLayer)) {
    return fromLayer + ' -> ' + toLayer;
  }
  if (fromLayer !== toLayer && !ALLOWED_LAYER_DEPS[fromLayer].has(toLayer)) {
    return fromLayer + ' -> ' + toLayer;
  }
  if (isEufyWsModule(to) && fromLayer !== 'root' && !isEufyAdapterModule(from)) {
    return fromLayer + ' -> eufy-ws';
  }
  if (isEufySdkModule(to) && fromLayer !== 'root' && !isEufyAdapterModule(from)) {
    return fromLayer + ' -> eufy-sdk';
  }
  if (isFrigateModule(from) && isNotifierModule(to)) {
    return 'frigate -> notifier';
  }
  if (isFrigateModule(from) && isGo2rtcModule(to)) {
    return 'frigate -> go2rtc';
  }
  return '';
}

/**
 * Builds a lookup set of `from->to` keys from `TRANSITION_ALLOWLIST`.
 *
 * @returns {Set<string>}
 */
function buildAllowlistKeySet() {
  /** @type {Set<string>} */
  const keys = new Set();
  for (const [from, targets] of Object.entries(TRANSITION_ALLOWLIST)) {
    for (const to of targets) {
      keys.add(from + '->' + to);
    }
  }
  return keys;
}

/**
 * Validates every edge in `graph` against layer boundary rules, skipping only explicit `TRANSITION_ALLOWLIST` edges.
 *
 * @param {Map<string, string[]>} graph - Dependency adjacency map.
 * @param {ReadonlySet<string>} allowlistedKeys - Temporarily permitted `from->to` edges.
 * @param {string[]} errors - Error accumulator.
 * @returns {Set<string>} Allowlist keys matched during the scan.
 */
function checkLayerBoundaries(graph, allowlistedKeys, errors) {
  /** @type {Set<string>} */
  const usedAllowlist = new Set();
  for (const [from, deps] of graph.entries()) {
    for (const to of deps) {
      const reason = getForbiddenEdgeReason(from, to);
      if (!reason) {
        continue;
      }
      const edgeKey = from + '->' + to;
      if (allowlistedKeys.has(edgeKey)) {
        usedAllowlist.add(edgeKey);
        continue;
      }
      errors.push('forbidden layer edge (' + reason + '): ' + from + ' -> ' + to);
    }
  }
  return usedAllowlist;
}

/**
 * Validates every JSDoc `import(...)` edge against cross-layer and adapter-containment rules with zero allowlist
 * exemptions.
 *
 * @param {Map<string, string[]>} jsdocGraph - JSDoc `import(...)` adjacency map.
 * @param {string[]} errors - Error accumulator.
 */
function checkJsdocLayerBoundaries(jsdocGraph, errors) {
  for (const [from, deps] of jsdocGraph.entries()) {
    for (const to of deps) {
      const reason = getForbiddenEdgeReason(from, to);
      if (reason) {
        errors.push('forbidden JSDoc layer edge (' + reason + '): ' + from + ' -> ' + to);
      }
    }
  }
}

/**
 * Enforces intra-layer `SLICE_ORDER` tiers and rejects unknown slices in ordered layers.
 *
 * @param {Map<string, string[]>} graph - Dependency adjacency map.
 * @param {Map<string, Map<string, number>>} sliceTierMaps - Per-layer slice-to-tier index maps.
 * @param {string[]} errors - Error accumulator.
 */
function checkSliceOrders(graph, sliceTierMaps, errors) {
  for (const [from, deps] of graph.entries()) {
    const fromLayer = classifyLayer(from);
    const tierBySlice = sliceTierMaps.get(fromLayer);
    if (!tierBySlice) {
      continue;
    }
    const fromSlice = getLayerSlice(fromLayer, from);
    const fromTier = tierBySlice.get(fromSlice);
    if (fromTier === undefined) {
      errors.push('unknown slice "' + fromSlice + '" in ordered layer "' + fromLayer + '": ' + from);
      continue;
    }
    for (const to of deps) {
      if (classifyLayer(to) !== fromLayer) {
        continue;
      }
      const toSlice = getLayerSlice(fromLayer, to);
      const toTier = tierBySlice.get(toSlice);
      if (toTier === undefined || fromSlice === toSlice || fromTier > toTier) {
        continue;
      }
      const relation = fromTier < toTier ? fromSlice + ' < ' + toSlice : fromSlice + ' <-> ' + toSlice;
      errors.push('forbidden slice edge in ' + fromLayer + ' (' + relation + '): ' + from + ' -> ' + to);
    }
  }
}

/**
 * Enforces `domain/camera/*` sub-model encapsulation outside `domain/camera.js` and `domain/camera/*`.
 *
 * @param {Map<string, string[]>} graph - Dependency adjacency map.
 * @param {string[]} errors - Error accumulator.
 */
function checkCameraInternals(graph, errors) {
  for (const [from, deps] of graph.entries()) {
    for (const to of deps) {
      if (to.startsWith(CAMERA_INTERNAL_PREFIX) && !isAllowedCameraInternalImport(from, to)) {
        errors.push('forbidden camera internal import: ' + from + ' -> ' + to);
      }
    }
  }
}

/**
 * Enforces Node I/O purity across `domain/` and `overlay/` modules.
 *
 * @param {Map<string, string[]>} requiresByFile - Unique `require(...)` specifiers keyed by `src/`-relative path.
 * @param {string[]} errors - Error accumulator.
 */
function checkPurity(requiresByFile, errors) {
  for (const [rel, specs] of requiresByFile.entries()) {
    const layer = classifyLayer(rel);
    if (!PURE_LAYERS.has(layer)) {
      continue;
    }
    for (const spec of specs) {
      if (spec.startsWith('.')) {
        continue;
      }
      const normalized = spec.startsWith('node:') ? spec : 'node:' + spec;
      if (IMPURE_NODE_MODULES.has(normalized)) {
        errors.push('forbidden impure require in ' + layer + ': ' + rel + ' -> ' + spec);
      }
    }
  }
}

/**
 * Counts non-comment, non-blank code lines in a stripped JavaScript source string.
 *
 * @param {string} strippedSource - Source text with comment lines removed.
 * @returns {string[]}
 */
function getCodeLines(strippedSource) {
  return strippedSource.split('\n').filter((line) => line.trim().length > 0);
}

/**
 * Enforces the shrinking `MAX_CODE_LINES` ratchet across all `src/` JavaScript files.
 *
 * @param {Map<string, string[]>} codeLinesByFile - Non-comment, non-blank lines keyed by `src/`-relative path.
 * @param {string[]} errors - Error accumulator.
 */
function checkCodeLineRatchet(codeLinesByFile, errors) {
  for (const [rel, lines] of codeLinesByFile.entries()) {
    const count = lines.length;
    if (Object.hasOwn(CODE_LINE_ALLOWLIST, rel)) {
      const ceiling = CODE_LINE_ALLOWLIST[rel];
      if (count > ceiling) {
        errors.push('code-line ratchet exceeded: ' + rel + ' has ' + count + ' code lines (max ' + ceiling + ')');
      } else if (count <= MAX_CODE_LINES) {
        errors.push(
          'stale CODE_LINE_ALLOWLIST entry: ' + rel + ' is down to ' + count + ' code lines (<= ' + MAX_CODE_LINES + ')'
        );
      }
      continue;
    }
    if (count > MAX_CODE_LINES) {
      errors.push('code-line limit exceeded: ' + rel + ' has ' + count + ' code lines (max ' + MAX_CODE_LINES + ')');
    }
  }
  for (const rel of Object.keys(CODE_LINE_ALLOWLIST)) {
    if (!codeLinesByFile.has(rel)) {
      errors.push('stale CODE_LINE_ALLOWLIST entry (file missing): ' + rel);
    }
  }
}

/**
 * Enforces one exact shrinking per-file count ratchet outside `src/app/`.
 *
 * @param {Map<string, string[]>} codeLinesByFile - Non-comment, non-blank lines keyed by `src/`-relative path.
 * @param {Readonly<Record<string, number>>} allowlist - Frozen per-file maximum counts.
 * @param {RegExp} pattern - Line matcher for the restricted construct.
 * @param {string} label - Diagnostic label for error messages.
 * @param {string} allowlistName - Allowlist identifier for stale-entry diagnostics.
 * @param {string[]} errors - Error accumulator.
 */
function checkCountRatchet(codeLinesByFile, allowlist, pattern, label, allowlistName, errors) {
  /** @type {Set<string>} */
  const seen = new Set();
  const globalMultilinePattern = new RegExp(pattern.source, 'gm');
  for (const [rel, lines] of codeLinesByFile.entries()) {
    if (rel === 'app.js' || rel.startsWith('app/')) {
      continue;
    }
    const count = [...lines.join('\n').matchAll(globalMultilinePattern)].length;
    if (Object.hasOwn(allowlist, rel)) {
      seen.add(rel);
      const ceiling = allowlist[rel];
      if (count > ceiling) {
        errors.push(label + ' ratchet exceeded: ' + rel + ' has ' + count + ' (max ' + ceiling + ')');
      } else if (count < ceiling) {
        errors.push(
          'stale ' + allowlistName + ' entry: ' + rel + ' dropped from ' + ceiling + ' to ' + count + ' (lower it)'
        );
      }
      continue;
    }
    if (count > 0) {
      errors.push('forbidden ' + label + ' outside src/app/: ' + rel + ' has ' + count);
    }
  }
  for (const rel of Object.keys(allowlist)) {
    if (!seen.has(rel)) {
      errors.push('stale ' + allowlistName + ' entry (file missing): ' + rel);
    }
  }
}

/**
 * Runs the `src/` DAG cycle, layer matrix, slice-order, camera-internal, purity, code-line, and
 * hook/global/singleton ratchet verification.
 */
function runLayersCheck() {
  /** @type {string[]} */
  const errors = [];
  const sliceTierMaps = validateRulesAndBuildSliceTiers(errors);
  const absFiles = listJsFiles(SRC_ROOT);
  /** @type {Map<string, string[]>} */
  const requiresByFile = new Map();
  /** @type {Map<string, string[]>} */
  const jsdocImportsByFile = new Map();
  /** @type {Map<string, string[]>} */
  const codeLinesByFile = new Map();
  for (const absFile of absFiles) {
    const rel = toSrcRel(absFile);
    const rawSource = fs.readFileSync(absFile, 'utf8');
    const stripped = stripCommentLines(rawSource);
    requiresByFile.set(rel, extractRequires(stripped));
    jsdocImportsByFile.set(rel, extractJsdocImports(rawSource));
    codeLinesByFile.set(rel, getCodeLines(stripped));
  }
  const graph = buildDependencyGraph(absFiles, requiresByFile, errors);
  const jsdocGraph = buildJsdocDependencyGraph(absFiles, jsdocImportsByFile, errors);
  const allowlistedKeys = buildAllowlistKeySet();

  checkCycles(graph, errors);
  checkClassifiedLayers(graph, errors);
  const usedAllowlist = checkLayerBoundaries(graph, allowlistedKeys, errors);
  checkJsdocLayerBoundaries(jsdocGraph, errors);
  const staleAllowlist = [...allowlistedKeys].filter((key) => !usedAllowlist.has(key)).sort();
  for (const staleKey of staleAllowlist) {
    errors.push('stale TRANSITION_ALLOWLIST entry: ' + staleKey);
  }
  checkSliceOrders(graph, sliceTierMaps, errors);
  checkCameraInternals(graph, errors);
  checkPurity(requiresByFile, errors);
  checkCodeLineRatchet(codeLinesByFile, errors);
  checkCountRatchet(
    codeLinesByFile,
    HOOK_ALLOWLIST,
    CONFIGURE_HOOKS_REGEX,
    'configure*Hooks',
    'HOOK_ALLOWLIST',
    errors
  );
  checkCountRatchet(
    codeLinesByFile,
    MODULE_LET_ALLOWLIST,
    MODULE_LET_REGEX,
    'module-level let',
    'MODULE_LET_ALLOWLIST',
    errors
  );
  checkCountRatchet(
    codeLinesByFile,
    STATEFUL_SINGLETON_ALLOWLIST,
    STATEFUL_SINGLETON_REGEX,
    'stateful singleton',
    'STATEFUL_SINGLETON_ALLOWLIST',
    errors
  );
  if (errors.length > 0) {
    console.error(errors.join('\n'));
    console.error('layers-check failed: ' + errors.length + ' problem(s)');
    process.exit(1);
  }
  console.log(
    'layers-check passed (' +
      graph.size +
      ' files, 0 cycles, ' +
      Object.keys(SLICE_ORDER).length +
      ' slice order(s), ' +
      usedAllowlist.size +
      ' transition allowlist edge(s), ' +
      Object.keys(CODE_LINE_ALLOWLIST).length +
      ' code-line ratchet(s), ' +
      Object.keys(HOOK_ALLOWLIST).length +
      ' hook / ' +
      Object.keys(MODULE_LET_ALLOWLIST).length +
      ' module-let / ' +
      Object.keys(STATEFUL_SINGLETON_ALLOWLIST).length +
      ' singleton ratchet(s))'
  );
}

runLayersCheck();
