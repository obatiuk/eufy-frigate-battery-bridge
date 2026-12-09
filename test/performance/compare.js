// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Display-only comparison and trend reporter for saved make perf JSON reports:
 *   - Compares two reports (--before / --after, defaulting to the latest two in --dir) with aligned
 *     per-group tables, Noise min-max spread calculation (~ when inside noise), PT-16 per-theme SHA-1
 *     visual digest diffing, and a mismatch warning banner whenever host, runtime, ffmpeg, runs, or
 *     sampler flags differ.
 *   - Renders multi-run history tables (--trend) from INDEX.jsonl grouped by (hostHash, harness, schema)
 *     showing every run in chronological order plus Latest vs Previous, Latest vs Baseline, and Latest vs Best.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_REPORT_DIR = path.join(ROOT, '.perf', 'reports');
const INDEX_FILE_NAME = 'INDEX.jsonl';
const PCT_SCALE = 100;
const SINGLE_DECIMAL = 1;
const TWO_DECIMALS = 2;
const BYTES_PER_KB = 1024;
const SHORT_DIGEST_LEN = 12;

const GROUP_ORDER = Object.freeze(['startup', 'in-memory', 'media', 'digest']);
const GROUP_TITLES = Object.freeze({
  startup: 'Startup',
  'in-memory': 'In-Memory Hot Paths',
  media: 'Real FFmpeg Media',
  digest: 'Visual Digest',
});
const BYTE_LOWER_BOUND_METRICS = new Set(['bytesPerIter', 'totalKB']);
const MEDIA_SCENARIO_IDS = new Set(['PT-26', 'PT-27', 'PT-28', 'PT-30', 'PT-31', 'PT-32', 'PT-34']);
const IN_MEMORY_SCENARIO_IDS = new Set(['PT-33', 'PT-35', 'PT-36']);

const HIGHER_IS_BETTER_METRICS = new Set(['framesBeforeEof', 'framesOut']);

/**
 * @typedef {{
 *   median: number,
 *   min: number,
 *   max: number,
 * }} MetricStat
 */

/**
 * @typedef {Readonly<{
 *   beforeMedian: number,
 *   afterMedian: number,
 *   deltaAbs: number,
 *   deltaPct: number|null,
 *   noiseAbs: number,
 *   withinNoise: boolean,
 *   deltaDisplay: string,
 * }>} MetricComparison
 */

/**
 * Narrows an unknown JSON value to a plain non-array record object.
 *
 * @param {unknown} value - Candidate value.
 * @returns {Record<string, unknown>|null}
 */
function asRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? /** @type {Record<string, unknown>} */ (value)
    : null;
}

/**
 * Extracts a numeric {median, min, max} stat from a report metric object, or null when inapplicable.
 *
 * @param {unknown} raw - Raw metric entry.
 * @returns {MetricStat|null}
 */
function asMetricStat(raw) {
  const rec = asRecord(raw);
  if (!rec || typeof rec.median !== 'number') {
    return null;
  }
  const median = rec.median;
  const min = typeof rec.min === 'number' ? rec.min : median;
  const max = typeof rec.max === 'number' ? rec.max : median;
  return {median, min, max};
}

/**
 * Extracts a theme -> hex digest map from a PT-16 scenario entry, or null when absent.
 *
 * @param {Record<string, unknown>|null} scenario - Candidate scenario payload.
 * @returns {Record<string, string>|null}
 */
function asDigestMap(scenario) {
  if (!scenario) {
    return null;
  }
  const raw = asRecord(scenario.digests);
  if (!raw) {
    return null;
  }
  /** @type {Record<string, string>} */
  const out = {};
  let count = 0;
  for (const [theme, val] of Object.entries(raw)) {
    if (typeof val === 'string' && val) {
      out[theme] = val;
      count++;
    }
  }
  return count > 0 ? out : null;
}

/**
 * Formats a short SHA-1 prefix for aligned table cells, or '-' when missing.
 *
 * @param {string|undefined} digest - Full SHA-1 hex string.
 * @returns {string}
 */
function formatShortDigest(digest) {
  return typeof digest === 'string' && digest ? digest.slice(0, SHORT_DIGEST_LEN) : '-';
}

/**
 * Compares two optional SHA-1 digest strings for report diff and trend columns.
 *
 * @param {string|undefined} beforeDigest - Earlier SHA-1 hex digest.
 * @param {string|undefined} afterDigest - Later SHA-1 hex digest.
 * @returns {'UNCHANGED'|'CHANGED'|'n/a'}
 */
function compareDigestPair(beforeDigest, afterDigest) {
  if (!beforeDigest || !afterDigest) {
    return 'n/a';
  }
  return beforeDigest === afterDigest ? 'UNCHANGED' : 'CHANGED';
}

/**
 * Infers a report group name for a PT-NN scenario entry when an explicit group field is omitted.
 *
 * @param {string} id - Scenario identifier.
 * @param {Record<string, unknown>} scenario - Scenario payload.
 * @returns {string}
 */
function resolveScenarioGroup(id, scenario) {
  if (typeof scenario.group === 'string' && scenario.group) {
    return scenario.group;
  }
  if (id === 'PT-01') {
    return 'startup';
  }
  if (id === 'PT-16') {
    return 'digest';
  }
  if (MEDIA_SCENARIO_IDS.has(id)) {
    return 'media';
  }
  if (IN_MEMORY_SCENARIO_IDS.has(id)) {
    return 'in-memory';
  }
  return 'in-memory';
}

/**
 * Checks whether a scenario ID or title matches an optional case-insensitive substring or `|`-delimited filter.
 *
 * @param {string} id - Scenario identifier.
 * @param {Record<string, unknown>} scenario - Scenario payload.
 * @param {string} filter - Substring or `|`-delimited filter (empty matches all).
 * @returns {boolean}
 */
function matchesScenarioFilter(id, scenario, filter) {
  if (!filter) {
    return true;
  }
  const needles = filter
    .split('|')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (needles.length === 0) {
    return true;
  }
  const idLower = id.toLowerCase();
  const title = typeof scenario.title === 'string' ? scenario.title.toLowerCase() : '';
  return needles.some((needle) => idLower.includes(needle) || title.includes(needle));
}

/**
 * Formats a numeric metric value with concise units and optional >=* GC lower-bound markers.
 *
 * @param {string} metricName - Metric key name.
 * @param {number} value - Numeric metric value.
 * @param {boolean} [isLowerBound=false] - Whether GC fired during byte sampling.
 * @returns {string}
 */
function formatMetricValue(metricName, value, isLowerBound = false) {
  let formatted = '';
  if (metricName === 'bytesPerIter') {
    formatted =
      Math.abs(value) >= BYTES_PER_KB * 10
        ? (value / BYTES_PER_KB).toFixed(SINGLE_DECIMAL) + ' KB'
        : Math.round(value) + ' B';
  } else if (metricName.endsWith('KB')) {
    formatted = Number.isInteger(value) ? value + ' KB' : value.toFixed(SINGLE_DECIMAL) + ' KB';
  } else if (metricName.endsWith('MB')) {
    formatted = value.toFixed(SINGLE_DECIMAL) + ' MB';
  } else if (metricName.endsWith('Sec')) {
    formatted = value.toFixed(TWO_DECIMALS) + ' s';
  } else if (metricName.endsWith('Ms')) {
    formatted = value.toFixed(SINGLE_DECIMAL) + ' ms';
  } else if (metricName.endsWith('UsPerIter') || metricName === 'usPerIter') {
    formatted = value.toFixed(TWO_DECIMALS) + ' us';
  } else {
    formatted = Number.isInteger(value) ? String(value) : value.toFixed(TWO_DECIMALS);
  }
  if (isLowerBound && BYTE_LOWER_BOUND_METRICS.has(metricName)) {
    return '>=' + formatted + '*';
  }
  return formatted;
}

/**
 * Compares two {median, min, max} metric stats, returning ~ when |after - before| <= larger min-max spread.
 *
 * @param {MetricStat} beforeStat - Baseline/before metric summary.
 * @param {MetricStat} afterStat - Candidate/after metric summary.
 * @returns {MetricComparison}
 */
function compareMetricPair(beforeStat, afterStat) {
  const beforeSpread = Math.max(0, beforeStat.max - beforeStat.min);
  const afterSpread = Math.max(0, afterStat.max - afterStat.min);
  const noiseAbs = Number(Math.max(beforeSpread, afterSpread).toFixed(TWO_DECIMALS));
  const rawDelta = afterStat.median - beforeStat.median;
  const deltaAbs = Number(rawDelta.toFixed(TWO_DECIMALS));
  const withinNoise = Math.abs(rawDelta) <= noiseAbs;

  /** @type {number|null} */
  let deltaPct = null;
  if (beforeStat.median === 0) {
    deltaPct = afterStat.median === 0 ? 0 : null;
  } else {
    deltaPct = Number(((rawDelta / Math.abs(beforeStat.median)) * PCT_SCALE).toFixed(SINGLE_DECIMAL));
  }

  let deltaDisplay = '~';
  if (!withinNoise) {
    if (deltaPct === null) {
      deltaDisplay = rawDelta > 0 ? '+inf' : '-inf';
    } else {
      deltaDisplay = (deltaPct > 0 ? '+' : '') + deltaPct.toFixed(SINGLE_DECIMAL) + '%';
    }
  }

  return Object.freeze({
    beforeMedian: beforeStat.median,
    afterMedian: afterStat.median,
    deltaAbs,
    deltaPct,
    noiseAbs,
    withinNoise,
    deltaDisplay,
  });
}

/**
 * Lists all environment, runtime, or sampler differences that make two reports non-like-for-like.
 *
 * @param {Record<string, unknown>} beforeReport - Earlier report JSON.
 * @param {Record<string, unknown>} afterReport - Later report JSON.
 * @returns {string[]}
 */
function detectReportMismatches(beforeReport, afterReport) {
  /** @type {string[]} */
  const diffs = [];
  const bHost = asRecord(beforeReport.host) || {};
  const aHost = asRecord(afterReport.host) || {};

  if (beforeReport.schema !== afterReport.schema) {
    diffs.push('schema (' + String(beforeReport.schema) + ' vs ' + String(afterReport.schema) + ')');
  }
  if (beforeReport.harness !== afterReport.harness) {
    diffs.push('harness (' + String(beforeReport.harness) + ' vs ' + String(afterReport.harness) + ')');
  }
  if (beforeReport.hostHash !== afterReport.hostHash) {
    diffs.push('hostHash (' + String(beforeReport.hostHash) + ' vs ' + String(afterReport.hostHash) + ')');
  }
  if (bHost.node !== aHost.node) {
    diffs.push('node (' + String(bHost.node) + ' vs ' + String(aHost.node) + ')');
  }
  if (bHost.v8 !== aHost.v8) {
    diffs.push('v8 (' + String(bHost.v8) + ' vs ' + String(aHost.v8) + ')');
  }
  if (bHost.ffmpeg !== aHost.ffmpeg) {
    diffs.push('ffmpeg (' + String(bHost.ffmpeg) + ' vs ' + String(aHost.ffmpeg) + ')');
  }
  if (beforeReport.runs !== afterReport.runs) {
    diffs.push('runs (' + String(beforeReport.runs) + ' vs ' + String(afterReport.runs) + ')');
  }
  const bFlags = JSON.stringify(beforeReport.samplerFlags || []);
  const aFlags = JSON.stringify(afterReport.samplerFlags || []);
  if (bFlags !== aFlags) {
    diffs.push('samplerFlags (' + bFlags + ' vs ' + aFlags + ')');
  }
  return diffs;
}

/**
 * Renders an aligned plain-text table from headers and row cells, right-aligning numeric/delta columns.
 *
 * @param {readonly string[]} headers - Column headers.
 * @param {ReadonlyArray<readonly string[]>} rows - Table body rows.
 * @param {ReadonlySet<number>} rightAlignCols - Column indices to right-align.
 * @returns {string}
 */
function renderAlignedTable(headers, rows, rightAlignCols) {
  const widths = headers.map((h, col) => {
    let maxLen = h.length;
    for (const row of rows) {
      const cell = row[col] || '';
      if (cell.length > maxLen) {
        maxLen = cell.length;
      }
    }
    return maxLen;
  });

  const formatRow = (/** @type {readonly string[]} */ cells) =>
    cells
      .map((cell, col) => (rightAlignCols.has(col) ? cell.padStart(widths[col]) : cell.padEnd(widths[col])))
      .join(' | ');

  const sep = widths.map((w) => '-'.repeat(w)).join('-+-');
  return [formatRow(headers), sep, ...rows.map(formatRow)].join('\n');
}

/**
 * Builds a concise human-readable tag for a saved report header (for example F1-initial (ad7380b)).
 *
 * @param {Record<string, unknown>} report - Parsed report JSON.
 * @returns {string}
 */
function formatReportTag(report) {
  const step = typeof report.step === 'string' && report.step ? report.step : '';
  const label = typeof report.label === 'string' && report.label ? report.label : '';
  const name = step && label ? step + '-' + label : step || label || 'run';
  const commit = typeof report.commit === 'string' && report.commit ? report.commit : 'unknown';
  return name + (report.dirty ? ' (' + commit + '-dirty)' : ' (' + commit + ')');
}

/**
 * Builds the short column title used for one report in --trend tables (for example F1-initial).
 *
 * @param {Record<string, unknown>} report - Parsed report JSON.
 * @returns {string}
 */
function formatShortRunLabel(report) {
  const step = typeof report.step === 'string' && report.step ? report.step : '';
  const label = typeof report.label === 'string' && report.label ? report.label : '';
  if (step && label) {
    return step + '-' + label;
  }
  return step || label || String(report.commit || 'run');
}

/**
 * Formats a full before/after diff report with an optional like-for-like mismatch warning banner.
 *
 * @param {Record<string, unknown>} beforeReport - Baseline/before report JSON.
 * @param {Record<string, unknown>} afterReport - Candidate/after report JSON.
 * @param {{ filter?: string }} [opts={}] - Optional scenario substring filter.
 * @returns {string}
 */
function formatComparisonReport(beforeReport, afterReport, opts = {}) {
  const filter = String(opts.filter || '').trim();
  /** @type {string[]} */
  const lines = [];
  lines.push('Compare: ' + formatReportTag(beforeReport) + ' -> ' + formatReportTag(afterReport));

  const mismatches = detectReportMismatches(beforeReport, afterReport);
  if (mismatches.length > 0) {
    lines.push('WARNING: Reports are not like-for-like: ' + mismatches.join('; '));
  }

  const bScenarios = asRecord(beforeReport.scenarios) || {};
  const aScenarios = asRecord(afterReport.scenarios) || {};
  const allIds = [...new Set([...Object.keys(bScenarios), ...Object.keys(aScenarios)])];

  /** @type {Map<string, string[][]>} */
  const rowsByGroup = new Map();
  /** @type {string[]} */
  const changedDigestNotes = [];

  for (const id of allIds) {
    const bScen = asRecord(bScenarios[id]);
    const aScen = asRecord(aScenarios[id]);
    const refScen = aScen || bScen || {};
    if (!matchesScenarioFilter(id, refScen, filter)) {
      continue;
    }
    const group = resolveScenarioGroup(id, refScen);

    const bSkipped = Boolean(bScen && bScen.status === 'skipped');
    const aSkipped = Boolean(aScen && aScen.status === 'skipped');
    if (bSkipped || aSkipped) {
      const formatStatusCell = (/** @type {Record<string, unknown>|null} */ s) => {
        if (!s) {
          return '-';
        }
        if (s.status === 'skipped') {
          return s.reason ? 'skipped (' + String(s.reason) + ')' : 'skipped';
        }
        return String(s.status || 'ok');
      };
      const groupRows = rowsByGroup.get(group) || [];
      groupRows.push([id, 'status', formatStatusCell(bScen), formatStatusCell(aScen), 'n/a', 'n/a']);
      rowsByGroup.set(group, groupRows);
      continue;
    }

    const bDigests = asDigestMap(bScen);
    const aDigests = asDigestMap(aScen);
    if (bDigests || aDigests) {
      const themes = [...new Set([...Object.keys(bDigests || {}), ...Object.keys(aDigests || {})])];
      for (const theme of themes) {
        const bHex = bDigests ? bDigests[theme] : undefined;
        const aHex = aDigests ? aDigests[theme] : undefined;
        if (!bHex || !aHex) {
          continue;
        }
        const status = compareDigestPair(bHex, aHex);
        const groupRows = rowsByGroup.get(group) || [];
        groupRows.push([id, theme, formatShortDigest(bHex), formatShortDigest(aHex), status, 'n/a']);
        rowsByGroup.set(group, groupRows);
        if (status === 'CHANGED') {
          changedDigestNotes.push('NOTE: Visual digest changed for ' + id + '.' + theme + ': ' + bHex + ' -> ' + aHex);
        }
      }
    }

    const bMetrics = bScen ? asRecord(bScen.metrics) || {} : {};
    const aMetrics = aScen ? asRecord(aScen.metrics) || {} : {};
    const metricNames = [...new Set([...Object.keys(bMetrics), ...Object.keys(aMetrics)])];

    for (const metricName of metricNames) {
      const bStat = asMetricStat(bMetrics[metricName]);
      const aStat = asMetricStat(aMetrics[metricName]);
      if (!bStat || !aStat) {
        continue;
      }
      const cmp = compareMetricPair(bStat, aStat);
      const bLower = Boolean(bScen && bScen.lowerBound);
      const aLower = Boolean(aScen && aScen.lowerBound);
      const groupRows = rowsByGroup.get(group) || [];
      groupRows.push([
        id,
        metricName,
        formatMetricValue(metricName, bStat.median, bLower),
        formatMetricValue(metricName, aStat.median, aLower),
        cmp.deltaDisplay,
        formatMetricValue(metricName, cmp.noiseAbs, false),
      ]);
      rowsByGroup.set(group, groupRows);
    }
  }

  const orderedGroups = [
    ...GROUP_ORDER.filter((g) => rowsByGroup.has(g)),
    ...[...rowsByGroup.keys()].filter((g) => !GROUP_ORDER.includes(g)),
  ];
  const headers = ['Scenario', 'Metric', 'Before', 'After', 'Delta %', 'Noise'];
  const rightCols = new Set([2, 3, 4, 5]);

  for (const group of orderedGroups) {
    const groupRows = rowsByGroup.get(group) || [];
    if (groupRows.length === 0) {
      continue;
    }
    const title = GROUP_TITLES[/** @type {keyof typeof GROUP_TITLES} */ (group)] || group;
    lines.push('');
    lines.push('=== ' + title + ' ===');
    lines.push(renderAlignedTable(headers, groupRows, rightCols));
  }

  for (const note of changedDigestNotes) {
    lines.push(note);
  }

  if (orderedGroups.length === 0) {
    lines.push('');
    lines.push('No matching scenarios found between the two reports.');
  }

  return lines.join('\n') + '\n';
}

/**
 * Reads INDEX.jsonl (or falls back to sorted *.json files) in reportDir and loads matching reports.
 *
 * @param {string} reportDir - Directory containing INDEX.jsonl and report JSON files.
 * @returns {Array<{ entry: Record<string, unknown>, report: Record<string, unknown>, filePath: string }>}
 */
function loadIndexedReports(reportDir) {
  if (!fs.existsSync(reportDir)) {
    return [];
  }
  const indexPath = path.join(reportDir, INDEX_FILE_NAME);
  /** @type {Array<{ entry: Record<string, unknown>, report: Record<string, unknown>, filePath: string }>} */
  const loaded = [];

  if (fs.existsSync(indexPath)) {
    const rawLines = fs
      .readFileSync(indexPath, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    for (const line of rawLines) {
      const entry = asRecord(JSON.parse(line));
      if (!entry || typeof entry.file !== 'string') {
        continue;
      }
      const filePath = path.join(reportDir, entry.file);
      if (!fs.existsSync(filePath)) {
        continue;
      }
      const report = asRecord(JSON.parse(fs.readFileSync(filePath, 'utf8')));
      if (report) {
        loaded.push({entry, report, filePath});
      }
    }
    return loaded;
  }

  const jsonFiles = fs
    .readdirSync(reportDir)
    .filter((f) => f.endsWith('.json'))
    .sort();
  for (const file of jsonFiles) {
    const filePath = path.join(reportDir, file);
    const report = asRecord(JSON.parse(fs.readFileSync(filePath, 'utf8')));
    if (report) {
      loaded.push({
        entry: {
          createdAt: report.createdAt,
          harness: report.harness,
          schema: report.schema,
          hostHash: report.hostHash,
          file,
        },
        report,
        filePath,
      });
    }
  }
  return loaded;
}

/**
 * Selects the best MetricStat from a chronological list of observed stats for one metric.
 *
 * @param {string} metricName - Metric key name.
 * @param {readonly MetricStat[]} stats - Non-empty list of observed stats.
 * @returns {MetricStat}
 */
function pickBestStat(metricName, stats) {
  const higherBetter = HIGHER_IS_BETTER_METRICS.has(metricName);
  let best = stats[0];
  for (let i = 1; i < stats.length; i++) {
    const candidate = stats[i];
    if (higherBetter ? candidate.median > best.median : candidate.median < best.median) {
      best = candidate;
    }
  }
  return best;
}

/**
 * Formats multi-report history tables grouped by (hostHash, harness, schema) with Latest vs Previous,
 * Latest vs Baseline, and Latest vs Best columns.
 *
 * @param {string} reportDir - Directory containing INDEX.jsonl and saved JSON reports.
 * @param {{ filter?: string }} [opts={}] - Optional scenario substring filter.
 * @returns {string}
 */
function formatTrendReport(reportDir, opts = {}) {
  const filter = String(opts.filter || '').trim();
  const indexed = loadIndexedReports(reportDir);
  if (indexed.length === 0) {
    return 'No saved perf reports found in ' + reportDir + '\n';
  }

  /** @type {Map<string, Array<{ entry: Record<string, unknown>, report: Record<string, unknown> }>>} */
  const groups = new Map();
  for (const item of indexed) {
    const hostHash = String(item.entry.hostHash || item.report.hostHash || 'unknown');
    const harness = String(item.entry.harness || item.report.harness || 'perf');
    const schema = String(item.entry.schema ?? item.report.schema ?? 1);
    const groupKey = 'host=' + hostHash + ' | harness=' + harness + ' | schema=' + schema;
    const list = groups.get(groupKey) || [];
    list.push({entry: item.entry, report: item.report});
    groups.set(groupKey, list);
  }

  /** @type {string[]} */
  const sections = [];
  for (const [groupKey, items] of groups.entries()) {
    items.sort((a, b) => String(a.report.createdAt || '').localeCompare(String(b.report.createdAt || '')));
    const runHeaders = items.map((item) => formatShortRunLabel(item.report));

    /** @type {Array<{ scenarioId: string, metricName: string }>} */
    const metricKeys = [];
    /** @type {Set<string>} */
    const seenPairs = new Set();

    /** @type {Array<{ scenarioId: string, theme: string }>} */
    const digestKeys = [];
    /** @type {Set<string>} */
    const seenDigests = new Set();
    /** @type {Set<string>} */
    const scenariosWithData = new Set();
    /** @type {string[]} */
    const skippedCandidateIds = [];
    /** @type {Set<string>} */
    const seenSkippedCandidates = new Set();

    for (const item of items) {
      const scenarios = asRecord(item.report.scenarios) || {};
      for (const [scenarioId, rawScen] of Object.entries(scenarios)) {
        const scen = asRecord(rawScen);
        if (!scen || !matchesScenarioFilter(scenarioId, scen, filter)) {
          continue;
        }
        if (scen.status === 'skipped' && !seenSkippedCandidates.has(scenarioId)) {
          seenSkippedCandidates.add(scenarioId);
          skippedCandidateIds.push(scenarioId);
        }
        const metrics = asRecord(scen.metrics) || {};
        for (const [metricName, rawMetric] of Object.entries(metrics)) {
          if (!asMetricStat(rawMetric)) {
            continue;
          }
          scenariosWithData.add(scenarioId);
          const pairKey = scenarioId + '\u0000' + metricName;
          if (!seenPairs.has(pairKey)) {
            seenPairs.add(pairKey);
            metricKeys.push({scenarioId, metricName});
          }
        }
        const digests = asDigestMap(scen);
        if (digests) {
          scenariosWithData.add(scenarioId);
          for (const theme of Object.keys(digests)) {
            const digestKey = scenarioId + '\u0000' + theme;
            if (!seenDigests.has(digestKey)) {
              seenDigests.add(digestKey);
              digestKeys.push({scenarioId, theme});
            }
          }
        }
      }
    }

    const skippedOnlyIds = skippedCandidateIds.filter((id) => !scenariosWithData.has(id));
    if (metricKeys.length === 0 && digestKeys.length === 0 && skippedOnlyIds.length === 0) {
      continue;
    }

    /** @type {string[][]} */
    const rows = [];
    for (const {scenarioId, metricName} of metricKeys) {
      /** @type {string[]} */
      const cells = [scenarioId, metricName];
      /** @type {MetricStat[]} */
      const presentStats = [];
      for (const item of items) {
        const scenarios = asRecord(item.report.scenarios) || {};
        const scen = asRecord(scenarios[scenarioId]);
        const metrics = scen ? asRecord(scen.metrics) || {} : {};
        const stat = asMetricStat(metrics[metricName]);
        if (!stat) {
          cells.push(scen && scen.status === 'skipped' ? 'skipped' : '-');
          continue;
        }
        presentStats.push(stat);
        cells.push(formatMetricValue(metricName, stat.median, Boolean(scen && scen.lowerBound)));
      }

      if (presentStats.length === 0) {
        continue;
      }
      const latest = presentStats[presentStats.length - 1];
      const previous = presentStats.length >= 2 ? presentStats[presentStats.length - 2] : null;
      const baseline = presentStats[0];
      const best = pickBestStat(metricName, presentStats);

      cells.push(previous ? compareMetricPair(previous, latest).deltaDisplay : 'n/a');
      cells.push(compareMetricPair(baseline, latest).deltaDisplay);
      cells.push(compareMetricPair(best, latest).deltaDisplay);
      rows.push(cells);
    }

    for (const {scenarioId, theme} of digestKeys) {
      /** @type {string[]} */
      const cells = [scenarioId, theme];
      /** @type {string[]} */
      const presentDigests = [];
      for (const item of items) {
        const scenarios = asRecord(item.report.scenarios) || {};
        const scen = asRecord(scenarios[scenarioId]);
        const digests = asDigestMap(scen);
        const hex = digests ? digests[theme] : undefined;
        if (!hex) {
          cells.push('-');
          continue;
        }
        presentDigests.push(hex);
        cells.push(formatShortDigest(hex));
      }

      if (presentDigests.length === 0) {
        continue;
      }
      const latestHex = presentDigests[presentDigests.length - 1];
      const prevHex = presentDigests.length >= 2 ? presentDigests[presentDigests.length - 2] : undefined;
      const baseHex = presentDigests[0];
      cells.push(compareDigestPair(prevHex, latestHex));
      cells.push(compareDigestPair(baseHex, latestHex));
      cells.push('n/a');
      rows.push(cells);
    }

    for (const scenarioId of skippedOnlyIds) {
      /** @type {string[]} */
      const cells = [scenarioId, 'status'];
      for (const item of items) {
        const scenarios = asRecord(item.report.scenarios) || {};
        const scen = asRecord(scenarios[scenarioId]);
        cells.push(scen && scen.status === 'skipped' ? 'skipped' : scen ? String(scen.status || 'ok') : '-');
      }
      cells.push('n/a', 'n/a', 'n/a');
      rows.push(cells);
    }

    const headers = ['Scenario', 'Metric', ...runHeaders, 'Latest vs Previous', 'Latest vs Baseline', 'Latest vs Best'];
    const rightCols = new Set(headers.map((_, idx) => idx).filter((idx) => idx >= 2));
    sections.push('=== Trend (' + groupKey + ') ===\n' + renderAlignedTable(headers, rows, rightCols));
  }

  if (sections.length === 0) {
    return 'No matching scenario metrics found in ' + reportDir + '\n';
  }
  return sections.join('\n\n') + '\n';
}

/**
 * Resolves a --before / --after argument against cwd first, then inside reportDir.
 *
 * @param {string} spec - User-supplied file path or basename.
 * @param {string} reportDir - Default report directory.
 * @returns {string}
 */
function resolveReportPath(spec, reportDir) {
  const direct = path.resolve(spec);
  if (fs.existsSync(direct)) {
    return direct;
  }
  return path.join(reportDir, spec);
}

/**
 * Parses CLI flags and executes either --trend or --before/--after report comparison.
 *
 * @param {readonly string[]} argv - CLI argument vector after script path.
 * @returns {{ exitCode: number, stdout: string, stderr: string }}
 */
function runCompareCli(argv) {
  let reportDir = process.env.PERF_REPORT_DIR || DEFAULT_REPORT_DIR;
  let beforeArg = '';
  let afterArg = '';
  let filter = '';
  let trend = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--trend') {
      trend = true;
    } else if (arg === '--dir') {
      reportDir = argv[++i] || reportDir;
    } else if (arg === '--before') {
      beforeArg = argv[++i] || '';
    } else if (arg === '--after') {
      afterArg = argv[++i] || '';
    } else if (arg === '--filter') {
      filter = argv[++i] || '';
    } else {
      return {exitCode: 2, stdout: '', stderr: 'Unknown argument: ' + arg + '\n'};
    }
  }

  if (trend) {
    return {exitCode: 0, stdout: formatTrendReport(reportDir, {filter}), stderr: ''};
  }

  let beforeReport = null;
  let afterReport = null;

  if (beforeArg || afterArg) {
    if (!beforeArg || !afterArg) {
      return {
        exitCode: 2,
        stdout: '',
        stderr: 'Both --before and --after must be provided when specifying explicit report files.\n',
      };
    }
    const beforePath = resolveReportPath(beforeArg, reportDir);
    const afterPath = resolveReportPath(afterArg, reportDir);
    if (!fs.existsSync(beforePath) || !fs.existsSync(afterPath)) {
      return {
        exitCode: 2,
        stdout: '',
        stderr: 'Report file not found: ' + (!fs.existsSync(beforePath) ? beforePath : afterPath) + '\n',
      };
    }
    beforeReport = asRecord(JSON.parse(fs.readFileSync(beforePath, 'utf8')));
    afterReport = asRecord(JSON.parse(fs.readFileSync(afterPath, 'utf8')));
  } else {
    const indexed = loadIndexedReports(reportDir);
    if (indexed.length < 2) {
      return {
        exitCode: 0,
        stdout: 'Need at least 2 saved perf reports in ' + reportDir + ' (found ' + indexed.length + ').\n',
        stderr: '',
      };
    }
    beforeReport = indexed[indexed.length - 2].report;
    afterReport = indexed[indexed.length - 1].report;
  }

  if (!beforeReport || !afterReport) {
    return {exitCode: 2, stdout: '', stderr: 'Failed to parse before/after JSON reports.\n'};
  }

  return {
    exitCode: 0,
    stdout: formatComparisonReport(beforeReport, afterReport, {filter}),
    stderr: '',
  };
}

const out = runCompareCli(process.argv.slice(2));
if (out.stdout) {
  process.stdout.write(out.stdout);
}
if (out.stderr) {
  process.stderr.write(out.stderr);
}
process.exit(out.exitCode);
