// Build plate editor: a top view of the printer's plate where parts can be dragged and turned
// before slicing. Plate units are millimetres, origin at the front-left corner, Z up (Bambu layout).
import * as THREE from 'three';

// SOLIDWORKS-style Y-up metres -> slicer Z-up millimetres (same as export.js)
const TO_PLATE = new THREE.Matrix4().makeScale(1000, 1000, 1000)
  .multiply(new THREE.Matrix4().set(1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1));
const GAP = 4; // mm between parts when arranging
const PX_PER_MM = 3; // resolution of each part's top-view picture

function hull(pts) {
  // monotone chain on [x, y] pairs
  const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], up = [];
  for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q); }
  return lo.slice(0, -1).concat(up.slice(0, -1));
}

function inPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function shade(hex, k) {
  const n = parseInt((hex || '#aab5c0').slice(1), 16);
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.round(Math.min(255, v * k)));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

// One movable thing on the plate: a single part, or several kept together.
function makeItem(name, bodies) {
  const v = new THREE.Vector3();
  const box = new THREE.Box3();
  const world = bodies.map((b) => {
    const m = TO_PLATE.clone().multiply(b.matrix);
    const p = b.mesh.positions;
    const w = new Float32Array(p.length);
    for (let i = 0; i < p.length; i += 3) {
      v.set(p[i], p[i + 1], p[i + 2]).applyMatrix4(m);
      w[i] = v.x; w[i + 1] = v.y; w[i + 2] = v.z;
      box.expandByPoint(v);
    }
    return { b, m, w };
  });
  const cx = (box.min.x + box.max.x) / 2, cy = (box.min.y + box.max.y) / 2;
  const base = new THREE.Matrix4().makeTranslation(-cx, -cy, -box.min.z);
  // footprint outline (convex) for picking and fit checks, from points on a 0.5 mm grid
  const seen = new Set();
  const pts = [];
  for (const { w } of world) {
    for (let i = 0; i < w.length; i += 3) {
      const x = Math.round((w[i] - cx) * 2) / 2, y = Math.round((w[i + 1] - cy) * 2) / 2;
      const k = `${x},${y}`;
      if (!seen.has(k)) { seen.add(k); pts.push([x, y]); }
    }
  }
  const outline = hull(pts);
  // top-view picture: upward-facing triangles, lit by how flat they face up
  const wmm = box.max.x - box.min.x, hmm = box.max.y - box.min.y;
  const s = Math.min(PX_PER_MM, 2048 / Math.max(wmm, hmm, 1));
  const cv = document.createElement('canvas');
  cv.width = Math.max(2, Math.ceil(wmm * s) + 2);
  cv.height = Math.max(2, Math.ceil(hmm * s) + 2);
  const g = cv.getContext('2d');
  const tris = [];
  const a = new THREE.Vector3(), b2 = new THREE.Vector3(), c = new THREE.Vector3(), n = new THREE.Vector3(), e = new THREE.Vector3();
  for (const { b, w } of world) {
    const idx = b.mesh.indices;
    for (let t = 0; t < idx.length; t += 3) {
      a.fromArray(w, idx[t] * 3); b2.fromArray(w, idx[t + 1] * 3); c.fromArray(w, idx[t + 2] * 3);
      n.subVectors(b2, a).cross(e.subVectors(c, a));
      const len = n.length();
      if (!len || n.z <= 0) continue;
      tris.push([a.x, a.y, b2.x, b2.y, c.x, c.y, Math.max(a.z, b2.z, c.z), n.z / len, b.color]);
    }
  }
  tris.sort((p, q) => p[6] - q[6]); // low first, so higher faces cover them
  const X = (x) => (x - box.min.x) * s + 1, Y = (y) => (box.max.y - y) * s + 1;
  for (const [x1, y1, x2, y2, x3, y3, , nz, col] of tris) {
    g.fillStyle = shade(col, 0.55 + 0.45 * nz);
    g.beginPath(); g.moveTo(X(x1), Y(y1)); g.lineTo(X(x2), Y(y2)); g.lineTo(X(x3), Y(y3)); g.closePath();
    g.fill();
    g.strokeStyle = g.fillStyle; g.lineWidth = 0.6; g.stroke(); // close hairline gaps between triangles
  }
  return {
    name, bodies: world.map(({ b, m }) => ({ ...b, m })), base, outline, pic: cv, picScale: s,
    w: wmm, h: hmm, x: 128, y: 128, rot: 0,
  };
}

export class PlateEditor {
  constructor(canvas, { size = 256, exclude = [[0, 0], [18, 0], [18, 28], [0, 28]], onChange } = {}) {
    this.cv = canvas;
    this.size = size;
    this.exclude = exclude;
    this.items = [];
    this.sel = -1;
    this.onChange = onChange || (() => {});
    this.pointers = new Map();
    canvas.style.touchAction = 'none';
    canvas.addEventListener('pointerdown', (e) => this._down(e));
    canvas.addEventListener('pointermove', (e) => this._move(e));
    for (const t of ['pointerup', 'pointercancel']) canvas.addEventListener(t, (e) => this._up(e));
    // iOS Safari: inside a scrolling sheet it starts scrolling (and cancels the pointer) unless the
    // touch itself is refused; touch-action alone is not enough there
    const stop = (e) => { if (e.cancelable) e.preventDefault(); };
    canvas.addEventListener('touchstart', stop, { passive: false });
    canvas.addEventListener('touchmove', stop, { passive: false });
    canvas.addEventListener('gesturestart', stop);
    canvas.addEventListener('contextmenu', stop);
    new ResizeObserver(() => this.draw()).observe(canvas);
  }

  // bodies: [{ name, color, mesh, matrix (metres, model coords) }]
  setBodies(bodies, together) {
    this.items = together && bodies.length > 1
      ? [makeItem('Assembly', bodies)]
      : bodies.map((b) => makeItem(b.name, [b]));
    this.sel = this.items.length === 1 ? 0 : -1;
    this.arrange();
  }

  // shelf packing, biggest first, the whole group centred on the plate
  arrange() {
    const order = this.items.map((it, i) => i).sort((a, b) => this._area(this.items[b]) - this._area(this.items[a]));
    const rows = [];
    let row = { y: 0, h: 0, w: 0, list: [] };
    for (const i of order) {
      const it = this.items[i];
      const bb = this._bounds(it, 0, 0);
      const w = bb.maxX - bb.minX, h = bb.maxY - bb.minY;
      if (row.list.length && row.w + GAP + w > this.size) { rows.push(row); row = { y: row.y + row.h + GAP, h: 0, w: 0, list: [] }; }
      const x0 = row.list.length ? row.w + GAP : 0;
      row.list.push({ i, x0, w, h, bb });
      row.w = x0 + w;
      row.h = Math.max(row.h, h);
    }
    rows.push(row);
    const totalH = rows[rows.length - 1].y + rows[rows.length - 1].h;
    for (const r of rows) {
      const left = (this.size - r.w) / 2;
      for (const { i, x0, h, bb } of r.list) {
        const it = this.items[i];
        // place the bounds' lower-left at (left + x0, bottom of the row), rows stacked from the back
        const top = (this.size + totalH) / 2 - r.y;
        it.x = left + x0 - bb.minX;
        it.y = top - r.h + (r.h - h) / 2 - bb.minY;
      }
    }
    this.draw();
    this.onChange();
  }

  rotateSelected(deg) {
    const it = this.items[this.sel];
    if (!it) return;
    it.rot = (((it.rot + deg) % 360) + 360) % 360;
    this.draw();
    this.onChange();
  }

  selected() { return this.items[this.sel] || null; }

  // parts that stick out of the plate or into the no-print corner
  problems() {
    const out = [];
    for (const it of this.items) {
      const bb = this._bounds(it, it.x, it.y);
      if (bb.minX < 0 || bb.minY < 0 || bb.maxX > this.size || bb.maxY > this.size) out.push({ it, why: 'off the plate' });
      else if (this.exclude && this._hitsExclude(it)) out.push({ it, why: 'in the corner the printer keeps clear' });
    }
    return out;
  }

  // bodies with their final plate matrices (mm, Z up), for export.js to3MF(…, { placed: true })
  placedBodies() {
    const out = [];
    for (const it of this.items) {
      const place = new THREE.Matrix4().makeTranslation(it.x, it.y, 0)
        .multiply(new THREE.Matrix4().makeRotationZ((it.rot * Math.PI) / 180))
        .multiply(it.base);
      for (const b of it.bodies) out.push({ name: b.name, color: b.color, mesh: b.mesh, matrix: place.clone().multiply(b.m) });
    }
    return out;
  }

  // ---- internals
  _pts(it, x, y) {
    const r = (it.rot * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
    return it.outline.map(([px, py]) => [x + px * c - py * s, y + px * s + py * c]);
  }

  _bounds(it, x, y) {
    const p = this._pts(it, x, y);
    return {
      minX: Math.min(...p.map((q) => q[0])), maxX: Math.max(...p.map((q) => q[0])),
      minY: Math.min(...p.map((q) => q[1])), maxY: Math.max(...p.map((q) => q[1])),
    };
  }

  _area(it) { const b = this._bounds(it, 0, 0); return (b.maxX - b.minX) * (b.maxY - b.minY); }

  _hitsExclude(it) {
    const ex = this.exclude;
    const exMaxX = Math.max(...ex.map((p) => p[0])), exMaxY = Math.max(...ex.map((p) => p[1]));
    const p = this._pts(it, it.x, it.y);
    if (p.some(([x, y]) => x < exMaxX && y < exMaxY)) return true;
    return inPoly(exMaxX / 2, exMaxY / 2, p);
  }

  _scale() { return this.cv.clientWidth / this.size; }

  _toPlate(e) {
    const r = this.cv.getBoundingClientRect();
    const s = r.width / this.size;
    return [(e.clientX - r.left) / s, this.size - (e.clientY - r.top) / s];
  }

  _down(e) {
    try { this.cv.setPointerCapture(e.pointerId); } catch (err) { /* pointer already gone */ }
    const [x, y] = this._toPlate(e);
    this.pointers.set(e.pointerId, [x, y]);
    if (this.pointers.size === 1) {
      let hit = -1;
      for (let i = this.items.length - 1; i >= 0; i--) {
        if (inPoly(x, y, this._pts(this.items[i], this.items[i].x, this.items[i].y))) { hit = i; break; }
      }
      if (hit < 0) {
        // a fingertip near a small part still picks it (within ~22 screen pixels)
        const tol = 22 / this._scale();
        let best = tol;
        this.items.forEach((it, i) => {
          const b = this._bounds(it, it.x, it.y);
          const d = Math.hypot(Math.max(b.minX - x, 0, x - b.maxX), Math.max(b.minY - y, 0, y - b.maxY));
          if (d < best) { best = d; hit = i; }
        });
      }
      this.sel = hit;
      if (hit >= 0) {
        // the picked part goes on top
        const [it] = this.items.splice(hit, 1);
        this.items.push(it);
        this.sel = this.items.length - 1;
        this.drag = { dx: it.x - x, dy: it.y - y };
      } else this.drag = null;
      this.twist = null;
      this.draw();
      this.onChange();
    } else if (this.pointers.size === 2 && this.sel >= 0) {
      const [p, q] = [...this.pointers.values()];
      this.twist = { a0: Math.atan2(q[1] - p[1], q[0] - p[0]), rot0: this.items[this.sel].rot };
      this.drag = null;
    }
  }

  _move(e) {
    if (!this.pointers.has(e.pointerId)) return;
    const [x, y] = this._toPlate(e);
    this.pointers.set(e.pointerId, [x, y]);
    const it = this.items[this.sel];
    if (!it) return;
    if (this.twist && this.pointers.size === 2) {
      const [p, q] = [...this.pointers.values()];
      const a = Math.atan2(q[1] - p[1], q[0] - p[0]);
      let rot = this.twist.rot0 + ((a - this.twist.a0) * 180) / Math.PI;
      rot = Math.round(rot / 5) * 5; // 5° steps
      it.rot = ((rot % 360) + 360) % 360;
    } else if (this.drag) {
      it.x = x + this.drag.dx;
      it.y = y + this.drag.dy;
    } else return;
    this.draw();
  }

  _up(e) {
    if (!this.pointers.has(e.pointerId)) return;
    this.pointers.delete(e.pointerId);
    // lifting one finger of a twist: carry on dragging with the other
    if (this.pointers.size === 1 && this.twist && this.sel >= 0) {
      const [[x, y]] = [...this.pointers.values()];
      const it = this.items[this.sel];
      this.twist = null;
      this.drag = { dx: it.x - x, dy: it.y - y };
      this.onChange();
      return;
    }
    if (!this.pointers.size) {
      if (this.drag || this.twist) this.onChange();
      this.drag = null;
      this.twist = null;
    }
  }

  draw() {
    const cv = this.cv;
    const W = cv.clientWidth;
    if (!W) return;
    const dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.round(W * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(W * dpr); }
    const g = cv.getContext('2d');
    const s = (W / this.size) * dpr;
    const css = getComputedStyle(cv);
    const ink = css.getPropertyValue('--ink').trim() || '#1b242d';
    const accent = css.getPropertyValue('--accent').trim() || '#2b59c3';
    const warn = css.getPropertyValue('--cut').trim() || '#c8553d';
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, cv.width, cv.height);
    // plate + grid
    g.fillStyle = css.getPropertyValue('--plate').trim() || '#3a3f45';
    g.fillRect(0, 0, cv.width, cv.height);
    g.strokeStyle = 'rgba(255,255,255,0.08)';
    g.lineWidth = 1;
    for (let mm = 10; mm < this.size; mm += 10) {
      g.globalAlpha = mm % 50 ? 1 : 2.2;
      g.beginPath(); g.moveTo(mm * s, 0); g.lineTo(mm * s, cv.height); g.moveTo(0, cv.height - mm * s); g.lineTo(cv.width, cv.height - mm * s); g.stroke();
    }
    g.globalAlpha = 1;
    // the corner the printer keeps clear (purge chute / cutter)
    if (this.exclude) {
      g.fillStyle = 'rgba(255,255,255,0.10)';
      g.beginPath();
      this.exclude.forEach(([x, y], i) => (i ? g.lineTo(x * s, cv.height - y * s) : g.moveTo(x * s, cv.height - y * s)));
      g.closePath(); g.fill();
    }
    const bad = new Set(this.problems().map((p) => p.it));
    this.items.forEach((it, i) => {
      g.save();
      g.translate(it.x * s, cv.height - it.y * s);
      g.rotate((-it.rot * Math.PI) / 180);
      const k = s / it.picScale;
      g.drawImage(it.pic, (-it.w / 2) * s - k, (-it.h / 2) * s - k, it.pic.width * k, it.pic.height * k);
      g.restore();
      const p = this._pts(it, it.x, it.y);
      if (i !== this.sel && !bad.has(it)) {
        // faint outline so dark parts still read on the dark plate
        g.strokeStyle = 'rgba(255,255,255,0.35)';
        g.lineWidth = dpr;
        g.beginPath();
        p.forEach(([x, y], j) => (j ? g.lineTo(x * s, cv.height - y * s) : g.moveTo(x * s, cv.height - y * s)));
        g.closePath(); g.stroke();
      } else {
        g.strokeStyle = bad.has(it) ? warn : accent;
        g.lineWidth = 2 * dpr;
        g.setLineDash(i === this.sel ? [] : [5 * dpr, 4 * dpr]);
        g.beginPath();
        p.forEach(([x, y], j) => (j ? g.lineTo(x * s, cv.height - y * s) : g.moveTo(x * s, cv.height - y * s)));
        g.closePath(); g.stroke();
        g.setLineDash([]);
      }
    });
    g.strokeStyle = ink; g.globalAlpha = 0.3; g.lineWidth = dpr;
    g.strokeRect(0.5, 0.5, cv.width - 1, cv.height - 1);
    g.globalAlpha = 1;
  }
}
