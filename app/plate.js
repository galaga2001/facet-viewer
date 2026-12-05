// Build plate editor in 3D: the printer's plate with the parts on it, ready to slice.
// One finger on a part slides it across the plate; on empty space it orbits the view; two fingers
// zoom and pan; holding a part and twisting a second finger turns it. "Lay flat" turns the next
// tapped face down onto the plate. Plate units are millimetres, origin at the front-left corner,
// Z up (Bambu layout).
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

// SOLIDWORKS-style Y-up metres -> slicer Z-up millimetres (same as export.js)
const TO_PLATE = new THREE.Matrix4().makeScale(1000, 1000, 1000)
  .multiply(new THREE.Matrix4().set(1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1));
const GAP = 4; // mm between parts when arranging
const PLATE_GAP = 40; // mm between plates in the scene
const DOWN = new THREE.Vector3(0, 0, -1);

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

export class PlateEditor {
  constructor(canvas, { size = 256, exclude = [[0, 0], [18, 0], [18, 28], [0, 28]], onChange, locked = false } = {}) {
    this.cv = canvas;
    this.locked = locked; // preview only: look around, nothing can be picked or moved
    this.size = size;
    this.exclude = exclude;
    this.items = [];
    this.sel = -1;
    this.mode = null; // null | 'face' (next tapped face goes down) | 'rotate' (drag spins the selected part)
    this.plates = 1; // plates sit side by side along +X, PLATE_GAP apart
    this.active = 0; // the plate being looked at, sliced and sent
    this.onChange = onChange || (() => {});
    this.pointers = new Map();

    const r = (this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true }));
    r.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    r.setClearColor(0x000000, 0); // the canvas's CSS background shows through (follows light / dark)
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(35, 1, 1, 5000);
    this.camera.up.set(0, 0, 1);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x50555c, 2.2));
    const sun = new THREE.DirectionalLight(0xffffff, 1.6);
    sun.position.set(-150, -250, 400);
    this.scene.add(sun);
    this.beds = new THREE.Group();
    this.scene.add(this.beds);
    this._buildPlates();
    this.parts = new THREE.Group();
    this.scene.add(this.parts);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.target.set(size / 2, size / 2, 0);
    this.controls.maxPolarAngle = Math.PI / 2 - 0.02; // stay above the plate
    this.controls.minDistance = 40;
    this.controls.maxDistance = 1500;
    this.controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
    this.controls.addEventListener('change', () => this.draw());
    this.controls.addEventListener('start', () => { this.viewName = null; }); // looked around: keep that view on resize
    this.view('3d');

    // our handler must run before the orbit controls see the touch: listen on the parent, capture phase
    const host = canvas.parentElement;
    host.addEventListener('pointerdown', (e) => { if (e.target === canvas) this._down(e); }, true);
    canvas.addEventListener('pointermove', (e) => this._move(e));
    for (const t of ['pointerup', 'pointercancel']) canvas.addEventListener(t, (e) => this._up(e));
    // iOS Safari: inside a scrolling sheet it starts scrolling (and cancels the pointer) unless the
    // touch itself is refused; touch-action alone is not enough there
    canvas.style.touchAction = 'none';
    const stop = (e) => { if (e.cancelable) e.preventDefault(); };
    canvas.addEventListener('touchstart', stop, { passive: false });
    canvas.addEventListener('touchmove', stop, { passive: false });
    canvas.addEventListener('gesturestart', stop);
    canvas.addEventListener('contextmenu', stop);
    new ResizeObserver(() => this.draw()).observe(canvas);
  }

  // world X of plate i's front-left corner
  ox(i) { return i * (this.size + PLATE_GAP); }

  _buildPlates() {
    for (const g of this.beds.children) g.traverse((o) => { o.geometry?.dispose(); });
    this.beds.clear();
    for (let i = 0; i < this.plates; i++) {
      const g = this._plateMesh(i === this.active);
      g.position.x = this.ox(i);
      this.beds.add(g);
    }
  }

  _plateMesh(isActive) {
    const S = this.size;
    const g = new THREE.Group();
    if (isActive && this.plates > 1) {
      // a coloured rim around the plate being worked on
      const rim = new THREE.Mesh(new THREE.BoxGeometry(S + 14, S + 14, 2.6), new THREE.MeshBasicMaterial({ color: 0x5b8cff }));
      rim.position.set(S / 2, S / 2, -2.6);
      g.add(rim);
    }
    // the bed under the plate: its top sits well below the plate surface (a hair's gap made the two
    // fight for depth while orbiting, flashing black patches)
    const base = new THREE.Mesh(new THREE.BoxGeometry(S + 8, S + 8, 3), new THREE.MeshStandardMaterial({ color: 0x2a2e33, roughness: 0.9 }));
    base.position.set(S / 2, S / 2, -2.5);
    g.add(base);
    // the plate: one slab whose top face is exactly z = 0 (nothing else drawn at that height)
    const top = new THREE.Mesh(new THREE.BoxGeometry(S, S, 1), new THREE.MeshStandardMaterial({ color: 0x4a5058, roughness: 0.95 }));
    top.position.set(S / 2, S / 2, -0.5);
    g.add(top);
    const lines = [];
    for (let mm = 10; mm < S; mm += 10) lines.push(mm, 0, 0.15, mm, S, 0.15, 0, mm, 0.15, S, mm, 0.15);
    const grid = new THREE.BufferGeometry();
    grid.setAttribute('position', new THREE.Float32BufferAttribute(lines, 3));
    g.add(new THREE.LineSegments(grid, new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.12 })));
    const major = [];
    for (let mm = 50; mm < S; mm += 50) major.push(mm, 0, 0.2, mm, S, 0.2, 0, mm, 0.2, S, mm, 0.2);
    const mg = new THREE.BufferGeometry();
    mg.setAttribute('position', new THREE.Float32BufferAttribute(major, 3));
    g.add(new THREE.LineSegments(mg, new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.25 })));
    if (this.exclude) {
      // the corner the printer keeps clear (purge chute / cutter)
      const sh = new THREE.Shape(this.exclude.map(([x, y]) => new THREE.Vector2(x, y)));
      const ex = new THREE.Mesh(new THREE.ShapeGeometry(sh), new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.16, depthWrite: false }));
      ex.position.z = 0.25;
      g.add(ex);
    }
    // a lip along the front edge, so it is clear which way the plate faces
    const lip = new THREE.Mesh(new THREE.BoxGeometry(S * 0.4, 4, 2), new THREE.MeshStandardMaterial({ color: 0x8a939c }));
    lip.position.set(S / 2, -4, 0);
    g.add(lip);
    return g;
  }

  // ---- plates
  addPlate() {
    this.plates += 1;
    this.setActive(this.plates - 1);
  }

  // Remove plate i. Its parts wait beside the last plate (tap Arrange to put them on a plate);
  // parts on later plates move along with their plate.
  removePlate(i = this.active) {
    if (this.plates < 2) return;
    const W = this.size + PLATE_GAP;
    const homeless = [];
    for (const it of this.items) {
      const p = this.plateOf(it);
      if (p === i) homeless.push(it);
      else if (it.x > this.ox(i) + this.size) it.x -= W;
    }
    this.plates -= 1;
    this.active = Math.min(this.active, this.plates - 1);
    let y = 0;
    for (const it of homeless) {
      const b = this._bounds(it, 0, 0);
      it.x = this.ox(this.plates) + 24 - b.minX;
      it.y = y - b.minY;
      y += b.maxY - b.minY + GAP;
    }
    for (const it of this.items) this._place(it);
    this._buildPlates();
    this.view(this.viewName || '3d');
    this.onChange();
  }

  setActive(i) {
    this.active = Math.max(0, Math.min(this.plates - 1, i));
    this._buildPlates();
    this.view(this.viewName || '3d');
    this.onChange();
  }

  // which plate a part sits fully on (-1: none)
  plateOf(it) {
    const b = this._bounds(it, it.x, it.y);
    for (let i = 0; i < this.plates; i++) {
      const x0 = this.ox(i);
      if (b.minX >= x0 - 0.01 && b.maxX <= x0 + this.size + 0.01 && b.minY >= -0.01 && b.maxY <= this.size + 0.01) return i;
    }
    return -1;
  }

  // how many parts each plate holds
  counts() {
    const n = new Array(this.plates).fill(0);
    for (const it of this.items) { const p = this.plateOf(it); if (p >= 0) n[p] += 1; }
    return n;
  }

  // bodies: [{ name, color, mesh: {positions, normals, indices}, matrix (metres, model coords) }]
  setBodies(bodies, together) {
    for (const it of this.items) it.group.removeFromParent();
    for (const it of this.items) for (const b of it.bodies) { b.geo.dispose(); b.mat.dispose(); }
    const groups = together && bodies.length > 1 ? [['Assembly', bodies]] : bodies.map((b) => [b.name, [b]]);
    this.items = groups.map(([name, list]) => this._makeItem(name, list));
    this.sel = this.items.length === 1 ? 0 : -1;
    this.mode = null;
    this.plates = 1;
    this.active = 0;
    this.arrange();
  }

  // preview (locked editors): the bodies exactly as an export lays them out, nothing selected
  show(bodies) {
    this.setBodies(bodies, true);
    this.sel = -1;
    // centred like the export does it, even when too big for the plate (arrange would park it aside)
    for (const it of this.items) { it.x = this.size / 2; it.y = this.size / 2; it.rot = 0; this._place(it); }
    this.view('3d');
  }

  _makeItem(name, bodies) {
    const it = { name, x: this.size / 2, y: this.size / 2, rot: 0, tilt: new THREE.Matrix4(), group: new THREE.Group() };
    it.bodies = bodies.map((b) => {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(b.mesh.positions, 3));
      if (b.mesh.normals) geo.setAttribute('normal', new THREE.BufferAttribute(b.mesh.normals, 3));
      geo.setIndex(new THREE.BufferAttribute(b.mesh.indices, 1));
      if (!b.mesh.normals) geo.computeVertexNormals();
      const mat = new THREE.MeshStandardMaterial({ color: b.color || '#aab5c0', roughness: 0.55, metalness: 0.05, side: THREE.DoubleSide });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.matrixAutoUpdate = false;
      it.group.add(mesh);
      return { name: b.name, color: b.color, mesh: b.mesh, m: TO_PLATE.clone().multiply(b.matrix), geo, mat, obj: mesh };
    });
    for (const b of it.bodies) b.obj.userData.item = it;
    this.parts.add(it.group);
    this._shape(it);
    return it;
  }

  // footprint, base shift (centre on its own origin, sitting on z = 0) for the current tilt
  _shape(it) {
    const v = new THREE.Vector3();
    const box = new THREE.Box3();
    const all = [];
    for (const b of it.bodies) {
      const m = it.tilt.clone().multiply(b.m);
      const p = b.mesh.positions;
      const w = new Float32Array(p.length);
      for (let i = 0; i < p.length; i += 3) {
        v.set(p[i], p[i + 1], p[i + 2]).applyMatrix4(m);
        w[i] = v.x; w[i + 1] = v.y; w[i + 2] = v.z;
        box.expandByPoint(v);
      }
      all.push(w);
    }
    const cx = (box.min.x + box.max.x) / 2, cy = (box.min.y + box.max.y) / 2;
    it.base = new THREE.Matrix4().makeTranslation(-cx, -cy, -box.min.z);
    it.height = box.max.z - box.min.z;
    const seen = new Set();
    const pts = [];
    for (const w of all) {
      for (let i = 0; i < w.length; i += 3) {
        const x = Math.round((w[i] - cx) * 2) / 2, y = Math.round((w[i + 1] - cy) * 2) / 2;
        const k = `${x},${y}`;
        if (!seen.has(k)) { seen.add(k); pts.push([x, y]); }
      }
    }
    it.outline = hull(pts);
    for (const b of it.bodies) b.obj.matrix.copy(it.base).multiply(it.tilt).multiply(b.m);
    this._place(it);
  }

  _place(it) {
    it.group.position.set(it.x, it.y, 0);
    it.group.rotation.set(0, 0, (it.rot * Math.PI) / 180);
    it.group.updateMatrixWorld(true);
  }

  // Shelf packing, biggest first, from the front of the plate, keeping the kept-clear corner free.
  // Whatever fits is centred on the plate; what doesn't is parked beside it (not sliced).
  arrange() {
    const S = this.size;
    const exX = this.exclude ? Math.max(...this.exclude.map((p) => p[0])) + GAP : 0;
    const exY = this.exclude ? Math.max(...this.exclude.map((p) => p[1])) + GAP : 0;
    const order = this.items.map((it, i) => i).sort((a, b) => this._area(this.items[b]) - this._area(this.items[a]));
    // Skyline bottom-left packing: each part (its footprint rectangle, also tried turned 90°) goes
    // where it sits lowest, then furthest left. The kept-clear corner starts as a step in the skyline.
    const pack = (list, width, height, x0, y0, avoid) => {
      let sky = avoid ? [{ x: 0, y: exY, w: exX }, { x: exX, y: 0, w: width - exX }] : [{ x: 0, y: 0, w: width }];
      const placed = [], left = [];
      const fit = (w, h) => {
        let best = null;
        for (let s = 0; s < sky.length; s++) {
          const x = sky[s].x;
          if (x + w > width + 1e-6) break;
          let y = 0;
          for (let k = s; k < sky.length && sky[k].x < x + w - 1e-6; k++) y = Math.max(y, sky[k].y);
          if (y + h > height + 1e-6) continue;
          if (!best || y < best.y - 1e-6 || (Math.abs(y - best.y) < 1e-6 && x < best.x)) best = { x, y };
        }
        return best;
      };
      const add = (x, y, w, h) => {
        const out = [];
        for (const seg of sky) {
          const a = seg.x, b = seg.x + seg.w;
          if (b <= x || a >= x + w) { out.push(seg); continue; }
          if (a < x) out.push({ x: a, y: seg.y, w: x - a });
          if (b > x + w) out.push({ x: x + w, y: seg.y, w: b - (x + w) });
        }
        out.push({ x, y: y + h, w });
        out.sort((p, q) => p.x - q.x);
        sky = out.reduce((m, seg) => {
          const last = m[m.length - 1];
          if (last && Math.abs(last.y - seg.y) < 1e-6 && Math.abs(last.x + last.w - seg.x) < 1e-6) last.w += seg.w;
          else m.push({ ...seg });
          return m;
        }, []);
      };
      for (const i of list) {
        const it = this.items[i];
        const tries = [0, 90].map((turn) => {
          const bb = this._boundsTurned(it, turn);
          const w = bb.maxX - bb.minX + GAP, h = bb.maxY - bb.minY + GAP;
          return { turn, bb, w, h, at: fit(w, h) };
        }).filter((t) => t.at);
        if (!tries.length) { left.push(i); continue; }
        tries.sort((p, q) => p.at.y + p.h - (q.at.y + q.h) || p.at.x - q.at.x);
        const t = tries[0];
        add(t.at.x, t.at.y, t.w, t.h);
        if (t.turn) it.rot = (it.rot + 90) % 360;
        placed.push({ i, x: x0 + t.at.x - t.bb.minX, y: y0 + t.at.y - t.bb.minY, bb: t.bb });
      }
      return { placed, left };
    };
    // fill plate 1, then plate 2, ... adding plates as needed
    let list = order;
    let k = 0;
    while (list.length) {
      const x0 = this.ox(k);
      const { placed, left } = pack(list, S, S, x0, 0, !!this.exclude);
      if (!placed.length) break; // what's left is bigger than a plate
      // centre each plate's load, unless that would push something into the kept-clear corner
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const p of placed) {
        minX = Math.min(minX, p.x + p.bb.minX); maxX = Math.max(maxX, p.x + p.bb.maxX);
        minY = Math.min(minY, p.y + p.bb.minY); maxY = Math.max(maxY, p.y + p.bb.maxY);
      }
      const dx = x0 + (S - (maxX - minX)) / 2 - minX, dy = (S - (maxY - minY)) / 2 - minY;
      for (const p of placed) { this.items[p.i].x = p.x + dx; this.items[p.i].y = p.y + dy; }
      if (placed.some((p) => this._hitsExclude(this.items[p.i], k))) {
        for (const p of placed) { this.items[p.i].x = p.x; this.items[p.i].y = p.y; }
      }
      list = left;
      k += 1;
    }
    const used = Math.max(1, k);
    if (used > this.plates) this.plates = used;
    // anything too big for any plate waits beside the last one
    if (list.length) {
      const parkX = this.ox(this.plates - 1) + S + 24;
      const parked = pack(list, Infinity, Infinity, parkX, 0, false);
      for (const p of parked.placed) { this.items[p.i].x = p.x; this.items[p.i].y = p.y; }
    }
    for (const it of this.items) this._place(it);
    this.active = Math.min(this.active, this.plates - 1);
    this._buildPlates();
    this.view(this.viewName || '3d');
    this.onChange();
  }

  // parts fully on plate i (the ones that get sliced for it)
  onPlate(i = this.active) {
    return this.items.filter((it) => this.plateOf(it) === i);
  }

  rotateSelected(deg) {
    const it = this.items[this.sel];
    if (!it) return;
    it.rot = (((it.rot + deg) % 360) + 360) % 360;
    this._place(it);
    this.draw();
    this.onChange();
  }

  // 'face': the next tapped face of any part goes down on the plate
  // 'rotate': dragging spins the selected part about its centre (5° steps); a ring shows it
  setMode(m) {
    this.mode = this.mode === m ? null : m;
    this.draw();
    this.onChange();
  }

  get layMode() { return this.mode === 'face'; }

  // tip the selected part 90° about the plate's X axis ('x': forward) or Y axis ('y': sideways),
  // as seen on the plate; it then sits back down on the plate
  tipSelected(axis) {
    const it = this.items[this.sel];
    if (!it) return;
    const spin = new THREE.Matrix4().makeRotationZ((it.rot * Math.PI) / 180);
    const tip = axis === 'x' ? new THREE.Matrix4().makeRotationX(Math.PI / 2) : new THREE.Matrix4().makeRotationY(Math.PI / 2);
    it.tilt.premultiply(spin).premultiply(tip).premultiply(spin.clone().invert());
    this._shape(it);
    this.draw();
    this.onChange();
  }

  // every part onto its biggest flat face, squared to the plate edges, then arranged
  layAllFlat() {
    for (const it of this.items) {
      const n = this._bestDown(it);
      if (n) it.tilt.makeRotationFromQuaternion(new THREE.Quaternion().setFromUnitVectors(n, DOWN));
      else it.tilt.identity();
      this._shape(it);
      it.rot = this._squareYaw(it);
    }
    this.mode = null;
    this.arrange();
  }

  // The direction (in the part's model-on-plate frame) whose flat face gives the most contact with
  // the plate. A face only counts if it lies on the part's outermost plane in that direction.
  _bestDown(it) {
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), e = new THREE.Vector3(), n = new THREE.Vector3();
    const tris = []; // [nx, ny, nz, area, cx, cy, cz]
    const verts = [];
    const buckets = new Map();
    for (const body of it.bodies) {
      const p = body.mesh.positions, idx = body.mesh.indices;
      const w = new Float32Array(p.length);
      for (let i = 0; i < p.length; i += 3) {
        a.set(p[i], p[i + 1], p[i + 2]).applyMatrix4(body.m);
        w[i] = a.x; w[i + 1] = a.y; w[i + 2] = a.z;
      }
      verts.push(w);
      for (let t = 0; t < idx.length; t += 3) {
        a.fromArray(w, idx[t] * 3); b.fromArray(w, idx[t + 1] * 3); c.fromArray(w, idx[t + 2] * 3);
        n.subVectors(b, a).cross(e.subVectors(c, a));
        const len = n.length();
        if (len < 1e-9) continue;
        const area = len / 2;
        n.divideScalar(len);
        tris.push(n.x, n.y, n.z, area, (a.x + b.x + c.x) / 3, (a.y + b.y + c.y) / 3, (a.z + b.z + c.z) / 3);
        const key = `${Math.round(n.x * 25)},${Math.round(n.y * 25)},${Math.round(n.z * 25)}`;
        const k = buckets.get(key) || { area: 0, x: 0, y: 0, z: 0 };
        k.area += area; k.x += n.x * area; k.y += n.y * area; k.z += n.z * area;
        buckets.set(key, k);
      }
    }
    const cands = [...buckets.values()].sort((p, q) => q.area - p.area).slice(0, 24);
    let best = null;
    for (const k of cands) {
      const dir = new THREE.Vector3(k.x, k.y, k.z).normalize();
      let hi = -Infinity, lo = Infinity;
      for (const w of verts) {
        for (let i = 0; i < w.length; i += 3) {
          const d = w[i] * dir.x + w[i + 1] * dir.y + w[i + 2] * dir.z;
          if (d > hi) hi = d;
          if (d < lo) lo = d;
        }
      }
      let contact = 0;
      for (let t = 0; t < tris.length; t += 7) {
        if (tris[t] * dir.x + tris[t + 1] * dir.y + tris[t + 2] * dir.z < 0.996) continue;
        const d = tris[t + 4] * dir.x + tris[t + 5] * dir.y + tris[t + 6] * dir.z;
        if (hi - d < 0.15) contact += tris[t + 3];
      }
      const height = hi - lo;
      // more contact wins; within 5 %, the lower (steadier) pose wins
      if (!best || contact > best.contact * 1.05 || (contact > best.contact * 0.95 && height < best.height)) best = { dir, contact, height };
    }
    return best && best.contact > 0 ? best.dir : null;
  }

  // turn so the footprint's smallest bounding rectangle lines up with the plate edges
  _squareYaw(it) {
    const p = it.outline;
    let bestA = Infinity, bestDeg = 0;
    for (let i = 0; i < p.length; i++) {
      const [x1, y1] = p[i], [x2, y2] = p[(i + 1) % p.length];
      const th = Math.atan2(y2 - y1, x2 - x1), c = Math.cos(-th), s = Math.sin(-th);
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const [x, y] of p) {
        const rx = x * c - y * s, ry = x * s + y * c;
        if (rx < minX) minX = rx; if (rx > maxX) maxX = rx; if (ry < minY) minY = ry; if (ry > maxY) maxY = ry;
      }
      const area = (maxX - minX) * (maxY - minY);
      // long side along X (rows pack better), so add 90° when the rectangle is taller than wide
      if (area < bestA - 1e-6) { bestA = area; bestDeg = (-th * 180) / Math.PI + (maxY - minY > maxX - minX ? 90 : 0); }
    }
    return ((Math.round(bestDeg * 10) / 10) % 360 + 360) % 360;
  }

  // back to the way the part sits in the model
  resetTilt() {
    const it = this.items[this.sel];
    if (!it) return;
    it.tilt.identity();
    this._shape(it);
    this.draw();
    this.onChange();
  }

  selected() { return this.items[this.sel] || null; }

  // 'top' = straight down (like a layout sketch), '3d' = from the front-left, above
  view(name) {
    this.viewName = name;
    const S = this.size, c = this.controls, X0 = this.ox(this.active);
    const dir = (name === 'top' ? new THREE.Vector3(0, -0.0001, 1) : new THREE.Vector3(-0.3, -1, 0.9)).normalize();
    // Centre the active plate on screen and size it to fill most of the view, leaving bands at the top
    // and bottom for the floating buttons: project its corners, then pan and dolly (a few rounds).
    const cam = this.camera;
    const target = new THREE.Vector3(X0 + S / 2, S / 2, 0);
    const corners = [];
    for (const z of [0, -3]) for (const [x, y] of [[0, 0], [S, 0], [0, S], [S, S]]) corners.push(new THREE.Vector3(X0 + x, y, z));
    const fillX = 0.9, fillY = 0.72;
    let d = S * 2.5;
    const right = new THREE.Vector3(), up = new THREE.Vector3(), v = new THREE.Vector3();
    for (let k = 0; k < 6; k++) {
      cam.position.copy(target).addScaledVector(dir, d);
      cam.lookAt(target);
      cam.updateMatrixWorld(true);
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const p of corners) {
        v.copy(p).project(cam);
        x0 = Math.min(x0, v.x); x1 = Math.max(x1, v.x); y0 = Math.min(y0, v.y); y1 = Math.max(y1, v.y);
      }
      const halfH = Math.tan(THREE.MathUtils.degToRad(cam.fov) / 2) * d, halfW = halfH * cam.aspect;
      right.setFromMatrixColumn(cam.matrixWorld, 0);
      up.setFromMatrixColumn(cam.matrixWorld, 1);
      target.addScaledVector(right, ((x0 + x1) / 2) * halfW).addScaledVector(up, ((y0 + y1) / 2) * halfH);
      d *= Math.max((x1 - x0) / 2 / fillX, (y1 - y0) / 2 / fillY);
    }
    cam.position.copy(target).addScaledVector(dir, d);
    c.target.copy(target);
    cam.lookAt(target);
    c.update();
    this.draw();
  }

  // parts that stick out of the plate or into the no-print corner
  problems() {
    const out = [];
    for (const it of this.items) {
      const p = this.plateOf(it);
      if (p < 0) out.push({ it, why: 'off the plate' });
      else if (this.exclude && this._hitsExclude(it, p)) out.push({ it, why: 'in the corner the printer keeps clear', plate: p });
    }
    return out;
  }

  // bodies of plate i with their final plate matrices (mm, Z up, that plate's own origin),
  // for export.js to3MF(…, { placed: true })
  placedBodies(i = this.active) {
    const out = [];
    for (const it of this.onPlate(i)) {
      const place = new THREE.Matrix4().makeTranslation(it.x - this.ox(i), it.y, 0)
        .multiply(new THREE.Matrix4().makeRotationZ((it.rot * Math.PI) / 180))
        .multiply(it.base).multiply(it.tilt);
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

  // footprint bounds at the origin if the part were turned a further `turn` degrees
  _boundsTurned(it, turn) {
    const r0 = it.rot;
    it.rot = (r0 + turn) % 360;
    const b = this._bounds(it, 0, 0);
    it.rot = r0;
    return b;
  }

  // does the part reach into plate k's kept-clear corner?
  _hitsExclude(it, k = 0) {
    const ex = this.exclude;
    const exMaxX = Math.max(...ex.map((p) => p[0])), exMaxY = Math.max(...ex.map((p) => p[1]));
    const p = this._pts(it, it.x - this.ox(k), it.y);
    if (p.some(([x, y]) => x < exMaxX && y < exMaxY)) return true;
    return inPoly(exMaxX / 2, exMaxY / 2, p);
  }

  _ray(e) {
    const r = this.cv.getBoundingClientRect();
    const ndc = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    const ray = new THREE.Raycaster();
    ray.setFromCamera(ndc, this.camera);
    return ray;
  }

  _planeHit(ray, z) {
    const p = new THREE.Vector3();
    return ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 0, 1), -z), p) ? p : null;
  }

  _pick(ray) {
    const hits = ray.intersectObjects(this.parts.children, true);
    return hits.length ? hits[0] : null;
  }

  _down(e) {
    if (this.locked) return; // the orbit controls take every touch
    this.fingers = (this.fingers || new Set()).add(e.pointerId);
    // a second finger during an orbit/zoom belongs to the orbit controls, never grabs a part
    if (this.fingers.size > 1 && !this.drag) { this.tapStart = null; return; }
    const ray = this._ray(e);
    if (this.pointers.size === 0) {
      const hit = this._pick(ray);
      this.tapStart = { x: e.clientX, y: e.clientY, hit: !!hit };
      if (this.mode === 'rotate' && (hit || this.sel >= 0)) {
        // Rotate: one finger anywhere spins the selected part (a tapped part becomes the selected one)
        if (hit) this.sel = this.items.indexOf(hit.object.userData.item);
        const it = this.items[this.sel];
        e.stopPropagation();
        this.controls.enabled = false;
        try { this.cv.setPointerCapture(e.pointerId); } catch (err) { /* pointer already gone */ }
        this.pointers.set(e.pointerId, [e.clientX, e.clientY]);
        const c = this._screenOf(it);
        this.spin = { cx: c[0], cy: c[1], a0: Math.atan2(-(e.clientY - c[1]), e.clientX - c[0]), rot0: it.rot };
        this.tapStart = null;
        this.draw();
        this.onChange();
        return;
      }
      if (!hit) { this.drag = null; return; } // empty space: the orbit controls take it
      const it = hit.object.userData.item;
      this.sel = this.items.indexOf(it);
      if (this.mode === 'face') {
        this._layFlat(it, hit);
        e.stopPropagation();
        e.preventDefault();
        return;
      }
      // hold the part: no orbiting while it moves
      e.stopPropagation();
      this.controls.enabled = false;
      try { this.cv.setPointerCapture(e.pointerId); } catch (err) { /* pointer already gone */ }
      const z = Math.min(hit.point.z, it.height);
      const p = this._planeHit(ray, z) || hit.point;
      this.pointers.set(e.pointerId, [e.clientX, e.clientY]);
      this.drag = { z, dx: it.x - p.x, dy: it.y - p.y };
      this.twist = null;
      this._paintSelection();
      this.onChange();
    } else if (this.drag && this.pointers.size === 1) {
      // second finger while holding a part: twist to turn it
      e.stopPropagation();
      try { this.cv.setPointerCapture(e.pointerId); } catch (err) { /* pointer already gone */ }
      this.pointers.set(e.pointerId, [e.clientX, e.clientY]);
      const [p, q] = [...this.pointers.values()];
      this.twist = { a0: Math.atan2(q[1] - p[1], q[0] - p[0]), rot0: this.items[this.sel].rot };
    }
  }

  _move(e) {
    if (!this.pointers.has(e.pointerId)) return;
    this.pointers.set(e.pointerId, [e.clientX, e.clientY]);
    const it = this.items[this.sel];
    if (!it) return;
    if (this.spin && this.pointers.size === 1) {
      const a = Math.atan2(-(e.clientY - this.spin.cy), e.clientX - this.spin.cx);
      let rot = this.spin.rot0 + ((a - this.spin.a0) * 180) / Math.PI;
      rot = Math.round(rot / 5) * 5; // 5° steps
      it.rot = ((rot % 360) + 360) % 360;
      this._place(it);
      this.draw();
      this.onChange();
      return;
    }
    if (this.twist && this.pointers.size === 2) {
      const [p, q] = [...this.pointers.values()];
      const a = Math.atan2(q[1] - p[1], q[0] - p[0]);
      let rot = this.twist.rot0 - ((a - this.twist.a0) * 180) / Math.PI; // screen y runs down
      rot = Math.round(rot / 5) * 5; // 5° steps
      it.rot = ((rot % 360) + 360) % 360;
    } else if (this.drag && this.pointers.size === 1) {
      const p = this._planeHit(this._ray(e), this.drag.z);
      if (!p) return;
      it.x = p.x + this.drag.dx;
      it.y = p.y + this.drag.dy;
    } else return;
    this._place(it);
    this.draw();
  }

  _up(e) {
    this.fingers?.delete(e.pointerId);
    // a tap on empty space (no orbit) clears the selection
    if (this.tapStart && !this.tapStart.hit && Math.hypot(e.clientX - this.tapStart.x, e.clientY - this.tapStart.y) < 6) {
      this.sel = -1;
      this._paintSelection();
      this.onChange();
    }
    this.tapStart = null;
    if (!this.pointers.has(e.pointerId)) return;
    this.pointers.delete(e.pointerId);
    if (this.pointers.size === 1 && this.twist) {
      // lifting one finger of a twist: carry on dragging with the other
      const [[x, y]] = [...this.pointers.values()];
      const it = this.items[this.sel];
      const p = this._planeHit(this._ray({ clientX: x, clientY: y }), this.drag.z);
      if (p) this.drag = { z: this.drag.z, dx: it.x - p.x, dy: it.y - p.y };
      this.twist = null;
      this.onChange();
      return;
    }
    if (!this.pointers.size) {
      this.controls.enabled = true;
      if (this.drag || this.spin) this.onChange();
      this.drag = null;
      this.twist = null;
      this.spin = null;
    }
  }

  // where a part's centre is on screen (client pixels)
  _screenOf(it) {
    const r = this.cv.getBoundingClientRect();
    const v = new THREE.Vector3(it.x, it.y, 0).project(this.camera);
    return [r.left + ((v.x + 1) / 2) * r.width, r.top + ((1 - v.y) / 2) * r.height];
  }

  _layFlat(it, hit) {
    // the tapped face's normal, in the part's frame before its turn on the plate
    const n = hit.face.normal.clone().applyMatrix3(new THREE.Matrix3().getNormalMatrix(hit.object.matrixWorld)).normalize();
    n.applyAxisAngle(new THREE.Vector3(0, 0, 1), (-it.rot * Math.PI) / 180);
    const q = new THREE.Quaternion().setFromUnitVectors(n, DOWN);
    it.tilt.premultiply(new THREE.Matrix4().makeRotationFromQuaternion(q));
    this._shape(it);
    this.mode = null;
    this._paintSelection();
    this.draw();
    this.onChange();
  }

  // selected part: blue footprint on the plate; parts off the plate: red tint + red footprint
  _paintSelection() {
    const bad = new Set(this.problems().map((p) => p.it));
    if (!this.marks) { this.marks = new THREE.Group(); this.scene.add(this.marks); }
    for (const m of this.marks.children) m.geometry.dispose();
    this.marks.clear();
    this.items.forEach((it, i) => {
      const isBad = bad.has(it);
      for (const b of it.bodies) { b.mat.emissive.setHex(isBad ? 0xc8553d : 0x000000); b.mat.emissiveIntensity = isBad ? 0.45 : 0; }
      if (i !== this.sel && !isBad) return;
      const pts = this._pts(it, it.x, it.y).map(([x, y]) => new THREE.Vector3(x, y, 0.45));
      const line = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(pts),
        i === this.sel ? (this.selMat ||= new THREE.LineBasicMaterial({ color: 0x5b8cff })) : (this.badMat ||= new THREE.LineBasicMaterial({ color: 0xe0634a })));
      this.marks.add(line);
      if (i === this.sel) {
        // a soft fill under the selected part
        const shape = new THREE.Shape(pts.map((p) => new THREE.Vector2(p.x, p.y)));
        const fill = new THREE.Mesh(new THREE.ShapeGeometry(shape),
          (this.selFill ||= new THREE.MeshBasicMaterial({ color: 0x5b8cff, transparent: true, opacity: 0.28, depthWrite: false })));
        fill.position.z = 0.35;
        this.marks.add(fill);
        if (this.mode === 'rotate') {
          // Rotate: a ring around the part with a knob at its current heading
          const b = this._bounds(it, 0, 0);
          const R = Math.hypot(Math.max(-b.minX, b.maxX), Math.max(-b.minY, b.maxY)) + 8;
          const ring = new THREE.Mesh(new THREE.RingGeometry(R, R + 2.2, 96),
            (this.ringMat ||= new THREE.MeshBasicMaterial({ color: 0x5b8cff, transparent: true, opacity: 0.9, depthWrite: false })));
          ring.position.set(it.x, it.y, 0.5);
          this.marks.add(ring);
          const a = (it.rot * Math.PI) / 180;
          const knob = new THREE.Mesh(new THREE.CircleGeometry(4.5, 32), this.ringMat);
          knob.position.set(it.x + Math.cos(a) * (R + 1.1), it.y + Math.sin(a) * (R + 1.1), 0.55);
          this.marks.add(knob);
        }
      }
    });
  }

  draw() {
    const cv = this.cv;
    const w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !h) return;
    if (cv.width !== Math.round(w * this.renderer.getPixelRatio()) || cv.height !== Math.round(h * this.renderer.getPixelRatio())) {
      this.renderer.setSize(w, h, false);
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      if (this.viewName) return this.view(this.viewName); // re-frame for the new shape (draws again)
    }
    this._paintSelection(); // selection glow + live red "off the plate" warning
    // depth range from the camera's distance: a near plane far from the eye keeps depth precise
    const dist = this.camera.position.distanceTo(this.controls.target);
    const near = Math.max(2, dist / 25), far = dist * 6 + 1000;
    if (Math.abs(this.camera.near - near) > 0.01 || Math.abs(this.camera.far - far) > 1) {
      this.camera.near = near;
      this.camera.far = far;
      this.camera.updateProjectionMatrix();
    }
    this.renderer.render(this.scene, this.camera);
  }
}
