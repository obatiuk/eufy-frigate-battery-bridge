// @ts-check
/**
 * Documentation checks run by `make docs-check`: size budgets, relative links, ASCII hyphens, 120 columns, and
 * mechanical parity across `ACCEPTANCE.md`, `INTEGRATION.md`, `PERFORMANCE.md`, and `REGRESSION.md`.
 * Table alignment is checked separately by prettier.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const KB = 1024;
const AGENTS_FILE = 'AGENTS.md';
const README_FILE = 'README.md';
const ACCEPTANCE_FILE = 'docs/ACCEPTANCE.md';
const ACCEPTANCE_TEST_DIR = 'test/acceptance';
const INTEGRATION_FILE = 'docs/INTEGRATION.md';
const INTEGRATION_TEST_DIR = 'test/integration';
const PERFORMANCE_FILE = 'docs/PERFORMANCE.md';
const PERFORMANCE_TEST_DIR = 'test/performance';
const REGRESSION_INDEX_FILE = 'docs/REGRESSION.md';
const AGENTS_TARGET_BYTES = 8 * KB;
const AGENTS_LIMIT_BYTES = 16 * KB;
const DOC_LIMIT_BYTES = 20 * KB;
const INTEGRATION_LIMIT_BYTES = 4 * KB;
const PERFORMANCE_LIMIT_BYTES = 8 * KB;
const SKILL_LIMIT_BYTES = 4 * KB;
const README_LIMIT_BYTES = 88 * KB;
const MAX_LINE = 120;
const MAX_REGRESSION_TITLE = 100;
const EN_DASH = String.fromCharCode(0x2013);
const EM_DASH = String.fromCharCode(0x2014);
const DASH_REGEX = new RegExp('[' + EN_DASH + EM_DASH + ']');
const LINK_REGEX = /\]\(([^)\s]+)\)/g;
const URL_REGEX = /https?:\/\//;
const AT_TOKEN_REGEX = /\bAT-\d{2}\b/g;
const SRC_REQUIRE_REGEX =
  /(?:const|let|var)\s+(\{[^}]*\}|[A-Za-z0-9_$]+)\s*=\s*require\(\s*['"](?:\.\.\/)+src\/([^'"]+)['"]\s*\)/g;
const UPPER_CONSTANT_REGEX = /^[A-Z][A-Z0-9_]*$/;
const AT_TEST_TITLE_REGEX = /\bit\(\s*['"](AT-\d{2}):/g;
const IT_TABLE_ROW_REGEX = /^\|\s*`(IT-\d{2})`\s*\|\s*(.+?)\s*\|/;
const TEST_IT_CALL_REGEX = /\bit\(\s*((?:(?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")(?:\s*\+\s*)?)+)\s*,/g;
const TEST_IT_QUOTED_PART_REGEX = /(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)")/g;
const PT_TABLE_ROW_REGEX = /^\|\s*`(PT-\d{2})`\s*\|\s*`(startup|in-memory|digest|media)`\s*\|\s*(.+?)\s*\|/;
const PT_SCENARIO_EXPORT_REGEX = /\bmodule\.exports\s*=\s*\{\s*SCENARIO\s*\}/;
const REGRESSION_ENTRY_START_REGEX = /^- \*\*(?:RT-\d+|\d+)\*\* /;
const REGRESSION_ENTRY_REGEX = /^- \*\*(RT-(\d{2,}))\*\* \[(.+)\]\(([^)]+)\) - (.+?) - (AT-\d{2}(?:, AT-\d{2})*|-)$/;
const SUITE_TOKEN_REGEX = /\b(?:AT|IT|RT|PT)-\d{2,}\b/g;
const LEGACY_PERF_TOKEN_REGEX = /\bS-(?:0[1-9]|1[0-8])\b/;
const LEGACY_REGRESSION_TOKEN_REGEX = /\bRegression\s+\d+\b/;
const FORBIDDEN_ACCEPTANCE_IMPORTS = new Set(['cfg']);
const SUITE_REF_FILES = [/^AGENTS\.md$/, /^README\.md$/, /^docs\/.*\.md$/, /^\.agents\/.*\.md$/];
const LEGACY_BAN_FILES = [
  /^AGENTS\.md$/,
  /^README\.md$/,
  /^CHANGELOG\.md$/,
  /^Makefile$/,
  /^docs\/.*\.md$/,
  /^\.agents\/.*\.md$/,
  /^test\/.*\.(?:js|ts|json|md)$/,
  /^scripts\/.*\.(?:js|ts|json|md)$/,
];
const PII_FILES = [/\.md$/, /^deploy\//];
const PII_RULES = [
  {label: 'home path', re: /\/(?:home|Users)\/[A-Za-z0-9_.-]+/},
  {
    label: 'private LAN IP (use 192.0.2.10 or 127.0.0.1)',
    re: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/,
  },
  {label: 'local/internal hostname', re: /\b[a-z0-9-]+\.(?:local|lan|internal|ts\.net|home\.arpa)\b/i},
  {label: 'full T8 serial (use SN0000000001 placeholder)', re: /\bT8[0-9A-Z]{6,}\b/},
];
const SKIP_DIRS = new Set(['.git', '.perf', '.tmp', '.venv', 'node_modules', 'cache']);
const SKIP_FILES = new Set(['NOTES.md', '.geminiignore']);
const WIDTH_FILES = [/^AGENTS\.md$/, /^README\.md$/, /^CHANGELOG\.md$/, /^docs\/.*\.md$/, /^\.agents\//];
const DASH_FILES = [/\.md$/, /^(src|test|scripts)\/.*\.js$/, /^Makefile$/];
const COMPOSE_FILE_REGEX = /(?:^|\/)(?:docker-)?compose[^/]*\.ya?ml$/;
const COMPOSE_HEALTHCHECK_REGEX = /^\s*healthcheck\s*:/;

/**
 * Lists repository files below dir (relative paths with forward slashes), skipping tool folders and local scratch
 * notes.
 *
 * @param {string} dir - Absolute directory path.
 * @returns {string[]}
 */
function listFiles(dir) {
  return fs.readdirSync(dir, {withFileTypes: true}).flatMap((entry) => {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return SKIP_DIRS.has(entry.name) ? [] : listFiles(abs);
    }
    if (SKIP_FILES.has(entry.name)) {
      return [];
    }
    return [path.relative(ROOT, abs).split(path.sep).join('/')];
  });
}

/**
 * Returns lines of a Markdown file that must obey the width rule (not headings, tables, code blocks, URL lines, or
 * regression index entries, which carry a long link).
 *
 * @param {string} text - File content.
 * @returns {Array<{no: number, text: string}>}
 */
function widthLines(text) {
  let fenced = false;
  /** @type {Array<{no: number, text: string}>} */
  const out = [];
  text.split('\n').forEach((line, index) => {
    if (line.trimStart().startsWith('```')) {
      fenced = !fenced;
      return;
    }
    const exempt = fenced || /^(#|\s*\|)/.test(line) || URL_REGEX.test(line) || REGRESSION_ENTRY_START_REGEX.test(line);
    if (!exempt) {
      out.push({no: index + 1, text: line});
    }
  });
  return out;
}

/**
 * Validates 1:1 parity between ACCEPTANCE.md section 2 and docs/acceptance/AT-NN.md.
 *
 * @param {string[]} allFiles - All relative repo file paths.
 * @param {string[]} errs - Error accumulator.
 * @returns {Set<string>} Set of valid AT-NN identifiers.
 */
function checkAcceptanceIndex(allFiles, errs) {
  const atFiles = allFiles.filter((f) => /^docs\/acceptance\/AT-\d{2}\.md$/.test(f)).sort();
  const validIds = new Set(atFiles.map((f) => path.basename(f, '.md')));
  const accText = fs.readFileSync(path.join(ROOT, ACCEPTANCE_FILE), 'utf8');
  /** @type {string[]} */
  const seenIds = [];

  for (const line of accText.split('\n')) {
    const match = line.match(/^\|\s*\[(AT-\d{2})\]\((acceptance\/AT-\d{2}\.md)\)\s*\|\s*(.+?)\s*\|$/);
    if (!match) {
      continue;
    }
    const [, id, rel, title] = match;
    const repoRel = 'docs/' + rel;
    seenIds.push(id);
    if (rel !== 'acceptance/' + id + '.md' || !validIds.has(id)) {
      errs.push(ACCEPTANCE_FILE + ': broken or mismatched acceptance index row for ' + id);
      continue;
    }
    const h1 = fs.readFileSync(path.join(ROOT, repoRel), 'utf8').split('\n')[0];
    const expectedH1 = '# `' + id + '`: ' + title;
    if (h1 !== expectedH1) {
      errs.push(repoRel + ':1: heading does not match ' + ACCEPTANCE_FILE + ' index title for ' + id);
    }
  }

  atFiles.forEach((file, idx) => {
    const expectedId = 'AT-' + String(idx + 1).padStart(2, '0');
    const actualId = path.basename(file, '.md');
    if (actualId !== expectedId) {
      errs.push(file + ': expected contiguous acceptance ID ' + expectedId);
    }
    if (!seenIds.includes(actualId)) {
      errs.push(ACCEPTANCE_FILE + ': missing index row for ' + file);
    }
  });
  if (seenIds.length !== new Set(seenIds).size) {
    errs.push(ACCEPTANCE_FILE + ': duplicate AT-NN row in section 2 index');
  }
  return validIds;
}

/**
 * Forbids importing or referencing constants, enums, or singleton config thresholds from `src/` in an acceptance file
 * (acceptance assertions must lock literal specification values).
 *
 * @param {string} file - Relative repo path of the acceptance test file.
 * @param {string} testText - File contents.
 * @param {string[]} errs - Error accumulator.
 */
function checkAcceptanceImports(file, testText, errs) {
  const importedLocalBindings = new Set();

  for (const match of testText.matchAll(SRC_REQUIRE_REGEX)) {
    const [, binding, modPath] = match;
    if (!binding.startsWith('{')) {
      errs.push(
        file +
          ': use destructured function/class imports from src/' +
          modPath +
          ' (namespace imports could read production constants)'
      );
      continue;
    }
    const entries = binding
      .slice(1, -1)
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    for (const entry of entries) {
      const [exportedRaw, localRaw] = entry.split(':').map((s) => s.trim());
      const sym = exportedRaw;
      const localName = localRaw || exportedRaw;
      importedLocalBindings.add(localName);
      if (UPPER_CONSTANT_REGEX.test(sym) || FORBIDDEN_ACCEPTANCE_IMPORTS.has(sym)) {
        errs.push(
          file +
            ': forbidden constant/config import "' +
            sym +
            '" from src/' +
            modPath +
            ' (use literal values in acceptance tests)'
        );
      }
    }
  }

  for (const localName of importedLocalBindings) {
    const staticConstRe = new RegExp('\\b' + localName + '\\.([A-Z][A-Z0-9_]*)\\b', 'g');
    for (const refMatch of testText.matchAll(staticConstRe)) {
      errs.push(
        file +
          ': forbidden production constant reference "' +
          localName +
          '.' +
          refMatch[1] +
          '" (use literal values in acceptance tests)'
      );
    }
  }
}

/**
 * Validates 1:1 AT-NN file and test coverage across `test/acceptance/AT-NN.test.js` and forbids importing constants,
 * enums, or `cfg` from `src/`.
 *
 * @param {Set<string>} validAtIds - Known AT-NN identifiers.
 * @param {Array<{file: string, text: string}>} acceptanceSources - Acceptance test files (`test/acceptance/*.test.js`).
 * @param {string[]} errs - Error accumulator.
 */
function checkAcceptanceTestSuite(validAtIds, acceptanceSources, errs) {
  const byFile = new Map(acceptanceSources.map((s) => [s.file, s.text]));

  for (const id of [...validAtIds].sort()) {
    const expectedFile = ACCEPTANCE_TEST_DIR + '/' + id + '.test.js';
    if (!byFile.has(expectedFile)) {
      errs.push(expectedFile + ': missing locked acceptance test file for ' + id);
    }
  }

  for (const {file, text} of acceptanceSources) {
    checkAcceptanceImports(file, text, errs);
    const baseMatch = file.match(/^test\/acceptance\/(AT-\d{2})\.test\.js$/);
    if (!baseMatch) {
      errs.push(file + ': unexpected filename in ' + ACCEPTANCE_TEST_DIR + '/ (expected AT-NN.test.js)');
      continue;
    }
    const fileId = baseMatch[1];
    if (!validAtIds.has(fileId)) {
      errs.push(file + ': orphan acceptance test file has no matching docs/acceptance/' + fileId + '.md');
      continue;
    }
    const seenIds = [...text.matchAll(AT_TEST_TITLE_REGEX)].map((m) => m[1]);
    if (seenIds.length !== 1 || seenIds[0] !== fileId) {
      errs.push(file + ': expected exactly one locked it("' + fileId + ': ...") test');
    }
  }
}

/**
 * Validates 1:1 parity between `docs/INTEGRATION.md` and `test/integration/IT-NN.test.js` (`it('IT-NN: ...')`).
 *
 * @param {string} intDocText - Contents of `docs/INTEGRATION.md`.
 * @param {Array<{file: string, text: string}>} integrationSources - All `.js` files under `test/integration/`.
 * @param {string[]} errs - Error accumulator.
 * @returns {Set<string>} Set of valid `IT-NN` identifiers.
 */
function checkIntegrationSuite(intDocText, integrationSources, errs) {
  /** @type {Array<{id: string, plainTitle: string}>} */
  const rows = [];
  for (const line of intDocText.split('\n')) {
    const match = line.match(IT_TABLE_ROW_REGEX);
    if (!match) {
      continue;
    }
    rows.push({
      id: match[1],
      plainTitle: match[2].trim().replace(/`/g, ''),
    });
  }

  if (rows.length === 0) {
    errs.push(INTEGRATION_FILE + ': missing IT-NN boundary catalog rows');
    return new Set();
  }

  /** @type {Set<string>} */
  const validItIds = new Set();
  /** @type {Map<string, {id: string, plainTitle: string}>} */
  const rowById = new Map();
  rows.forEach((row, idx) => {
    const expectedId = 'IT-' + String(idx + 1).padStart(2, '0');
    if (row.id !== expectedId) {
      errs.push(INTEGRATION_FILE + ': expected contiguous integration ID ' + expectedId + ', found ' + row.id);
    }
    if (validItIds.has(row.id)) {
      errs.push(INTEGRATION_FILE + ': duplicate ' + row.id + ' row in boundary catalog');
    }
    validItIds.add(row.id);
    rowById.set(row.id, row);
  });

  const byFile = new Map(integrationSources.map((s) => [s.file, s.text]));
  for (const row of rows) {
    const expectedFile = INTEGRATION_TEST_DIR + '/' + row.id + '.test.js';
    if (!byFile.has(expectedFile)) {
      errs.push(expectedFile + ': missing 1:1 integration test file for ' + row.id);
    }
  }

  for (const {file, text} of integrationSources) {
    const baseMatch = file.match(/^test\/integration\/(IT-\d{2})\.test\.js$/);
    if (!baseMatch) {
      errs.push(file + ': unexpected filename in ' + INTEGRATION_TEST_DIR + '/ (expected IT-NN.test.js)');
      continue;
    }
    const fileId = baseMatch[1];
    const row = rowById.get(fileId);
    if (!row) {
      errs.push(file + ': orphan integration test file has no matching row in ' + INTEGRATION_FILE);
      continue;
    }
    const titles = extractItTitles(text);
    const expectedTitle = row.id + ': ' + row.plainTitle;
    if (titles.length !== 1 || !titles[0].startsWith(fileId + ': ')) {
      errs.push(file + ': expected exactly one it("' + fileId + ': ...") test');
    } else if (titles[0] !== expectedTitle) {
      errs.push(file + ': it() title "' + titles[0] + '" !== "' + expectedTitle + '" in ' + INTEGRATION_FILE);
    }
  }

  return validItIds;
}

/**
 * Extracts literal `it(...)` title strings (supporting `+`-concatenated single- or double-quoted literals).
 *
 * @param {string} text - Test file source code.
 * @returns {string[]}
 */
function extractItTitles(text) {
  return [...text.matchAll(TEST_IT_CALL_REGEX)].map((callMatch) =>
    [...callMatch[1].matchAll(TEST_IT_QUOTED_PART_REGEX)]
      .map((part) => (part[1] !== undefined ? part[1].replace(/\\'/g, "'") : part[2].replace(/\\"/g, '"')))
      .join('')
  );
}

/**
 * Validates 1:1 parity across `docs/PERFORMANCE.md`, `test/performance/PT-NN.perf.js`, and `SCENARIOS` in
 * `test/performance/run.js`.
 *
 * @param {string} perfDocText - Contents of `docs/PERFORMANCE.md`.
 * @param {Array<{file: string, text: string}>} perfSources - All `*.perf.js` files in the repository.
 * @param {ReadonlyArray<{id: string, group: string, title: string}>} runScenarios - `SCENARIOS` from `run.js`.
 * @param {string[]} errs - Error accumulator.
 * @returns {Set<string>} Set of valid `PT-NN` identifiers.
 */
function checkPerformanceSuite(perfDocText, perfSources, runScenarios, errs) {
  /** @type {Array<{id: string, group: string, plainTitle: string}>} */
  const rows = [];
  for (const line of perfDocText.split('\n')) {
    const match = line.match(PT_TABLE_ROW_REGEX);
    if (!match) {
      continue;
    }
    rows.push({
      id: match[1],
      group: match[2],
      plainTitle: match[3].trim().replace(/`/g, ''),
    });
  }

  if (rows.length === 0) {
    errs.push(PERFORMANCE_FILE + ': missing PT-NN scenario catalog rows');
    return new Set();
  }

  /** @type {Set<string>} */
  const validPtIds = new Set();
  rows.forEach((row, idx) => {
    const expectedId = 'PT-' + String(idx + 1).padStart(2, '0');
    if (row.id !== expectedId) {
      errs.push(PERFORMANCE_FILE + ': expected contiguous performance ID ' + expectedId + ', found ' + row.id);
    }
    if (validPtIds.has(row.id)) {
      errs.push(PERFORMANCE_FILE + ': duplicate ' + row.id + ' row in scenario catalog');
    }
    validPtIds.add(row.id);
  });

  const byFile = new Map(perfSources.map((s) => [s.file, s.text]));
  for (const row of rows) {
    const expectedFile = PERFORMANCE_TEST_DIR + '/' + row.id + '.perf.js';
    if (!byFile.has(expectedFile)) {
      errs.push(expectedFile + ': missing 1:1 performance scenario file for ' + row.id);
    }
  }

  for (const {file, text} of perfSources) {
    const baseMatch = file.match(/^test\/performance\/(PT-\d{2})\.perf\.js$/);
    if (!baseMatch) {
      errs.push(file + ': unexpected filename in ' + PERFORMANCE_TEST_DIR + '/ (expected PT-NN.perf.js)');
      continue;
    }
    const fileId = baseMatch[1];
    if (!validPtIds.has(fileId)) {
      errs.push(file + ': orphan performance scenario file has no matching row in ' + PERFORMANCE_FILE);
      continue;
    }
    if (!PT_SCENARIO_EXPORT_REGEX.test(text)) {
      errs.push(file + ': expected module.exports = {SCENARIO}');
    }
    const idLiteralRe = new RegExp("'" + fileId + "'");
    if (!idLiteralRe.test(text)) {
      errs.push(file + ': expected scenario ID literal ' + fileId);
    }
  }

  if (runScenarios.length !== rows.length) {
    errs.push(
      'test/performance/run.js: expected ' +
        rows.length +
        ' SCENARIOS matching ' +
        PERFORMANCE_FILE +
        ', found ' +
        runScenarios.length
    );
  }
  const checkLen = Math.min(rows.length, runScenarios.length);
  for (let i = 0; i < checkLen; i++) {
    const row = rows[i];
    const spec = runScenarios[i];
    if (spec.id !== row.id) {
      errs.push('test/performance/run.js: SCENARIOS[' + i + '] expected ' + row.id + ', found ' + spec.id);
      continue;
    }
    if (spec.group !== row.group) {
      errs.push('test/performance/run.js: ' + row.id + ' group "' + spec.group + '" !== "' + row.group + '"');
    }
    if (spec.title !== row.plainTitle) {
      errs.push('test/performance/run.js: ' + row.id + ' title "' + spec.title + '" !== "' + row.plainTitle + '"');
    }
  }

  return validPtIds;
}

/**
 * Parses one compact docs/REGRESSION.md index entry:
 * `- **RT-NN** [Title](regression/RT-NN-slug.md) - `file.js`, `other.js` - AT-01, AT-02` (`-` when untagged).
 *
 * @param {string} line - One line of docs/REGRESSION.md.
 * @returns {{ok: true, id: string, num: number, title: string, rel: string, files: string[], atText: string}
 *   |{ok: false}|null}
 *   null when the line is not an index entry, `{ok: false}` when it starts like one but is malformed.
 */
function parseRegressionIndexEntry(line) {
  if (!REGRESSION_ENTRY_START_REGEX.test(line)) {
    return null;
  }
  const match = line.match(REGRESSION_ENTRY_REGEX);
  if (!match) {
    return {ok: false};
  }
  const [, id, digits, title, rel, filesText, atText] = match;
  const num = Number(digits);
  if (id !== 'RT-' + String(num).padStart(2, '0')) {
    return {ok: false};
  }
  const files = [...filesText.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  return {ok: true, id, num, title, rel, files, atText};
}

/**
 * Validates the byte-size budget of one repository file (AGENTS.md, docs, skills, and the README).
 *
 * @param {string} file - Relative repo file path.
 * @param {number} bytes - File size in bytes.
 * @param {string[]} errs - Error accumulator.
 */
function checkSizeBudget(file, bytes, errs) {
  if (file === AGENTS_FILE && bytes > AGENTS_LIMIT_BYTES) {
    errs.push(file + ': ' + bytes + ' bytes exceeds the hard limit of ' + AGENTS_LIMIT_BYTES);
  } else if (file === README_FILE && bytes > README_LIMIT_BYTES) {
    errs.push(file + ': ' + bytes + ' bytes exceeds ' + README_LIMIT_BYTES + '; move detail to docs/');
  } else if (file === INTEGRATION_FILE && bytes > INTEGRATION_LIMIT_BYTES) {
    errs.push(file + ': ' + bytes + ' bytes exceeds ' + INTEGRATION_LIMIT_BYTES + '; keep single-file catalog compact');
  } else if (file === PERFORMANCE_FILE && bytes > PERFORMANCE_LIMIT_BYTES) {
    errs.push(file + ': ' + bytes + ' bytes exceeds ' + PERFORMANCE_LIMIT_BYTES + '; keep single-file catalog compact');
  } else if (file.startsWith('docs/') && file.endsWith('.md') && bytes > DOC_LIMIT_BYTES) {
    errs.push(file + ': ' + bytes + ' bytes exceeds ' + DOC_LIMIT_BYTES + '; split it');
  } else if (file.startsWith('.agents/') && file.endsWith('SKILL.md') && bytes > SKILL_LIMIT_BYTES) {
    errs.push(file + ': ' + bytes + ' bytes exceeds ' + SKILL_LIMIT_BYTES + '; move detail to references/');
  }
}

/**
 * Collects valid src/ JS basenames for regression index entries, mapping `src/<folder>/index.js`
 * to `<folder>.js` as well so historical entries stay valid when a module splits into a directory.
 *
 * @param {string[]} allFiles - All relative repo file paths.
 * @returns {Set<string>}
 */
function collectSrcBasenames(allFiles) {
  const names = new Set();
  for (const f of allFiles) {
    if (!f.startsWith('src/') || !f.endsWith('.js')) {
      continue;
    }
    const base = path.basename(f);
    names.add(base);
    const parent = path.dirname(f);
    if (base === 'index.js' && parent !== 'src') {
      names.add(path.basename(parent) + '.js');
    }
  }
  return names;
}

/**
 * Validates 1:1 parity between docs/REGRESSION.md and docs/regression/RT-NN-*.md, concise titles, src/ files,
 * and AT-NN references.
 *
 * @param {string[]} allFiles - All relative repo file paths.
 * @param {Set<string>} validAtIds - Known AT-NN identifiers.
 * @param {string[]} errs - Error accumulator.
 * @returns {Set<string>} Set of valid `RT-NN` identifiers.
 */
function checkRegressionIndex(allFiles, validAtIds, errs) {
  const srcBasenames = collectSrcBasenames(allFiles);
  const regFiles = allFiles.filter((f) => /^docs\/regression\/RT-\d{2,}-[a-z0-9-]+\.md$/.test(f)).sort();
  const regByRel = new Map(regFiles.map((f) => ['regression/' + path.basename(f), f]));
  const indexText = fs.readFileSync(path.join(ROOT, REGRESSION_INDEX_FILE), 'utf8');
  const seenRels = new Set();
  /** @type {Set<string>} */
  const validRtIds = new Set();
  let expectedNum = 1;

  indexText.split('\n').forEach((line, idx) => {
    const entry = parseRegressionIndexEntry(line);
    if (!entry) {
      return;
    }
    const loc = REGRESSION_INDEX_FILE + ':' + (idx + 1);
    if (!entry.ok) {
      errs.push(
        loc + ': malformed index entry (expected "- **RT-NN** [Title](regression/RT-NN-slug.md) - `file.js` - AT-NN")'
      );
      return;
    }
    const {id, num, title, rel, files, atText} = entry;
    const expectedId = 'RT-' + String(expectedNum).padStart(2, '0');
    if (num !== expectedNum) {
      errs.push(loc + ': expected regression ' + expectedId + ', found ' + id);
    }
    expectedNum = num + 1;
    validRtIds.add(id);

    if (title.length > MAX_REGRESSION_TITLE) {
      errs.push(
        loc + ': title is ' + title.length + ' chars (limit ' + MAX_REGRESSION_TITLE + '; move detail to Scope)'
      );
    }
    if (seenRels.has(rel)) {
      errs.push(loc + ': duplicate link to ' + rel);
    }
    seenRels.add(rel);

    const fullPath = regByRel.get(rel);
    if (!fullPath) {
      errs.push(loc + ': target regression file docs/' + rel + ' does not exist');
    } else {
      const relMatch = rel.match(/^regression\/(RT-\d{2,})-[a-z0-9-]+\.md$/);
      if (!relMatch || relMatch[1] !== id) {
        errs.push(loc + ': entry ' + id + ' links to mismatched file ID ' + rel);
      }
      const h1 = fs.readFileSync(path.join(ROOT, fullPath), 'utf8').split('\n')[0];
      const expectedH1 = '# `' + id + '`: ' + title;
      if (h1 !== expectedH1) {
        errs.push(fullPath + ':1: heading must match REGRESSION.md entry ' + id + ' ("' + expectedH1 + '")');
      }
    }

    if (files.length === 0) {
      errs.push(loc + ': files list must name at least one backticked src/ filename');
    }
    for (const codeFile of files) {
      if (!srcBasenames.has(codeFile)) {
        errs.push(loc + ': unknown src/ filename `' + codeFile + '` in files list');
      }
    }
    for (const atMatch of atText.matchAll(AT_TOKEN_REGEX)) {
      if (!validAtIds.has(atMatch[0])) {
        errs.push(loc + ': unknown acceptance ID ' + atMatch[0]);
      }
    }
  });

  for (const [rel, fullPath] of regByRel.entries()) {
    if (!seenRels.has(rel)) {
      errs.push(REGRESSION_INDEX_FILE + ': missing row for ' + fullPath);
    }
  }
  return validRtIds;
}

/**
 * Validates that every `docs/regression/RT-NN-*.md` entry has matching `it('RT-NN: ...')` tests inside its own
 * `test/regression/RT-NN-*.test.js` file, every `it()` inside `test/regression/` starts with its file's `RT-NN: `,
 * and no file outside `test/regression/` uses `RT-NN:` titles.
 *
 * @param {ReadonlyArray<string>} entryIds - Valid `RT-NN` IDs in `docs/regression/`.
 * @param {Array<{file: string, text: string}>} testSources - Test files to scan for `it()` titles.
 * @param {string[]} errs - Error accumulator.
 */
function checkRegressionTags(entryIds, testSources, errs) {
  const entries = new Set(entryIds);
  /** @type {Set<string>} */
  const tagged = new Set();

  for (const {file, text} of testSources) {
    const titles = extractItTitles(text);
    if (file.startsWith('test/regression/')) {
      const fileMatch = file.match(/^test\/regression\/(RT-\d{2,})-[a-z0-9-]+\.test\.js$/);
      if (!fileMatch) {
        continue;
      }
      const fileId = fileMatch[1];
      if (titles.length === 0) {
        errs.push(file + ': expected at least one it("' + fileId + ': ...") test');
        continue;
      }
      for (const title of titles) {
        if (!title.startsWith(fileId + ': ')) {
          errs.push(file + ': expected every it() title to start with "' + fileId + ': ", found "' + title + '"');
          continue;
        }
        tagged.add(fileId);
        if (!entries.has(fileId)) {
          errs.push(file + ': tag "' + fileId + '" has no docs/regression/' + fileId + '-*.md entry');
        }
      }
      continue;
    }

    for (const title of titles) {
      const leakMatch = /^(RT-\d{2,})\b/.exec(title);
      if (leakMatch) {
        errs.push(file + ': unexpected ' + leakMatch[1] + ' test outside test/regression/');
      }
    }
  }

  for (const id of [...entries].sort()) {
    if (!tagged.has(id)) {
      errs.push('regression entry ' + id + ' has no test titled "' + id + ': ..."');
    }
  }
}

/**
 * Validates 1:1 filename parity between `docs/regression/RT-NN-slug.md` and `test/regression/RT-NN-slug.test.js`.
 *
 * @param {string[]} allFiles - All relative repo file paths.
 * @param {string[]} errs - Error accumulator.
 */
function checkRegressionTestFiles(allFiles, errs) {
  const rawDocs = allFiles.filter((f) => f.startsWith('docs/regression/') && f.endsWith('.md')).sort();
  const rawTests = allFiles
    .filter((f) => f.startsWith('test/regression/') && !f.startsWith('test/regression/helpers/') && f.endsWith('.js'))
    .sort();
  /** @type {Set<string>} */
  const docStems = new Set();
  /** @type {Set<string>} */
  const testStems = new Set();

  for (const f of rawDocs) {
    if (!/^docs\/regression\/RT-\d{2,}-[a-z0-9-]+\.md$/.test(f)) {
      errs.push(f + ': unexpected filename in docs/regression/ (expected RT-NN-slug.md)');
      continue;
    }
    docStems.add(path.basename(f, '.md'));
  }
  for (const f of rawTests) {
    if (!/^test\/regression\/RT-\d{2,}-[a-z0-9-]+\.test\.js$/.test(f)) {
      errs.push(f + ': unexpected filename in test/regression/ (expected RT-NN-slug.test.js)');
      continue;
    }
    testStems.add(path.basename(f, '.test.js'));
  }

  for (const stem of [...docStems].sort()) {
    if (!testStems.has(stem)) {
      errs.push('docs/regression/' + stem + '.md: missing matching test file test/regression/' + stem + '.test.js');
    }
  }
  for (const stem of [...testStems].sort()) {
    if (!docStems.has(stem)) {
      errs.push('test/regression/' + stem + '.test.js: missing matching post-mortem docs/regression/' + stem + '.md');
    }
  }
}

/**
 * Validates all `\b(AT|IT|RT|PT)-\d{2,}\b` tokens across documentation and skill files against known suite IDs.
 *
 * @param {Array<{file: string, text: string}>} sources - Documentation and skill files to scan.
 * @param {ReadonlySet<string>} validSuiteIds - Union of valid AT, IT, RT, and PT identifiers.
 * @param {string[]} errs - Error accumulator.
 */
function checkSuiteIdReferences(sources, validSuiteIds, errs) {
  for (const {file, text} of sources) {
    text.split('\n').forEach((line, idx) => {
      for (const match of line.matchAll(SUITE_TOKEN_REGEX)) {
        if (!validSuiteIds.has(match[0])) {
          errs.push(file + ':' + (idx + 1) + ': unknown suite ID reference ' + match[0]);
        }
      }
    });
  }
}

/**
 * Forbids stale `S-NN` performance scenario tokens and unprefixed `Regression N` references across repository
 * docs, skills, tests, scripts, and Makefile (exempting immutable released `## vX.Y.Z` sections in `CHANGELOG.md`).
 *
 * @param {Array<{file: string, text: string}>} sources - Repository text files to scan.
 * @param {string[]} errs - Error accumulator.
 */
function checkLegacySuiteTokens(sources, errs) {
  for (const {file, text} of sources) {
    const lines = text.split('\n');
    let inReleasedChangelog = false;
    lines.forEach((line, idx) => {
      if (file === 'CHANGELOG.md' && /^##\s+v\d+\./.test(line)) {
        inReleasedChangelog = true;
      }
      if (inReleasedChangelog) {
        return;
      }
      const perfHit = LEGACY_PERF_TOKEN_REGEX.exec(line);
      if (perfHit) {
        errs.push(
          file + ':' + (idx + 1) + ': stale performance scenario token "' + perfHit[0] + '" (use PT-01..PT-36)'
        );
      }
      const regHit = LEGACY_REGRESSION_TOKEN_REGEX.exec(line);
      if (regHit) {
        errs.push(file + ':' + (idx + 1) + ': unprefixed regression reference "' + regHit[0] + '" (use RT-NN)');
      }
    });
  }
}

/**
 * Validates CHANGELOG.md release heading parity on exact vX.Y.Z Git tags: forbids ## dev and
 * requires the newest ## section to match ## vX.Y.Z with at least one bullet entry.
 *
 * @param {string} exactTag - Exact Git release tag (e.g. 'v0.0.2').
 * @param {string} changelogText - Contents of CHANGELOG.md.
 * @param {string[]} errs - Error accumulator.
 */
function checkChangelogReleaseTag(exactTag, changelogText, errs) {
  const lines = changelogText.split(/\r?\n/);
  if (lines.some((line) => line.trim() === '## dev')) {
    errs.push('CHANGELOG.md: unreleased "## dev" heading is forbidden on release tag "' + exactTag + '"');
  }
  const headingIndices = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) {
      headingIndices.push(i);
    }
  }
  const expectedHeading = '## ' + exactTag;
  if (headingIndices.length === 0 || lines[headingIndices[0]].trim() !== expectedHeading) {
    errs.push('CHANGELOG.md: newest release heading must be "' + expectedHeading + '" on tag "' + exactTag + '"');
    return;
  }
  const startLine = headingIndices[0] + 1;
  const endLine = headingIndices.length > 1 ? headingIndices[1] : lines.length;
  const hasBullets = lines.slice(startLine, endLine).some((line) => /^- /.test(line));
  if (!hasBullets) {
    errs.push('CHANGELOG.md: section "' + expectedHeading + '" must contain at least one "- " entry');
  }
}

/**
 * Parses top-level `## ` sections of CHANGELOG.md in order.
 *
 * @param {string} changelogText - Raw CHANGELOG.md contents.
 * @returns {Array<{heading: string, body: string}>}
 */
function parseChangelogSections(changelogText) {
  const lines = changelogText.replace(/\r\n/g, '\n').split('\n');
  /** @type {number[]} */
  const indices = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) {
      indices.push(i);
    }
  }
  return indices.map((startIdx, pos) => {
    const endIdx = pos + 1 < indices.length ? indices[pos + 1] : lines.length;
    return {
      heading: lines[startIdx].trim(),
      body: lines
        .slice(startIdx + 1, endIdx)
        .join('\n')
        .trim(),
    };
  });
}

/**
 * Validates post-release CHANGELOG.md edits: ensures all previously tagged `## vX.Y.Z` sections
 * remain untouched and any new changes added after latestTag live under `## dev` (or the next
 * bumped `## vX.Y.Z` release heading) above `## <latestTag>`.
 *
 * @param {string} latestTag - Latest reachable vX.Y.Z Git tag (e.g. 'v0.0.2').
 * @param {string} taggedChangelogText - CHANGELOG.md contents at latestTag.
 * @param {string} currentChangelogText - Current working-tree CHANGELOG.md contents.
 * @param {string} pkgVersion - Current version string from package.json (e.g. '0.0.2').
 * @param {string[]} errs - Error accumulator.
 */
function checkChangelogPostRelease(latestTag, taggedChangelogText, currentChangelogText, pkgVersion, errs) {
  const taggedNorm = taggedChangelogText.replace(/\r\n/g, '\n').trim();
  const currentNorm = currentChangelogText.replace(/\r\n/g, '\n').trim();
  if (currentNorm === taggedNorm) {
    return;
  }

  const taggedSections = parseChangelogSections(taggedNorm);
  const currentSections = parseChangelogSections(currentNorm);
  const currentByHeading = new Map(currentSections.map((s) => [s.heading, s]));

  for (const taggedSec of taggedSections) {
    const curSec = currentByHeading.get(taggedSec.heading);
    if (!curSec || curSec.body !== taggedSec.body) {
      errs.push(
        'CHANGELOG.md: released section "' +
          taggedSec.heading +
          '" must not be modified after tag "' +
          latestTag +
          '" (record new changes under "## dev")'
      );
    }
  }

  if (currentSections.length === 0) {
    errs.push('CHANGELOG.md: missing "## dev" section above "## ' + latestTag + '"');
    return;
  }

  const topSection = currentSections[0];
  const nextTagHeading = '## v' + pkgVersion;
  const canStampNextRelease = Boolean(pkgVersion && 'v' + pkgVersion !== latestTag);
  const allowedTopHeadings = canStampNextRelease ? ['## dev', nextTagHeading] : ['## dev'];
  if (!allowedTopHeadings.includes(topSection.heading)) {
    errs.push(
      'CHANGELOG.md: new changes after tag "' +
        latestTag +
        '" must be recorded under "## dev" above "## ' +
        latestTag +
        '" (found "' +
        topSection.heading +
        '")'
    );
    return;
  }

  const hasBullets = topSection.body.split('\n').some((line) => /^- /.test(line));
  if (!hasBullets) {
    errs.push('CHANGELOG.md: section "' + topSection.heading + '" must contain at least one "- " entry');
  }
}

/**
 * Validates package.json / package-lock.json version parity and exact vX.Y.Z Git tag alignment.
 *
 * @param {string[]} errs - Error accumulator.
 */
function checkPackageVersionAndLockfile(errs) {
  const pkgPath = path.join(ROOT, 'package.json');
  const lockPath = path.join(ROOT, 'package-lock.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  if (!fs.existsSync(lockPath)) {
    errs.push('package-lock.json: missing lockfile');
    return;
  }
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const lockRootVersion = lock.packages && lock.packages[''] ? lock.packages[''].version : undefined;
  if (lock.version !== pkg.version || lockRootVersion !== pkg.version) {
    errs.push('package-lock.json: version does not match package.json (' + pkg.version + ')');
  }

  const changelogText = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
  let statusPorcelain = '';
  try {
    statusPorcelain = execFileSync('git', ['status', '--porcelain'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch (err) {
    return;
  }

  if (!statusPorcelain) {
    try {
      const exactTag = execFileSync('git', ['describe', '--tags', '--exact-match'], {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const tagMatch = exactTag.match(/^v(\d+\.\d+\.\d+(?:[-+][^\s]+)?)$/);
      if (tagMatch) {
        if (pkg.version !== tagMatch[1]) {
          errs.push('package.json: version "' + pkg.version + '" does not match exact Git tag "' + exactTag + '"');
        }
        checkChangelogReleaseTag(exactTag, changelogText, errs);
        return;
      }
    } catch (err) {
      // HEAD is ahead of the latest tag; fall through to post-release check.
    }
  }

  try {
    const latestTag = execFileSync('git', ['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (latestTag) {
      const taggedChangelog = execFileSync('git', ['show', latestTag + ':CHANGELOG.md'], {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      checkChangelogPostRelease(latestTag, taggedChangelog, changelogText, pkg.version, errs);
    }
  } catch (err) {
    // No reachable v* release tag yet or CHANGELOG.md did not exist at tag.
  }
}

/**
 * Rejects a `healthcheck:` key in Compose files: the Dockerfile HEALTHCHECK is the single home of the probe.
 *
 * @param {string} file - Relative Compose file path.
 * @param {string} text - Compose file content.
 * @param {string[]} errs - Error accumulator.
 */
function checkComposeHasNoHealthcheck(file, text, errs) {
  text.split('\n').forEach((line, index) => {
    if (COMPOSE_HEALTHCHECK_REGEX.test(line)) {
      errs.push(file + ':' + (index + 1) + ': remove healthcheck, deploy/Dockerfile HEALTHCHECK is its only home');
    }
  });
}

/**
 * Runs all repository documentation, acceptance, regression, and release parity checks.
 */
function runDocsCheck() {
  /** @type {string[]} */
  const errors = [];
  const files = listFiles(ROOT);
  /**
   * @param {string} file - Relative file path.
   * @param {ReadonlyArray<RegExp>} patterns - Candidate regexes.
   * @returns {boolean}
   */
  const matches = (file, patterns) => patterns.some((p) => p.test(file));
  const validAtIds = checkAcceptanceIndex(files, errors);
  const acceptanceSources = files
    .filter(
      (f) =>
        f.startsWith(ACCEPTANCE_TEST_DIR + '/') && !f.startsWith(ACCEPTANCE_TEST_DIR + '/helpers/') && f.endsWith('.js')
    )
    .map((f) => ({file: f, text: fs.readFileSync(path.join(ROOT, f), 'utf8')}));
  checkAcceptanceTestSuite(validAtIds, acceptanceSources, errors);
  /** @type {Set<string>} */
  let validItIds = new Set();
  for (const subfile of files.filter((f) => f.startsWith('docs/integration/'))) {
    errors.push(subfile + ': unexpected subfile (' + INTEGRATION_FILE + ' is a single-file catalog)');
  }
  if (!files.includes(INTEGRATION_FILE)) {
    errors.push(INTEGRATION_FILE + ': missing single-file integration catalog');
  } else {
    const intDocText = fs.readFileSync(path.join(ROOT, INTEGRATION_FILE), 'utf8');
    const integrationSources = files
      .filter(
        (f) =>
          f.startsWith(INTEGRATION_TEST_DIR + '/') &&
          !f.startsWith(INTEGRATION_TEST_DIR + '/helpers/') &&
          f.endsWith('.js')
      )
      .map((f) => ({file: f, text: fs.readFileSync(path.join(ROOT, f), 'utf8')}));
    validItIds = checkIntegrationSuite(intDocText, integrationSources, errors);
  }
  /** @type {Set<string>} */
  let validPtIds = new Set();
  for (const subfile of files.filter((f) => f.startsWith('docs/performance/'))) {
    errors.push(subfile + ': unexpected subfile (' + PERFORMANCE_FILE + ' is a single-file catalog)');
  }
  if (!files.includes(PERFORMANCE_FILE)) {
    errors.push(PERFORMANCE_FILE + ': missing single-file performance catalog');
  } else {
    const perfDocText = fs.readFileSync(path.join(ROOT, PERFORMANCE_FILE), 'utf8');
    const perfSources = files
      .filter((f) => f.endsWith('.perf.js'))
      .map((f) => ({file: f, text: fs.readFileSync(path.join(ROOT, f), 'utf8')}));
    const {SCENARIOS: runScenarios} = require('../test/performance/run');
    validPtIds = checkPerformanceSuite(perfDocText, perfSources, runScenarios, errors);
  }
  const validRtIds = checkRegressionIndex(files, validAtIds, errors);
  const regressionDocIds = files
    .filter((f) => /^docs\/regression\/RT-\d{2,}-[a-z0-9-]+\.md$/.test(f))
    .map((f) => path.basename(f).split('-').slice(0, 2).join('-'))
    .sort();
  const testSources = files
    .filter((f) => /^test\/.*\.test\.js$/.test(f))
    .map((f) => ({file: f, text: fs.readFileSync(path.join(ROOT, f), 'utf8')}));
  checkRegressionTags(regressionDocIds, testSources, errors);
  checkRegressionTestFiles(files, errors);
  checkPackageVersionAndLockfile(errors);
  for (const file of files.filter((f) => COMPOSE_FILE_REGEX.test(f))) {
    checkComposeHasNoHealthcheck(file, fs.readFileSync(path.join(ROOT, file), 'utf8'), errors);
  }

  const validSuiteIds = new Set([...validAtIds, ...validItIds, ...validRtIds, ...validPtIds]);
  /** @type {Array<{file: string, text: string}>} */
  const suiteRefSources = [];
  /** @type {Array<{file: string, text: string}>} */
  const legacyBanSources = [];

  for (const file of files) {
    const abs = path.join(ROOT, file);
    const bytes = fs.statSync(abs).size;
    checkSizeBudget(file, bytes, errors);
    if (
      !matches(file, DASH_FILES) &&
      !matches(file, WIDTH_FILES) &&
      !matches(file, PII_FILES) &&
      !matches(file, SUITE_REF_FILES) &&
      !matches(file, LEGACY_BAN_FILES)
    ) {
      continue;
    }
    const text = fs.readFileSync(abs, 'utf8');
    if (matches(file, SUITE_REF_FILES)) {
      suiteRefSources.push({file, text});
    }
    if (matches(file, LEGACY_BAN_FILES)) {
      legacyBanSources.push({file, text});
    }
    if (matches(file, PII_FILES)) {
      text.split('\n').forEach((line, index) => {
        for (const rule of PII_RULES) {
          if (rule.re.test(line)) {
            errors.push(file + ':' + (index + 1) + ': forbidden personal/environment data (' + rule.label + ')');
          }
        }
      });
    }
    if (matches(file, DASH_FILES)) {
      text.split('\n').forEach((line, index) => {
        if (DASH_REGEX.test(line)) {
          errors.push(file + ':' + (index + 1) + ': use a plain ASCII hyphen instead of an en-dash or em-dash');
        }
      });
    }
    if (file.endsWith('.md') && matches(file, WIDTH_FILES)) {
      for (const {no, text: line} of widthLines(text)) {
        if (line.length > MAX_LINE) {
          errors.push(file + ':' + no + ': line is ' + line.length + ' characters (limit ' + MAX_LINE + ')');
        }
      }
      for (const match of text.matchAll(LINK_REGEX)) {
        const target = match[1].split('#')[0];
        const isLocal = target && !/^[a-z]+:/i.test(target);
        if (isLocal && !fs.existsSync(path.resolve(path.dirname(abs), target))) {
          errors.push(file + ': broken relative link ' + match[1]);
        }
      }
    }
  }

  checkSuiteIdReferences(suiteRefSources, validSuiteIds, errors);
  checkLegacySuiteTokens(legacyBanSources, errors);

  const agentsBytes = fs.statSync(path.join(ROOT, AGENTS_FILE)).size;
  if (agentsBytes > AGENTS_TARGET_BYTES) {
    console.log('note: ' + AGENTS_FILE + ' is ' + agentsBytes + ' bytes (target ' + AGENTS_TARGET_BYTES + ')');
  }
  if (errors.length > 0) {
    console.error(errors.join('\n'));
    console.error('docs-check failed: ' + errors.length + ' problem(s)');
    process.exit(1);
  }
  console.log('docs-check passed');
}

runDocsCheck();
