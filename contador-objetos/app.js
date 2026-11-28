/* app.js — Interfaz del Contador por Foto. Depende de counter.js (ObjectCounter). */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var els = {
    camera: $('camera'), file: $('file'), canvas: $('canvas'), viewport: $('viewport'), busy: $('busy'),
    count: $('count'), countUnit: $('count-unit'), breakdown: $('breakdown'), source: $('source'), error: $('error'),
    copy: $('copy'), download: $('download'), undo: $('undo'), resetEdits: $('reset-edits'),
    zoomIn: $('zoom-in'), zoomOut: $('zoom-out'), zoomVal: $('zoom-val'),
    sensitivity: $('sensitivity'), split: $('split'), minsize: $('minsize'), border: $('border'),
    sensitivityOut: $('sensitivity-out'), splitOut: $('split-out'), minsizeOut: $('minsize-out')
  };
  var ctx = els.canvas.getContext('2d');

  var ZOOMS = [1, 1.5, 2, 3, 4];
  var MARK = '#e0218a';          // marcador: magenta, legible sobre casi cualquier foto
  var STORAGE_KEY = 'contador-por-foto:ajustes';

  var state = {
    original: null,   // canvas con la foto (lado mayor ≤ 1600 px)
    src: null,        // canvas a la resolución de análisis
    srcData: null,    // ImageData de src (en caché)
    name: '', isSample: false, sampleCount: 0,
    result: null, overlays: null,
    edits: { added: [], removed: [] },
    removedMap: new Map(),   // id de objeto → registro de "quitado"
    history: [],
    zoom: 1, view: 'photo', maxSide: 1000,
    options: { mode: 'auto', sensitivity: 50, split: 50, minSize: 20, ignoreBorder: false },
    layout: [], display: { w: 0, h: 0, s: 1 }
  };

  // ------------------------------------------------------------ ajustes

  function loadSettings() {
    try {
      var saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
      if (saved && typeof saved === 'object') {
        ['mode', 'sensitivity', 'split', 'minSize', 'ignoreBorder'].forEach(function (k) {
          if (k in saved) state.options[k] = saved[k];
        });
        if (saved.maxSide === 1000 || saved.maxSide === 1600) state.maxSide = saved.maxSide;
      }
    } catch (e) { /* almacenamiento no disponible: se usan los valores por defecto */ }
    var o = state.options;
    var modeInput = document.querySelector('input[name=mode][value="' + o.mode + '"]');
    if (modeInput) modeInput.checked = true; else o.mode = 'auto';
    els.sensitivity.value = o.sensitivity;
    els.split.value = o.split;
    els.minsize.value = o.minSize;
    els.border.checked = !!o.ignoreBorder;
    var det = document.querySelector('input[name=detail][value="' + state.maxSide + '"]');
    if (det) det.checked = true;
    syncOutputs();
  }

  function saveSettings() {
    try {
      var data = Object.assign({ maxSide: state.maxSide }, state.options);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch (e) { /* sin almacenamiento: no pasa nada */ }
  }

  function syncOutputs() {
    els.sensitivityOut.textContent = els.sensitivity.value;
    els.splitOut.textContent = els.split.value === '0' ? 'No' : els.split.value;
    els.minsizeOut.textContent = els.minsize.value + ' %';
  }

  // ------------------------------------------------------------ carga de imágenes

  function showError(msg) {
    els.error.textContent = msg;
    els.error.hidden = !msg;
  }

  function fitCanvas(source, maxSide) {
    var sw = source.width, sh = source.height;
    var k = Math.min(1, maxSide / Math.max(sw, sh));
    var c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(sw * k));
    c.height = Math.max(1, Math.round(sh * k));
    var cx = c.getContext('2d');
    cx.imageSmoothingQuality = 'high';
    cx.drawImage(source, 0, 0, c.width, c.height);
    return c;
  }

  function decodeFile(file) {
    var fallback = function () {
      return new Promise(function (resolve, reject) {
        var url = URL.createObjectURL(file), img = new Image();
        img.onload = function () {
          var c = fitCanvas(img, 1600);
          URL.revokeObjectURL(url);
          resolve(c);
        };
        img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('decode')); };
        img.src = url;
      });
    };
    if (typeof createImageBitmap === 'function') {
      return createImageBitmap(file, { imageOrientation: 'from-image' })
        .then(function (bmp) { var c = fitCanvas(bmp, 1600); if (bmp.close) bmp.close(); return c; })
        .catch(fallback);
    }
    return fallback();
  }

  function loadFile(file) {
    if (!file) return;
    showError('');
    decodeFile(file).then(function (canvas) {
      setImage(canvas, file.name || 'Imagen pegada', false);
    }).catch(function () {
      var heic = /\.(heic|heif)$/i.test(file.name || '') || /hei[cf]/i.test(file.type || '');
      showError(heic
        ? 'Este navegador no puede abrir fotos HEIC. En el iPhone, usa "Tomar foto" desde aquí o exporta la foto como JPG.'
        : 'No se pudo abrir ese archivo como imagen. Prueba con una foto JPG o PNG.');
    });
  }

  function setImage(canvas, name, isSample, sampleCount) {
    state.original = canvas;
    state.name = name;
    state.isSample = isSample;
    state.sampleCount = sampleCount || 0;
    state.edits = { added: [], removed: [] };
    state.history = [];
    state.zoom = 1;
    state.result = null;
    prepareSource();
    els.viewport.scrollTop = 0; els.viewport.scrollLeft = 0;
    schedule();
  }

  function prepareSource() {
    if (!state.original) return;
    state.src = fitCanvas(state.original, state.maxSide);
    state.srcData = state.src.getContext('2d').getImageData(0, 0, state.src.width, state.src.height);
  }

  // ------------------------------------------------------------ conteo (worker + respaldo)

  var worker = null;
  try {
    worker = new Worker('worker.js');
    worker.onmessage = function (e) { finishJob(e.data.job, e.data.result, e.data.error); };
    worker.onerror = function (ev) {
      if (ev && ev.preventDefault) ev.preventDefault();
      worker = null;
      if (running) runOnMainThread(running);   // reintenta el trabajo en curso
    };
  } catch (e) { worker = null; }

  var jobSeq = 0, running = null, pending = false, busyTimer = 0;

  function schedule() {
    if (!state.srcData) return;
    pending = true;
    if (!running) startJob();
  }

  function startJob() {
    pending = false;
    var job = { id: ++jobSeq, options: Object.assign({}, state.options), srcData: state.srcData };
    running = job;
    clearTimeout(busyTimer);
    busyTimer = setTimeout(function () { els.busy.hidden = false; }, 150);
    if (worker) {
      var d = job.srcData;
      worker.postMessage({ job: job.id, data: d.data.slice(), width: d.width, height: d.height, options: job.options });
    } else {
      runOnMainThread(job);
    }
  }

  function runOnMainThread(job) {
    // Cede un fotograma para que se pinte "Contando…".
    setTimeout(function () {
      if (running !== job) return;
      try {
        var r = window.ObjectCounter.countObjects(job.srcData, job.options);
        finishJob(job.id, r, null);
      } catch (err) { finishJob(job.id, null, String(err && err.message || err)); }
    }, 30);
  }

  function finishJob(id, result, error) {
    if (!running || running.id !== id) return;
    var job = running;
    running = null;
    if (pending) { startJob(); return; }  // ya hay ajustes más nuevos
    clearTimeout(busyTimer);
    els.busy.hidden = true;
    if (error || !result) { showError('No se pudo analizar la imagen (' + (error || 'error desconocido') + ').'); return; }
    if (job.srcData !== state.srcData) return; // la imagen cambió mientras tanto
    state.result = result;
    state.overlays = buildOverlays(result);
    resolveEdits();
    render();
    updateReadout();
  }

  // ------------------------------------------------------------ superposiciones

  function colorFor(id) {
    // Tonos repartidos con el ángulo áureo: vecinos con colores distintos.
    var hue = (id * 137.508) % 360, s = 0.75, l = 0.55;
    var a = s * Math.min(l, 1 - l);
    var f = function (n) {
      var k = (n + hue / 30) % 12;
      return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
    };
    return [f(0), f(8), f(4)];
  }

  function buildOverlays(res) {
    var w = res.width, h = res.height, L = res.labels;
    var palette = [[0, 0, 0]];
    for (var k = 1; k <= res.objects.length; k++) palette.push(colorFor(k));
    var photo = new ImageData(w, h), detect = new ImageData(w, h);
    var P = photo.data, D = detect.data;
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var i = y * w + x, id = L[i];
        if (!id) continue;
        var edge = x === 0 || y === 0 || x === w - 1 || y === h - 1 ||
          L[i - 1] !== id || L[i + 1] !== id || L[i - w] !== id || L[i + w] !== id;
        var c = palette[id], o = i * 4;
        P[o] = D[o] = c[0]; P[o + 1] = D[o + 1] = c[1]; P[o + 2] = D[o + 2] = c[2];
        P[o + 3] = edge ? 235 : 38;
        D[o + 3] = edge ? 255 : 170;
      }
    }
    return { photo: toCanvas(photo), detect: toCanvas(detect) };
  }

  function toCanvas(imgData) {
    var c = document.createElement('canvas');
    c.width = imgData.width; c.height = imgData.height;
    c.getContext('2d').putImageData(imgData, 0, 0);
    return c;
  }

  // ------------------------------------------------------------ correcciones

  function objectAt(x, y) {
    var r = state.result;
    if (!r) return 0;
    var xi = Math.round(x), yi = Math.round(y);
    if (xi >= 0 && yi >= 0 && xi < r.width && yi < r.height) {
      var id = r.labels[yi * r.width + xi];
      if (id) return id;
    }
    // Si el punto cae justo fuera, el pico más cercano dentro de un radio típico.
    var best = 0, bestD = Math.pow(Math.max(4, r.typicalRadius * 1.2), 2);
    r.objects.forEach(function (o) {
      var d = (o.x - x) * (o.x - x) + (o.y - y) * (o.y - y);
      if (d < bestD) { bestD = d; best = o.id; }
    });
    return best;
  }

  function resolveEdits() {
    // Los "quitados" se guardan como posiciones, así sobreviven a un re-conteo
    // con otros ajustes: se vuelven a asociar al objeto que haya en ese punto.
    state.removedMap = new Map();
    state.edits.removed.forEach(function (rec) {
      var id = objectAt(rec.x, rec.y);
      if (id && !state.removedMap.has(id)) state.removedMap.set(id, rec);
    });
  }

  function pushHistory() {
    state.history.push(JSON.stringify(state.edits));
    if (state.history.length > 200) state.history.shift();
  }

  function undo() {
    if (!state.history.length) return;
    state.edits = JSON.parse(state.history.pop());
    afterEdit();
  }

  function afterEdit() {
    resolveEdits();
    render();
    updateReadout();
  }

  // ------------------------------------------------------------ dibujo

  function markerRadius(objRadiusDisplay) {
    // Tamaño uniforme (según el objeto típico) para que todos lleven número.
    return Math.max(8, Math.min(15, objRadiusDisplay * 0.5));
  }

  function render() {
    var src = state.src;
    if (!src) return;
    var vpW = els.viewport.clientWidth;
    var maxH = Math.max(220, Math.min(window.innerHeight * 0.78, 900));
    var fit = Math.min(vpW / src.width, maxH / src.height);
    var s = fit * state.zoom;
    var dw = Math.max(1, Math.round(src.width * s)), dh = Math.max(1, Math.round(src.height * s));
    var dpr = window.devicePixelRatio || 1;
    var k = Math.min(dpr, 4096 / Math.max(dw, dh));
    var bw = Math.round(dw * k), bh = Math.round(dh * k);
    if (els.canvas.width !== bw || els.canvas.height !== bh) { els.canvas.width = bw; els.canvas.height = bh; }
    els.canvas.style.width = dw + 'px';
    els.canvas.style.height = dh + 'px';
    state.display = { w: dw, h: dh, s: dw / src.width };
    ctx.setTransform(bw / dw, 0, 0, bh / dh, 0, 0);
    drawScene(ctx, dw, dh, state.display.s, true);
    els.zoomVal.textContent = Math.round(state.zoom * 100) + '%';
    els.zoomOut.disabled = state.zoom <= ZOOMS[0];
    els.zoomIn.disabled = state.zoom >= ZOOMS[ZOOMS.length - 1];
  }

  function drawScene(c, dw, dh, s, recordLayout) {
    var res = state.result, detect = state.view === 'detect';
    c.imageSmoothingEnabled = true;
    c.imageSmoothingQuality = 'high';
    c.clearRect(0, 0, dw, dh);
    c.drawImage(state.src, 0, 0, dw, dh);
    var layout = [];
    if (res && state.overlays) {
      if (detect) { c.fillStyle = 'rgba(8, 12, 16, 0.6)'; c.fillRect(0, 0, dw, dh); }
      c.drawImage(detect ? state.overlays.detect : state.overlays.photo, 0, 0, dw, dh);

      var n = 0;
      var autoR = markerRadius(res.typicalRadius * s);
      res.objects.forEach(function (o) {
        var x = o.x * s, y = o.y * s;
        if (state.removedMap.has(o.id)) {
          drawRemoved(c, x, y, autoR);
          layout.push({ kind: 'removed', x: x, y: y, r: autoR, ref: state.removedMap.get(o.id) });
        } else {
          n++;
          drawMarker(c, x, y, autoR, n, false);
          layout.push({ kind: 'auto', x: x, y: y, r: autoR, ref: o });
        }
      });
      state.edits.added.forEach(function (a) {
        n++;
        var x = a.x * s, y = a.y * s;
        drawMarker(c, x, y, autoR, n, true);
        layout.push({ kind: 'manual', x: x, y: y, r: autoR, ref: a });
      });
    }
    if (recordLayout) state.layout = layout;
  }

  function drawMarker(c, x, y, r, num, manual) {
    c.beginPath();
    c.arc(x, y, r, 0, Math.PI * 2);
    c.fillStyle = manual ? '#ffffff' : MARK;
    c.fill();
    c.lineWidth = manual ? Math.max(2, r * 0.28) : Math.max(1.5, r * 0.16);
    c.strokeStyle = manual ? MARK : '#ffffff';
    c.stroke();
    if (r >= 8) {
      var digits = String(num).length;
      var size = Math.min(r * 1.15, (r * 2.1) / (digits * 0.62));
      c.font = '600 ' + size.toFixed(1) + 'px "IBM Plex Mono", ui-monospace, Menlo, monospace';
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillStyle = manual ? MARK : '#ffffff';
      c.fillText(String(num), x, y + size * 0.04);
    }
  }

  function drawRemoved(c, x, y, r) {
    var q = r * 0.62;
    c.beginPath();
    c.arc(x, y, r, 0, Math.PI * 2);
    c.fillStyle = 'rgba(20, 24, 28, 0.55)';
    c.fill();
    c.lineWidth = Math.max(1.5, r * 0.18);
    c.strokeStyle = '#ffffff';
    c.beginPath();
    c.moveTo(x - q, y - q); c.lineTo(x + q, y + q);
    c.moveTo(x + q, y - q); c.lineTo(x - q, y + q);
    c.stroke();
  }

  // ------------------------------------------------------------ lectura

  function totals() {
    var res = state.result;
    if (!res) return null;
    var removed = state.removedMap.size, added = state.edits.added.length;
    return { auto: res.count, removed: removed, added: added, total: res.count - removed + added };
  }

  function updateReadout() {
    var t = totals();
    if (!t) { els.count.textContent = '–'; return; }
    els.count.textContent = String(t.total);
    els.countUnit.textContent = t.total === 1 ? 'objeto' : 'objetos';
    var parts = [t.auto + ' detectados'];
    if (t.removed) parts.push('−' + t.removed + ' quitados');
    if (t.added) parts.push('+' + t.added + ' añadidos');
    els.breakdown.textContent = parts.join(' · ') + ' · ' + state.result.ms + ' ms';
    els.source.innerHTML = '';
    if (state.isSample) {
      var tag = document.createElement('span');
      tag.className = 'tag'; tag.textContent = 'Ejemplo';
      els.source.appendChild(tag);
      els.source.appendChild(document.createTextNode(
        'Foto generada con ' + state.sampleCount + ' monedas, algunas pegadas. Usa "Tomar foto" para contar las tuyas.'));
    } else {
      els.source.textContent = state.name;
    }
    els.undo.disabled = !state.history.length;
    els.resetEdits.disabled = !(state.edits.added.length || state.edits.removed.length);
  }

  // ------------------------------------------------------------ interacción con la foto

  els.canvas.addEventListener('click', function (e) {
    if (!state.result) return;
    var rect = els.canvas.getBoundingClientRect();
    var x = e.clientX - rect.left, y = e.clientY - rect.top;
    var slop = e.pointerType === 'mouse' ? 4 : 10;
    var hit = null, bestD = Infinity;
    state.layout.forEach(function (m) {
      var d = Math.hypot(m.x - x, m.y - y);
      if (d <= m.r + slop && d < bestD) { bestD = d; hit = m; }
    });
    pushHistory();
    if (!hit) {
      var s = state.display.s;
      state.edits.added.push({ x: x / s, y: y / s });
    } else if (hit.kind === 'auto') {
      state.edits.removed.push({ x: hit.ref.x, y: hit.ref.y });
    } else if (hit.kind === 'removed') {
      state.edits.removed = state.edits.removed.filter(function (r) { return r !== hit.ref; });
    } else if (hit.kind === 'manual') {
      state.edits.added = state.edits.added.filter(function (a) { return a !== hit.ref; });
    }
    afterEdit();
  });

  els.undo.addEventListener('click', undo);
  els.resetEdits.addEventListener('click', function () {
    pushHistory();
    state.edits = { added: [], removed: [] };
    afterEdit();
  });
  document.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'z' || e.key === 'Z')) {
      var tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' && e.target.type !== 'range' && e.target.type !== 'radio' && e.target.type !== 'checkbox') return;
      e.preventDefault();
      undo();
    }
  });

  function setZoom(z) {
    var vp = els.viewport;
    // Mantiene centrado el mismo punto de la foto.
    var cx = (vp.scrollLeft + vp.clientWidth / 2) / Math.max(1, els.canvas.clientWidth);
    var cy = (vp.scrollTop + vp.clientHeight / 2) / Math.max(1, els.canvas.clientHeight);
    state.zoom = z;
    render();
    vp.scrollLeft = cx * els.canvas.clientWidth - vp.clientWidth / 2;
    vp.scrollTop = cy * els.canvas.clientHeight - vp.clientHeight / 2;
  }
  els.zoomIn.addEventListener('click', function () {
    var next = ZOOMS.filter(function (z) { return z > state.zoom; })[0];
    if (next) setZoom(next);
  });
  els.zoomOut.addEventListener('click', function () {
    var prev = ZOOMS.filter(function (z) { return z < state.zoom; }).pop();
    if (prev) setZoom(prev);
  });

  // ------------------------------------------------------------ controles

  document.querySelectorAll('input[name=view]').forEach(function (r) {
    r.addEventListener('change', function () { state.view = r.value; render(); });
  });
  document.querySelectorAll('input[name=mode]').forEach(function (r) {
    r.addEventListener('change', function () { state.options.mode = r.value; saveSettings(); schedule(); });
  });
  document.querySelectorAll('input[name=detail]').forEach(function (r) {
    r.addEventListener('change', function () {
      state.maxSide = Number(r.value);
      saveSettings();
      // Las correcciones están en píxeles de análisis: se reescalan.
      var old = state.src;
      prepareSource();
      if (old && state.src) {
        var k = state.src.width / old.width;
        var scale = function (p) { p.x *= k; p.y *= k; };
        state.edits.added.forEach(scale); state.edits.removed.forEach(scale);
        state.history = [];
      }
      schedule();
    });
  });

  var debounce = 0;
  function sliderChanged() {
    syncOutputs();
    state.options.sensitivity = Number(els.sensitivity.value);
    state.options.split = Number(els.split.value);
    state.options.minSize = Number(els.minsize.value);
    clearTimeout(debounce);
    debounce = setTimeout(function () { saveSettings(); schedule(); }, 120);
  }
  [els.sensitivity, els.split, els.minsize].forEach(function (el) { el.addEventListener('input', sliderChanged); });
  els.border.addEventListener('change', function () {
    state.options.ignoreBorder = els.border.checked; saveSettings(); schedule();
  });

  [els.camera, els.file].forEach(function (input) {
    input.addEventListener('change', function () {
      if (input.files && input.files[0]) loadFile(input.files[0]);
      input.value = '';
    });
  });

  // Arrastrar y soltar / pegar
  ['dragenter', 'dragover'].forEach(function (t) {
    els.viewport.addEventListener(t, function (e) { e.preventDefault(); els.viewport.classList.add('drop'); });
  });
  ['dragleave', 'drop'].forEach(function (t) {
    els.viewport.addEventListener(t, function () { els.viewport.classList.remove('drop'); });
  });
  els.viewport.addEventListener('drop', function (e) {
    e.preventDefault();
    var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) loadFile(f);
  });
  document.addEventListener('paste', function (e) {
    var items = (e.clipboardData && e.clipboardData.items) || [];
    for (var i = 0; i < items.length; i++) {
      if (items[i].type.indexOf('image/') === 0) { loadFile(items[i].getAsFile()); e.preventDefault(); return; }
    }
  });

  // ------------------------------------------------------------ copiar / guardar

  function flash(btn, text) {
    var original = btn.dataset.label || btn.textContent;
    btn.dataset.label = original;
    btn.textContent = text;
    clearTimeout(btn._t);
    btn._t = setTimeout(function () { btn.textContent = original; }, 1600);
  }

  els.copy.addEventListener('click', function () {
    var t = totals();
    if (!t) return;
    var text = t.total + (t.total === 1 ? ' objeto' : ' objetos');
    if (t.removed || t.added) text += ' (' + t.auto + ' detectados, −' + t.removed + ' quitados, +' + t.added + ' añadidos)';
    var fallback = function () {
      var sel = window.getSelection(), range = document.createRange();
      range.selectNodeContents(els.count);
      sel.removeAllRanges(); sel.addRange(range);
      flash(els.copy, 'Selecciónalo y cópialo');
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { flash(els.copy, 'Copiado'); }, fallback);
    } else fallback();
  });

  // Dentro de un marco incrustado las descargas están bloqueadas: se oculta el botón.
  var embedded = true;
  try { embedded = window.self !== window.top; } catch (e) { embedded = true; }
  els.download.hidden = embedded;
  els.download.addEventListener('click', function () {
    if (!state.result) return;
    var k = Math.max(1, 1400 / Math.max(state.src.width, state.src.height));
    var c = document.createElement('canvas');
    c.width = Math.round(state.src.width * k); c.height = Math.round(state.src.height * k);
    var cx = c.getContext('2d');
    drawScene(cx, c.width, c.height, k, false);
    var t = totals();
    // Rótulo con el total en la esquina.
    var label = t.total + (t.total === 1 ? ' objeto' : ' objetos');
    var fs = Math.round(c.width / 28);
    cx.font = '600 ' + fs + 'px "IBM Plex Mono", ui-monospace, monospace';
    var tw = cx.measureText(label).width;
    cx.fillStyle = 'rgba(10, 16, 20, 0.8)';
    cx.fillRect(fs * 0.5, fs * 0.5, tw + fs, fs * 1.6);
    cx.fillStyle = '#ffffff'; cx.textBaseline = 'middle'; cx.textAlign = 'left';
    cx.fillText(label, fs, fs * 1.3);
    c.toBlob(function (blob) {
      if (!blob) return;
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'recuento-' + t.total + '.png';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
    }, 'image/png');
  });

  // ------------------------------------------------------------ foto de ejemplo

  function makeSample() {
    // Monedas sobre papel, con sombra suave y luz lateral. Determinista.
    var W = 1200, H = 820, c = document.createElement('canvas');
    c.width = W; c.height = H;
    var g = c.getContext('2d');
    var seed = 20261128;
    var rand = function () { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };

    g.fillStyle = '#ebe6db';
    g.fillRect(0, 0, W, H);
    var light = g.createLinearGradient(0, 0, W, H);
    light.addColorStop(0, 'rgba(255,255,255,0.18)');
    light.addColorStop(1, 'rgba(60,50,30,0.16)');
    g.fillStyle = light; g.fillRect(0, 0, W, H);

    var kinds = [
      { base: [184, 115, 58], r: 46 },  // cobre
      { base: [188, 190, 194], r: 52 }, // plata
      { base: [201, 163, 74], r: 58 }   // dorada
    ];
    var k0 = kinds[0], k1 = kinds[1], k2 = kinds[2];
    var coin = function (x, y, kd) { return { x: x, y: y, r: kd.r, base: kd.base }; };
    // Grupos de monedas que se tocan (lo difícil de contar).
    var coins = [
      coin(300, 330, k0), coin(300 + 2 * k0.r - 3, 336, k0),                    // pareja de cobre
      coin(700, 560, k1), coin(700 + k1.r + k2.r - 3, 552, k2),                  // plata + dorada
      coin(980, 250, k2), coin(980 + 2 * k2.r - 3, 256, k2),                     // trío dorado
      coin(980 + k2.r, 256 + 1.72 * k2.r, k2)
    ];
    // Sueltas: colocación aleatoria determinista, siempre con hueco entre ellas.
    var tries = 0;
    while (coins.length < 25 && tries++ < 5000) {
      var kd = kinds[Math.floor(rand() * 3)];
      var c0 = coin(70 + rand() * (W - 140), 70 + rand() * (H - 140), kd);
      var free = coins.every(function (o) { return Math.hypot(o.x - c0.x, o.y - c0.y) > o.r + c0.r + 28; });
      if (free) coins.push(c0);
    }

    coins.forEach(function (cn) {
      var b = cn.base;
      g.save();
      g.shadowColor = 'rgba(40, 30, 20, 0.28)';
      g.shadowBlur = 10; g.shadowOffsetX = 3; g.shadowOffsetY = 5;
      g.beginPath(); g.arc(cn.x, cn.y, cn.r, 0, Math.PI * 2);
      g.fillStyle = 'rgb(' + b.join(',') + ')';
      g.fill();
      g.restore();
      var rg = g.createRadialGradient(cn.x - cn.r * 0.35, cn.y - cn.r * 0.4, cn.r * 0.1, cn.x, cn.y, cn.r);
      rg.addColorStop(0, 'rgba(255,255,255,0.45)');
      rg.addColorStop(0.55, 'rgba(255,255,255,0)');
      rg.addColorStop(1, 'rgba(0,0,0,0.28)');
      g.beginPath(); g.arc(cn.x, cn.y, cn.r, 0, Math.PI * 2);
      g.fillStyle = rg; g.fill();
      g.lineWidth = 2.5; g.strokeStyle = 'rgba(0,0,0,0.22)'; g.stroke();
      g.beginPath(); g.arc(cn.x, cn.y, cn.r * 0.8, 0, Math.PI * 2);
      g.lineWidth = 1.5; g.strokeStyle = 'rgba(0,0,0,0.12)'; g.stroke();
    });

    // Grano del papel y del sensor.
    var img = g.getImageData(0, 0, W, H), d = img.data;
    for (var p = 0; p < d.length; p += 4) {
      var nz = (rand() - 0.5) * 14;
      d[p] += nz; d[p + 1] += nz; d[p + 2] += nz;
    }
    g.putImageData(img, 0, 0);
    return { canvas: c, count: coins.length };
  }

  // ------------------------------------------------------------ arranque

  var lastW = 0;
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(function () {
      var w = els.viewport.clientWidth;
      if (w !== lastW) { lastW = w; render(); }
    }).observe(els.viewport);
  } else {
    window.addEventListener('resize', render);
  }

  // Re-dibuja cuando llegue la fuente de los números de los marcadores.
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(render);

  loadSettings();
  var sample = makeSample();
  setImage(sample.canvas, 'Ejemplo', true, sample.count);

  // Expuesto para pruebas automáticas.
  window.__contador = { state: state, totals: totals };
})();
