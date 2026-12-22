/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Browser client for the zero-dependency /ui/masks HTML5 canvas privacy-mask box & polygon picker.
 */
(function () {
  'use strict';

  const API_BASE = (document.body && document.body.dataset && document.body.dataset.apiBase) || '/api/masks';
  const TOKEN_KEY = 'eufy_bridge_mask_token';
  const MIN_BOX = 0.01;
  const HANDLE_PX = 10;
  const MIN_POLY_AREA = 1e-5;
  const CURSORS = {
    nw: 'nwse-resize',
    se: 'nwse-resize',
    ne: 'nesw-resize',
    sw: 'nesw-resize',
    n: 'ns-resize',
    s: 'ns-resize',
    e: 'ew-resize',
    w: 'ew-resize',
    move: 'move',
    'poly-vertex': 'grab',
    'poly-move': 'move',
  };
  const el = {
    cam: document.getElementById('cam-select'),
    refresh: document.getElementById('refresh-btn'),
    probe: document.getElementById('probe-btn'),
    autoProbe: document.getElementById('auto-probe-toggle'),
    autoProbeInt: document.getElementById('auto-probe-interval'),
    dMode: document.getElementById('debug-mode'),
    dTtl: document.getElementById('debug-ttl'),
    dApply: document.getElementById('debug-apply-btn'),
    pill: document.getElementById('status-pill'),
    msg: document.getElementById('msg'),
    authBar: document.getElementById('auth-bar'),
    authForm: document.getElementById('auth-form'),
    tokIn: document.getElementById('token-input'),
    tokClr: document.getElementById('token-clear-btn'),
    canvas: document.getElementById('canvas'),
    modeBox: document.getElementById('mode-box-btn'),
    modePoly: document.getElementById('mode-poly-btn'),
    gridToggle: document.getElementById('grid-toggle'),
    cursorCoord: document.getElementById('cursor-coord'),
    loadCfg: document.getElementById('load-cfg-btn'),
    clear: document.getElementById('clear-btn'),
    copy: document.getElementById('copy-btn'),
    boxList: document.getElementById('box-list'),
    yaml: document.getElementById('yaml-out'),
    yamlCode: document.getElementById('yaml-code'),
    toast: document.getElementById('toast'),
  };
  const ctx = el.canvas.getContext('2d');
  let data = null;
  let img = null;
  let imgUrl = null;
  const drawnByCam = Object.create(null);
  let drawMode = 'box';
  let drag = null;
  let polyDraft = null;
  let selectedIdx = -1;
  let coordEls = [];
  let cardEls = [];
  let isProbing = false;
  let autoProbeTimer = null;
  let toastTimer = null;

  const DETECTOR_OPTIONS = ['auto', 'hybrid', 'onnx', 'scene_shift', 'static'];
  const FIELD_HINTS = {
    id: 'Unique mask ID used in config.yaml and Frigate (eufy_bridge_mask_<id>).',
    target: 'COCO object label for ONNX/hybrid (tv, laptop, cell phone, book, clock) or region for static/scene_shift.',
    detector: 'Tracking backend: auto, hybrid (scene_shift+onnx), onnx, scene_shift (pan-tracking), or static.',
    cover: 'Visual cover painted on the stream: frost (blur), black (solid), pixelate (blocks), or none.',
    frigate_mask: 'Push mask polygon to Frigate: none (video cover only), motion, objects, or both.',
  };

  const clamp = (v) => Math.max(0, Math.min(1, v));
  const r3 = (v) => Number(clamp(v).toFixed(3));
  const fmtBox = (b) => '[' + b.map((n) => n.toFixed(3)).join(', ') + ']';
  const fmtPoly = (pts) => '[' + pts.map((p) => '[' + p[0].toFixed(3) + ', ' + p[1].toFixed(3) + ']').join(', ') + ']';

  function normSavedBox(raw) {
    const x = r3(raw[0]);
    const y = r3(raw[1]);
    const w = r3(Math.min(1 - x, Math.max(MIN_BOX, raw[2])));
    const h = r3(Math.min(1 - y, Math.max(MIN_BOX, raw[3])));
    return [x, y, w, h];
  }

  function normSavedPoly(raw) {
    return raw.map((pt) => [r3(pt[0]), r3(pt[1])]);
  }

  function polyArea(pts) {
    let a = 0;
    for (let i = 0; i < pts.length; i++) {
      const c = pts[i];
      const n = pts[(i + 1) % pts.length];
      a += c[0] * n[1] - n[0] * c[1];
    }
    return Math.abs(a) / 2;
  }

  function isRectPoly(pts) {
    if (!Array.isArray(pts) || pts.length !== 4) {
      return false;
    }
    let x0 = 1;
    let y0 = 1;
    let x1 = 0;
    let y1 = 0;
    for (const p of pts) {
      if (p[0] < x0) x0 = p[0];
      if (p[0] > x1) x1 = p[0];
      if (p[1] < y0) y0 = p[1];
      if (p[1] > y1) y1 = p[1];
    }
    return pts.every(
      (p) =>
        (Math.abs(p[0] - x0) < 1e-3 || Math.abs(p[0] - x1) < 1e-3) &&
        (Math.abs(p[1] - y0) < 1e-3 || Math.abs(p[1] - y1) < 1e-3)
    );
  }

  function setMsg(txt, cls) {
    el.msg.textContent = txt;
    el.msg.className = cls || 'muted';
  }

  function showToast(txt) {
    if (!el.toast) {
      return;
    }
    el.toast.textContent = txt;
    if (el.toast.classList) {
      el.toast.classList.add('show');
    }
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
    }
    toastTimer = setTimeout(() => {
      toastTimer = null;
      if (el.toast && el.toast.classList) {
        el.toast.classList.remove('show');
      }
    }, 2400);
  }

  function notify(txt, cls) {
    setMsg(txt, cls);
    showToast(txt);
  }

  function getToken() {
    try {
      return sessionStorage.getItem(TOKEN_KEY) || '';
    } catch (e) {
      return '';
    }
  }

  function setToken(v) {
    try {
      if (v) {
        sessionStorage.setItem(TOKEN_KEY, v);
      } else {
        sessionStorage.removeItem(TOKEN_KEY);
      }
    } catch (e) {
      // Ignore storage access restrictions in private contexts.
    }
  }

  function stopAutoProbe(uncheck) {
    if (autoProbeTimer !== null) {
      clearInterval(autoProbeTimer);
      autoProbeTimer = null;
    }
    if (uncheck && el.autoProbe) {
      el.autoProbe.checked = false;
    }
  }

  async function apiFetch(url, opts) {
    const h = Object.assign({}, (opts && opts.headers) || {});
    const tok = getToken();
    if (tok) {
      h.Authorization = 'Bearer ' + tok;
    }
    const res = await fetch(url, Object.assign({}, opts || {}, {headers: h}));
    if (res.status === 401) {
      stopAutoProbe(true);
      el.authBar.classList.remove('hidden');
      setMsg('API returned 401 Unauthorized. Enter your Bearer token above.', 'err');
    }
    return res;
  }

  function currentCam() {
    if (!data || !Array.isArray(data.cameras)) {
      return null;
    }
    return data.cameras.find((c) => c.name === el.cam.value) || data.cameras[0] || null;
  }

  function curDrawn() {
    const cam = currentCam();
    const key = cam ? cam.name : '';
    if (!key) {
      return [];
    }
    if (!drawnByCam[key]) {
      drawnByCam[key] = [];
    }
    return drawnByCam[key];
  }

  function setCurDrawn(list) {
    const cam = currentCam();
    if (cam && cam.name) {
      drawnByCam[cam.name] = list;
    }
  }

  function nextMaskId(list) {
    let n = 1;
    while (list.some((d) => d.id === 'mask_' + n)) {
      n++;
    }
    return 'mask_' + n;
  }

  function itemTitleText(idx, b) {
    return b.kind === 'polygon' ? '#' + (idx + 1) + ' Polygon (' + b.points.length + ' pts)' : '#' + (idx + 1) + ' Box';
  }

  function itemCoordsText(b) {
    return b.kind === 'polygon' ? fmtPoly(b.points) : fmtBox(b.box);
  }

  function mkTok(cls, txt) {
    const s = document.createElement('span');
    s.className = cls;
    s.textContent = txt;
    return s;
  }

  function renderYamlValue(parent, rawVal) {
    const lead = /^\s*/.exec(rawVal)[0];
    const rest = rawVal.slice(lead.length);
    if (lead) {
      parent.append(lead);
    }
    if (!rest) {
      return;
    }
    if (rest[0] === '[') {
      const re = /(\d+(?:\.\d+)?)|([[\],])|([^\d[\],]+)/g;
      let m;
      while ((m = re.exec(rest)) !== null) {
        if (m[1]) {
          parent.append(mkTok('yk-n', m[1]));
        } else if (m[2]) {
          parent.append(mkTok('yk-p', m[2]));
        } else {
          parent.append(m[3]);
        }
      }
      return;
    }
    parent.append(mkTok('yk-v', rest));
  }

  function renderHighlightedYaml(text) {
    if (!el.yamlCode) {
      return;
    }
    el.yamlCode.textContent = '';
    const rows = text.split('\n');
    rows.forEach((line, i) => {
      if (i > 0) {
        el.yamlCode.append('\n');
      }
      if (!line) {
        return;
      }
      if (/^\s*#/.test(line)) {
        el.yamlCode.append(mkTok('yk-c', line));
        return;
      }
      const m = /^(\s*)(-\s+)?([a-zA-Z0-9_]+)(:)(.*)$/.exec(line);
      if (!m) {
        el.yamlCode.append(line);
        return;
      }
      if (m[1]) {
        el.yamlCode.append(m[1]);
      }
      if (m[2]) {
        el.yamlCode.append(mkTok('yk-d', m[2]));
      }
      el.yamlCode.append(mkTok('yk-k', m[3]), mkTok('yk-p', m[4]));
      if (m[5]) {
        renderYamlValue(el.yamlCode, m[5]);
      }
    });
  }

  function updateYaml() {
    const list = curDrawn();
    if (!list.length) {
      const empty = 'privacy_masks: []\n# Draw boxes or polygons on the snapshot.';
      el.yaml.value = empty;
      renderHighlightedYaml(empty);
      return;
    }
    const lines = ['privacy_masks:'];
    for (const b of list) {
      lines.push('  - id: ' + b.id);
      lines.push('    target: ' + b.target);
      if (b.detector && b.detector !== 'auto') {
        lines.push('    detector: ' + b.detector);
      }
      if (b.kind === 'polygon') {
        lines.push('    polygon: ' + fmtPoly(b.points));
      } else {
        lines.push('    approx_box: ' + fmtBox(b.box));
      }
      lines.push('    cover: ' + b.cover);
      lines.push('    frigate_mask: ' + b.frigate_mask);
    }
    const out = lines.join('\n') + '\n';
    el.yaml.value = out;
    renderHighlightedYaml(out);
  }

  function syncCoordLabel(idx) {
    const list = curDrawn();
    if (coordEls[idx] && list[idx]) {
      coordEls[idx].textContent = itemCoordsText(list[idx]);
    }
  }

  function scrollSelectedCard() {
    const card = selectedIdx >= 0 ? cardEls[selectedIdx] : null;
    if (card && typeof card.scrollIntoView === 'function') {
      card.scrollIntoView({block: 'nearest', behavior: 'smooth'});
    }
  }

  function drawLabel(x, y, color, label) {
    if (!label) {
      return;
    }
    ctx.save();
    ctx.setLineDash([]);
    ctx.font = 'bold 14px ui-monospace,monospace';
    const tw = ctx.measureText(label).width + 8;
    const ly = y > 22 ? y - 20 : y + 4;
    ctx.fillStyle = 'rgba(15,23,42,0.85)';
    ctx.fillRect(x, ly, tw, 18);
    ctx.fillStyle = color;
    ctx.fillText(label, x + 4, ly + 13);
    ctx.restore();
  }

  function drawHandles(box, isSel) {
    const w = el.canvas.width;
    const h = el.canvas.height;
    const x0 = box[0] * w;
    const y0 = box[1] * h;
    const x1 = (box[0] + box[2]) * w;
    const y1 = (box[1] + box[3]) * h;
    const xm = (x0 + x1) / 2;
    const ym = (y0 + y1) / 2;
    const pts = isSel
      ? [
          [x0, y0],
          [xm, y0],
          [x1, y0],
          [x1, ym],
          [x1, y1],
          [xm, y1],
          [x0, y1],
          [x0, ym],
        ]
      : [
          [x0, y0],
          [x1, y0],
          [x1, y1],
          [x0, y1],
        ];
    const sz = isSel ? 8 : 6;
    const half = sz / 2;
    ctx.save();
    ctx.fillStyle = '#38bdf8';
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 1.5;
    for (const pt of pts) {
      ctx.fillRect(pt[0] - half, pt[1] - half, sz, sz);
      ctx.strokeRect(pt[0] - half, pt[1] - half, sz, sz);
    }
    ctx.restore();
  }

  function drawBox(box, color, dashed, label) {
    const w = el.canvas.width;
    const h = el.canvas.height;
    const x = box[0] * w;
    const y = box[1] * h;
    const bw = box[2] * w;
    const bh = box[3] * h;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    if (dashed) {
      ctx.setLineDash([6, 4]);
    }
    ctx.strokeRect(x, y, bw, bh);
    ctx.restore();
    drawLabel(x, y, color, label);
  }

  function drawPolygon(pts, color, dashed, label, fillStyle) {
    if (!pts || pts.length < 3) {
      return;
    }
    const w = el.canvas.width;
    const h = el.canvas.height;
    let minX = w;
    let minY = h;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    if (dashed) {
      ctx.setLineDash([6, 4]);
    }
    ctx.beginPath();
    for (let i = 0; i < pts.length; i++) {
      const px = pts[i][0] * w;
      const py = pts[i][1] * h;
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (i === 0) {
        ctx.moveTo(px, py);
      } else {
        ctx.lineTo(px, py);
      }
    }
    ctx.closePath();
    if (fillStyle) {
      ctx.fillStyle = fillStyle;
      ctx.fill();
    }
    ctx.stroke();
    ctx.restore();
    drawLabel(minX, minY, color, label);
  }

  function drawPolyHandles(pts, isSel) {
    const w = el.canvas.width;
    const h = el.canvas.height;
    const rad = isSel ? 5 : 4;
    ctx.save();
    ctx.fillStyle = '#38bdf8';
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 1.5;
    for (let i = 0; i < pts.length; i++) {
      ctx.beginPath();
      ctx.arc(pts[i][0] * w, pts[i][1] * h, rad, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawPolyDraft() {
    if (!polyDraft || !polyDraft.points.length) {
      return;
    }
    const w = el.canvas.width;
    const h = el.canvas.height;
    const pts = polyDraft.points;
    ctx.save();
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(pts[0][0] * w, pts[0][1] * h);
    for (let i = 1; i < pts.length; i++) {
      ctx.lineTo(pts[i][0] * w, pts[i][1] * h);
    }
    if (polyDraft.hover) {
      ctx.lineTo(polyDraft.hover.x * w, polyDraft.hover.y * h);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    for (let i = 0; i < pts.length; i++) {
      ctx.beginPath();
      ctx.arc(pts[i][0] * w, pts[i][1] * h, i === 0 && pts.length >= 3 ? 6 : 4, 0, Math.PI * 2);
      ctx.fillStyle = i === 0 && pts.length >= 3 ? '#4ade80' : '#38bdf8';
      ctx.fill();
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawGridOverlay(w, h) {
    if (el.gridToggle && !el.gridToggle.checked) {
      return;
    }
    ctx.save();
    ctx.strokeStyle = 'rgba(250,204,21,0.35)';
    ctx.lineWidth = 1;
    ctx.setLineDash([]);
    ctx.font = 'bold 12px ui-monospace,monospace';
    for (let i = 1; i <= 9; i++) {
      const f = i / 10;
      const x = Math.round(f * w) + 0.5;
      const y = Math.round(f * h) + 0.5;
      const lbl = f.toFixed(1);
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
      const tw = ctx.measureText(lbl).width + 6;
      ctx.fillStyle = 'rgba(15,23,42,0.8)';
      ctx.fillRect(x + 2, 4, tw, 16);
      ctx.fillRect(4, y + 2, tw, 16);
      ctx.fillStyle = '#facc15';
      ctx.fillText(lbl, x + 5, 16);
      ctx.fillText(lbl, 7, y + 14);
    }
    ctx.restore();
  }

  function normDrag(d) {
    const x0 = clamp(Math.min(d.x0, d.x1));
    const y0 = clamp(Math.min(d.y0, d.y1));
    const x1 = clamp(Math.max(d.x0, d.x1));
    const y1 = clamp(Math.max(d.y0, d.y1));
    const bw = x1 - x0;
    const bh = y1 - y0;
    return bw >= MIN_BOX && bh >= MIN_BOX ? [r3(x0), r3(y0), r3(bw), r3(bh)] : null;
  }

  function drawCanvas() {
    const w = el.canvas.width;
    const h = el.canvas.height;
    ctx.fillStyle = '#020617';
    ctx.fillRect(0, 0, w, h);
    if (img) {
      ctx.drawImage(img, 0, 0, w, h);
    } else {
      ctx.fillStyle = '#94a3b8';
      ctx.font = '18px system-ui,sans-serif';
      ctx.fillText('No clean snapshot available yet for this camera.', 24, 44);
    }
    drawGridOverlay(w, h);
    const cam = currentCam();
    if (cam) {
      (cam.hints || []).forEach((hint) => {
        if (Array.isArray(hint.polygon) && hint.polygon.length >= 3) {
          drawPolygon(hint.polygon, '#94a3b8', true, 'hint:' + hint.id, '');
        } else {
          drawBox(hint.approx_box, '#94a3b8', true, 'hint:' + hint.id);
        }
      });
      (cam.masks || []).forEach((m) => {
        const sc = typeof m.score === 'number' ? m.score.toFixed(2) : '';
        const lbl = m.id + ' ' + sc + ' ' + (m.backend || '');
        const mp = Array.isArray(m.cover_polygon) && m.cover_polygon.length >= 3 ? m.cover_polygon : m.polygon;
        if (Array.isArray(mp) && mp.length >= 3 && !isRectPoly(mp)) {
          drawPolygon(mp, '#facc15', m.status === 'grace', lbl, '');
        } else {
          drawBox(m.box, '#facc15', m.status === 'grace', lbl);
        }
      });
      (cam.candidates || []).forEach((c) => {
        const sc = typeof c.score === 'number' ? c.score.toFixed(2) : '';
        const mc = typeof c.min_confidence === 'number' ? c.min_confidence.toFixed(2) : '';
        const lbl = 'cand:' + c.id + ' ' + sc + (mc ? ' (< ' + mc + ')' : '');
        if (Array.isArray(c.polygon) && c.polygon.length >= 3 && !isRectPoly(c.polygon)) {
          drawPolygon(c.polygon, '#fb923c', true, lbl, '');
        } else if (Array.isArray(c.box) && c.box.length === 4) {
          drawBox(c.box, '#fb923c', true, lbl);
        }
      });
    }
    curDrawn().forEach((b, idx) => {
      const isSel = idx === selectedIdx;
      if (b.kind === 'polygon') {
        drawPolygon(b.points, '#38bdf8', false, b.id, isSel ? 'rgba(56,189,248,0.14)' : '');
        drawPolyHandles(b.points, isSel);
      } else {
        drawBox(b.box, '#38bdf8', false, b.id);
        drawHandles(b.box, isSel);
      }
    });
    if (drag && drag.mode === 'draw') {
      const b = normDrag(drag);
      if (b) {
        drawBox(b, '#38bdf8', true, 'drawing');
      }
    }
    drawPolyDraft();
  }

  function renderBoxList() {
    const list = curDrawn();
    el.boxList.textContent = '';
    coordEls = [];
    cardEls = [];
    list.forEach((b, idx) => {
      const wrap = document.createElement('div');
      wrap.className = idx === selectedIdx ? 'box-item selected' : 'box-item';
      wrap.onclick = () => {
        if (selectedIdx !== idx) {
          selectedIdx = idx;
          renderBoxList();
          drawCanvas();
        }
      };
      const top = document.createElement('div');
      top.className = 'full';
      const ttl = document.createElement('span');
      ttl.className = 'box-title';
      ttl.textContent = itemTitleText(idx, b);
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.textContent = 'Remove';
      rm.onclick = (ev) => {
        if (ev && ev.stopPropagation) {
          ev.stopPropagation();
        }
        const removed = list.splice(idx, 1)[0];
        if (selectedIdx >= list.length) {
          selectedIdx = list.length - 1;
        }
        renderBoxList();
        updateYaml();
        drawCanvas();
        notify('Removed mask ' + (removed ? removed.id : ''), 'info');
      };
      top.append(ttl, rm);
      wrap.append(top);
      const coords = document.createElement('div');
      coords.className = 'box-coords';
      coords.textContent = itemCoordsText(b);
      coordEls.push(coords);
      wrap.append(coords);
      const mkField = (title, hint, ctrls) => {
        const f = document.createElement('label');
        f.className = 'field';
        const t = document.createElement('span');
        t.textContent = title;
        const h = document.createElement('span');
        h.className = 'help';
        h.textContent = '?';
        h.title = hint;
        f.append(t, h);
        (Array.isArray(ctrls) ? ctrls : [ctrls]).forEach((c) => f.append(c));
        return f;
      };
      const mkIn = (key, val, ph, dl) => {
        const i = document.createElement('input');
        i.value = val;
        i.placeholder = ph;
        if (dl && typeof i.setAttribute === 'function') {
          i.setAttribute('list', dl);
        }
        i.oninput = () => {
          b[key] = i.value.trim() || key;
          updateYaml();
          drawCanvas();
        };
        return i;
      };
      const mkSel = (key, vals) => {
        const s = document.createElement('select');
        vals.forEach((v) => {
          const o = document.createElement('option');
          o.value = v;
          o.textContent = v;
          if (v === (b[key] || 'auto')) {
            o.selected = true;
          }
          s.append(o);
        });
        s.onchange = () => {
          b[key] = s.value;
          updateYaml();
        };
        return s;
      };
      const detSel = mkSel('detector', DETECTOR_OPTIONS);
      const tgtIn = mkIn('target', b.target, 'tv / laptop / region', 'target-options');
      tgtIn.oninput = () => {
        const raw = tgtIn.value.trim();
        const low = raw.toLowerCase();
        b.target = raw || 'target';
        if (
          low === 'region' &&
          (!b.detector || b.detector === 'auto' || b.detector === 'onnx' || b.detector === 'hybrid')
        ) {
          b.detector = 'scene_shift';
          detSel.value = 'scene_shift';
        } else if (low && low !== 'region' && b.detector === 'scene_shift') {
          b.detector = 'auto';
          detSel.value = 'auto';
        }
        updateYaml();
        drawCanvas();
      };
      wrap.append(
        mkField('Mask ID', FIELD_HINTS.id, mkIn('id', b.id, 'e.g. living_tv')),
        mkField('Target', FIELD_HINTS.target, tgtIn),
        mkField('Detector', FIELD_HINTS.detector, detSel),
        mkField('Cover Style', FIELD_HINTS.cover, mkSel('cover', ['frost', 'black', 'pixelate', 'none'])),
        mkField('Frigate Mask', FIELD_HINTS.frigate_mask, mkSel('frigate_mask', ['none', 'motion', 'objects', 'both']))
      );
      cardEls.push(wrap);
      el.boxList.append(wrap);
    });
  }

  function ptrCoord(ev) {
    const r = el.canvas.getBoundingClientRect();
    const rw = Math.max(r.width || 1, 1);
    const rh = Math.max(r.height || 1, 1);
    return {x: clamp((ev.clientX - r.left) / rw), y: clamp((ev.clientY - r.top) / rh)};
  }

  function handleTol() {
    const r = el.canvas.getBoundingClientRect();
    return {
      tx: HANDLE_PX / Math.max(r.width || el.canvas.width || 1, 1),
      ty: HANDLE_PX / Math.max(r.height || el.canvas.height || 1, 1),
    };
  }

  function isNearPt(a, b, tol) {
    return Math.abs(a.x - b[0]) <= tol.tx && Math.abs(a.y - b[1]) <= tol.ty;
  }

  function pointInPoly(pts, p) {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const xi = pts[i][0];
      const yi = pts[i][1];
      const xj = pts[j][0];
      const yj = pts[j][1];
      if (yi > p.y !== yj > p.y && p.x < ((xj - xi) * (p.y - yi)) / (yj - yi) + xi) {
        inside = !inside;
      }
    }
    return inside;
  }

  function hitTestBox(box, p, tx, ty) {
    const x0 = box[0];
    const y0 = box[1];
    const x1 = box[0] + box[2];
    const y1 = box[1] + box[3];
    if (Math.abs(p.x - x0) <= tx && Math.abs(p.y - y0) <= ty) return 'nw';
    if (Math.abs(p.x - x1) <= tx && Math.abs(p.y - y0) <= ty) return 'ne';
    if (Math.abs(p.x - x0) <= tx && Math.abs(p.y - y1) <= ty) return 'sw';
    if (Math.abs(p.x - x1) <= tx && Math.abs(p.y - y1) <= ty) return 'se';
    if (Math.abs(p.y - y0) <= ty && p.x >= x0 - tx && p.x <= x1 + tx) return 'n';
    if (Math.abs(p.y - y1) <= ty && p.x >= x0 - tx && p.x <= x1 + tx) return 's';
    if (Math.abs(p.x - x0) <= tx && p.y >= y0 - ty && p.y <= y1 + ty) return 'w';
    if (Math.abs(p.x - x1) <= tx && p.y >= y0 - ty && p.y <= y1 + ty) return 'e';
    if (p.x >= x0 && p.x <= x1 && p.y >= y0 && p.y <= y1) return 'move';
    return null;
  }

  function hitOrder(len) {
    const order = [];
    if (selectedIdx >= 0 && selectedIdx < len) {
      order.push(selectedIdx);
    }
    for (let i = len - 1; i >= 0; i--) {
      if (i !== selectedIdx) {
        order.push(i);
      }
    }
    return order;
  }

  function hitTest(p) {
    const list = curDrawn();
    const tol = handleTol();
    for (const idx of hitOrder(list.length)) {
      const item = list[idx];
      if (item.kind === 'polygon') {
        for (let v = 0; v < item.points.length; v++) {
          if (isNearPt(p, item.points[v], tol)) {
            return {idx, mode: 'poly-vertex', vIdx: v};
          }
        }
        if (pointInPoly(item.points, p)) {
          return {idx, mode: 'poly-move'};
        }
      } else {
        const m = hitTestBox(item.box, p, tol.tx, tol.ty);
        if (m) {
          return {idx, mode: m};
        }
      }
    }
    return null;
  }

  function hitTestPolyEdge(p) {
    const list = curDrawn();
    const r = el.canvas.getBoundingClientRect();
    const rw = Math.max(r.width || el.canvas.width || 1, 1);
    const rh = Math.max(r.height || el.canvas.height || 1, 1);
    const px = p.x * rw;
    const py = p.y * rh;
    const maxDistSq = HANDLE_PX * HANDLE_PX;
    for (const idx of hitOrder(list.length)) {
      const item = list[idx];
      if (item.kind !== 'polygon') {
        continue;
      }
      const pts = item.points;
      let best = -1;
      let bestD = maxDistSq;
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        const ax = a[0] * rw;
        const ay = a[1] * rh;
        const bx = b[0] * rw;
        const by = b[1] * rh;
        const dx = bx - ax;
        const dy = by - ay;
        const lenSq = dx * dx + dy * dy;
        const t = lenSq > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq)) : 0;
        const cx = ax + t * dx;
        const cy = ay + t * dy;
        const dSq = (px - cx) * (px - cx) + (py - cy) * (py - cy);
        if (dSq <= bestD) {
          bestD = dSq;
          best = i;
        }
      }
      if (best >= 0) {
        return {idx, edgeIdx: best};
      }
    }
    return null;
  }

  function moveBox(orig, dx, dy) {
    const bw = orig[2];
    const bh = orig[3];
    const nx = r3(Math.max(0, Math.min(1 - bw, orig[0] + dx)));
    const ny = r3(Math.max(0, Math.min(1 - bh, orig[1] + dy)));
    return [nx, ny, bw, bh];
  }

  function movePoly(origPts, dx, dy) {
    let minX = 1;
    let minY = 1;
    let maxX = 0;
    let maxY = 0;
    for (const pt of origPts) {
      if (pt[0] < minX) minX = pt[0];
      if (pt[0] > maxX) maxX = pt[0];
      if (pt[1] < minY) minY = pt[1];
      if (pt[1] > maxY) maxY = pt[1];
    }
    const cdx = Math.max(-minX, Math.min(1 - maxX, dx));
    const cdy = Math.max(-minY, Math.min(1 - maxY, dy));
    return origPts.map((pt) => [r3(pt[0] + cdx), r3(pt[1] + cdy)]);
  }

  function resizeBox(orig, mode, p) {
    let x0 = orig[0];
    let y0 = orig[1];
    let x1 = clamp(orig[0] + orig[2]);
    let y1 = clamp(orig[1] + orig[3]);
    if (mode.includes('w')) x0 = clamp(p.x);
    if (mode.includes('e')) x1 = clamp(p.x);
    if (mode.includes('n')) y0 = clamp(p.y);
    if (mode.includes('s')) y1 = clamp(p.y);
    if (x0 > x1) {
      const t = x0;
      x0 = x1;
      x1 = t;
    }
    if (y0 > y1) {
      const t = y0;
      y0 = y1;
      y1 = t;
    }
    if (x1 - x0 < MIN_BOX) {
      if (mode.includes('w')) {
        x0 = Math.max(0, x1 - MIN_BOX);
      } else {
        x1 = Math.min(1, x0 + MIN_BOX);
      }
    }
    if (y1 - y0 < MIN_BOX) {
      if (mode.includes('n')) {
        y0 = Math.max(0, y1 - MIN_BOX);
      } else {
        y1 = Math.min(1, y0 + MIN_BOX);
      }
    }
    const nx = r3(x0);
    const ny = r3(y0);
    const nw = r3(Math.min(1 - nx, Math.max(MIN_BOX, x1 - x0)));
    const nh = r3(Math.min(1 - ny, Math.max(MIN_BOX, y1 - y0)));
    return [nx, ny, nw, nh];
  }

  function commitPolyDraft() {
    if (!polyDraft || polyDraft.points.length < 3) {
      return false;
    }
    if (polyArea(polyDraft.points) <= MIN_POLY_AREA) {
      notify('Polygon area is too small; add spread points', 'err');
      return false;
    }
    const list = curDrawn();
    list.push({
      kind: 'polygon',
      id: nextMaskId(list),
      target: 'tv',
      detector: 'auto',
      points: polyDraft.points,
      cover: 'frost',
      frigate_mask: 'none',
    });
    polyDraft = null;
    selectedIdx = list.length - 1;
    renderBoxList();
    scrollSelectedCard();
    updateYaml();
    drawCanvas();
    notify('Added polygon mask', 'ok');
    return true;
  }

  function setDrawMode(mode) {
    drawMode = mode;
    polyDraft = null;
    drag = null;
    if (el.modeBox && el.modeBox.classList) {
      el.modeBox.classList.toggle('active', mode === 'box');
    }
    if (el.modePoly && el.modePoly.classList) {
      el.modePoly.classList.toggle('active', mode === 'polygon');
    }
    drawCanvas();
  }

  function removePolyVertex(idx, vIdx) {
    const list = curDrawn();
    const item = list[idx];
    if (!item || item.kind !== 'polygon' || item.points.length <= 3) {
      return false;
    }
    item.points.splice(vIdx, 1);
    selectedIdx = idx;
    renderBoxList();
    updateYaml();
    drawCanvas();
    return true;
  }

  el.canvas.oncontextmenu = (ev) => {
    const p = ptrCoord(ev);
    const hit = hitTest(p);
    if (hit && hit.mode === 'poly-vertex') {
      if (ev.preventDefault) {
        ev.preventDefault();
      }
      removePolyVertex(hit.idx, hit.vIdx);
    }
  };

  el.canvas.ondblclick = (ev) => {
    if (polyDraft) {
      commitPolyDraft();
      return;
    }
    const p = ptrCoord(ev);
    const edge = hitTestPolyEdge(p);
    if (edge) {
      const list = curDrawn();
      list[edge.idx].points.splice(edge.edgeIdx + 1, 0, [r3(p.x), r3(p.y)]);
      selectedIdx = edge.idx;
      renderBoxList();
      updateYaml();
      drawCanvas();
    }
  };

  el.canvas.onpointerdown = (ev) => {
    const list = curDrawn();
    const p = ptrCoord(ev);
    if (polyDraft) {
      if (polyDraft.points.length >= 3 && isNearPt(p, polyDraft.points[0], handleTol())) {
        commitPolyDraft();
        return;
      }
      const last = polyDraft.points[polyDraft.points.length - 1];
      const np = [r3(p.x), r3(p.y)];
      if (Math.abs(np[0] - last[0]) > 1e-3 || Math.abs(np[1] - last[1]) > 1e-3) {
        polyDraft.points.push(np);
      }
      polyDraft.hover = p;
      drawCanvas();
      return;
    }
    const hit = hitTest(p);
    if (hit) {
      if (hit.mode === 'poly-vertex' && (ev.altKey || ev.button === 2)) {
        removePolyVertex(hit.idx, hit.vIdx);
        return;
      }
      selectedIdx = hit.idx;
      if (hit.mode === 'poly-vertex') {
        drag = {mode: 'poly-vertex', idx: hit.idx, vIdx: hit.vIdx};
      } else if (hit.mode === 'poly-move') {
        drag = {
          mode: 'poly-move',
          idx: hit.idx,
          startX: p.x,
          startY: p.y,
          origPoints: list[hit.idx].points.map((pt) => pt.slice()),
        };
      } else {
        drag = {mode: hit.mode, idx: hit.idx, startX: p.x, startY: p.y, orig: list[hit.idx].box.slice()};
      }
      el.canvas.style.cursor = CURSORS[hit.mode] || 'crosshair';
      renderBoxList();
      scrollSelectedCard();
    } else if (drawMode === 'polygon') {
      polyDraft = {points: [[r3(p.x), r3(p.y)]], hover: p};
      drawCanvas();
      return;
    } else {
      drag = {mode: 'draw', x0: p.x, y0: p.y, x1: p.x, y1: p.y};
    }
    el.canvas.setPointerCapture(ev.pointerId);
    drawCanvas();
  };

  el.canvas.onpointermove = (ev) => {
    const p = ptrCoord(ev);
    if (el.cursorCoord) {
      el.cursorCoord.textContent = 'x=' + p.x.toFixed(3) + ' y=' + p.y.toFixed(3);
    }
    if (polyDraft) {
      polyDraft.hover = p;
      el.canvas.style.cursor =
        polyDraft.points.length >= 3 && isNearPt(p, polyDraft.points[0], handleTol()) ? 'pointer' : 'crosshair';
      drawCanvas();
      return;
    }
    if (!drag) {
      const hit = hitTest(p);
      el.canvas.style.cursor = hit ? CURSORS[hit.mode] : 'crosshair';
      return;
    }
    if (drag.mode === 'draw') {
      drag.x1 = p.x;
      drag.y1 = p.y;
      drawCanvas();
      return;
    }
    const list = curDrawn();
    if (!list[drag.idx]) {
      return;
    }
    if (drag.mode === 'poly-vertex') {
      list[drag.idx].points[drag.vIdx] = [r3(p.x), r3(p.y)];
    } else if (drag.mode === 'poly-move') {
      list[drag.idx].points = movePoly(drag.origPoints, p.x - drag.startX, p.y - drag.startY);
    } else {
      list[drag.idx].box =
        drag.mode === 'move'
          ? moveBox(drag.orig, p.x - drag.startX, p.y - drag.startY)
          : resizeBox(drag.orig, drag.mode, p);
    }
    syncCoordLabel(drag.idx);
    updateYaml();
    drawCanvas();
  };

  el.canvas.onpointerup = () => {
    if (!drag) {
      return;
    }
    const finished = drag;
    drag = null;
    if (finished.mode === 'draw') {
      const b = normDrag(finished);
      if (b) {
        const list = curDrawn();
        list.push({
          kind: 'box',
          id: nextMaskId(list),
          target: 'tv',
          detector: 'auto',
          box: b,
          cover: 'frost',
          frigate_mask: 'none',
        });
        selectedIdx = list.length - 1;
        renderBoxList();
        scrollSelectedCard();
        updateYaml();
        notify('Added box mask', 'ok');
      }
    } else {
      renderBoxList();
      updateYaml();
    }
    drawCanvas();
  };

  el.canvas.onpointercancel = () => {
    drag = null;
    drawCanvas();
  };

  if (typeof document.addEventListener === 'function') {
    document.addEventListener('keydown', (ev) => {
      const tag = ev && ev.target && ev.target.tagName ? String(ev.target.tagName).toUpperCase() : '';
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') {
        return;
      }
      if (!polyDraft) {
        return;
      }
      if (ev.key === 'Escape') {
        polyDraft = null;
        drawCanvas();
        notify('Cancelled polygon drawing', 'info');
      } else if (ev.key === 'Enter') {
        if (ev.preventDefault) {
          ev.preventDefault();
        }
        commitPolyDraft();
      }
    });
  }

  async function loadSnapshot(camName) {
    if (!camName) {
      if (imgUrl) {
        URL.revokeObjectURL(imgUrl);
        imgUrl = null;
      }
      img = null;
      drawCanvas();
      return;
    }
    const res = await apiFetch(API_BASE + '/' + encodeURIComponent(camName) + '/snapshot.jpg');
    if (!res.ok) {
      if (imgUrl) {
        URL.revokeObjectURL(imgUrl);
        imgUrl = null;
      }
      img = null;
      drawCanvas();
      return;
    }
    const blob = await res.blob();
    const nextUrl = URL.createObjectURL(blob);
    const nextImg = new Image();
    nextImg.onload = () => {
      const prevUrl = imgUrl;
      imgUrl = nextUrl;
      img = nextImg;
      drawCanvas();
      if (prevUrl) {
        URL.revokeObjectURL(prevUrl);
      }
    };
    nextImg.src = nextUrl;
  }

  function hasConfiguredBoxes(cam) {
    return Boolean(cam && ((cam.hints && cam.hints.length) || (cam.masks && cam.masks.length)));
  }

  function syncDebugTtl() {
    const cam = currentCam();
    el.dTtl.disabled = !cam || !cam.enabled || el.dMode.value === 'off';
  }

  function formatFrigateSync(fs) {
    if (!fs || !fs.configured_count) return 'off';
    if (!fs.connected) return 'offline';
    const parts = [];
    if (fs.motion_count > 0) parts.push(fs.motion_count + ' motion');
    if (fs.objects_count > 0) parts.push(fs.objects_count + ' objects');
    return parts.length ? 'synced (' + parts.join(', ') + ')' : 'pending';
  }

  function formatMaskCounts(cam) {
    const active = (cam.masks && cam.masks.length) || 0;
    const states = Array.isArray(cam.mask_states) ? cam.mask_states : [];
    const total = Math.max(states.length, (cam.hints && cam.hints.length) || 0, active);
    let grace = 0;
    let cleared = 0;
    states.forEach((s) => {
      if (s.status === 'grace') grace++;
      else if (s.status === 'cleared') cleared++;
    });
    const notes = [];
    if (grace > 0) notes.push(grace + ' grace');
    if (cleared > 0) notes.push(cleared + ' cleared');
    return active + '/' + total + (notes.length ? ' (' + notes.join(', ') + ')' : '');
  }

  function renderStatus(cam) {
    if (!cam) {
      el.pill.textContent = 'No cameras';
      el.probe.disabled = true;
      if (el.autoProbe) el.autoProbe.disabled = true;
      if (el.autoProbeInt) el.autoProbeInt.disabled = true;
      stopAutoProbe(true);
      el.dMode.disabled = true;
      el.dTtl.disabled = true;
      el.dApply.disabled = true;
      el.loadCfg.disabled = true;
      return;
    }
    el.probe.disabled = !cam.enabled || isProbing;
    el.dMode.disabled = !cam.enabled;
    el.dApply.disabled = !cam.enabled;
    if (el.autoProbe) el.autoProbe.disabled = !cam.enabled;
    if (el.autoProbeInt) el.autoProbeInt.disabled = !cam.enabled;
    if (!cam.enabled) {
      stopAutoProbe(true);
    }
    el.loadCfg.disabled = !hasConfiguredBoxes(cam);
    if (cam.debug_overlay) {
      el.dMode.value = cam.debug_overlay;
    }
    syncDebugTtl();
    let st = cam.enabled ? (cam.state || 'stable').toUpperCase() : 'DISABLED';
    if (isProbing) {
      st = 'PROBING';
    } else if (st === 'SETTLING' && cam.settling_remaining_secs > 0) {
      st = 'SETTLING (' + cam.settling_remaining_secs + 's)';
    }
    const dbgMode = cam.debug_overlay || 'off';
    const dbgTtl =
      dbgMode !== 'off' && cam.debug_ttl_remaining_secs > 0 ? ' (' + cam.debug_ttl_remaining_secs + 's)' : '';
    const bk = cam.backends && cam.backends.length ? cam.backends.join(',') : 'none';
    const parts = [st];
    if (cam.enabled) {
      parts.push('masks=' + formatMaskCounts(cam), 'frigate=' + formatFrigateSync(cam.frigate_sync));
    }
    parts.push('debug=' + dbgMode + dbgTtl, 'backend=' + bk);
    el.pill.textContent = parts.join(' | ');
  }

  function syncCameraView(cam) {
    drag = null;
    polyDraft = null;
    const list = curDrawn();
    if (selectedIdx >= list.length) {
      selectedIdx = list.length - 1;
    }
    renderStatus(cam);
    renderBoxList();
    updateYaml();
  }

  async function loadAll(opts) {
    const keepMsg = Boolean(opts && opts.keepMsg);
    if (!keepMsg) {
      setMsg('Loading mask state...');
    }
    const res = await apiFetch(API_BASE);
    if (!res.ok) {
      return false;
    }
    el.authBar.classList.add('hidden');
    data = await res.json();
    if (data.width && data.height) {
      el.canvas.width = data.width;
      el.canvas.height = data.height;
    }
    const prev = el.cam.value;
    el.cam.textContent = '';
    (data.cameras || []).forEach((c) => {
      const o = document.createElement('option');
      o.value = c.name;
      o.textContent = c.title + ' (' + c.name + ')' + (c.enabled ? '' : ' [masks off]');
      el.cam.append(o);
    });
    if (prev && (data.cameras || []).some((c) => c.name === prev)) {
      el.cam.value = prev;
    }
    const cam = currentCam();
    syncCameraView(cam);
    if (!keepMsg) {
      setMsg('Ready', 'ok');
    }
    await loadSnapshot(cam ? cam.name : '');
    return true;
  }

  async function runProbe(silent) {
    const cam = currentCam();
    if (!cam || !cam.enabled || isProbing) {
      return;
    }
    isProbing = true;
    renderStatus(cam);
    setMsg('Probing ' + cam.name + '...');
    try {
      const res = await apiFetch(API_BASE + '/' + encodeURIComponent(cam.name) + '/probe', {method: 'POST'});
      if (res.status === 401) {
        return;
      }
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        notify('Probe failed: ' + (body.error || res.status), 'err');
        return;
      }
      const n = Array.isArray(body.masks) ? body.masks.length : 0;
      const ts = body.top_scores && typeof body.top_scores === 'object' ? Object.entries(body.top_scores) : [];
      const scNote = ts.length ? ' (best ' + ts.map((e) => e[0] + '=' + Number(e[1]).toFixed(2)).join(', ') + ')' : '';
      isProbing = false;
      await loadAll({keepMsg: true});
      if (body.error) {
        notify('Probe error: ' + body.error, 'err');
        return;
      }
      const txt =
        'Probe complete: state=' + body.state + ', masks=' + n + ', changed=' + Boolean(body.boxes_changed) + scNote;
      if (silent) {
        setMsg(txt, 'ok');
      } else {
        notify(txt, 'ok');
      }
    } finally {
      if (isProbing) {
        isProbing = false;
        renderStatus(currentCam());
      }
    }
  }

  function syncAutoProbe() {
    const cam = currentCam();
    const ok = Boolean(cam && cam.enabled);
    if (el.autoProbe) el.autoProbe.disabled = !ok;
    if (el.autoProbeInt) el.autoProbeInt.disabled = !ok;
    stopAutoProbe(!ok);
    if (!ok || !el.autoProbe || !el.autoProbe.checked) {
      return;
    }
    const ms = Math.max(1000, Number(el.autoProbeInt && el.autoProbeInt.value) || 3000);
    autoProbeTimer = setInterval(() => {
      const c = currentCam();
      if (c && c.enabled && !isProbing) {
        runProbe(true);
      }
    }, ms);
  }

  async function applyDebug(mode, ttlSecs) {
    const cam = currentCam();
    if (!cam) {
      return;
    }
    const res = await apiFetch(API_BASE + '/' + encodeURIComponent(cam.name) + '/debug', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({mode, ttl_secs: ttlSecs}),
    });
    if (res.status === 401) {
      return;
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      notify('Debug update failed: ' + (body.error || res.status), 'err');
      return;
    }
    await loadAll({keepMsg: true});
    const lbl =
      body.mode === 'off' ? 'Debug overlay off' : 'Debug overlay set to ' + body.mode + ' (ttl=' + body.ttl_secs + 's)';
    notify(lbl, 'ok');
  }

  el.cam.onchange = () => {
    selectedIdx = -1;
    const cam = currentCam();
    syncCameraView(cam);
    loadSnapshot(cam ? cam.name : '');
  };

  el.refresh.onclick = async () => {
    if (await loadAll()) {
      showToast('Refreshed mask state', 'ok');
    }
  };

  if (el.modeBox) {
    el.modeBox.onclick = () => setDrawMode('box');
  }
  if (el.modePoly) {
    el.modePoly.onclick = () => setDrawMode('polygon');
  }
  if (el.gridToggle) {
    el.gridToggle.onchange = () => drawCanvas();
  }

  el.probe.onclick = () => runProbe(false);

  if (el.autoProbe) {
    el.autoProbe.onchange = () => {
      syncAutoProbe();
      const sec = Math.round((Number(el.autoProbeInt && el.autoProbeInt.value) || 3000) / 1000);
      if (el.autoProbe.checked) {
        showToast('Auto probe every ' + sec + 's', 'info');
        runProbe(true);
      } else {
        notify('Auto probe stopped', 'info');
      }
    };
  }

  if (el.autoProbeInt) {
    el.autoProbeInt.onchange = () => {
      syncAutoProbe();
      if (el.autoProbe && el.autoProbe.checked) {
        const sec = Math.round((Number(el.autoProbeInt.value) || 3000) / 1000);
        notify('Auto probe every ' + sec + 's', 'info');
      }
    };
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('beforeunload', () => stopAutoProbe(false));
  }

  el.dMode.onchange = syncDebugTtl;
  el.dApply.onclick = () => {
    const mode = el.dMode.value;
    return applyDebug(mode, mode === 'off' ? 0 : Number(el.dTtl.value || 0));
  };

  el.loadCfg.onclick = () => {
    const cam = currentCam();
    if (!hasConfiguredBoxes(cam)) {
      notify('No configured masks or hints to load for this camera', 'info');
      return;
    }
    polyDraft = null;
    drag = null;
    const maskById = new Map();
    (cam.masks || []).forEach((m) => {
      if (m && m.id && !maskById.has(m.id)) {
        maskById.set(m.id, m);
      }
    });
    const seen = new Set();
    const loaded = [];
    (cam.hints || []).forEach((h) => {
      if (!h || !h.id) {
        return;
      }
      const m = maskById.get(h.id);
      const target = (m && m.target) || 'tv';
      const det = (m && m.backend) || 'auto';
      const cover = (m && m.cover) || 'frost';
      const fm = (m && m.frigate_mask) || 'none';
      if (Array.isArray(h.polygon) && h.polygon.length >= 3) {
        seen.add(h.id);
        loaded.push({
          kind: 'polygon',
          id: h.id,
          target,
          detector: det,
          points: normSavedPoly(h.polygon),
          cover,
          frigate_mask: fm,
        });
      } else if (Array.isArray(h.approx_box) && h.approx_box.length === 4) {
        seen.add(h.id);
        loaded.push({
          kind: 'box',
          id: h.id,
          target,
          detector: det,
          box: normSavedBox(h.approx_box),
          cover,
          frigate_mask: fm,
        });
      }
    });
    (cam.masks || []).forEach((m) => {
      if (!m || !m.id || seen.has(m.id)) {
        return;
      }
      const cover = m.cover || 'frost';
      const fm = m.frigate_mask || 'none';
      const target = m.target || 'tv';
      const det = m.backend || 'auto';
      if (Array.isArray(m.polygon) && m.polygon.length >= 3 && !isRectPoly(m.polygon)) {
        seen.add(m.id);
        loaded.push({
          kind: 'polygon',
          id: m.id,
          target,
          detector: det,
          points: normSavedPoly(m.polygon),
          cover,
          frigate_mask: fm,
        });
      } else if (Array.isArray(m.box) && m.box.length === 4) {
        seen.add(m.id);
        loaded.push({kind: 'box', id: m.id, target, detector: det, box: normSavedBox(m.box), cover, frigate_mask: fm});
      }
    });
    setCurDrawn(loaded);
    selectedIdx = loaded.length ? 0 : -1;
    renderBoxList();
    updateYaml();
    drawCanvas();
    notify('Loaded ' + loaded.length + ' configured mask(s) for editing', 'ok');
  };

  el.clear.onclick = () => {
    polyDraft = null;
    setCurDrawn([]);
    selectedIdx = -1;
    renderBoxList();
    updateYaml();
    drawCanvas();
    notify('Cleared drawn masks', 'info');
  };

  el.copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(el.yaml.value);
      notify('Copied YAML to clipboard', 'ok');
    } catch (e) {
      el.yaml.select();
      const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
      const txt = ok ? 'Copied YAML to clipboard' : 'Selected YAML - press Ctrl+C';
      notify(txt, ok ? 'ok' : 'info');
    }
  };

  el.authForm.onsubmit = (ev) => {
    ev.preventDefault();
    setToken(el.tokIn.value.trim());
    el.tokIn.value = '';
    showToast('Saved Bearer token', 'info');
    loadAll();
  };

  el.tokClr.onclick = () => {
    setToken('');
    notify('Cleared sessionStorage token', 'info');
  };

  updateYaml();
  loadAll();
})();
