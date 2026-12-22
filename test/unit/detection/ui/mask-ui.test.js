// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the zero-dependency /ui/masks HTML5 canvas box picker (src/detection/ui/mask-ui.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const {PassThrough} = require('node:stream');

require('../../../helpers/test-env');

const {
  MASK_UI_PATH,
  MASK_UI_PATH_SLASH,
  MASK_UI_STYLES_PATH,
  MASK_UI_SCRIPT_PATH,
  isMaskUiPathname,
  getMaskUiAsset,
  writeMaskUiResponse,
} = require('../../../../src/detection/ui/mask-ui');

describe('Mask Box Picker UI (src/detection/ui/mask-ui.js)', () => {
  it('serves static HTML, CSS, and JS files with strict CSP, read-only YAML, controls, and Bearer 401 flow', () => {
    // Verify: /ui/masks serves static index.html, /ui/masks/styles.css, and /ui/masks/app.js from disk with zero
    // external dependencies, zero inline scripts/styles, zero embedded camera data or secrets, strict CSP without
    // unsafe-inline, read-only privacy_masks YAML generation, Probe + Debug TTL controls, and sessionStorage 401 flow.
    assert.equal(MASK_UI_PATH, '/ui/masks');
    assert.equal(MASK_UI_PATH_SLASH, '/ui/masks/');
    assert.equal(MASK_UI_STYLES_PATH, '/ui/masks/styles.css');
    assert.equal(MASK_UI_SCRIPT_PATH, '/ui/masks/app.js');

    assert.equal(isMaskUiPathname('/ui/masks'), true);
    assert.equal(isMaskUiPathname('/ui/masks/'), true);
    assert.equal(isMaskUiPathname('/ui/masks/styles.css'), true);
    assert.equal(isMaskUiPathname('/ui/masks/app.js'), true);
    assert.equal(isMaskUiPathname('/ui/masks/unknown.js'), false);
    assert.equal(isMaskUiPathname('/ui/masks/../mask-ui.js'), false);
    assert.equal(getMaskUiAsset('/ui/masks/unknown.js'), null);
    assert.equal(getMaskUiAsset('/ui/masks/../mask-ui.js'), null);

    const htmlAsset = getMaskUiAsset(MASK_UI_PATH);
    const slashAsset = getMaskUiAsset(MASK_UI_PATH_SLASH);
    const cssAsset = getMaskUiAsset(MASK_UI_STYLES_PATH);
    const scriptAsset = getMaskUiAsset(MASK_UI_SCRIPT_PATH);
    assert.ok(htmlAsset && slashAsset && cssAsset && scriptAsset);
    assert.equal(htmlAsset, slashAsset);
    assert.equal(Object.isFrozen(htmlAsset), true);
    assert.equal(Object.isFrozen(htmlAsset.headers), true);
    assert.equal(Buffer.isBuffer(htmlAsset.body), true);
    assert.equal(Buffer.isBuffer(cssAsset.body), true);
    assert.equal(Buffer.isBuffer(scriptAsset.body), true);
    assert.equal(htmlAsset.body.toString('utf8'), htmlAsset.text);
    assert.equal(cssAsset.body.toString('utf8'), cssAsset.text);
    assert.equal(scriptAsset.body.toString('utf8'), scriptAsset.text);

    const html = htmlAsset.text;
    const css = cssAsset.text;
    const script = scriptAsset.text;

    assert.match(html, /^<!DOCTYPE html>/i);
    assert.ok(html.includes('<link rel="stylesheet" href="/ui/masks/styles.css"'), 'HTML must link styles.css');
    assert.ok(html.includes('<script defer src="/ui/masks/app.js"></script>'), 'HTML must load app.js');
    assert.equal(html.includes('<style>'), false, 'HTML must not contain inline <style> blocks');
    assert.equal(/<script(?:\s[^>]*)?>[\s\S]*?\S[\s\S]*?<\/script>/i.test(html), false, 'HTML must have no inline JS');
    assert.equal(/\sstyle="/i.test(html), false, 'HTML must not contain inline style= attributes');
    assert.ok(html.includes('<canvas'), 'HTML must contain a <canvas> element');
    assert.ok(html.includes('sessionStorage'), 'HTML must note sessionStorage Bearer token storage');
    assert.ok(html.includes('/api/masks'), 'HTML must declare /api/masks API base');
    assert.ok(html.includes('600'), 'HTML must default debug TTL input to 600 seconds');
    assert.ok(
      html.includes('outline') && html.includes('grid') && html.includes('full'),
      'HTML must expose debug modes'
    );

    assert.ok(css.includes('--bg:') && css.includes('.toast.show'), 'CSS must define theme variables and components');
    assert.ok(script.includes('privacy_masks:'), 'Script must generate privacy_masks YAML snippets');
    assert.ok(script.includes('approx_box'), 'Script must emit normalized approx_box coordinates');
    assert.ok(script.includes('/api/masks'), 'Script must query /api/masks');
    assert.ok(script.includes('/snapshot.jpg'), 'Script must fetch /api/masks/:camera/snapshot.jpg');
    assert.ok(script.includes('/probe'), 'Script must trigger POST /api/masks/:camera/probe');
    assert.ok(script.includes('/debug'), 'Script must trigger POST /api/masks/:camera/debug');
    assert.ok(script.includes('ttl_secs'), 'Script must pass ttl_secs for debug overlay toggles');

    // Zero external network assets, zero embedded secrets or camera data across all static files
    for (const [label, content] of [
      ['index.html', html],
      ['styles.css', css],
      ['app.js', script],
    ]) {
      assert.doesNotMatch(content, /https?:\/\//i, label + ' must not reference external http(s) assets');
      assert.doesNotMatch(content, /BRIDGE_HTTP_TOKEN/i, label + ' must not expose server token values');
    }

    // External UI script must be syntactically valid JavaScript
    assert.doesNotThrow(() => new Function(script), 'Static app.js UI script must parse cleanly');

    // Security headers, strict CSP (no unsafe-inline), and Content-Length parity
    assert.equal(htmlAsset.headers['Content-Type'], 'text/html; charset=utf-8');
    assert.equal(htmlAsset.headers['Content-Length'], String(htmlAsset.body.byteLength));
    assert.equal(htmlAsset.headers['Cache-Control'], 'no-store');
    assert.equal(htmlAsset.headers['X-Content-Type-Options'], 'nosniff');
    const csp = htmlAsset.headers['Content-Security-Policy'];
    assert.ok(typeof csp === 'string' && csp.includes("script-src 'self'"), 'CSP must lock scripts to self');
    assert.ok(csp.includes("style-src 'self'"), 'CSP must lock styles to self');
    assert.ok(csp.includes('blob:'), 'CSP must permit blob: images for authenticated snapshot rendering');
    assert.equal(csp.includes('unsafe-inline'), false, 'CSP must not allow unsafe-inline');

    assert.equal(cssAsset.headers['Content-Type'], 'text/css; charset=utf-8');
    assert.equal(cssAsset.headers['Content-Length'], String(cssAsset.body.byteLength));
    assert.equal(cssAsset.headers['Cache-Control'], 'no-store');
    assert.equal(cssAsset.headers['X-Content-Type-Options'], 'nosniff');

    assert.equal(scriptAsset.headers['Content-Type'], 'application/javascript; charset=utf-8');
    assert.equal(scriptAsset.headers['Content-Length'], String(scriptAsset.body.byteLength));
    assert.equal(scriptAsset.headers['Cache-Control'], 'no-store');
    assert.equal(scriptAsset.headers['X-Content-Type-Options'], 'nosniff');
  });

  it('writes GET and HEAD responses for HTML, CSS, and JS assets with exact headers and empty HEAD body', () => {
    // Verify: writeMaskUiResponse writes 200 OK with fixed headers on GET and empty body on HEAD for all static assets.
    /**
     * @param {string} method - HTTP method.
     * @param {string} pathname - Request pathname.
     * @returns {{ ok: boolean, status: number, headers: Record<string, string>, body: Buffer }}
     */
    const invoke = (method, pathname) => {
      const req = Object.assign(new PassThrough(), {method, url: pathname});
      /** @type {Record<string, string>} */
      const headers = {};
      let status = 0;
      /** @type {Buffer[]} */
      const chunks = [];
      const res = {
        writeHead(/** @type {number} */ code, /** @type {Record<string, unknown>} */ hdrs = {}) {
          status = code;
          for (const [k, v] of Object.entries(hdrs)) {
            headers[String(k).toLowerCase()] = String(v);
          }
        },
        end(/** @type {unknown} */ chunk) {
          if (chunk) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
          }
        },
      };
      const ok = writeMaskUiResponse(
        /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (req)),
        /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res)),
        pathname
      );
      return {ok, status, headers, body: Buffer.concat(chunks)};
    };

    for (const [pathname, expectedType] of [
      [MASK_UI_PATH, 'text/html; charset=utf-8'],
      [MASK_UI_PATH_SLASH, 'text/html; charset=utf-8'],
      [MASK_UI_STYLES_PATH, 'text/css; charset=utf-8'],
      [MASK_UI_SCRIPT_PATH, 'application/javascript; charset=utf-8'],
    ]) {
      const asset = getMaskUiAsset(pathname);
      assert.ok(asset);
      const getRes = invoke('GET', pathname);
      assert.equal(getRes.ok, true);
      assert.equal(getRes.status, 200);
      assert.equal(getRes.headers['content-type'], expectedType);
      assert.equal(getRes.headers['content-length'], String(asset.body.byteLength));
      assert.equal(getRes.body.toString('utf8'), asset.text);

      const headRes = invoke('HEAD', pathname);
      assert.equal(headRes.ok, true);
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers['content-type'], expectedType);
      assert.equal(headRes.headers['content-length'], String(asset.body.byteLength));
      assert.equal(headRes.body.length, 0);
    }

    const unknownRes = invoke('GET', '/ui/masks/missing.js');
    assert.equal(unknownRes.ok, false);
    assert.equal(unknownRes.status, 0);
  });

  it('supports in-place moving, 8-handle resizing, hover cursors, and Load Configured in the canvas UI', async () => {
    // Verify: The /ui/masks app.js script lets users draw a box, move it in place by dragging its interior,
    // resize it via corner and edge handles with appropriate hover cursors and bounds clamping, and load
    // existing configured hints/masks for editing via the Load Configured button.
    const htmlAsset = getMaskUiAsset(MASK_UI_PATH);
    const scriptAsset = getMaskUiAsset(MASK_UI_SCRIPT_PATH);
    assert.ok(htmlAsset && scriptAsset);
    const html = htmlAsset.text;
    const uiScript = scriptAsset.text;
    assert.ok(html.includes('id="load-cfg-btn"'), 'HTML must provide a Load Configured button');
    assert.equal(html.includes('id="debug-off-btn"'), false, 'HTML must not render redundant Debug Off button');

    /**
     * Minimal in-memory DOM element stub for driving the self-contained /ui/masks script.
     *
     * @param {string} tag - HTML tag name.
     * @param {string} [id=''] - Element id.
     */
    const createEl = (tag, id = '') => {
      /** @type {Array<Record<string, unknown>>} */
      const children = [];
      let text = '';
      /** @type {Record<string, unknown>} */
      const el = {
        tagName: tag.toUpperCase(),
        id,
        value: '',
        get textContent() {
          return text;
        },
        set textContent(v) {
          text = String(v);
          if (text === '') {
            children.length = 0;
          }
        },
        className: '',
        disabled: false,
        selected: false,
        width: 1000,
        height: 500,
        style: {cursor: 'crosshair'},
        dataset: {},
        children,
        classList: {
          add() {},
          remove() {},
          toggle() {},
        },
        append(/** @type {Array<Record<string, unknown>>} */ ...nodes) {
          for (const node of nodes) {
            children.push(node);
            if (tag === 'select' && (node.selected || el.value === '')) {
              el.value = node.value;
            }
          }
        },
        setPointerCapture() {},
        getBoundingClientRect() {
          return {left: 0, top: 0, width: 1000, height: 500};
        },
        getContext() {
          return {
            fillStyle: '',
            strokeStyle: '',
            lineWidth: 1,
            font: '',
            save() {},
            restore() {},
            fillRect() {},
            strokeRect() {},
            beginPath() {},
            moveTo() {},
            lineTo() {},
            closePath() {},
            fill() {},
            stroke() {},
            arc() {},
            setLineDash() {},
            measureText(/** @type {string} */ t) {
              return {width: t.length * 8};
            },
            fillText() {},
            drawImage() {},
          };
        },
        select() {},
      };
      return el;
    };

    /** @type {Map<string, ReturnType<typeof createEl>>} */
    const byId = new Map();
    const knownIds = [
      'cam-select',
      'refresh-btn',
      'probe-btn',
      'debug-mode',
      'debug-ttl',
      'debug-apply-btn',
      'status-pill',
      'msg',
      'auth-bar',
      'auth-form',
      'token-input',
      'token-clear-btn',
      'canvas',
      'mode-box-btn',
      'mode-poly-btn',
      'load-cfg-btn',
      'clear-btn',
      'copy-btn',
      'box-list',
      'yaml-out',
    ];
    for (const id of knownIds) {
      byId.set(id, createEl(id === 'cam-select' || id === 'debug-mode' ? 'select' : 'div', id));
    }

    const mockApiPayload = {
      width: 1000,
      height: 500,
      cameras: [
        {
          name: 'play_mat_camera',
          title: 'Play Mat Camera',
          enabled: true,
          state: 'stable',
          debug_overlay: 'off',
          backends: ['onnx'],
          hints: [{id: 'living_tv', approx_box: [0.5, 0.2, 0.3, 0.4]}],
          masks: [
            {
              id: 'living_tv',
              target: 'tv',
              cover: 'black',
              frigate_mask: 'motion',
              backend: 'onnx',
              status: 'locked',
              score: 0.87,
              box: [0.52, 0.18, 0.31, 0.42],
            },
            {
              id: 'desk_laptop',
              target: 'laptop',
              cover: 'pixelate',
              frigate_mask: 'both',
              backend: 'onnx',
              status: 'locked',
              score: 0.74,
              box: [0.1, 0.6, 0.2, 0.2],
            },
          ],
        },
        {
          name: 'kids_room_camera',
          title: 'Kids Room Camera',
          enabled: false,
          state: null,
          debug_overlay: null,
          backends: [],
          hints: [],
          masks: [],
        },
      ],
    };

    const documentStub = {
      /** @type {Record<string, Array<(ev: Record<string, unknown>) => void>>} */
      _listeners: {},
      getElementById(/** @type {string} */ id) {
        return byId.get(id) || null;
      },
      createElement(/** @type {string} */ tag) {
        return createEl(tag);
      },
      addEventListener(/** @type {string} */ ev, /** @type {(e: Record<string, unknown>) => void} */ fn) {
        if (!this._listeners[ev]) {
          this._listeners[ev] = [];
        }
        this._listeners[ev].push(fn);
      },
      dispatchKey(/** @type {string} */ key) {
        for (const fn of this._listeners.keydown || []) {
          fn({key, target: {tagName: 'BODY'}, preventDefault() {}});
        }
      },
    };
    /** @type {Array<{url: string, opts: Record<string, unknown>|undefined}>} */
    const fetchCalls = [];
    const fetchStub = async (/** @type {string} */ url, /** @type {Record<string, unknown>|undefined} */ opts) => {
      fetchCalls.push({url, opts});
      if (url === '/api/masks') {
        return {ok: true, status: 200, json: async () => mockApiPayload};
      }
      if (url.endsWith('/debug')) {
        const body = opts && typeof opts.body === 'string' ? JSON.parse(opts.body) : {};
        return {ok: true, status: 200, json: async () => ({ok: true, mode: body.mode, ttl_secs: body.ttl_secs})};
      }
      return {ok: false, status: 503};
    };
    const sessionStorageStub = {
      getItem() {
        return '';
      },
      setItem() {},
      removeItem() {},
    };
    const urlStub = {
      createObjectURL() {
        return 'blob:mock';
      },
      revokeObjectURL() {},
    };
    const navigatorStub = {clipboard: {writeText: async () => {}}};

    const runner = new Function('document', 'fetch', 'sessionStorage', 'URL', 'Image', 'navigator', uiScript);
    runner(documentStub, fetchStub, sessionStorageStub, urlStub, class {}, navigatorStub);

    // Wait for initial async loadAll() microtasks to settle
    await new Promise((resolve) => setImmediate(resolve));

    const canvas = /** @type {Record<string, any>} */ (byId.get('canvas'));
    const yamlOut = /** @type {Record<string, any>} */ (byId.get('yaml-out'));
    const loadCfgBtn = /** @type {Record<string, any>} */ (byId.get('load-cfg-btn'));

    /**
     * Dispatches a synthetic pointer event at normalized canvas coordinates `(nx, ny)`.
     *
     * @param {'onpointerdown'|'onpointermove'|'onpointerup'} type - Event handler property.
     * @param {number} nx - Normalized X in `[0, 1]`.
     * @param {number} ny - Normalized Y in `[0, 1]`.
     */
    const ptr = (type, nx, ny) => {
      canvas[type]({clientX: nx * 1000, clientY: ny * 500, pointerId: 1});
    };

    // 1. Draw a new box at [0.200, 0.200, 0.300, 0.400]
    ptr('onpointerdown', 0.2, 0.2);
    ptr('onpointermove', 0.5, 0.6);
    ptr('onpointerup', 0.5, 0.6);
    assert.ok(yamlOut.value.includes('approx_box: [0.200, 0.200, 0.300, 0.400]'));

    // 2. Hover interior shows move cursor; drag interior by (+0.1, +0.1) moves box in place preserving size
    ptr('onpointermove', 0.35, 0.4);
    assert.equal(canvas.style.cursor, 'move');
    ptr('onpointerdown', 0.35, 0.4);
    ptr('onpointermove', 0.45, 0.5);
    ptr('onpointerup', 0.45, 0.5);
    assert.ok(
      yamlOut.value.includes('approx_box: [0.300, 0.300, 0.300, 0.400]'),
      'Moving box interior must shift position while preserving width and height; got:\n' + yamlOut.value
    );

    // 3. Hover SE corner shows nwse-resize cursor; drag SE corner to (0.7, 0.8) resizes box in place
    ptr('onpointermove', 0.6, 0.7);
    assert.equal(canvas.style.cursor, 'nwse-resize');
    ptr('onpointerdown', 0.6, 0.7);
    ptr('onpointermove', 0.7, 0.8);
    ptr('onpointerup', 0.7, 0.8);
    assert.ok(
      yamlOut.value.includes('approx_box: [0.300, 0.300, 0.400, 0.500]'),
      'Resizing SE corner must expand width/height in place; got:\n' + yamlOut.value
    );

    // 4. Hover N edge shows ns-resize cursor; drag N edge down from 0.3 to 0.4 trims top edge in place
    ptr('onpointermove', 0.5, 0.3);
    assert.equal(canvas.style.cursor, 'ns-resize');
    ptr('onpointerdown', 0.5, 0.3);
    ptr('onpointermove', 0.5, 0.4);
    ptr('onpointerup', 0.5, 0.4);
    assert.ok(
      yamlOut.value.includes('approx_box: [0.300, 0.400, 0.400, 0.400]'),
      'Resizing N edge must move top edge without creating a second box; got:\n' + yamlOut.value
    );

    // 5. Clicking Load Configured populates editable boxes from camera hints + active masks
    assert.equal(loadCfgBtn.disabled, false);
    loadCfgBtn.onclick();
    assert.ok(yamlOut.value.includes('id: living_tv'), 'Must load configured hint id');
    assert.ok(yamlOut.value.includes('target: tv'), 'Must preserve configured target from active mask');
    assert.ok(yamlOut.value.includes('approx_box: [0.500, 0.200, 0.300, 0.400]'), 'Must load hint approx_box');
    assert.ok(yamlOut.value.includes('cover: black'), 'Must preserve configured cover');
    assert.ok(yamlOut.value.includes('frigate_mask: motion'), 'Must preserve configured frigate_mask');
    assert.ok(yamlOut.value.includes('id: desk_laptop'), 'Must also load active masks without an approx_box hint');
    assert.ok(yamlOut.value.includes('approx_box: [0.100, 0.600, 0.200, 0.200]'), 'Must use active box fallback');

    // 6. Switching cameras must isolate drawn boxes per camera (never leak another camera's masks)
    const camSelect = /** @type {Record<string, any>} */ (byId.get('cam-select'));
    const boxList = /** @type {Record<string, any>} */ (byId.get('box-list'));
    camSelect.value = 'kids_room_camera';
    camSelect.onchange();
    assert.equal(loadCfgBtn.disabled, true, 'Camera without configured hints/masks must disable Load Configured');
    assert.ok(yamlOut.value.startsWith('privacy_masks: []'), 'Switching cameras must not show previous camera masks');
    assert.equal(boxList.children.length, 0, 'Box list must be empty for a camera with no drawn masks');
    ptr('onpointermove', 0.6, 0.35);
    assert.equal(canvas.style.cursor, 'crosshair', 'Hidden boxes from other cameras must not be hit-testable');

    // Drawing on kids_room_camera stays scoped to kids_room_camera, and switching back restores play_mat_camera boxes
    ptr('onpointerdown', 0.1, 0.1);
    ptr('onpointermove', 0.3, 0.3);
    ptr('onpointerup', 0.3, 0.3);
    assert.ok(yamlOut.value.includes('id: mask_1'));
    assert.ok(yamlOut.value.includes('approx_box: [0.100, 0.100, 0.200, 0.200]'));
    assert.equal(yamlOut.value.includes('living_tv'), false);

    camSelect.value = 'play_mat_camera';
    camSelect.onchange();
    assert.ok(yamlOut.value.includes('id: living_tv'), 'Switching back must restore this camera drawn boxes');
    assert.equal(yamlOut.value.includes('id: mask_1'), false, 'Other camera drawn boxes must stay hidden');

    // 7. Every drawn-box card must wrap its 5 inputs/selects in labeled <label class="field"> elements
    const firstCard = /** @type {Record<string, any>} */ (boxList.children[0]);
    assert.ok(firstCard, 'Expected at least one rendered mask card');
    const fieldLabels = firstCard.children
      .filter((/** @type {Record<string, any>} */ node) => node.tagName === 'LABEL' && node.className === 'field')
      .map((/** @type {Record<string, any>} */ node) => node.children[0]?.textContent);
    assert.deepEqual(
      fieldLabels,
      ['Mask ID', 'Target', 'Detector', 'Cover Style', 'Frigate Mask'],
      'Each box editor card must display clear labels above all five controls'
    );

    // 8. Single Debug dropdown + Apply Debug disables TTL on "off" and sends ttl_secs: 0 when applying "off"
    const debugMode = /** @type {Record<string, any>} */ (byId.get('debug-mode'));
    const debugTtl = /** @type {Record<string, any>} */ (byId.get('debug-ttl'));
    const debugApplyBtn = /** @type {Record<string, any>} */ (byId.get('debug-apply-btn'));
    debugTtl.value = '600';
    debugMode.value = 'off';
    debugMode.onchange();
    assert.equal(debugTtl.disabled, true, 'TTL input must be disabled when debug mode is "off"');
    await debugApplyBtn.onclick();
    const offPost = fetchCalls.find((call) => call.url.endsWith('/debug'));
    assert.ok(offPost, 'Apply Debug must POST /api/masks/:cam/debug');
    assert.deepEqual(JSON.parse(String(offPost.opts?.body)), {mode: 'off', ttl_secs: 0});

    debugMode.value = 'outline';
    debugMode.onchange();
    assert.equal(debugTtl.disabled, false, 'TTL input must re-enable when debug mode is active');
  });

  it('supports Box | Polygon toggle, N-point polygon drawing, editing, and polygon Load Configured', async () => {
    // Verify: Polygon mode places >= 3 vertices, closes via first-vertex click/dblclick/Enter, cancels via Escape,
    // drags vertices & interior in place, inserts vertex on edge dblclick, removes via Alt/right-click (> 3 pts),
    // loads configured polygon hints as polygons, and emits polygon: [[x1, y1], ...] YAML.
    const htmlAsset = getMaskUiAsset(MASK_UI_PATH);
    const scriptAsset = getMaskUiAsset(MASK_UI_SCRIPT_PATH);
    assert.ok(htmlAsset && scriptAsset);
    const html = htmlAsset.text;
    const uiScript = scriptAsset.text;
    assert.ok(html.includes('id="mode-box-btn"'), 'HTML must provide Box mode toggle');
    assert.ok(html.includes('id="mode-poly-btn"'), 'HTML must provide Polygon mode toggle');

    /**
     * @param {string} tag
     * @param {string} [id='']
     */
    const createEl = (tag, id = '') => {
      /** @type {Array<Record<string, unknown>>} */
      const children = [];
      let text = '';
      /** @type {Record<string, unknown>} */
      const el = {
        tagName: tag.toUpperCase(),
        id,
        value: '',
        get textContent() {
          return text;
        },
        set textContent(v) {
          text = String(v);
          if (text === '') {
            children.length = 0;
          }
        },
        className: '',
        disabled: false,
        selected: false,
        width: 1000,
        height: 500,
        style: {cursor: 'crosshair'},
        dataset: {},
        children,
        classList: {
          add() {},
          remove() {},
          toggle() {},
        },
        append(/** @type {Array<Record<string, unknown>>} */ ...nodes) {
          for (const node of nodes) {
            children.push(node);
            if (tag === 'select' && (node.selected || el.value === '')) {
              el.value = node.value;
            }
          }
        },
        setPointerCapture() {},
        getBoundingClientRect() {
          return {left: 0, top: 0, width: 1000, height: 500};
        },
        getContext() {
          return {
            fillStyle: '',
            strokeStyle: '',
            lineWidth: 1,
            font: '',
            save() {},
            restore() {},
            fillRect() {},
            strokeRect() {},
            beginPath() {},
            moveTo() {},
            lineTo() {},
            closePath() {},
            fill() {},
            stroke() {},
            arc() {},
            setLineDash() {},
            measureText(/** @type {string} */ t) {
              return {width: t.length * 8};
            },
            fillText() {},
            drawImage() {},
          };
        },
        select() {},
      };
      return el;
    };

    /** @type {Map<string, ReturnType<typeof createEl>>} */
    const byId = new Map();
    for (const id of [
      'cam-select',
      'refresh-btn',
      'probe-btn',
      'debug-mode',
      'debug-ttl',
      'debug-apply-btn',
      'status-pill',
      'msg',
      'auth-bar',
      'auth-form',
      'token-input',
      'token-clear-btn',
      'canvas',
      'mode-box-btn',
      'mode-poly-btn',
      'load-cfg-btn',
      'clear-btn',
      'copy-btn',
      'box-list',
      'yaml-out',
    ]) {
      byId.set(id, createEl(id === 'cam-select' || id === 'debug-mode' ? 'select' : 'div', id));
    }

    const mockPayload = {
      width: 1000,
      height: 500,
      cameras: [
        {
          name: 'poly_editor_cam',
          title: 'Poly Editor Cam',
          enabled: true,
          state: 'stable',
          debug_overlay: 'off',
          backends: ['static'],
          hints: [
            {
              id: 'angled_window',
              approx_box: [0.1, 0.1, 0.3, 0.3],
              polygon: [
                [0.1, 0.1],
                [0.4, 0.15],
                [0.35, 0.4],
                [0.1, 0.35],
              ],
            },
            {id: 'plain_box', approx_box: [0.6, 0.6, 0.2, 0.2]},
          ],
          masks: [
            {
              id: 'angled_window',
              target: 'region',
              cover: 'black',
              frigate_mask: 'motion',
              backend: 'static',
              status: 'locked',
              score: 1,
              box: [0.1, 0.1, 0.3, 0.3],
              polygon: [
                [0.1, 0.1],
                [0.4, 0.15],
                [0.35, 0.4],
                [0.1, 0.35],
              ],
            },
            {
              id: 'plain_box',
              target: 'region',
              cover: 'frost',
              frigate_mask: 'none',
              backend: 'static',
              status: 'locked',
              score: 1,
              box: [0.6, 0.6, 0.2, 0.2],
              polygon: [
                [0.6, 0.6],
                [0.6, 0.8],
                [0.8, 0.8],
                [0.8, 0.6],
              ],
            },
          ],
        },
      ],
    };

    const documentStub = {
      /** @type {Record<string, Array<(ev: Record<string, unknown>) => void>>} */
      _listeners: {},
      getElementById(/** @type {string} */ id) {
        return byId.get(id) || null;
      },
      createElement(/** @type {string} */ tag) {
        return createEl(tag);
      },
      addEventListener(/** @type {string} */ ev, /** @type {(e: Record<string, unknown>) => void} */ fn) {
        if (!this._listeners[ev]) {
          this._listeners[ev] = [];
        }
        this._listeners[ev].push(fn);
      },
      dispatchKey(/** @type {string} */ key) {
        for (const fn of this._listeners.keydown || []) {
          fn({key, target: {tagName: 'BODY'}, preventDefault() {}});
        }
      },
    };
    const fetchStub = async (/** @type {string} */ url) =>
      url === '/api/masks' ? {ok: true, status: 200, json: async () => mockPayload} : {ok: false, status: 503};
    const sessionStorageStub = {getItem: () => '', setItem() {}, removeItem() {}};
    const urlStub = {createObjectURL: () => 'blob:mock', revokeObjectURL() {}};
    const navigatorStub = {clipboard: {writeText: async () => {}}};

    const runner = new Function('document', 'fetch', 'sessionStorage', 'URL', 'Image', 'navigator', uiScript);
    runner(documentStub, fetchStub, sessionStorageStub, urlStub, class {}, navigatorStub);
    await new Promise((resolve) => setImmediate(resolve));

    const canvas = /** @type {Record<string, any>} */ (byId.get('canvas'));
    const yamlOut = /** @type {Record<string, any>} */ (byId.get('yaml-out'));
    const modePolyBtn = /** @type {Record<string, any>} */ (byId.get('mode-poly-btn'));
    const loadCfgBtn = /** @type {Record<string, any>} */ (byId.get('load-cfg-btn'));

    /**
     * @param {string} type
     * @param {number} nx
     * @param {number} ny
     * @param {Record<string, unknown>} [extra={}]
     */
    const fire = (type, nx, ny, extra = {}) => {
      canvas[type]({
        clientX: nx * 1000,
        clientY: ny * 500,
        pointerId: 1,
        button: 0,
        altKey: false,
        preventDefault() {},
        ...extra,
      });
    };

    // 1. Switch to Polygon mode, place 2 points, press Escape -> cancelled with 0 masks
    modePolyBtn.onclick();
    fire('onpointerdown', 0.1, 0.1);
    fire('onpointerup', 0.1, 0.1);
    fire('onpointerdown', 0.4, 0.1);
    fire('onpointerup', 0.4, 0.1);
    documentStub.dispatchKey('Escape');
    assert.ok(yamlOut.value.startsWith('privacy_masks: []'), 'Escape must cancel in-progress polygon');

    // 2. Place 4 points and close by clicking near first point -> emits polygon YAML
    fire('onpointerdown', 0.2, 0.2);
    fire('onpointerup', 0.2, 0.2);
    fire('onpointerdown', 0.5, 0.2);
    fire('onpointerup', 0.5, 0.2);
    fire('onpointerdown', 0.5, 0.6);
    fire('onpointerup', 0.5, 0.6);
    fire('onpointerdown', 0.2, 0.6);
    fire('onpointerup', 0.2, 0.6);
    fire('onpointerdown', 0.202, 0.202);
    fire('onpointerup', 0.202, 0.202);
    assert.ok(
      yamlOut.value.includes('polygon: [[0.200, 0.200], [0.500, 0.200], [0.500, 0.600], [0.200, 0.600]]'),
      'Closing polygon near vertex 0 must emit 4-point polygon YAML; got:\n' + yamlOut.value
    );

    // 3. Drag vertex 1 from (0.5, 0.2) to (0.6, 0.25)
    fire('onpointerdown', 0.5, 0.2);
    fire('onpointermove', 0.6, 0.25);
    fire('onpointerup', 0.6, 0.25);
    assert.ok(
      yamlOut.value.includes('[0.600, 0.250]'),
      'Dragging vertex handle must move that corner in place; got:\n' + yamlOut.value
    );

    // 4. Drag polygon interior by (+0.1, +0.1) moves whole shape
    fire('onpointerdown', 0.35, 0.4);
    fire('onpointermove', 0.45, 0.5);
    fire('onpointerup', 0.45, 0.5);
    assert.ok(
      yamlOut.value.includes('polygon: [[0.300, 0.300], [0.700, 0.350], [0.600, 0.700], [0.300, 0.700]]'),
      'Dragging interior must translate all vertices; got:\n' + yamlOut.value
    );

    // 5. Double-click bottom edge midpoint (0.45, 0.70) inserts 5th vertex
    fire('ondblclick', 0.45, 0.7);
    assert.ok(
      yamlOut.value.includes('[0.450, 0.700]'),
      'Double-clicking polygon edge must insert a new vertex; got:\n' + yamlOut.value
    );

    // 6. Alt+click inserted vertex removes it back to 4 vertices
    fire('onpointerdown', 0.45, 0.7, {altKey: true});
    fire('onpointerup', 0.45, 0.7, {altKey: true});
    assert.equal(
      yamlOut.value.includes('[0.450, 0.700]'),
      false,
      'Alt+clicking a vertex (> 3 pts) must remove it; got:\n' + yamlOut.value
    );

    // 7. Enter closes a 3-point triangle draft
    fire('onpointerdown', 0.05, 0.05);
    fire('onpointerup', 0.05, 0.05);
    fire('onpointerdown', 0.15, 0.05);
    fire('onpointerup', 0.15, 0.05);
    fire('onpointerdown', 0.05, 0.15);
    fire('onpointerup', 0.05, 0.15);
    documentStub.dispatchKey('Enter');
    assert.ok(
      yamlOut.value.includes('polygon: [[0.050, 0.050], [0.150, 0.050], [0.050, 0.150]]'),
      'Enter must close >= 3-vertex polygon draft; got:\n' + yamlOut.value
    );

    // 8. Load Configured restores polygon hints as polygon and approx_box-only hints as box
    loadCfgBtn.onclick();
    assert.ok(
      yamlOut.value.includes('polygon: [[0.100, 0.100], [0.400, 0.150], [0.350, 0.400], [0.100, 0.350]]'),
      'Load Configured must load configured polygon masks as polygons; got:\n' + yamlOut.value
    );
    assert.ok(
      yamlOut.value.includes('approx_box: [0.600, 0.600, 0.200, 0.200]'),
      'Load Configured must load approx_box-only masks as boxes; got:\n' + yamlOut.value
    );
  });

  it('displays masks count, Frigate sync, debug TTL, PROBING state, and keeps action feedback in msg', async () => {
    // Verify: status pill renders applied mask counts, grace/cleared breakdown, debug TTL, Frigate sync state,
    // and in-flight PROBING state; msg shows Ready (without period) and preserves Probe/Debug feedback after reload.
    const htmlAsset = getMaskUiAsset(MASK_UI_PATH);
    const scriptAsset = getMaskUiAsset(MASK_UI_SCRIPT_PATH);
    assert.ok(htmlAsset && scriptAsset);
    const html = htmlAsset.text;
    const uiScript = scriptAsset.text;

    /**
     * @param {string} tag
     * @param {string} [id='']
     * @returns {Record<string, any>}
     */
    const mkEl = (tag, id = '') => ({
      tagName: tag.toUpperCase(),
      id,
      value: '',
      textContent: '',
      className: '',
      disabled: false,
      style: {},
      /** @type {unknown[]} */
      children: [],
      classList: {add() {}, remove() {}, toggle() {}},
      append(/** @type {unknown[]} */ ...nodes) {
        this.children.push(...nodes);
      },
      getContext: () => ({
        save() {},
        restore() {},
        setLineDash() {},
        fillRect() {},
        strokeRect() {},
        fillText() {},
        drawImage() {},
        beginPath() {},
        moveTo() {},
        lineTo() {},
        closePath() {},
        arc() {},
        fill() {},
        stroke() {},
        measureText: (/** @type {string} */ s) => ({width: s.length * 8}),
      }),
      getBoundingClientRect: () => ({left: 0, top: 0, width: 1280, height: 720}),
      setPointerCapture() {},
    });

    const elements = new Map([
      ['cam-select', mkEl('select', 'cam-select')],
      ['refresh-btn', mkEl('button', 'refresh-btn')],
      ['probe-btn', mkEl('button', 'probe-btn')],
      ['auto-probe-toggle', Object.assign(mkEl('input', 'auto-probe-toggle'), {checked: false})],
      ['auto-probe-interval', Object.assign(mkEl('select', 'auto-probe-interval'), {value: '3000'})],
      ['debug-mode', mkEl('select', 'debug-mode')],
      ['debug-ttl', mkEl('input', 'debug-ttl')],
      ['debug-apply-btn', mkEl('button', 'debug-apply-btn')],
      ['status-pill', mkEl('span', 'status-pill')],
      ['msg', mkEl('div', 'msg')],
      ['auth-bar', mkEl('section', 'auth-bar')],
      ['auth-form', mkEl('form', 'auth-form')],
      ['token-input', mkEl('input', 'token-input')],
      ['token-clear-btn', mkEl('button', 'token-clear-btn')],
      ['canvas', Object.assign(mkEl('canvas', 'canvas'), {width: 1280, height: 720})],
      ['mode-box-btn', mkEl('button', 'mode-box-btn')],
      ['mode-poly-btn', mkEl('button', 'mode-poly-btn')],
      ['load-cfg-btn', mkEl('button', 'load-cfg-btn')],
      ['clear-btn', mkEl('button', 'clear-btn')],
      ['copy-btn', mkEl('button', 'copy-btn')],
      ['box-list', mkEl('div', 'box-list')],
      ['yaml-out', mkEl('textarea', 'yaml-out')],
    ]);
    const pill = /** @type {Record<string, any>} */ (elements.get('status-pill'));
    const msgEl = /** @type {Record<string, any>} */ (elements.get('msg'));
    const probeBtn = /** @type {Record<string, any>} */ (elements.get('probe-btn'));
    const debugMode = /** @type {Record<string, any>} */ (elements.get('debug-mode'));
    const debugTtl = /** @type {Record<string, any>} */ (elements.get('debug-ttl'));
    const debugApplyBtn = /** @type {Record<string, any>} */ (elements.get('debug-apply-btn'));
    debugTtl.value = '120';

    /** @type {(() => void)|null} */
    let releaseProbe = null;
    let camPayload = {
      name: 'living_room',
      title: 'Living Room',
      enabled: true,
      state: 'stable',
      settling_remaining_secs: 0,
      backends: ['onnx'],
      debug_overlay: 'outline',
      debug_ttl_remaining_secs: 120,
      frigate_sync: {
        connected: true,
        configured_count: 2,
        motion_count: 1,
        objects_count: 1,
        synced: true,
        last_push_at: 1000,
      },
      hints: [{id: 'tv', approx_box: [0.5, 0.2, 0.3, 0.25]}],
      mask_states: [
        {id: 'tv', status: 'locked', miss_count: 0, instance_count: 1},
        {id: 'lamp', status: 'cleared', miss_count: 3, instance_count: 0},
      ],
      masks: [{id: 'tv', target: 'tv', score: 0.88, backend: 'onnx', status: 'locked', box: [0.5, 0.2, 0.3, 0.25]}],
    };

    const documentStub = {
      getElementById: (/** @type {string} */ id) => elements.get(id) || null,
      createElement: (/** @type {string} */ tag) => mkEl(tag),
      addEventListener() {},
    };
    const fetchStub = async (/** @type {string} */ url) => {
      if (url === '/api/masks') {
        return {ok: true, status: 200, json: async () => ({width: 1280, height: 720, cameras: [camPayload]})};
      }
      if (url.endsWith('/probe')) {
        await new Promise((resolve) => {
          releaseProbe = () => resolve(undefined);
        });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            state: 'stable',
            boxes_changed: false,
            masks: [],
            top_scores: {tv: 0.27},
          }),
        };
      }
      if (url.endsWith('/debug')) {
        camPayload = {...camPayload, debug_overlay: 'grid', debug_ttl_remaining_secs: 120};
        return {ok: true, status: 200, json: async () => ({ok: true, mode: 'grid', ttl_secs: 120})};
      }
      return {ok: false, status: 503};
    };

    const runner = new Function('document', 'fetch', 'sessionStorage', 'URL', 'Image', 'navigator', uiScript);
    runner(
      documentStub,
      fetchStub,
      {getItem: () => '', setItem() {}, removeItem() {}},
      {createObjectURL: () => 'blob:mock', revokeObjectURL() {}},
      class {},
      {clipboard: {writeText: async () => {}}}
    );
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(html.includes('class="legend"'), true, 'HTML must include colored canvas legend');
    assert.equal(html.includes('class="sw sw-y"'), true, 'Legend must include yellow swatch');
    assert.equal(html.includes('class="sw sw-s"'), true, 'Legend must include slate dashed swatch');
    assert.equal(html.includes('class="sw sw-c"'), true, 'Legend must include cyan swatch');

    assert.equal(msgEl.textContent, 'Ready', 'Initial msg must be Ready without trailing period');
    assert.ok(pill.textContent.includes('STABLE'), 'Pill must show STABLE state; got: ' + pill.textContent);
    assert.ok(pill.textContent.includes('masks=1/2 (1 cleared)'), 'Pill must show applied & cleared masks');
    assert.ok(pill.textContent.includes('frigate=synced (1 motion, 1 objects)'), 'Pill must show Frigate sync counts');
    assert.ok(pill.textContent.includes('debug=outline (120s)'), 'Pill must show debug overlay with remaining TTL');

    // Trigger Probe Now: pill shows PROBING while in-flight, and result msg stays visible after loadAll()
    const probeTask = probeBtn.onclick();
    assert.ok(pill.textContent.includes('PROBING'), 'Pill must show PROBING while probe is in-flight');
    assert.equal(probeBtn.disabled, true, 'Probe button must disable while probe is in-flight');
    assert.ok(releaseProbe);
    const triggerProbeDone = /** @type {() => void} */ (releaseProbe);
    triggerProbeDone();
    await probeTask;
    assert.equal(probeBtn.disabled, false, 'Probe button must re-enable after probe finishes');
    assert.ok(
      msgEl.textContent.includes('Probe complete') && msgEl.textContent.includes('best tv=0.27'),
      'Probe result message must remain visible with best candidate score; got: ' + msgEl.textContent
    );

    // Apply Debug: result message stays visible after reload and pill updates TTL
    debugMode.value = 'grid';
    await debugApplyBtn.onclick();
    assert.ok(
      msgEl.textContent.includes('Debug overlay set to grid'),
      'Debug update message must remain visible after reload; got: ' + msgEl.textContent
    );
    assert.ok(pill.textContent.includes('debug=grid (120s)'), 'Pill must reflect updated debug mode and TTL');
  });

  it('provides grid toggle, target hints/datalist, unified coords, Frigate debug panel, and card scroll', async () => {
    // Verify: Polygon defaults to target=tv, target datalist & ? help tooltips exist on all 4 fields, grid toggle
    // defaults to checked and draws/hides 0.1..0.9 grid, Frigate debug controls live below canvas preview (not in
    // header), right YAML dock is stationary below scrollable mask list, canvas selection scrolls card into view,
    // and Box/Polygon share unified bold title + full coordinates display.
    const htmlAsset = getMaskUiAsset(MASK_UI_PATH);
    const cssAsset = getMaskUiAsset(MASK_UI_STYLES_PATH);
    const scriptAsset = getMaskUiAsset(MASK_UI_SCRIPT_PATH);
    assert.ok(htmlAsset && cssAsset && scriptAsset);
    const html = htmlAsset.text;
    const css = cssAsset.text;
    const uiScript = scriptAsset.text;

    // Layout & static HTML / CSS checks
    const headerMatch = /<header>([\s\S]*?)<\/header>/.exec(html);
    assert.ok(headerMatch && headerMatch[1]);
    assert.equal(headerMatch[1].includes('id="debug-mode"'), false, 'Debug controls must move out of top header');
    assert.ok(html.includes('class="debug-panel"'), 'Frigate debug controls must sit in dedicated preview sub-panel');
    assert.ok(html.includes('id="grid-toggle"') && html.includes('checked'), 'Grid toggle must be checked by default');
    assert.ok(html.includes('<datalist id="target-options">'), 'Target must provide <datalist id="target-options">');
    assert.ok(headerMatch[1].includes('id="auto-probe-toggle"'), 'Header must include Auto probe checkbox');
    assert.ok(headerMatch[1].includes('id="auto-probe-interval"'), 'Header must include Auto probe interval select');
    assert.ok(html.includes('class="yaml-dock"'), 'YAML snippet must sit in stationary bottom dock');
    assert.ok(css.includes('align-items: stretch'), 'Grid must stretch right panel to match preview height');
    assert.ok(css.includes('contain: size'), 'Desktop right panel must match preview height without expanding row');
    assert.ok(html.includes('id="yaml-code"'), 'YAML syntax-highlighted code box must exist');
    assert.ok(html.includes('id="toast"'), 'Floating toast pop-up element must exist');
    assert.ok(
      css.includes('.toast {') && css.includes('position: fixed;') && css.includes('top: 24px;'),
      'Toast must appear cleanly below header border'
    );
    assert.ok(
      css.includes('background: var(--accent);') && css.includes('color: #0f172a;'),
      'Toast must use high-contrast accent yellow'
    );
    assert.ok(html.includes('class="sw sw-o"'), 'Legend must include orange dashed swatch for sub-threshold candidate');

    /** @type {string[]} */
    const drawnTexts = [];
    /** @type {number[]} */
    const scrolledCardIndices = [];

    /**
     * @param {string} tag
     * @param {string} [id='']
     * @returns {Record<string, any>}
     */
    const mkEl = (tag, id = '') => {
      /** @type {Record<string, any>[]} */
      const children = [];
      let text = '';
      /** @type {Record<string, any>} */
      const el = {
        tagName: tag.toUpperCase(),
        id,
        value: '',
        checked: id === 'grid-toggle',
        title: '',
        get textContent() {
          return text;
        },
        set textContent(v) {
          text = String(v);
          if (text === '') {
            children.length = 0;
          }
        },
        className: '',
        disabled: false,
        style: {},
        children,
        classList: (() => {
          /** @type {Set<string>} */
          const set = new Set();
          return {
            add(/** @type {string} */ c) {
              set.add(c);
            },
            remove(/** @type {string} */ c) {
              set.delete(c);
            },
            toggle(/** @type {string} */ c, /** @type {boolean} */ force) {
              if (force === undefined ? !set.has(c) : force) {
                set.add(c);
              } else {
                set.delete(c);
              }
            },
            contains(/** @type {string} */ c) {
              return set.has(c);
            },
          };
        })(),
        setAttribute(/** @type {string} */ k, /** @type {string} */ v) {
          this[k] = v;
        },
        append(/** @type {Record<string, any>[]} */ ...nodes) {
          this.children.push(...nodes);
        },
        scrollIntoView() {
          const boxListEl = elements.get('box-list');
          if (boxListEl) {
            const idx = boxListEl.children.indexOf(el);
            if (idx >= 0) {
              scrolledCardIndices.push(idx);
            }
          }
        },
        getContext: () => ({
          save() {},
          restore() {},
          setLineDash() {},
          fillRect() {},
          strokeRect() {},
          fillText(/** @type {string} */ t) {
            drawnTexts.push(String(t));
          },
          drawImage() {},
          beginPath() {},
          moveTo() {},
          lineTo() {},
          closePath() {},
          arc() {},
          fill() {},
          stroke() {},
          measureText: (/** @type {string} */ s) => ({width: s.length * 8}),
        }),
        getBoundingClientRect: () => ({left: 0, top: 0, width: 1000, height: 500}),
        setPointerCapture() {},
      };
      return el;
    };

    const elements = new Map([
      ['cam-select', mkEl('select', 'cam-select')],
      ['refresh-btn', mkEl('button', 'refresh-btn')],
      ['probe-btn', mkEl('button', 'probe-btn')],
      ['auto-probe-toggle', Object.assign(mkEl('input', 'auto-probe-toggle'), {checked: false})],
      ['auto-probe-interval', Object.assign(mkEl('select', 'auto-probe-interval'), {value: '3000'})],
      ['debug-mode', mkEl('select', 'debug-mode')],
      ['debug-ttl', mkEl('input', 'debug-ttl')],
      ['debug-apply-btn', mkEl('button', 'debug-apply-btn')],
      ['status-pill', mkEl('span', 'status-pill')],
      ['msg', mkEl('div', 'msg')],
      ['auth-bar', mkEl('section', 'auth-bar')],
      ['auth-form', mkEl('form', 'auth-form')],
      ['token-input', mkEl('input', 'token-input')],
      ['token-clear-btn', mkEl('button', 'token-clear-btn')],
      ['canvas', Object.assign(mkEl('canvas', 'canvas'), {width: 1000, height: 500})],
      ['mode-box-btn', mkEl('button', 'mode-box-btn')],
      ['mode-poly-btn', mkEl('button', 'mode-poly-btn')],
      ['grid-toggle', mkEl('input', 'grid-toggle')],
      ['cursor-coord', mkEl('span', 'cursor-coord')],
      ['load-cfg-btn', mkEl('button', 'load-cfg-btn')],
      ['clear-btn', mkEl('button', 'clear-btn')],
      ['copy-btn', mkEl('button', 'copy-btn')],
      ['box-list', mkEl('div', 'box-list')],
      ['yaml-out', mkEl('textarea', 'yaml-out')],
      ['yaml-code', mkEl('pre', 'yaml-code')],
      ['toast', mkEl('div', 'toast')],
    ]);
    const canvas = /** @type {Record<string, any>} */ (elements.get('canvas'));
    const autoProbeToggle = /** @type {Record<string, any>} */ (elements.get('auto-probe-toggle'));
    const autoProbeInterval = /** @type {Record<string, any>} */ (elements.get('auto-probe-interval'));
    const modePolyBtn = /** @type {Record<string, any>} */ (elements.get('mode-poly-btn'));
    const gridToggle = /** @type {Record<string, any>} */ (elements.get('grid-toggle'));
    const cursorCoord = /** @type {Record<string, any>} */ (elements.get('cursor-coord'));
    const boxList = /** @type {Record<string, any>} */ (elements.get('box-list'));
    const yamlOut = /** @type {Record<string, any>} */ (elements.get('yaml-out'));
    const yamlCode = /** @type {Record<string, any>} */ (elements.get('yaml-code'));
    const copyBtn = /** @type {Record<string, any>} */ (elements.get('copy-btn'));
    const refreshBtn = /** @type {Record<string, any>} */ (elements.get('refresh-btn'));
    const probeBtn = /** @type {Record<string, any>} */ (elements.get('probe-btn'));
    const clearBtn = /** @type {Record<string, any>} */ (elements.get('clear-btn'));
    const toastEl = /** @type {Record<string, any>} */ (elements.get('toast'));

    const documentStub = {
      getElementById: (/** @type {string} */ id) => elements.get(id) || null,
      createElement: (/** @type {string} */ tag) => mkEl(tag),
      addEventListener() {},
    };
    /** @type {string[]} */
    const probeUrls = [];
    const fetchStub = async (/** @type {string} */ url, /** @type {{ method?: string }} */ opts = {}) => {
      if (url.endsWith('/probe') && opts.method === 'POST') {
        probeUrls.push(url);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            state: 'stable',
            masks: [],
            boxes_changed: false,
            top_scores: {tv: 0.27},
          }),
        };
      }
      if (url === '/api/masks') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            width: 1000,
            height: 500,
            cameras: [
              {
                name: 'cam_a',
                title: 'Cam A',
                enabled: true,
                state: 'stable',
                backends: ['onnx'],
                debug_overlay: 'off',
                hints: [],
                mask_states: [],
                masks: [],
                candidates: [
                  {
                    id: 'mask_tv',
                    target: 'tv',
                    backend: 'onnx',
                    box: [0.2, 0.2, 0.3, 0.25],
                    polygon: [
                      [0.2, 0.2],
                      [0.2, 0.45],
                      [0.5, 0.45],
                      [0.5, 0.2],
                    ],
                    score: 0.27,
                    min_confidence: 0.4,
                  },
                ],
              },
            ],
          }),
        };
      }
      return {ok: false, status: 503};
    };

    /** @type {Array<{ id: number, fn: () => void, ms: number, cleared: boolean }>} */
    const intervals = [];
    const setIntervalStub = (/** @type {() => void} */ fn, /** @type {number} */ ms) => {
      const entry = {id: intervals.length + 1, fn, ms, cleared: false};
      intervals.push(entry);
      return entry.id;
    };
    const clearIntervalStub = (/** @type {number} */ id) => {
      const entry = intervals.find((x) => x.id === id);
      if (entry) {
        entry.cleared = true;
      }
    };

    /** @type {Array<{ id: number, fn: () => void, ms: number, cleared: boolean }>} */
    const timeouts = [];
    const setTimeoutStub = (/** @type {() => void} */ fn, /** @type {number} */ ms) => {
      const entry = {id: timeouts.length + 1, fn, ms, cleared: false};
      timeouts.push(entry);
      return entry.id;
    };
    const clearTimeoutStub = (/** @type {number} */ id) => {
      const entry = timeouts.find((x) => x.id === id);
      if (entry) {
        entry.cleared = true;
      }
    };

    const runner = new Function(
      'document',
      'fetch',
      'sessionStorage',
      'URL',
      'Image',
      'navigator',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
      uiScript
    );
    runner(
      documentStub,
      fetchStub,
      {getItem: () => '', setItem() {}, removeItem() {}},
      {createObjectURL: () => 'blob:mock', revokeObjectURL() {}},
      class {},
      {clipboard: {writeText: async () => {}}},
      setIntervalStub,
      clearIntervalStub,
      setTimeoutStub,
      clearTimeoutStub
    );
    await new Promise((resolve) => setImmediate(resolve));

    // Grid is drawn by default (0.1..0.9 labels) and hidden when unchecked
    assert.ok(drawnTexts.includes('0.1') && drawnTexts.includes('0.9'), 'Grid labels must draw when checked');
    assert.ok(
      drawnTexts.some((t) => t.includes('cand:mask_tv') && t.includes('0.27') && t.includes('0.40')),
      'Canvas must draw sub-threshold candidate label; got: ' + drawnTexts.join(', ')
    );
    drawnTexts.length = 0;
    gridToggle.checked = false;
    gridToggle.onchange();
    assert.equal(drawnTexts.includes('0.1'), false, 'Grid labels must hide when unchecked');

    const fire = (/** @type {string} */ type, /** @type {number} */ nx, /** @type {number} */ ny) => {
      canvas[type]({clientX: nx * 1000, clientY: ny * 500, pointerId: 1, button: 0, preventDefault() {}});
    };

    // Hover updates cursor coordinate chip
    fire('onpointermove', 0.25, 0.5);
    assert.ok(cursorCoord.textContent.includes('0.250') && cursorCoord.textContent.includes('0.500'));

    // Draw Box #1
    fire('onpointerdown', 0.1, 0.1);
    fire('onpointermove', 0.3, 0.3);
    fire('onpointerup', 0.3, 0.3);

    // Draw Polygon #2 -> defaults to target: tv, shows unified bold title + full coords + ? tooltips
    modePolyBtn.onclick();
    fire('onpointerdown', 0.5, 0.5);
    fire('onpointerup', 0.5, 0.5);
    fire('onpointerdown', 0.7, 0.5);
    fire('onpointerup', 0.7, 0.5);
    fire('onpointerdown', 0.6, 0.8);
    fire('onpointerup', 0.6, 0.8);
    fire('onpointerdown', 0.502, 0.502);
    fire('onpointerup', 0.502, 0.502);

    assert.equal(yamlOut.value.includes('target: region'), false, 'New polygon must default to target: tv');
    assert.equal(boxList.children.length, 2);

    const boxCard = boxList.children[0];
    const polyCard = boxList.children[1];
    assert.equal(boxCard.children[0].children[0].textContent, '#1 Box');
    assert.equal(boxCard.children[1].textContent, '[0.100, 0.100, 0.200, 0.200]');
    assert.equal(polyCard.children[0].children[0].textContent, '#2 Polygon (3 pts)');
    assert.equal(polyCard.children[1].textContent, '[[0.500, 0.500], [0.700, 0.500], [0.600, 0.800]]');

    // Every field label has a ? tooltip, Target uses datalist, and Detector auto-updates on region <-> object
    const polyFields = polyCard.children.filter((/** @type {Record<string, any>} */ n) => n.className === 'field');
    assert.equal(polyFields.length, 5);
    for (const f of polyFields) {
      const helpNode = f.children.find((/** @type {Record<string, any>} */ c) => c.className === 'help');
      assert.ok(helpNode && helpNode.textContent === '?' && helpNode.title.length > 5, 'Field must have ? tooltip');
    }
    const targetInput = polyFields[1].children[2];
    const detectorSel = polyFields[2].children[2];
    assert.equal(targetInput.tagName, 'INPUT', 'Target must render a datalist-backed <input>');
    assert.equal(targetInput.list, 'target-options', 'Target input must attach target-options datalist');
    assert.ok(html.includes('<datalist id="target-options">'), 'HTML must provide target-options datalist');
    assert.deepEqual(
      detectorSel.children.map((/** @type {Record<string, any>} */ o) => o.value),
      ['auto', 'hybrid', 'onnx', 'scene_shift', 'static'],
      'Detector dropdown must list auto, hybrid, onnx, scene_shift, static'
    );
    targetInput.value = 'region';
    targetInput.oninput();
    assert.equal(detectorSel.value, 'scene_shift', 'Typing target=region must update Detector dropdown in place');
    assert.ok(
      yamlOut.value.includes('target: region') && yamlOut.value.includes('detector: scene_shift'),
      'Selecting target=region must default detector to scene_shift in YAML'
    );
    targetInput.value = 'couch';
    targetInput.oninput();
    assert.equal(detectorSel.value, 'auto', 'Switching back from region to an object must restore auto detector');
    assert.ok(yamlOut.value.includes('target: couch'), 'Custom target input must update YAML cleanly');
    assert.equal(
      yamlOut.value.includes('detector: scene_shift'),
      false,
      'Switching back from region to object must omit detector: scene_shift'
    );
    targetInput.value = 'tv';
    targetInput.oninput();

    // Auto probe checkbox + interval dropdown schedules periodic probes and cleans up on change/uncheck
    assert.equal(intervals.length, 0, 'Auto probe must be inactive until checked');
    autoProbeToggle.checked = true;
    autoProbeToggle.onchange();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(probeUrls.length, 1, 'Enabling auto probe must trigger an immediate probe');
    assert.equal(intervals.length, 1);
    assert.equal(intervals[0].ms, 3000);
    assert.equal(intervals[0].cleared, false);

    autoProbeInterval.value = '5000';
    autoProbeInterval.onchange();
    assert.equal(intervals[0].cleared, true, 'Changing interval must clear previous timer');
    assert.equal(intervals.length, 2);
    assert.equal(intervals[1].ms, 5000);
    // Auto probe tick must NOT spam toast on background success
    toastEl.classList.remove('show');
    intervals[1].fn();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(probeUrls.length, 2, 'Auto probe tick must invoke probe endpoint');
    assert.equal(toastEl.classList.contains('show'), false, 'Background auto probe tick must not spam toast');

    autoProbeToggle.checked = false;
    autoProbeToggle.onchange();
    assert.equal(intervals[1].cleared, true, 'Unchecking auto probe must stop timer');
    assert.equal(toastEl.classList.contains('show'), true, 'Stopping auto probe must confirm with toast');
    assert.ok(toastEl.textContent.includes('Auto probe stopped'));

    // Clicking Box #1 on canvas selects it and scrolls card 0 into view
    scrolledCardIndices.length = 0;
    fire('onpointerdown', 0.2, 0.2);
    fire('onpointerup', 0.2, 0.2);
    assert.ok(scrolledCardIndices.includes(0), 'Clicking mask on canvas must scroll its card into view');

    // YAML code box renders syntax-highlighted spans matching yamlOut.value
    const collectSpans = (/** @type {Record<string, any>} */ node, /** @type {Record<string, any>[]} */ acc = []) => {
      for (const ch of node.children || []) {
        if (typeof ch === 'object' && ch !== null) {
          acc.push(ch);
          collectSpans(ch, acc);
        }
      }
      return acc;
    };
    const spans = collectSpans(yamlCode);
    assert.ok(
      spans.some((s) => s.className === 'yk-k'),
      'YAML highlighter must colorize keys'
    );
    assert.ok(
      spans.some((s) => s.className === 'yk-v'),
      'YAML highlighter must colorize values'
    );
    assert.ok(
      spans.some((s) => s.className === 'yk-n'),
      'YAML highlighter must colorize numeric coordinates'
    );
    assert.ok(
      spans.some((s) => s.className === 'yk-d'),
      'YAML highlighter must colorize list dashes'
    );

    // Explicit actions display floating toast confirmations that auto-hide on timeout
    await refreshBtn.onclick();
    assert.equal(toastEl.classList.contains('show'), true, 'Refresh must display toast confirmation');
    assert.ok(toastEl.textContent.includes('Refreshed'));

    await probeBtn.onclick();
    assert.equal(toastEl.classList.contains('show'), true, 'Manual Probe Now must display toast confirmation');
    assert.ok(toastEl.textContent.includes('Probe complete'));

    await copyBtn.onclick();
    assert.equal(toastEl.classList.contains('show'), true, 'Copy YAML must display toast pop-up');
    assert.ok(toastEl.textContent.includes('Copied YAML'), 'Toast text must confirm YAML copy');
    const lastTimer = timeouts[timeouts.length - 1];
    assert.ok(lastTimer, 'Toast must arm an auto-hide timer');
    lastTimer.fn();
    assert.equal(toastEl.classList.contains('show'), false, 'Toast pop-up must hide after timeout');

    clearBtn.onclick();
    assert.equal(toastEl.classList.contains('show'), true, 'Clear Drawn must display toast confirmation');
    assert.ok(toastEl.textContent.includes('Cleared drawn masks'));
  });

  it('handles 401 auth flow, Bearer headers, snapshot blob/503 states, and right-click removePolyVertex', async () => {
    // Verify: 401 reveals the auth bar and stops auto-probe, auth-form stores the trimmed token in sessionStorage
    // and injects Authorization: Bearer headers, token-clear-btn removes it, snapshot 200/503 creates/revokes blob
    // URLs and renders the fallback message, and right-click removes polygon vertices only while > 3 vertices remain.
    const scriptAsset = getMaskUiAsset(MASK_UI_SCRIPT_PATH);
    assert.ok(scriptAsset);
    const uiScript = scriptAsset.text;

    /** @type {string[]} */
    const drawnTexts = [];
    let drawImageCalls = 0;

    /**
     * @param {string} tag
     * @param {string} [id='']
     * @returns {Record<string, any>}
     */
    const mkEl = (tag, id = '') => {
      /** @type {Set<string>} */
      const classes = new Set(id === 'auth-bar' ? ['hidden'] : []);
      /** @type {Record<string, any>[]} */
      const children = [];
      let text = '';
      /** @type {Record<string, any>} */
      const el = {
        tagName: tag.toUpperCase(),
        id,
        value: '',
        checked: false,
        title: '',
        get textContent() {
          return text;
        },
        set textContent(v) {
          text = String(v);
          if (text === '') {
            children.length = 0;
          }
        },
        className: '',
        disabled: false,
        style: {},
        children,
        classList: {
          add(/** @type {string} */ c) {
            classes.add(c);
          },
          remove(/** @type {string} */ c) {
            classes.delete(c);
          },
          toggle(/** @type {string} */ c, /** @type {boolean} */ force) {
            if (force === undefined ? !classes.has(c) : force) {
              classes.add(c);
            } else {
              classes.delete(c);
            }
          },
          contains(/** @type {string} */ c) {
            return classes.has(c);
          },
        },
        setAttribute(/** @type {string} */ k, /** @type {string} */ v) {
          this[k] = v;
        },
        append(/** @type {Record<string, any>[]} */ ...nodes) {
          this.children.push(...nodes);
        },
        getContext: () => ({
          save() {},
          restore() {},
          setLineDash() {},
          fillRect() {},
          strokeRect() {},
          fillText(/** @type {string} */ t) {
            drawnTexts.push(String(t));
          },
          drawImage() {
            drawImageCalls += 1;
          },
          beginPath() {},
          moveTo() {},
          lineTo() {},
          closePath() {},
          arc() {},
          fill() {},
          stroke() {},
          measureText: (/** @type {string} */ s) => ({width: s.length * 8}),
        }),
        getBoundingClientRect: () => ({left: 0, top: 0, width: 1000, height: 500}),
        setPointerCapture() {},
      };
      return el;
    };

    const elements = new Map([
      ['cam-select', mkEl('select', 'cam-select')],
      ['refresh-btn', mkEl('button', 'refresh-btn')],
      ['probe-btn', mkEl('button', 'probe-btn')],
      ['auto-probe-toggle', Object.assign(mkEl('input', 'auto-probe-toggle'), {checked: false})],
      ['auto-probe-interval', Object.assign(mkEl('select', 'auto-probe-interval'), {value: '3000'})],
      ['debug-mode', mkEl('select', 'debug-mode')],
      ['debug-ttl', mkEl('input', 'debug-ttl')],
      ['debug-apply-btn', mkEl('button', 'debug-apply-btn')],
      ['status-pill', mkEl('span', 'status-pill')],
      ['msg', mkEl('div', 'msg')],
      ['auth-bar', mkEl('section', 'auth-bar')],
      ['auth-form', mkEl('form', 'auth-form')],
      ['token-input', mkEl('input', 'token-input')],
      ['token-clear-btn', mkEl('button', 'token-clear-btn')],
      ['canvas', Object.assign(mkEl('canvas', 'canvas'), {width: 1000, height: 500})],
      ['mode-box-btn', mkEl('button', 'mode-box-btn')],
      ['mode-poly-btn', mkEl('button', 'mode-poly-btn')],
      ['load-cfg-btn', mkEl('button', 'load-cfg-btn')],
      ['clear-btn', mkEl('button', 'clear-btn')],
      ['copy-btn', mkEl('button', 'copy-btn')],
      ['box-list', mkEl('div', 'box-list')],
      ['yaml-out', mkEl('textarea', 'yaml-out')],
      ['toast', mkEl('div', 'toast')],
    ]);

    /** @type {Map<string, string>} */
    const storage = new Map();
    const sessionStorageStub = {
      getItem: (/** @type {string} */ k) => storage.get(k) || '',
      setItem: (/** @type {string} */ k, /** @type {string} */ v) => storage.set(k, v),
      removeItem: (/** @type {string} */ k) => storage.delete(k),
    };
    /** @type {string[]} */
    const createdUrls = [];
    /** @type {string[]} */
    const revokedUrls = [];
    const urlStub = {
      createObjectURL: () => {
        const u = 'blob:mock-' + (createdUrls.length + 1);
        createdUrls.push(u);
        return u;
      },
      revokeObjectURL: (/** @type {string} */ u) => {
        revokedUrls.push(u);
      },
    };
    class FakeImage {
      constructor() {
        /** @type {(() => void)|null} */
        this.onload = null;
        this._src = '';
      }
      set src(/** @type {string} */ v) {
        this._src = v;
        if (this.onload) {
          this.onload();
        }
      }
      get src() {
        return this._src;
      }
    }

    /** @type {Array<{ url: string, auth: string|undefined }>} */
    const requests = [];
    let requireAuth = true;
    let snapshotStatus = 200;
    let probeStatus = 200;
    const fetchStub = async (
      /** @type {string} */ url,
      /** @type {{ headers?: Record<string, string> }} */ opts = {}
    ) => {
      const auth = opts.headers && opts.headers.Authorization;
      requests.push({url, auth});
      if (url.endsWith('/probe')) {
        if (probeStatus === 401) {
          return {ok: false, status: 401, json: async () => ({error: 'unauthorized'})};
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ok: true, state: 'stable', masks: [], boxes_changed: false}),
        };
      }
      if (requireAuth && auth !== 'Bearer secret-tok-123') {
        return {ok: false, status: 401, json: async () => ({error: 'unauthorized'})};
      }
      if (url === '/api/masks') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            width: 1000,
            height: 500,
            cameras: [
              {
                name: 'cam_auth',
                title: 'Auth Cam',
                enabled: true,
                state: 'stable',
                backends: ['onnx'],
                debug_overlay: 'off',
                hints: [],
                masks: [],
              },
            ],
          }),
        };
      }
      if (url.endsWith('/snapshot.jpg')) {
        if (snapshotStatus === 200) {
          return {ok: true, status: 200, blob: async () => ({size: 12})};
        }
        return {ok: false, status: snapshotStatus};
      }
      return {ok: false, status: 503};
    };

    /** @type {Array<{ id: number, cleared: boolean }>} */
    const intervals = [];
    const setIntervalStub = () => {
      const entry = {id: intervals.length + 1, cleared: false};
      intervals.push(entry);
      return entry.id;
    };
    const clearIntervalStub = (/** @type {number} */ id) => {
      const entry = intervals.find((x) => x.id === id);
      if (entry) {
        entry.cleared = true;
      }
    };

    const runner = new Function(
      'document',
      'fetch',
      'sessionStorage',
      'URL',
      'Image',
      'navigator',
      'setInterval',
      'clearInterval',
      uiScript
    );
    runner(
      {
        getElementById: (/** @type {string} */ id) => elements.get(id) || null,
        createElement: (/** @type {string} */ tag) => mkEl(tag),
        addEventListener() {},
      },
      fetchStub,
      sessionStorageStub,
      urlStub,
      FakeImage,
      {clipboard: {writeText: async () => {}}},
      setIntervalStub,
      clearIntervalStub
    );
    await new Promise((resolve) => setImmediate(resolve));

    const authBar = /** @type {Record<string, any>} */ (elements.get('auth-bar'));
    const authForm = /** @type {Record<string, any>} */ (elements.get('auth-form'));
    const tokenInput = /** @type {Record<string, any>} */ (elements.get('token-input'));
    const tokenClearBtn = /** @type {Record<string, any>} */ (elements.get('token-clear-btn'));
    const refreshBtn = /** @type {Record<string, any>} */ (elements.get('refresh-btn'));
    const probeBtn = /** @type {Record<string, any>} */ (elements.get('probe-btn'));
    const autoProbeToggle = /** @type {Record<string, any>} */ (elements.get('auto-probe-toggle'));
    const msgEl = /** @type {Record<string, any>} */ (elements.get('msg'));
    const toastEl = /** @type {Record<string, any>} */ (elements.get('toast'));
    const canvas = /** @type {Record<string, any>} */ (elements.get('canvas'));
    const modePolyBtn = /** @type {Record<string, any>} */ (elements.get('mode-poly-btn'));
    const yamlOut = /** @type {Record<string, any>} */ (elements.get('yaml-out'));

    // 1. Initial unauthenticated /api/masks 401 reveals auth bar and prompts for Bearer token
    assert.equal(authBar.classList.contains('hidden'), false, '401 must reveal auth-bar');
    assert.equal(msgEl.className, 'err');
    assert.ok(msgEl.textContent.includes('401 Unauthorized'), '401 must show error prompt; got: ' + msgEl.textContent);
    assert.deepEqual(requests[0], {url: '/api/masks', auth: undefined});

    // 2. Submitting auth-form stores trimmed token, hides auth bar, injects Bearer header, and loads snapshot blob
    requests.length = 0;
    let formPrevented = false;
    tokenInput.value = '  secret-tok-123  ';
    authForm.onsubmit({
      preventDefault() {
        formPrevented = true;
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(formPrevented, true, 'auth-form submit must call preventDefault()');
    assert.equal(storage.get('eufy_bridge_mask_token'), 'secret-tok-123');
    assert.equal(tokenInput.value, '');
    assert.equal(toastEl.textContent, 'Saved Bearer token');
    assert.equal(authBar.classList.contains('hidden'), true, 'Successful reload must hide auth-bar');
    assert.deepEqual(requests, [
      {url: '/api/masks', auth: 'Bearer secret-tok-123'},
      {url: '/api/masks/cam_auth/snapshot.jpg', auth: 'Bearer secret-tok-123'},
    ]);
    assert.deepEqual(createdUrls, ['blob:mock-1']);
    assert.equal(drawImageCalls, 1, 'Authenticated snapshot blob must draw on canvas');

    // 3. Snapshot 503 revokes prior object URL and renders fallback message
    snapshotStatus = 503;
    drawnTexts.length = 0;
    await refreshBtn.onclick();
    assert.deepEqual(revokedUrls, ['blob:mock-1'], 'Snapshot 503 must revoke previous blob URL');
    assert.equal(
      drawnTexts.includes('No clean snapshot available yet for this camera.'),
      true,
      'Snapshot 503 must render empty-snapshot message; got: ' + drawnTexts.join(', ')
    );

    // 4. Probe 401 stops active auto-probe interval and re-shows auth bar
    autoProbeToggle.checked = true;
    autoProbeToggle.onchange();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(intervals.length, 1);
    assert.equal(intervals[0].cleared, false);
    probeStatus = 401;
    await probeBtn.onclick();
    assert.equal(intervals[0].cleared, true, '401 during probe must clear auto-probe interval');
    assert.equal(autoProbeToggle.checked, false, '401 during probe must uncheck auto-probe toggle');
    assert.equal(authBar.classList.contains('hidden'), false, '401 during probe must reveal auth-bar');

    // 5. Clearing token removes sessionStorage entry and omits Authorization header on subsequent fetch
    requireAuth = false;
    requests.length = 0;
    tokenClearBtn.onclick();
    assert.equal(storage.has('eufy_bridge_mask_token'), false);
    assert.equal(msgEl.textContent, 'Cleared sessionStorage token');
    assert.equal(toastEl.textContent, 'Cleared sessionStorage token');
    await refreshBtn.onclick();
    assert.deepEqual(requests[0], {url: '/api/masks', auth: undefined});

    // 6. Right-click removes a polygon vertex when > 3 vertices exist, and refuses on a 3-vertex triangle
    const fire = (
      /** @type {string} */ type,
      /** @type {number} */ nx,
      /** @type {number} */ ny,
      /** @type {Record<string, unknown>} */ extra = {}
    ) => {
      canvas[type]({clientX: nx * 1000, clientY: ny * 500, pointerId: 1, button: 0, preventDefault() {}, ...extra});
    };
    modePolyBtn.onclick();
    fire('onpointerdown', 0.2, 0.2);
    fire('onpointerup', 0.2, 0.2);
    fire('onpointerdown', 0.5, 0.2);
    fire('onpointerup', 0.5, 0.2);
    fire('onpointerdown', 0.5, 0.6);
    fire('onpointerup', 0.5, 0.6);
    fire('onpointerdown', 0.2, 0.6);
    fire('onpointerup', 0.2, 0.6);
    fire('onpointerdown', 0.201, 0.201);
    fire('onpointerup', 0.201, 0.201);
    assert.ok(yamlOut.value.includes('polygon: [[0.200, 0.200], [0.500, 0.200], [0.500, 0.600], [0.200, 0.600]]'));

    let ctxPrevented = false;
    fire('oncontextmenu', 0.5, 0.6, {
      preventDefault() {
        ctxPrevented = true;
      },
    });
    assert.equal(ctxPrevented, true, 'Right-clicking a polygon vertex must call preventDefault()');
    assert.ok(
      yamlOut.value.includes('polygon: [[0.200, 0.200], [0.500, 0.200], [0.200, 0.600]]'),
      'Right-click must remove 4th vertex; got:\n' + yamlOut.value
    );

    fire('oncontextmenu', 0.5, 0.2);
    assert.ok(
      yamlOut.value.includes('polygon: [[0.200, 0.200], [0.500, 0.200], [0.200, 0.600]]'),
      'Right-click must keep minimum 3 vertices on a triangle; got:\n' + yamlOut.value
    );
  });
});
