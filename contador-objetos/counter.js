/*
 * counter.js — Conteo de objetos en una imagen, sin dependencias.
 *
 * Proceso:
 *   1. Suavizado ligero de la imagen (reduce ruido del sensor).
 *   2. Estimación del color de fondo: primero con la mediana del borde de la
 *      foto, luego como un campo suave (convolución normalizada) para corregir
 *      sombras e iluminación desigual.
 *   3. "Contraste" de cada píxel respecto al fondo (distancia de color, o
 *      diferencia de brillo si se pide objetos oscuros / claros).
 *   4. Umbral automático (Otsu) ajustable con la sensibilidad.
 *   5. Limpieza: apertura morfológica y relleno de huecos pequeños.
 *   6. Transformada de distancia + agrupación por persistencia (tipo
 *      watershed) para separar objetos que se tocan: dos "picos" se
 *      consideran objetos distintos si el "cuello" entre ellos es lo bastante
 *      estrecho en relación con el más pequeño de los dos.
 *   7. Filtro de tamaño relativo al tamaño típico de los objetos.
 *
 * Funciona en el navegador (window.ObjectCounter) y en Node (module.exports).
 */
(function (global) {
  'use strict';

  var DEFAULTS = {
    mode: 'auto',        // 'auto' | 'dark' | 'light'
    sensitivity: 50,     // 0..100 (más alto = detecta contrastes más débiles)
    split: 50,           // 0..100 (0 = no separar objetos pegados)
    minSize: 20,         // % del tamaño típico por debajo del cual se ignora
    ignoreBorder: false, // no contar objetos cortados por el borde de la foto
    fillHoles: true
  };

  // ---------------------------------------------------------------- utilidades

  function boxBlur(src, w, h, r) {
    // Media en ventana cuadrada (2r+1)², recortada en los bordes. O(N).
    var tmp = new Float32Array(w * h);
    var out = new Float32Array(w * h);
    var x, y, acc, lo, hi;
    for (y = 0; y < h; y++) {
      var row = y * w;
      acc = 0;
      for (x = 0; x <= Math.min(r, w - 1); x++) acc += src[row + x];
      for (x = 0; x < w; x++) {
        lo = x - r; hi = x + r;
        tmp[row + x] = acc / (Math.min(hi, w - 1) - Math.max(lo, 0) + 1);
        if (hi + 1 < w) acc += src[row + hi + 1];
        if (lo >= 0) acc -= src[row + lo];
      }
    }
    for (x = 0; x < w; x++) {
      acc = 0;
      for (y = 0; y <= Math.min(r, h - 1); y++) acc += tmp[y * w + x];
      for (y = 0; y < h; y++) {
        lo = y - r; hi = y + r;
        out[y * w + x] = acc / (Math.min(hi, h - 1) - Math.max(lo, 0) + 1);
        if (hi + 1 < h) acc += tmp[(hi + 1) * w + x];
        if (lo >= 0) acc -= tmp[lo * w + x];
      }
    }
    return out;
  }

  function borderMedian(plane, w, h) {
    // Mediana de una franja del borde (≈3 % del lado menor).
    var band = Math.max(1, Math.round(Math.min(w, h) * 0.03));
    var hist = new Uint32Array(256), total = 0, x, y;
    for (y = 0; y < h; y++) {
      var inBandY = y < band || y >= h - band;
      for (x = 0; x < w; x++) {
        if (inBandY || x < band || x >= w - band) {
          hist[Math.max(0, Math.min(255, plane[y * w + x] | 0))]++;
          total++;
        }
      }
    }
    var half = total / 2, cum = 0;
    for (var i = 0; i < 256; i++) { cum += hist[i]; if (cum >= half) return i; }
    return 255;
  }

  function otsu(values, mask) {
    // Umbral de Otsu sobre los valores (opcionalmente sólo donde mask=1).
    var n = values.length, max = 0, i;
    for (i = 0; i < n; i++) if (values[i] > max) max = values[i];
    if (max <= 0) return { threshold: 0, max: 0 };
    var bins = 256, scale = (bins - 1) / max;
    var hist = new Float64Array(bins), total = 0;
    for (i = 0; i < n; i++) {
      if (mask && !mask[i]) continue;
      hist[Math.round(values[i] * scale)]++;
      total++;
    }
    var sum = 0;
    for (i = 0; i < bins; i++) sum += i * hist[i];
    var sumB = 0, wB = 0, best = 0, bestT = 0;
    for (i = 0; i < bins; i++) {
      wB += hist[i];
      if (wB === 0) continue;
      var wF = total - wB;
      if (wF === 0) break;
      sumB += i * hist[i];
      var mB = sumB / wB, mF = (sum - sumB) / wF;
      var between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) { best = between; bestT = i; }
    }
    return { threshold: (bestT + 0.5) / scale, max: max };
  }

  function morph(mask, w, h, r, dilateOp) {
    // Erosión / dilatación con elemento cuadrado (2r+1)², separable, O(N).
    // Fuera de la imagen no se considera ni fondo ni objeto (ventana recortada).
    var tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
    var x, y, cnt, lo, hi, size;
    for (y = 0; y < h; y++) {
      var row = y * w;
      cnt = 0;
      for (x = 0; x <= Math.min(r, w - 1); x++) cnt += mask[row + x];
      for (x = 0; x < w; x++) {
        lo = x - r; hi = x + r;
        size = Math.min(hi, w - 1) - Math.max(lo, 0) + 1;
        tmp[row + x] = dilateOp ? (cnt > 0 ? 1 : 0) : (cnt === size ? 1 : 0);
        if (hi + 1 < w) cnt += mask[row + hi + 1];
        if (lo >= 0) cnt -= mask[row + lo];
      }
    }
    for (x = 0; x < w; x++) {
      cnt = 0;
      for (y = 0; y <= Math.min(r, h - 1); y++) cnt += tmp[y * w + x];
      for (y = 0; y < h; y++) {
        lo = y - r; hi = y + r;
        size = Math.min(hi, h - 1) - Math.max(lo, 0) + 1;
        out[y * w + x] = dilateOp ? (cnt > 0 ? 1 : 0) : (cnt === size ? 1 : 0);
        if (hi + 1 < h) cnt += tmp[(hi + 1) * w + x];
        if (lo >= 0) cnt -= tmp[lo * w + x];
      }
    }
    return out;
  }

  function fillHoles(lab, w, h, maxArea) {
    // Rellena regiones de fondo encerradas (4-conexas) de área <= maxArea que
    // están rodeadas por UN SOLO objeto (p. ej. el brillo en el centro de una
    // moneda o el agujero de una arandela). Los huecos entre varios objetos
    // (el triángulo entre tres monedas) se dejan como fondo.
    var n = w * h, seen = new Uint8Array(n), stack = new Int32Array(n);
    var region = new Int32Array(n), filled = 0;
    for (var start = 0; start < n; start++) {
      if (lab[start] || seen[start]) continue;
      var sp = 0, rn = 0, touches = false, owner = 0, mixed = false;
      stack[sp++] = start; seen[start] = 1;
      while (sp) {
        var p = stack[--sp];
        region[rn++] = p;
        var x = p % w, y = (p - x) / w;
        if (x === 0 || y === 0 || x === w - 1 || y === h - 1) touches = true;
        var nbs = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
        for (var k = 0; k < 4; k++) {
          var q = nbs[k];
          if (q < 0) continue;
          var l = lab[q];
          if (l) {
            if (!owner) owner = l; else if (owner !== l) mixed = true;
          } else if (!seen[q]) { seen[q] = 1; stack[sp++] = q; }
        }
      }
      if (!touches && !mixed && owner && rn <= maxArea) {
        for (var j = 0; j < rn; j++) lab[region[j]] = owner;
        filled += rn;
      }
    }
    return filled;
  }

  function fillSoftHoles(mask, F, w, h, maxArea) {
    // Rellena los huecos encerrados cuyo borde es SUAVE: un reflejo dentro de
    // una moneda se desvanece poco a poco, mientras que el hueco entre objetos
    // que se tocan está rodeado de bordes nítidos de verdad. La nitidez se mide
    // con el gradiente del mapa de contraste en el borde del hueco, relativo
    // al de los bordes exteriores de los objetos de esta misma foto.
    var n = w * h, seen = new Uint8Array(n), stack = new Int32Array(n);
    var region = new Int32Array(n), holes = [], outer = [];
    function grad(i) {
      var x = i % w, y = (i - x) / w;
      if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) return 0;
      var gx = (F[i - w + 1] + 2 * F[i + 1] + F[i + w + 1]) - (F[i - w - 1] + 2 * F[i - 1] + F[i + w - 1]);
      var gy = (F[i + w - 1] + 2 * F[i + w] + F[i + w + 1]) - (F[i - w - 1] + 2 * F[i - w] + F[i - w + 1]);
      return Math.sqrt(gx * gx + gy * gy) / 8;
    }
    function median(a) { a.sort(function (p, q) { return p - q; }); return a.length ? a[a.length >> 1] : 0; }
    for (var start = 0; start < n; start++) {
      if (mask[start] || seen[start]) continue;
      var sp = 0, rn = 0, touches = false, edge = [];
      stack[sp++] = start; seen[start] = 1;
      while (sp) {
        var p = stack[--sp];
        region[rn++] = p;
        var x = p % w, y = (p - x) / w;
        if (x === 0 || y === 0 || x === w - 1 || y === h - 1) touches = true;
        var nbs = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
        for (var k = 0; k < 4; k++) {
          var q = nbs[k];
          if (q < 0) continue;
          if (mask[q]) { if (edge.length < 4000) edge.push(grad(q)); }
          else if (!seen[q]) { seen[q] = 1; stack[sp++] = q; }
        }
      }
      if (touches) { for (var e = 0; e < edge.length; e++) outer.push(edge[e]); }
      else if (rn <= maxArea) holes.push({ px: region.slice(0, rn), g: median(edge) });
    }
    if (!holes.length || !outer.length) return 0;
    var ref = median(outer), filled = 0;
    holes.forEach(function (hole) {
      if (hole.g < 0.45 * ref) {
        for (var j = 0; j < hole.px.length; j++) mask[hole.px[j]] = 1;
        filled += hole.px.length;
      }
    });
    return filled;
  }

  function fillInteriorHoles(lab, dist, w, h, maxArea) {
    // Distingue un hueco DENTRO de un objeto (reflejo, agujero de arandela) de
    // un hueco ENTRE objetos (el triángulo entre tres monedas). Desde cada
    // píxel que bordea el hueco se sube por la pendiente de la distancia hasta
    // su pico: si todos llegan al mismo objeto, el hueco es interior y se
    // rellena con ese objeto. Es más fiable que mirar las etiquetas del borde,
    // que cerca del fondo se asignan de forma irregular. Se exige que al menos
    // el 85 % de los ascensos lleguen al mismo objeto, para tolerar motas.
    var n = w * h, seen = new Uint8Array(n), stack = new Int32Array(n);
    var region = new Int32Array(n), filled = 0, maxSteps = 4 * Math.max(w, h);
    var dx8 = [-1, 0, 1, -1, 1, -1, 0, 1], dy8 = [-1, -1, -1, 0, 0, 1, 1, 1];
    function climb(p) {
      for (var step = 0; step < maxSteps; step++) {
        var x = p % w, y = (p - x) / w, best = p, bd = dist[p];
        for (var k = 0; k < 8; k++) {
          var xx = x + dx8[k], yy = y + dy8[k];
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          var q = yy * w + xx;
          if (dist[q] > bd) { bd = dist[q]; best = q; }
        }
        if (best === p) return p;
        p = best;
      }
      return p;
    }
    for (var start = 0; start < n; start++) {
      if (lab[start] || seen[start]) continue;
      var sp = 0, rn = 0, touches = false, votes = new Map(), nv = 0;
      stack[sp++] = start; seen[start] = 1;
      while (sp) {
        var p = stack[--sp];
        region[rn++] = p;
        var x = p % w, y = (p - x) / w;
        if (x === 0 || y === 0 || x === w - 1 || y === h - 1) touches = true;
        var nbs = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
        for (var k = 0; k < 4; k++) {
          var q = nbs[k];
          if (q < 0) continue;
          if (lab[q]) {
            if (!touches && rn <= maxArea) {
              var l = lab[climb(q)];
              votes.set(l, (votes.get(l) || 0) + 1);
              nv++;
            }
          } else if (!seen[q]) { seen[q] = 1; stack[sp++] = q; }
        }
      }
      var owner = 0, best = 0;
      votes.forEach(function (c, l) { if (c > best) { best = c; owner = l; } });
      if (!touches && owner && best >= 0.85 * nv && rn <= maxArea) {
        for (var j = 0; j < rn; j++) lab[region[j]] = owner;
        filled += rn;
      }
    }
    return filled;
  }

  function edt(mask, w, h) {
    // Transformada de distancia euclídea exacta (Felzenszwalb & Huttenlocher).
    // Distancia de cada píxel de objeto al fondo más cercano; el exterior de la
    // imagen cuenta como fondo.
    var INF = 1e20, n = w * h, i, x, y;
    var g = new Float64Array(n);
    for (i = 0; i < n; i++) g[i] = mask[i] ? INF : 0;
    var maxDim = Math.max(w, h);
    var f = new Float64Array(maxDim), d = new Float64Array(maxDim);
    var v = new Int32Array(maxDim), z = new Float64Array(maxDim + 1);

    function pass(len) {
      var k = 0, q, s;
      v[0] = 0; z[0] = -INF; z[1] = INF;
      for (q = 1; q < len; q++) {
        s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
        while (s <= z[k]) {
          k--;
          s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
        }
        k++; v[k] = q; z[k] = s; z[k + 1] = INF;
      }
      k = 0;
      for (q = 0; q < len; q++) {
        while (z[k + 1] < q) k++;
        d[q] = (q - v[k]) * (q - v[k]) + f[v[k]];
      }
    }

    for (x = 0; x < w; x++) {
      for (y = 0; y < h; y++) f[y] = g[y * w + x];
      pass(h);
      for (y = 0; y < h; y++) g[y * w + x] = d[y];
    }
    var out = new Float32Array(n);
    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) f[x] = g[y * w + x];
      pass(w);
      for (x = 0; x < w; x++) {
        i = y * w + x;
        if (!mask[i]) continue;
        var border = Math.min(x + 1, w - x, y + 1, h - y);
        out[i] = Math.min(Math.sqrt(d[x]), border);
      }
    }
    return out;
  }

  // ------------------------------------------------------------ segmentación

  function contrastMap(R, G, B, bgR, bgG, bgB, n, mode) {
    var F = new Float32Array(n), i;
    if (mode === 'dark' || mode === 'light') {
      var sign = mode === 'dark' ? -1 : 1;
      for (i = 0; i < n; i++) {
        var L = 0.299 * R[i] + 0.587 * G[i] + 0.114 * B[i];
        var Lb = 0.299 * bgR[i] + 0.587 * bgG[i] + 0.114 * bgB[i];
        var v = sign * (L - Lb);
        F[i] = v > 0 ? v : 0;
      }
    } else {
      for (i = 0; i < n; i++) {
        var dr = R[i] - bgR[i], dg = G[i] - bgG[i], db = B[i] - bgB[i];
        F[i] = Math.sqrt(dr * dr + dg * dg + db * db);
      }
    }
    return F;
  }

  function noiseLevel(F, n) {
    // Mediana y MAD del contraste (sobre una muestra). Como el fondo suele ser
    // mayoría, describen el ruido del fondo; si los objetos dominan, salen
    // altos y el umbral de Otsu acaba mandando.
    var step = Math.max(1, Math.floor(n / 60000)), sample = [];
    for (var i = 0; i < n; i += step) sample.push(F[i]);
    sample.sort(function (a, b) { return a - b; });
    var med = sample[sample.length >> 1];
    for (var j = 0; j < sample.length; j++) sample[j] = Math.abs(sample[j] - med);
    sample.sort(function (a, b) { return a - b; });
    return { median: med, mad: 1.4826 * sample[sample.length >> 1] };
  }

  function thresholdMask(F, n, sensitivity, mode) {
    // Otsu separa bien dos clases, pero con objetos de contrastes muy distintos
    // (cobre y plata sobre papel) deja fuera a los poco contrastados. Por eso
    // se usa el menor entre Otsu y un umbral de ruido (mediana + 6·MAD del
    // fondo), con un suelo mínimo para no contar el grano del sensor.
    var o = otsu(F);
    var noise = noiseLevel(F, n);
    var noiseThr = noise.median + 6 * Math.max(noise.mad, 1.5);
    // Sensibilidad 50 = neutra; 0 = umbral ×2; 100 = umbral ×½.
    var factor = Math.pow(2, (50 - sensitivity) / 50);
    var floor = (mode === 'auto' ? 14 : 9) * factor;
    var thr = Math.max(Math.min(o.threshold, noiseThr) * factor, floor);
    var mask = new Uint8Array(n);
    for (var i = 0; i < n; i++) mask[i] = F[i] > thr ? 1 : 0;
    return { mask: mask, threshold: thr };
  }

  function solve(A, b) {
    // Eliminación gaussiana con pivoteo parcial (sistemas pequeños).
    var n = b.length, i, j, k;
    for (i = 0; i < n; i++) {
      var piv = i;
      for (j = i + 1; j < n; j++) if (Math.abs(A[j][i]) > Math.abs(A[piv][i])) piv = j;
      var tA = A[i]; A[i] = A[piv]; A[piv] = tA;
      var tb = b[i]; b[i] = b[piv]; b[piv] = tb;
      if (Math.abs(A[i][i]) < 1e-12) return null;
      for (j = i + 1; j < n; j++) {
        var f = A[j][i] / A[i][i];
        for (k = i; k < n; k++) A[j][k] -= f * A[i][k];
        b[j] -= f * b[i];
      }
    }
    var x = new Array(n);
    for (i = n - 1; i >= 0; i--) {
      var s = b[i];
      for (j = i + 1; j < n; j++) s -= A[i][j] * x[j];
      x[i] = s / A[i][i];
    }
    return x;
  }

  function fitBackground(R, G, B, w, h, seedFn) {
    // Superficie cuadrática robusta por canal: modela viñeteo y luz lateral.
    // Se siembra con los píxeles que seedFn(índice, enBorde) marca como fondo
    // y se refina con todos los píxeles que se parecen al fondo ajustado.
    var step = Math.max(1, Math.round(Math.max(w, h) / 220));
    var band = Math.max(1, Math.round(Math.min(w, h) * 0.05));
    var sx = [], sy = [], sidx = [], inBand = [];
    for (var y = 0; y < h; y += step) {
      for (var x = 0; x < w; x += step) {
        sx.push(x / w - 0.5); sy.push(y / h - 0.5); sidx.push(y * w + x);
        inBand.push(seedFn(y * w + x, x < band || y < band || x >= w - band || y >= h - band));
      }
    }
    var m = sidx.length, i, c;
    var use = inBand.slice();
    var seeded = 0;
    for (i = 0; i < m; i++) if (use[i]) seeded++;
    if (seeded < 12) return null;
    var planes = [R, G, B], coef = [null, null, null];
    function basis(u, v) { return [1, u, v, u * u, u * v, v * v]; }

    for (var iter = 0; iter < 4; iter++) {
      var ok = true;
      for (c = 0; c < 3; c++) {
        var A = [], b = [0, 0, 0, 0, 0, 0], r, s;
        for (r = 0; r < 6; r++) A.push([0, 0, 0, 0, 0, 0]);
        for (i = 0; i < m; i++) {
          if (!use[i]) continue;
          var phi = basis(sx[i], sy[i]), val = planes[c][sidx[i]];
          for (r = 0; r < 6; r++) {
            b[r] += phi[r] * val;
            for (s = 0; s < 6; s++) A[r][s] += phi[r] * phi[s];
          }
        }
        for (r = 0; r < 6; r++) A[r][r] += 1e-6; // estabilidad
        var sol = solve(A, b);
        if (!sol) { ok = false; break; }
        coef[c] = sol;
      }
      if (!ok) return null;
      // Residuos (distancia de color) y nuevo conjunto de píxeles de fondo.
      var res = new Float32Array(m), cur = [];
      for (i = 0; i < m; i++) {
        var ph = basis(sx[i], sy[i]), d2 = 0;
        for (c = 0; c < 3; c++) {
          var pred = 0;
          for (var t = 0; t < 6; t++) pred += coef[c][t] * ph[t];
          var e = planes[c][sidx[i]] - pred;
          d2 += e * e;
        }
        res[i] = Math.sqrt(d2);
        if (use[i]) cur.push(res[i]);
      }
      cur.sort(function (a, b2) { return a - b2; });
      var med = cur.length ? cur[cur.length >> 1] : 0;
      var cutoff = Math.max(10, 3 * med);
      for (i = 0; i < m; i++) use[i] = res[i] < cutoff;
    }
    var out = [new Float32Array(w * h), new Float32Array(w * h), new Float32Array(w * h)];
    for (var yy = 0; yy < h; yy++) {
      var v = yy / h - 0.5;
      for (var xx = 0; xx < w; xx++) {
        var u = xx / w - 0.5, ph2 = basis(u, v), p = yy * w + xx;
        for (c = 0; c < 3; c++) {
          var acc = 0;
          for (var q = 0; q < 6; q++) acc += coef[c][q] * ph2[q];
          out[c][p] = acc;
        }
      }
    }
    return out;
  }

  function segment(rgba, w, h, opts) {
    var n = w * h, i;
    var R = new Float32Array(n), G = new Float32Array(n), B = new Float32Array(n);
    for (i = 0; i < n; i++) {
      R[i] = rgba[i * 4]; G[i] = rgba[i * 4 + 1]; B[i] = rgba[i * 4 + 2];
    }
    var minDim = Math.min(w, h), maxDim = Math.max(w, h);
    var blurR = Math.max(1, Math.round(maxDim / 700));
    R = boxBlur(R, w, h, blurR); G = boxBlur(G, w, h, blurR); B = boxBlur(B, w, h, blurR);

    // Pasada 1: fondo global suave (cuadrático robusto; si falla, mediana del borde).
    // · Automático: el fondo es lo que domina el borde de la foto.
    // · Oscuros / claros: el fondo es la clase de brillo opuesta (Otsu sobre la
    //   luminancia), así funciona aunque los objetos llenen casi toda la foto.
    var seedFn;
    if (opts.mode === 'dark' || opts.mode === 'light') {
      var L = new Float32Array(n);
      for (i = 0; i < n; i++) L[i] = 0.299 * R[i] + 0.587 * G[i] + 0.114 * B[i];
      var tL = otsu(L).threshold, bright = opts.mode === 'dark';
      seedFn = function (idx) { return bright ? L[idx] > tL : L[idx] < tL; };
    } else {
      seedFn = function (idx, onBorder) { return onBorder; };
    }
    var bg = fitBackground(R, G, B, w, h, seedFn);
    if (!bg) {
      bg = [new Float32Array(n).fill(borderMedian(R, w, h)),
            new Float32Array(n).fill(borderMedian(G, w, h)),
            new Float32Array(n).fill(borderMedian(B, w, h))];
    }
    var cR = bg[0], cG = bg[1], cB = bg[2];
    // La máscara para estimar el fondo usa SIEMPRE contraste absoluto de color,
    // para que en modo "oscuros" los objetos claros no contaminen el fondo.
    var first = thresholdMask(contrastMap(R, G, B, cR, cG, cB, n, 'auto'), n, opts.sensitivity, 'auto');

    // Pasada 2: fondo local (convolución normalizada sobre los píxeles que
    // no son objeto, con margen) → corrige sombras locales.
    var grow = morph(first.mask, w, h, Math.max(2, Math.round(minDim / 150)), true);
    var wgt = new Float32Array(n), mR = new Float32Array(n), mG = new Float32Array(n), mB = new Float32Array(n);
    for (i = 0; i < n; i++) {
      if (!grow[i]) { wgt[i] = 1; mR[i] = R[i]; mG[i] = G[i]; mB[i] = B[i]; }
    }
    var bigR = Math.max(4, Math.round(minDim / 6));
    var sw = boxBlur(wgt, w, h, bigR);
    var sR = boxBlur(mR, w, h, bigR), sG = boxBlur(mG, w, h, bigR), sB = boxBlur(mB, w, h, bigR);
    for (i = 0; i < n; i++) {
      var s = sw[i];
      if (s > 0.02) {
        // Mezcla suave con el fondo global donde hay poca evidencia local.
        var a = Math.min(1, s / 0.15);
        cR[i] = a * (sR[i] / s) + (1 - a) * cR[i];
        cG[i] = a * (sG[i] / s) + (1 - a) * cG[i];
        cB[i] = a * (sB[i] / s) + (1 - a) * cB[i];
      }
    }
    var Fc = contrastMap(R, G, B, cR, cG, cB, n, opts.mode);
    var res = thresholdMask(Fc, n, opts.sensitivity, opts.mode);
    var mask = res.mask;

    // Limpieza (los huecos se rellenan después de separar objetos).
    var openR = Math.max(1, Math.round(maxDim / 900));
    mask = morph(morph(mask, w, h, openR, false), w, h, openR, true);
    return { mask: mask, threshold: res.threshold, contrast: Fc };
  }

  // ------------------------------------------------- separación y etiquetado

  function cluster(mask, dist, w, h, split) {
    // Agrupación por persistencia sobre la transformada de distancia.
    // Se recorren los píxeles de mayor a menor distancia. Cuando dos grupos se
    // encuentran en un "cuello" de altura s, se fusionan si
    //    s >= ratio · min(pico1, pico2)   (cuello ancho → mismo objeto)
    // o si la diferencia es menor que ~1 px (ruido de discretización).
    var n = w * h, i;
    var ratio = split <= 0 ? 0 : 0.55 + 0.4 * Math.min(100, split) / 100;
    var absTol = 1.5;

    // Orden descendente por cubetas (distancia cuantizada a 1/4 px).
    var maxQ = 0, q = new Int32Array(n), count = 0;
    for (i = 0; i < n; i++) {
      if (!mask[i]) continue;
      q[i] = Math.floor(dist[i] * 4);
      if (q[i] > maxQ) maxQ = q[i];
      count++;
    }
    var start = new Int32Array(maxQ + 2);
    for (i = 0; i < n; i++) if (mask[i]) start[maxQ - q[i] + 1]++;
    for (i = 1; i < start.length; i++) start[i] += start[i - 1];
    var order = new Int32Array(count);
    for (i = 0; i < n; i++) if (mask[i]) order[start[maxQ - q[i]]++] = i;

    var parent = new Int32Array(n).fill(-1);
    var peak = new Float32Array(n);
    function find(a) {
      var r = a;
      while (parent[r] !== r) r = parent[r];
      while (parent[a] !== r) { var nx = parent[a]; parent[a] = r; a = nx; }
      return r;
    }
    var nb = [-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1];
    var roots = new Int32Array(8);

    for (var k = 0; k < count; k++) {
      var p = order[k], x = p % w, y = (p - x) / w, nr = 0, j;
      for (j = 0; j < 8; j++) {
        var dx = (j === 0 || j === 3 || j === 5) ? -1 : (j === 2 || j === 4 || j === 7) ? 1 : 0;
        var dy = j < 3 ? -1 : j > 4 ? 1 : 0;
        var xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        var qn = p + nb[j];
        if (parent[qn] === -1) continue;
        var r = find(qn), dup = false;
        for (var t = 0; t < nr; t++) if (roots[t] === r) { dup = true; break; }
        if (!dup) roots[nr++] = r;
      }
      if (nr === 0) { parent[p] = p; peak[p] = dist[p]; continue; }
      var g = roots[0];
      for (j = 1; j < nr; j++) if (peak[roots[j]] > peak[g]) g = roots[j];
      parent[p] = g;
      for (j = 0; j < nr; j++) {
        var other = find(roots[j]);
        g = find(g);
        if (other === g) continue;
        var lo = Math.min(peak[other], peak[g]);
        var s = dist[p];
        if (s >= ratio * lo || lo - s < absTol) {
          if (peak[other] > peak[g]) { parent[g] = other; g = other; }
          else parent[other] = g;
        }
      }
    }
    return { parent: parent, find: find };
  }

  function closeObjects(labels, objects, w, h) {
    // Cierre morfológico + relleno, objeto a objeto. Recupera el interior de
    // objetos cuya máscara queda en forma de "C" (p. ej. una moneda plateada
    // con un reflejo que llega al borde). Sólo se asignan píxeles de fondo,
    // nunca se roban píxeles a otro objeto.
    objects.forEach(function (o) {
      var bw0 = o.bbox[2] - o.bbox[0] + 1, bh0 = o.bbox[3] - o.bbox[1] + 1;
      var rc = Math.max(1, Math.round(0.12 * Math.min(bw0, bh0)));
      var pad = rc + 2;
      var x0 = Math.max(0, o.bbox[0] - pad), y0 = Math.max(0, o.bbox[1] - pad);
      var x1 = Math.min(w - 1, o.bbox[2] + pad), y1 = Math.min(h - 1, o.bbox[3] + pad);
      var bw = x1 - x0 + 1, bh = y1 - y0 + 1, x, y;
      var m = new Uint8Array(bw * bh);
      for (y = 0; y < bh; y++) for (x = 0; x < bw; x++) {
        if (labels[(y + y0) * w + x + x0] === o.id) m[y * bw + x] = 1;
      }
      var closed = morph(morph(m, bw, bh, rc, true), bw, bh, rc, false);
      for (y = 0; y < bh; y++) for (x = 0; x < bw; x++) closed[y * bw + x] |= m[y * bw + x];
      var tmp = new Int32Array(bw * bh);
      for (var k = 0; k < tmp.length; k++) tmp[k] = closed[k];
      fillHoles(tmp, bw, bh, bw * bh);
      // Sólo se asignan los huecos que quedan ENCERRADOS tras el cierre; lo
      // que añade el propio cierre (entrantes junto a vecinos) no se toca.
      for (y = 0; y < bh; y++) for (x = 0; x < bw; x++) {
        var li = y * bw + x, gi = (y + y0) * w + x + x0;
        if (tmp[li] && !closed[li] && !labels[gi]) labels[gi] = o.id;
      }
    });
  }

  function refineObjects(labels, objects, w, h) {
    // Recalcula área, centroide y caja, y coloca el marcador en el punto más
    // interior de cada objeto (máxima distancia al fondo o a otro objeto).
    var n = w * h, i, x, y;
    var inner = new Uint8Array(n);
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      i = y * w + x;
      var id = labels[i];
      if (!id) continue;
      if ((x > 0 && labels[i - 1] !== id) || (x < w - 1 && labels[i + 1] !== id) ||
          (y > 0 && labels[i - w] !== id) || (y < h - 1 && labels[i + w] !== id)) continue;
      inner[i] = 1;
    }
    var d = edt(inner, w, h);
    var byId = [];
    objects.forEach(function (o) {
      byId[o.id] = o;
      o.area = 0; o.sx = 0; o.sy = 0; o.best = -1;
      o.bbox = [w, h, 0, 0]; o.border = false;
    });
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      i = y * w + x;
      var ob = byId[labels[i]];
      if (!ob) continue;
      ob.area++; ob.sx += x; ob.sy += y;
      if (x < ob.bbox[0]) ob.bbox[0] = x; if (x > ob.bbox[2]) ob.bbox[2] = x;
      if (y < ob.bbox[1]) ob.bbox[1] = y; if (y > ob.bbox[3]) ob.bbox[3] = y;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) ob.border = true;
      if (d[i] > ob.best) { ob.best = d[i]; ob.x = x; ob.y = y; }
    }
    objects.forEach(function (o) {
      o.cx = o.sx / o.area; o.cy = o.sy / o.area;
      o.radius = Math.max(1, o.best + 1);
      delete o.sx; delete o.sy; delete o.best;
    });
  }

  function countObjects(image, options) {
    var t0 = Date.now();
    var opts = {}, key;
    for (key in DEFAULTS) opts[key] = DEFAULTS[key];
    if (options) for (key in options) if (options[key] !== undefined) opts[key] = options[key];

    var w = image.width, h = image.height, n = w * h, i;
    var seg = segment(image.data, w, h, opts);
    var mask = seg.mask;
    if (opts.fillHoles) fillSoftHoles(mask, seg.contrast, w, h, Math.round(n * 0.02));
    var dist = edt(mask, w, h);
    var cl = cluster(mask, dist, w, h, opts.split);

    // Etiqueta provisional = raíz del grupo + 1.
    var lab = new Int32Array(n);
    for (i = 0; i < n; i++) if (mask[i]) lab[i] = cl.find(i) + 1;
    if (opts.fillHoles && fillInteriorHoles(lab, dist, w, h, Math.round(n * 0.02)) > 0) {
      // Segunda pasada: un reflejo dentro de un objeto deja un agujero que
      // rebaja su "pico" y hace que se funda con un vecino. Con los huecos de
      // un solo dueño ya rellenos, se vuelve a separar.
      for (i = 0; i < n; i++) mask[i] = lab[i] ? 1 : 0;
      dist = edt(mask, w, h);
      cl = cluster(mask, dist, w, h, opts.split);
      for (i = 0; i < n; i++) lab[i] = mask[i] ? cl.find(i) + 1 : 0;
    }

    // Estadísticas por grupo (indexadas por la raíz, que es su píxel pico).
    var rootIndex = new Int32Array(n).fill(-1);
    var groups = [];
    for (i = 0; i < n; i++) {
      if (!lab[i]) continue;
      var r = lab[i] - 1, gi = rootIndex[r];
      if (gi === -1) {
        gi = rootIndex[r] = groups.length;
        groups.push({ root: r, area: 0, sx: 0, sy: 0, x0: w, y0: h, x1: 0, y1: 0, border: false });
      }
      var g = groups[gi], x = i % w, y = (i - x) / w;
      g.area++; g.sx += x; g.sy += y;
      if (x < g.x0) g.x0 = x; if (x > g.x1) g.x1 = x;
      if (y < g.y0) g.y0 = y; if (y > g.y1) g.y1 = y;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) g.border = true;
    }

    // Tamaño típico = mediana ponderada por área (robusta frente a motas).
    var noiseFloor = Math.max(6, Math.round(n * 0.00002));
    var cand = groups.filter(function (g) { return g.area >= noiseFloor; });
    var typical = 0;
    if (cand.length) {
      var sorted = cand.map(function (g) { return g.area; }).sort(function (a, b) { return a - b; });
      var tot = 0, half, cum = 0;
      for (i = 0; i < sorted.length; i++) tot += sorted[i];
      half = tot / 2;
      for (i = 0; i < sorted.length; i++) { cum += sorted[i]; if (cum >= half) { typical = sorted[i]; break; } }
    }
    var minArea = Math.max(noiseFloor, typical * opts.minSize / 100);

    var kept = cand.filter(function (g) {
      return g.area >= minArea && !(opts.ignoreBorder && g.border);
    });

    // Numeración en orden de lectura (filas de la altura típica).
    var rowH = Math.max(4, Math.sqrt(typical || 16));
    var objects = kept.map(function (g) {
      var px = g.root % w;
      return {
        x: px, y: (g.root - px) / w,          // pico: siempre dentro del objeto
        cx: g.sx / g.area, cy: g.sy / g.area, // centroide
        area: g.area, radius: dist[g.root],
        bbox: [g.x0, g.y0, g.x1, g.y1], border: g.border, _root: g.root
      };
    });
    // Filas: se recorre de arriba abajo y se abre una fila nueva cuando un
    // objeto queda más abajo que el primero de la fila actual en ~1 tamaño típico.
    objects.sort(function (a, b) { return a.cy - b.cy; });
    var rowStart = -Infinity, row = -1;
    objects.forEach(function (o) {
      if (o.cy - rowStart > rowH) { row++; rowStart = o.cy; }
      o._row = row;
    });
    objects.sort(function (a, b) { return a._row - b._row || a.cx - b.cx; });
    objects.forEach(function (o) { delete o._row; });

    var labels = new Int32Array(n);
    var objOfRoot = new Int32Array(n);
    objects.forEach(function (o, idx) { o.id = idx + 1; objOfRoot[o._root] = idx + 1; delete o._root; });
    for (i = 0; i < n; i++) if (lab[i]) labels[i] = objOfRoot[lab[i] - 1];
    if (opts.fillHoles) closeObjects(labels, objects, w, h);
    refineObjects(labels, objects, w, h);
    mask = new Uint8Array(n);
    for (i = 0; i < n; i++) mask[i] = labels[i] ? 1 : 0;

    return {
      count: objects.length,
      objects: objects,
      labels: labels,
      mask: mask,
      width: w,
      height: h,
      typicalArea: typical,
      typicalRadius: Math.sqrt(typical / Math.PI),
      threshold: seg.threshold,
      ms: Date.now() - t0
    };
  }

  var api = { countObjects: countObjects, DEFAULTS: DEFAULTS, _internal: { edt: edt, otsu: otsu, morph: morph, boxBlur: boxBlur } };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else global.ObjectCounter = api;
})(typeof window !== 'undefined' ? window : this);
