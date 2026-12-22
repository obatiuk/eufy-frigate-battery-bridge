// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Home Assistant webhook notification adapter implementing the Notifier contract.
 */
'use strict';

const {cfg} = require('../../infra/config');
const {log, formatErrorMessage} = require('../../infra/logger');
const {Notifier} = require('./contract');

/** @typedef {import("../../domain/camera").Camera} Camera */
/** @typedef {import("./contract").NotifierPort} NotifierPort */

const HA_WEBHOOK_TIMEOUT_MS = 5000;
const HA_ERROR_SNIPPET_MAX_CHARS = 1024;

/**
 * Sends event webhook POST notifications to Home Assistant with a bounded timeout and error snippet.
 *
 * @implements {NotifierPort}
 */
class HaWebhookNotifier extends Notifier {
  /**
   * @param {{
   *   webhookUrl?: string,
   *   timeoutMs?: number,
   *   fetchFn?: typeof fetch,
   * }} [opts={}] - Optional webhook URL, timeout override, and fetch implementation.
   */
  constructor(opts = {}) {
    super();
    /** @type {string|null} */
    this._webhookUrl = typeof opts.webhookUrl === 'string' ? opts.webhookUrl : null;
    this._timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : HA_WEBHOOK_TIMEOUT_MS;
    /** @type {typeof fetch|null} */
    this._fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : null;
  }

  /**
   * Returns true when a non-empty Home Assistant webhook URL is configured.
   *
   * @returns {boolean}
   */
  isEnabled() {
    return Boolean(this.#resolveWebhookUrl());
  }

  /**
   * Sends an optional webhook POST notification to Home Assistant when an event starts and once
   * the corresponding Frigate event has been created.
   *
   * @param {Camera} cam - Camera domain instance.
   * @param {Record<string, unknown>} [extra={}] - Additional JSON fields to include in the webhook body.
   * @param {string} [webhookUrlOverride] - Per-call Home Assistant webhook URL override.
   * @returns {Promise<boolean>} Resolves to true when the webhook request succeeds.
   */
  async notify(cam, extra = {}, webhookUrlOverride = undefined) {
    const webhookUrl = webhookUrlOverride !== undefined ? webhookUrlOverride : this.#resolveWebhookUrl();
    if (!webhookUrl) {
      return false;
    }
    const fetchImpl = this._fetchFn || fetch;
    const bodyJson = JSON.stringify(cam.toHaWebhookPayload(extra));
    try {
      const response = await fetchImpl(webhookUrl, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        signal: AbortSignal.timeout(this._timeoutMs),
        body: bodyJson,
      });
      if (!response.ok) {
        const rawBody =
          typeof response.text === 'function'
            ? await response.text().catch(() => {
                // Best-effort diagnostic snippet; log HTTP status alone if body stream fails.
                return '';
              })
            : '';
        const snippet = String(rawBody || '')
          .trim()
          .slice(0, HA_ERROR_SNIPPET_MAX_CHARS);
        log.warn(cam, 'HA webhook failed (HTTP ' + response.status + (snippet ? ': ' + snippet : '') + ')');
        return false;
      }
      return true;
    } catch (err) {
      log.warn(cam, 'HA webhook failed: ' + formatErrorMessage(err));
      return false;
    }
  }

  /**
   * Resolves the effective webhook URL, reading the live config singleton when no fixed URL was injected.
   *
   * @returns {string}
   */
  #resolveWebhookUrl() {
    return this._webhookUrl !== null ? this._webhookUrl : cfg.ha_webhook_url;
  }
}

const defaultHaWebhookNotifier = new HaWebhookNotifier();

/**
 * Convenience wrapper delegating to the default HaWebhookNotifier instance.
 *
 * @param {Camera} cam - Camera domain instance.
 * @param {Record<string, unknown>} [extra={}] - Additional JSON fields to include in the webhook body.
 * @param {string} [webhookUrl=cfg.ha_webhook_url] - Home Assistant webhook URL.
 * @returns {Promise<boolean>} Resolves to true when the webhook request succeeds.
 */
function notifyHA(cam, extra = {}, webhookUrl = cfg.ha_webhook_url) {
  return defaultHaWebhookNotifier.notify(cam, extra, webhookUrl);
}

module.exports = {
  HaWebhookNotifier,
  notifyHA,
};
