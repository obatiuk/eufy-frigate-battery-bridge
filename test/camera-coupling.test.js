/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Coupling guard for the Camera entity. Uses the TypeScript type checker (the same one `make deadcode` runs) to find
 * every property access whose receiver is a `Camera` and whose property is an instance field, then enforces:
 *   1. Production code outside `src/domain/camera.js` never reads or writes Camera fields (tell, don't ask).
 *   2. Test suites never read or write Camera fields directly or via any internal routing wrapper; all arrangement and
 *      inspection goes through Camera methods and accessors.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const CAMERA_FILE = path.join(ROOT, 'src', 'domain', 'camera.js');
const RETIRED_INTERNALS_HELPER = path.join(__dirname, 'helpers', 'camera-internals.js');
const RETIRED_INTERNALS_TEST = path.join(__dirname, 'camera-internals.test.js');
const MAX_LISTED_VIOLATIONS = 25;
const LOCKED_ACCEPTANCE_RE = /^test[\\/]acceptance[\\/]AT-\d+\.test\.js$/;
const CAMERA_SUBMODEL_PROPS = new Set([
  'card',
  'telemetry',
  'radioGuard',
  'backfill',
  'hardwareTriggers',
  'sessionLifecycle',
  'session',
  'frigateActivity',
  'wake',
  'eventFiling',
  'offline',
  'frames',
  'audioQueue',
  'viewerSet',
  'coordinator',
  'triggers',
]);

/** @type {ReadonlyArray<{ className: string, ownerRel: string }>} */
const ENCAPSULATED_DOMAIN_MODELS = Object.freeze([
  {className: 'Station', ownerRel: 'src/domain/station.js'},
  {className: 'BackfillJob', ownerRel: 'src/domain/backfill-job.js'},
  {className: 'Telemetry', ownerRel: 'src/domain/telemetry.js'},
  {className: 'StatusCard', ownerRel: 'src/domain/status-card.js'},
  {className: 'CameraCoordinator', ownerRel: 'src/domain/camera/camera-coordinator.js'},
  {className: 'SessionLifecycle', ownerRel: 'src/domain/camera/session-lifecycle.js'},
  {className: 'StreamSession', ownerRel: 'src/domain/camera/stream-session.js'},
  {className: 'BackfillState', ownerRel: 'src/domain/camera/backfill-state.js'},
  {className: 'FrigateEventFiling', ownerRel: 'src/domain/camera/frigate-event-filing.js'},
  {className: 'FramePipeline', ownerRel: 'src/domain/camera/frame-pipeline.js'},
  {className: 'IdleRadioGuard', ownerRel: 'src/domain/camera/idle-radio-guard.js'},
  {className: 'FrigateActivityTracker', ownerRel: 'src/domain/camera/frigate-activity.js'},
  {className: 'AudioQueue', ownerRel: 'src/domain/camera/audio-queue.js'},
  {className: 'HardwareTriggerLedger', ownerRel: 'src/domain/camera/hardware-trigger-ledger.js'},
  {className: 'ViewerSet', ownerRel: 'src/domain/camera/viewer-set.js'},
  {className: 'WakeScheduler', ownerRel: 'src/domain/camera/wake-scheduler.js'},
  {className: 'WakeRequest', ownerRel: 'src/domain/camera/wake-scheduler.js'},
  {className: 'OfflineState', ownerRel: 'src/domain/camera/offline-state.js'},
  {className: 'CardLayoutBuilder', ownerRel: 'src/domain/status-card.js'},
  {className: 'HudRowBuilder', ownerRel: 'src/domain/camera/debug-hud.js'},
  {className: 'DebugHudBuilder', ownerRel: 'src/domain/camera/debug-hud.js'},
  {className: 'CameraConfigSummaryBuilder', ownerRel: 'src/domain/camera/camera-summaries.js'},
  {className: 'CameraStatusBuilder', ownerRel: 'src/domain/camera/camera-summaries.js'},
  {className: 'ConfigPayloadBuilder', ownerRel: 'src/services/api-payloads.js'},
  {className: 'StatusPayloadBuilder', ownerRel: 'src/services/api-payloads.js'},
  {className: 'BridgeConfigBuilder', ownerRel: 'src/config/builder.js'},
  {className: 'CameraConfigBuilder', ownerRel: 'src/config/builder.js'},
  {className: 'FfmpegArgsBuilder', ownerRel: 'src/media/ffmpeg-args.js'},
  {className: 'SessionAttempt', ownerRel: 'src/domain/camera/stream-session.js'},
  {className: 'ManagedTimer', ownerRel: 'src/domain/timers.js'},
  {className: 'UpstreamHealthTracker', ownerRel: 'src/services/upstream-health.js'},
  {className: 'EpisodeLogGate', ownerRel: 'src/services/upstream-health.js'},
  {className: 'EufyWsSession', ownerRel: 'src/services/eufy/ws-transport.js'},
  {className: 'OrchestratorContext', ownerRel: 'src/services/orchestrator/context.js'},
]);

/**
 * Loads the TypeScript compiler API, or returns null when dev dependencies are not installed (for example inside the
 * production image builder stage).
 *
 * @returns {typeof import('typescript')|null}
 */
function loadTypeScript() {
  try {
    return require('typescript');
  } catch (err) {
    return null;
  }
}

/**
 * Lists every `.js` file below dir.
 *
 * @param {string} dir - Absolute directory.
 * @returns {string[]}
 */
function listJsFiles(dir) {
  return fs.readdirSync(dir, {withFileTypes: true}).flatMap((entry) => {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return listJsFiles(abs);
    }
    return abs.endsWith('.js') ? [abs] : [];
  });
}

/**
 * Finds every direct Camera instance-field access in the given files.
 *
 * @param {typeof import('typescript')} ts - TypeScript compiler API.
 * @param {string[]} files - Absolute paths whose accesses are reported.
 * @returns {string[]} 'relative/path.js:line receiver.field' entries for direct field accesses.
 */
function findCameraFieldAccesses(ts, files) {
  const program = ts.createProgram([...listJsFiles(path.join(ROOT, 'src')), ...files], {
    allowJs: true,
    checkJs: false,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    baseUrl: ROOT,
    paths: {'*': ['./.venv/node_modules/*', './.venv/node_modules/@types/*']},
    typeRoots: [path.join(ROOT, '.venv/node_modules/@types')],
    types: ['node'],
    skipLibCheck: true,
    strict: false,
  });
  const checker = program.getTypeChecker();
  /** @param {import('typescript').Type|undefined} type @returns {boolean} */
  const isCamera = (type) => {
    if (!type) return false;
    if (type.isUnion && type.isUnion()) return type.types.some(isCamera);
    const symbol = type.getSymbol && type.getSymbol();
    return Boolean(symbol && symbol.getName() === 'Camera');
  };

  /** @type {Set<string>} */
  let fieldNames = new Set();
  const cameraSource = program.getSourceFile(CAMERA_FILE);
  assert.ok(cameraSource);
  ts.forEachChild(cameraSource, function findClass(/** @type {import('typescript').Node} */ node) {
    if (ts.isClassDeclaration(node) && node.name && node.name.text === 'Camera') {
      const sym = checker.getSymbolAtLocation(node.name);
      if (sym) {
        const declared = checker.getDeclaredTypeOfSymbol(sym);
        fieldNames = new Set(
          checker
            .getPropertiesOfType(declared)
            .filter((s) => (s.flags & ts.SymbolFlags.Property) !== 0 && (s.flags & ts.SymbolFlags.Method) === 0)
            .map((s) => s.getName())
        );
      }
    }
    ts.forEachChild(node, findClass);
  });
  assert.ok(fieldNames.size > 20, 'Camera instance fields must be discoverable through the type checker');

  /** @type {string[]} */
  const violations = [];
  for (const file of files) {
    const source = program.getSourceFile(file);
    if (!source) continue;
    ts.forEachChild(source, function visit(/** @type {import('typescript').Node} */ node) {
      if (ts.isPropertyAccessExpression(node) && fieldNames.has(node.name.text)) {
        const receiver = node.expression;
        if (isCamera(checker.getTypeAtLocation(receiver))) {
          const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
          violations.push(path.relative(ROOT, file) + ':' + line + ' ' + node.getText(source).slice(0, 60));
        }
      }
      ts.forEachChild(node, visit);
    });
  }
  return violations;
}

describe('Camera Coupling Guard', () => {
  const ts = loadTypeScript();
  const productionFiles = listJsFiles(path.join(ROOT, 'src')).filter((file) => file !== CAMERA_FILE);
  const testFiles = listJsFiles(__dirname).filter((file) => file !== __filename);

  it('keeps production code outside camera.js from reading or writing Camera fields', (t) => {
    // Verify: services, media, and overlay modules ask the Camera through methods (tell, don't ask) instead of
    // touching its instance fields, so fields can move into collaborators without editing callers.
    if (!ts) {
      t.skip('typescript is not installed');
      return;
    }
    const violations = findCameraFieldAccesses(ts, productionFiles);
    assert.deepEqual(
      violations.slice(0, MAX_LISTED_VIOLATIONS),
      [],
      violations.length + ' direct Camera field access(es) found outside camera.js'
    );
  });

  it('keeps tests from reading or writing Camera fields or retaining camera-internals.js', (t) => {
    // Verify: tests go exclusively through Camera methods/accessors and the legacy camera-internals helper is deleted.
    assert.equal(fs.existsSync(RETIRED_INTERNALS_HELPER), false, 'test/helpers/camera-internals.js must be deleted');
    assert.equal(fs.existsSync(RETIRED_INTERNALS_TEST), false, 'test/camera-internals.test.js must be deleted');
    for (const file of testFiles) {
      const content = fs.readFileSync(file, 'utf8');
      assert.equal(
        content.includes('camInternals'),
        false,
        path.relative(ROOT, file) + ' must not reference camInternals'
      );
    }
    if (!ts) {
      t.skip('typescript is not installed');
      return;
    }
    const violations = findCameraFieldAccesses(ts, testFiles);
    assert.deepEqual(
      violations.slice(0, MAX_LISTED_VIOLATIONS),
      [],
      violations.length + ' direct Camera field access(es) found in tests'
    );
  });

  it('keeps production code from accessing encapsulated domain model fields outside their owning files', (t) => {
    // Verify: all composed domain models in ENCAPSULATED_DOMAIN_MODELS hide internal fields behind methods across src/.
    if (!ts) {
      t.skip('typescript is not installed');
      return;
    }
    const allSrcFiles = listJsFiles(path.join(ROOT, 'src'));
    const program = ts.createProgram(allSrcFiles, {
      allowJs: true,
      checkJs: false,
      noEmit: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      moduleResolution: ts.ModuleResolutionKind.Node10,
      baseUrl: ROOT,
      paths: {'*': ['./.venv/node_modules/*', './.venv/node_modules/@types/*']},
      typeRoots: [path.join(ROOT, '.venv/node_modules/@types')],
      types: ['node'],
      skipLibCheck: true,
      strict: false,
    });
    const checker = program.getTypeChecker();
    /** @type {string[]} */
    const violations = [];

    for (const {className, ownerRel} of ENCAPSULATED_DOMAIN_MODELS) {
      const ownerAbs = path.join(ROOT, ownerRel);
      const ownerSource = program.getSourceFile(ownerAbs);
      assert.ok(ownerSource);
      /** @type {Set<string>} */
      let fieldNames = new Set();
      ts.forEachChild(ownerSource, function findClass(/** @type {import('typescript').Node} */ node) {
        if (ts.isClassDeclaration(node) && node.name && node.name.text === className) {
          const sym = checker.getSymbolAtLocation(node.name);
          if (sym) {
            const declared = checker.getDeclaredTypeOfSymbol(sym);
            fieldNames = new Set(
              checker
                .getPropertiesOfType(declared)
                .filter((s) => (s.flags & ts.SymbolFlags.Property) !== 0 && (s.flags & ts.SymbolFlags.Method) === 0)
                .map((s) => s.getName())
            );
          }
        }
        ts.forEachChild(node, findClass);
      });
      assert.ok(
        fieldNames.size > 0,
        'Encapsulated model ' + className + ' must declare instance fields in ' + ownerRel
      );
      /** @param {import('typescript').Type|undefined} type @returns {boolean} */
      const matchesClass = (type) => {
        if (!type) return false;
        if (type.isUnion && type.isUnion()) return type.types.some(matchesClass);
        const symbol = type.getSymbol && type.getSymbol();
        return Boolean(symbol && symbol.getName() === className);
      };
      for (const file of allSrcFiles) {
        if (file === ownerAbs) continue;
        const source = program.getSourceFile(file);
        if (!source) continue;
        ts.forEachChild(source, function visit(/** @type {import('typescript').Node} */ node) {
          if (ts.isPropertyAccessExpression(node) && fieldNames.has(node.name.text)) {
            if (matchesClass(checker.getTypeAtLocation(node.expression))) {
              const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
              violations.push(path.relative(ROOT, file) + ':' + line + ' (' + className + '.' + node.name.text + ')');
            }
          }
          ts.forEachChild(node, visit);
        });
      }
    }
    assert.deepEqual(
      violations.slice(0, MAX_LISTED_VIOLATIONS),
      [],
      violations.length + ' cross-model field access(es) found in src/'
    );
  });

  it('leaves zero uncalled class methods across src/', (t) => {
    // Verify: every class method in src/ has at least one caller across src/, test/, or scripts/ (knip does not flag
    // unused JavaScript class methods).
    if (!ts) {
      t.skip('typescript is not installed');
      return;
    }
    const allSrcFiles = listJsFiles(path.join(ROOT, 'src'));
    const scriptsDir = path.join(ROOT, 'scripts');
    const allRepoJs = [
      ...allSrcFiles,
      ...listJsFiles(__dirname),
      ...(fs.existsSync(scriptsDir) ? listJsFiles(scriptsDir) : []),
    ];
    const allTexts = allRepoJs.map((f) => fs.readFileSync(f, 'utf8'));
    /** @type {string[]} */
    const deadMethods = [];

    for (const srcFile of allSrcFiles) {
      const sf = ts.createSourceFile(srcFile, fs.readFileSync(srcFile, 'utf8'), ts.ScriptTarget.ES2022, true);
      ts.forEachChild(sf, function find(/** @type {import('typescript').Node} */ node) {
        if (ts.isClassDeclaration(node) && node.name) {
          for (const member of node.members) {
            if (ts.isMethodDeclaration(member) && member.name && ts.isIdentifier(member.name)) {
              const methodName = member.name.text;
              const callPattern = new RegExp('\\.' + methodName + '\\b');
              if (!allTexts.some((txt) => callPattern.test(txt))) {
                const line = sf.getLineAndCharacterOfPosition(member.getStart(sf)).line + 1;
                deadMethods.push(path.relative(ROOT, srcFile) + ':' + line + ' ' + node.name.text + '.' + methodName);
              }
            }
          }
        }
        ts.forEachChild(node, find);
      });
    }
    assert.deepEqual(deadMethods, [], 'Unused class methods found: ' + deadMethods.join(', '));
  });

  it('keeps Camera free of unlocked-test-only pass-through wrappers', (t) => {
    // Verify: every Camera method is called by production code in src/ or by a locked AT-01..AT-19 acceptance test,
    // preventing test-only raw field pass-through getters/setters from accumulating on Camera.
    if (!ts) {
      t.skip('typescript is not installed');
      return;
    }
    const allSrcFiles = listJsFiles(path.join(ROOT, 'src'));
    const lockedTestFiles = testFiles.filter((f) => LOCKED_ACCEPTANCE_RE.test(path.relative(ROOT, f)));
    const program = ts.createProgram([...allSrcFiles, ...lockedTestFiles], {
      allowJs: true,
      checkJs: false,
      noEmit: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      moduleResolution: ts.ModuleResolutionKind.Node10,
      baseUrl: ROOT,
      paths: {'*': ['./.venv/node_modules/*', './.venv/node_modules/@types/*']},
      typeRoots: [path.join(ROOT, '.venv/node_modules/@types')],
      types: ['node'],
      skipLibCheck: true,
      strict: false,
    });
    const checker = program.getTypeChecker();
    const nonCamModelNames = new Set(ENCAPSULATED_DOMAIN_MODELS.map((m) => m.className));
    const camSource = program.getSourceFile(CAMERA_FILE);
    assert.ok(camSource);
    /** @type {Array<{ name: string, line: number }>} */
    const camMethods = [];
    ts.forEachChild(camSource, function findCam(/** @type {import('typescript').Node} */ node) {
      if (ts.isClassDeclaration(node) && node.name && node.name.text === 'Camera') {
        for (const member of node.members) {
          if (ts.isMethodDeclaration(member) && member.name && ts.isIdentifier(member.name)) {
            const line = camSource.getLineAndCharacterOfPosition(member.getStart(camSource)).line + 1;
            camMethods.push({name: member.name.text, line});
          }
        }
      }
      ts.forEachChild(node, findCam);
    });
    const methodSet = new Set(camMethods.map((m) => m.name));
    const calledByProdOrAt = new Set();

    for (const file of [...allSrcFiles, ...lockedTestFiles]) {
      const sf = program.getSourceFile(file);
      if (!sf) continue;
      const isCameraFile = file === CAMERA_FILE;
      ts.forEachChild(sf, function walk(/** @type {import('typescript').Node} */ node) {
        if (ts.isPropertyAccessExpression(node) && methodSet.has(node.name.text)) {
          if (isCameraFile) {
            const expr = node.expression;
            const isSubModel = ts.isPropertyAccessExpression(expr) && CAMERA_SUBMODEL_PROPS.has(expr.name.text);
            if (!isSubModel) {
              calledByProdOrAt.add(node.name.text);
            }
          } else {
            const receiverType = checker.getTypeAtLocation(node.expression);
            const sym = receiverType && receiverType.getSymbol && receiverType.getSymbol();
            const symName = sym ? sym.getName() : '';
            if (!nonCamModelNames.has(symName)) {
              calledByProdOrAt.add(node.name.text);
            }
          }
        }
        ts.forEachChild(node, walk);
      });
    }

    const unlockedOnly = camMethods
      .filter((m) => !calledByProdOrAt.has(m.name))
      .map((m) => 'src/domain/camera.js:' + m.line + ' Camera.' + m.name);
    assert.deepEqual(
      unlockedOnly.slice(0, MAX_LISTED_VIOLATIONS),
      [],
      unlockedOnly.length + ' unlocked-test-only Camera wrapper(s) found'
    );
  });
});
