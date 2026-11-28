// Ejecutar con:  node --test contador-objetos/tests/
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { countObjects } = require('../counter.js');

// --- Generador de imágenes sintéticas --------------------------------------

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

/**
 * shapes: [{type:'disc', x, y, r, color:[r,g,b]} | {type:'rect', x, y, w, h, angle, color}
 *          | {type:'ring', x, y, r, inner, color}]
 */
function makeImage(w, h, { bg = [235, 232, 225], gradient = 0, noise = 6, seed = 1, shapes = [] }) {
  const rand = rng(seed);
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // Gradiente de iluminación diagonal (simula luz lateral).
      const light = 1 - gradient * ((x / w + y / h) / 2);
      let c = bg.map((v) => v * light);
      for (const s of shapes) {
        if (inside(s, x, y)) {
          c = s.color.map((v) => v * light);
          if (s.highlight) {
            // Reflejo especular suave: se funde gradualmente con el color del fondo.
            const hx = s.x - s.r * 0.3, hy = s.y - s.r * 0.3;
            const t = Math.max(0, 1 - Math.hypot(x - hx, y - hy) / (s.r * s.highlight));
            c = c.map((v, k) => v * (1 - t) + bg[k] * light * t);
          }
        }
      }
      const i = (y * w + x) * 4;
      for (let k = 0; k < 3; k++) data[i + k] = c[k] + (rand() - 0.5) * 2 * noise;
      data[i + 3] = 255;
    }
  }
  return { data, width: w, height: h };
}

function inside(s, x, y) {
  if (s.type === 'disc') return (x - s.x) ** 2 + (y - s.y) ** 2 <= s.r * s.r;
  if (s.type === 'ring') {
    const d2 = (x - s.x) ** 2 + (y - s.y) ** 2;
    return d2 <= s.r * s.r && d2 >= s.inner * s.inner;
  }
  if (s.type === 'rect') {
    const a = s.angle || 0, dx = x - s.x, dy = y - s.y;
    const u = dx * Math.cos(a) + dy * Math.sin(a), v = -dx * Math.sin(a) + dy * Math.cos(a);
    return Math.abs(u) <= s.w / 2 && Math.abs(v) <= s.h / 2;
  }
  return false;
}

function grid(cols, rows, w, h, r, color, jitterSeed = 7) {
  const rand = rng(jitterSeed), out = [];
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      out.push({
        type: 'disc', color,
        x: (i + 0.5) * (w / cols) + (rand() - 0.5) * r * 0.6,
        y: (j + 0.5) * (h / rows) + (rand() - 0.5) * r * 0.6,
        r: r * (0.9 + rand() * 0.2),
      });
    }
  }
  return out;
}

// --- Casos -------------------------------------------------------------------

test('objetos oscuros separados sobre fondo claro', () => {
  const img = makeImage(400, 300, { shapes: grid(5, 3, 400, 300, 18, [60, 50, 45]) });
  assert.equal(countObjects(img).count, 15);
  assert.equal(countObjects(img, { mode: 'dark' }).count, 15);
});

test('objetos claros sobre fondo oscuro', () => {
  const img = makeImage(400, 300, { bg: [30, 32, 40], shapes: grid(4, 3, 400, 300, 20, [220, 220, 210]) });
  assert.equal(countObjects(img).count, 12);
  assert.equal(countObjects(img, { mode: 'light' }).count, 12);
  // En modo "oscuros" ningún marcador puede caer sobre una pieza clara.
  for (const o of countObjects(img, { mode: 'dark' }).objects) {
    const i = (o.y * img.width + o.x) * 4;
    assert.ok(img.data[i] < 128, `marcador sobre pieza clara en ${o.x},${o.y}`);
  }
});

test('separa pares de objetos que se tocan, y no los separa si se desactiva', () => {
  const shapes = [];
  for (let k = 0; k < 6; k++) {
    const cx = 70 + (k % 3) * 130, cy = 80 + Math.floor(k / 3) * 150;
    // Centros a 1.85·r: se solapan ligeramente.
    shapes.push({ type: 'disc', x: cx - 18.5, y: cy, r: 20, color: [80, 60, 40] });
    shapes.push({ type: 'disc', x: cx + 18.5, y: cy, r: 20, color: [80, 60, 40] });
  }
  const img = makeImage(420, 320, { shapes });
  assert.equal(countObjects(img).count, 12);
  assert.equal(countObjects(img, { split: 0 }).count, 6);
});

test('grupo compacto de 7 monedas en hexágono', () => {
  const r = 22, shapes = [{ type: 'disc', x: 150, y: 150, r, color: [180, 120, 60] }];
  for (let k = 0; k < 6; k++) {
    const a = (k * Math.PI) / 3;
    shapes.push({ type: 'disc', x: 150 + Math.cos(a) * 2 * r, y: 150 + Math.sin(a) * 2 * r, r, color: [180, 120, 60] });
  }
  const img = makeImage(300, 300, { shapes });
  assert.equal(countObjects(img).count, 7);
});

test('objetos alargados no se parten en varios', () => {
  const shapes = [];
  for (let k = 0; k < 6; k++) {
    shapes.push({ type: 'rect', x: 70 + (k % 3) * 130, y: 90 + Math.floor(k / 3) * 140, w: 100, h: 22, angle: k * 0.5, color: [40, 70, 160] });
  }
  const img = makeImage(420, 320, { shapes });
  assert.equal(countObjects(img).count, 6);
});

test('color distinto con el mismo brillo que el fondo (modo automático)', () => {
  // Rojo sobre verde con luminancia casi igual: sólo el color los distingue.
  const img = makeImage(400, 300, { bg: [70, 140, 70], shapes: grid(4, 3, 400, 300, 20, [200, 80, 90]) });
  assert.equal(countObjects(img).count, 12);
});

test('iluminación muy desigual', () => {
  const img = makeImage(500, 350, {
    gradient: 0.65, noise: 5,
    shapes: grid(6, 4, 500, 350, 16, [70, 55, 50]),
  });
  assert.equal(countObjects(img).count, 24);
});

test('anillos cuentan como un solo objeto', () => {
  const shapes = [0, 1, 2].map((k) => ({ type: 'ring', x: 80 + k * 120, y: 100, r: 40, inner: 25, color: [50, 50, 50] }));
  const img = makeImage(380, 200, { shapes });
  assert.equal(countObjects(img).count, 3);
});

test('objetos de distinto tamaño se cuentan todos', () => {
  const shapes = [];
  for (let k = 0; k < 5; k++) shapes.push({ type: 'disc', x: 60 + k * 90, y: 80, r: 30, color: [60, 60, 60] });
  for (let k = 0; k < 5; k++) shapes.push({ type: 'disc', x: 60 + k * 90, y: 220, r: 17, color: [60, 60, 60] });
  const img = makeImage(480, 300, { shapes });
  assert.equal(countObjects(img).count, 10);
});

test('imagen sin objetos devuelve 0', () => {
  assert.equal(countObjects(makeImage(300, 200, { noise: 10 })).count, 0);
  assert.equal(countObjects(makeImage(300, 200, { noise: 6, gradient: 0.5 })).count, 0);
});

test('ignorar objetos cortados en el borde', () => {
  const shapes = grid(3, 2, 300, 200, 18, [40, 40, 40]);
  shapes.push({ type: 'disc', x: 0, y: 100, r: 20, color: [40, 40, 40] });
  shapes.push({ type: 'disc', x: 300, y: 40, r: 20, color: [40, 40, 40] });
  const img = makeImage(300, 200, { shapes });
  assert.equal(countObjects(img).count, 8);
  assert.equal(countObjects(img, { ignoreBorder: true }).count, 6);
});

test('cada marcador cae dentro de su objeto y las etiquetas son coherentes', () => {
  const img = makeImage(400, 300, { shapes: grid(5, 3, 400, 300, 18, [60, 50, 45]) });
  const res = countObjects(img);
  for (const o of res.objects) {
    assert.equal(res.labels[o.y * res.width + o.x], o.id);
  }
  // Numeración en orden de lectura: la primera fila va antes que la segunda.
  assert.ok(res.objects[0].cy < res.objects[res.objects.length - 1].cy);
});

test('rejilla densa de monedas tangentes (cubren ~60 % de la foto)', () => {
  const r = 24, shapes = [];
  for (let j = 0; j < 5; j++) for (let i = 0; i < 7; i++) {
    shapes.push({ type: 'disc', x: 30 + i * 2 * r, y: 30 + j * 2 * r, r, color: [170, 110, 60] });
  }
  const img = makeImage(7 * 2 * r + 12, 5 * 2 * r + 12, { shapes });
  // El modo automático asume que el fondo domina el borde; aquí no es así,
  // y para eso existe el modo "objetos oscuros".
  assert.equal(countObjects(img, { mode: 'dark' }).count, 35);
});

test('brillo especular en el centro no parte ni pierde el objeto', () => {
  const shapes = [];
  for (let k = 0; k < 4; k++) {
    shapes.push({ type: 'disc', x: 60 + k * 100, y: 100, r: 35, color: [90, 90, 95] });
    // El "brillo" tiene el mismo color que el fondo → hueco en la máscara.
    shapes.push({ type: 'disc', x: 50 + k * 100, y: 92, r: 9, color: [235, 232, 225] });
  }
  const img = makeImage(420, 200, { shapes });
  const res = countObjects(img);
  assert.equal(res.count, 4);
  // El hueco se rellena: el área se acerca a la del disco completo.
  for (const o of res.objects) assert.ok(o.area > Math.PI * 35 * 35 * 0.9, `área ${o.area}`);
});

test('robusto ante distintas semillas de ruido y colocación', () => {
  for (let seed = 1; seed <= 8; seed++) {
    const img = makeImage(360, 260, { seed, noise: 9, gradient: 0.3, shapes: grid(5, 4, 360, 260, 14, [50, 45, 40], seed * 13) });
    assert.equal(countObjects(img).count, 20, `semilla ${seed}`);
  }
});

test('rendimiento razonable a 1000×750', () => {
  const img = makeImage(1000, 750, { shapes: grid(10, 7, 1000, 750, 30, [60, 50, 45]) });
  const res = countObjects(img);
  assert.equal(res.count, 70);
  assert.ok(res.ms < 1500, `tardó ${res.ms} ms`);
  console.log(`# 1000x750: ${res.ms} ms`);
});

test('reflejo que llega al borde (máscara en "C"): marcador centrado y área completa', () => {
  const shapes = [];
  for (let k = 0; k < 4; k++) {
    shapes.push({ type: 'disc', x: 60 + k * 100, y: 100, r: 35, color: [150, 150, 155] });
    // Reflejo del color del fondo que corta el borde superior izquierdo.
    shapes.push({ type: 'disc', x: 60 + k * 100 - 20, y: 100 - 20, r: 14, color: [235, 232, 225] });
  }
  const img = makeImage(420, 200, { shapes });
  const res = countObjects(img);
  assert.equal(res.count, 4);
  for (const o of res.objects) {
    const cx = 60 + (o.id - 1) * 100;
    assert.ok(Math.hypot(o.x - cx, o.y - 100) < 14, `marcador lejos del centro: ${o.x},${o.y}`);
    assert.ok(o.area > Math.PI * 35 * 35 * 0.85, `área ${o.area}`);
  }
});

test('reflejo suave en una moneda pegada a otra: se cuentan las dos', () => {
  const shapes = [];
  for (let k = 0; k < 3; k++) {
    const cx = 90 + k * 170;
    shapes.push({ type: 'disc', x: cx - 34, y: 110, r: 36, color: [185, 188, 192], highlight: 0.9 });
    shapes.push({ type: 'disc', x: cx + 36, y: 110, r: 38, color: [200, 160, 70] });
  }
  const img = makeImage(560, 220, { shapes });
  assert.equal(countObjects(img).count, 6);
});
