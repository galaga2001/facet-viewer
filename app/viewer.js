import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

const VIEWS = {
  iso: [1, 0.85, 1],
  front: [0, 0, 1],
  back: [0, 0, -1],
  top: [0, 1, 0.0001],
  bottom: [0, -1, 0.0001],
  right: [1, 0, 0],
  left: [-1, 0, 0],
};
const AXES = { x: 0, y: 1, z: 2 };
const reduceMotion = () => window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;

export class Viewer {
  constructor(el, { onTap, selectColor = '#e8a317', cutColor = '#c8553d', accent = '#2b59c3' } = {}) {
    this.el = el;
    this.onTap = onTap || (() => {});
    this.onFrame = null;
    this.selectColor = new THREE.Color(selectColor);
    const r = (this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true }));
    r.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.toneMapping = THREE.NeutralToneMapping;
    r.localClippingEnabled = true;
    r.domElement.className = 'gl';
    el.appendChild(r.domElement);

    this.scene = new THREE.Scene();
    const pmrem = new THREE.PMREMGenerator(r);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 0.55;
    this.camera = new THREE.PerspectiveCamera(32, 1, 0.001, 100);
    const head = new THREE.DirectionalLight(0xffffff, 1.5);
    head.position.set(0.6, 1, 1.2);
    this.camera.add(head);
    this.scene.add(this.camera);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x7d8894, 0.55));

    const c = (this.controls = new OrbitControls(this.camera, r.domElement));
    c.enableDamping = true;
    c.dampingFactor = 0.14;
    c.rotateSpeed = 0.85;
    c.zoomSpeed = 1.1;
    c.screenSpacePanning = true;
    c.zoomToCursor = true;
    c.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
    c.addEventListener('change', () => this.requestRender());

    this.root = new THREE.Group();
    this.scene.add(this.root);
    this.items = new Map();
    this.edgeMat = new THREE.LineBasicMaterial({ color: 0x1b242d, transparent: true, opacity: 0.55 });
    // Draw order: other parts (0) -> this glow (10, behind-test against them only) -> the selected part (20).
    // Kept in the opaque pass with manual blending so renderOrder controls it.
    this.xrayMat = new THREE.MeshBasicMaterial({
      color: this.selectColor, transparent: false, opacity: 0.38, depthWrite: false, depthFunc: THREE.GreaterDepth, side: THREE.FrontSide,
      blending: THREE.CustomBlending, blendSrc: THREE.SrcAlphaFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
    });
    this.raycaster = new THREE.Raycaster();

    // section view: one clipping plane; back faces seen through the cut are drawn flat as the cut face
    this.plane = new THREE.Plane(new THREE.Vector3(0, 0, -1), 0);
    this.section = null;
    this.capMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(cutColor), side: THREE.BackSide, clippingPlanes: [this.plane] });
    this.planeHelper = new THREE.Group();
    const pg = new THREE.PlaneGeometry(1, 1);
    const pmesh = new THREE.Mesh(pg, new THREE.MeshBasicMaterial({ color: accent, transparent: true, opacity: 0.07, side: THREE.DoubleSide, depthWrite: false }));
    const pline = new THREE.LineSegments(new THREE.EdgesGeometry(pg), new THREE.LineBasicMaterial({ color: accent, transparent: true, opacity: 0.7 }));
    pmesh.raycast = () => {};
    pline.raycast = () => {};
    this.planeHelper.add(pmesh, pline);
    this.planeHelper.visible = false;
    this.scene.add(this.planeHelper);

    // measurement marks
    this.measureGroup = new THREE.Group();
    this.measureGroup.renderOrder = 40;
    this.scene.add(this.measureGroup);
    this.markMat = new THREE.MeshBasicMaterial({ color: accent, depthTest: false, transparent: true });
    this.lineMat = new THREE.LineBasicMaterial({ color: accent, depthTest: false, transparent: true });
    this.faceMat = new THREE.MeshBasicMaterial({
      color: accent, transparent: true, opacity: 0.4, side: THREE.DoubleSide, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
    this.marks = [];

    this.explodeT = 0;
    this.tween = null;
    this.shift = 0; // px the picture is moved up to clear a panel at the bottom
    this.shiftTarget = 0;
    this._raf = 0;
    this._tick = this._tick.bind(this);

    new ResizeObserver(() => this.resize()).observe(el);
    this.resize();
    this._bindPointer();
  }

  setEdgeColor(hex) { this.edgeMat.color.set(hex); this.requestRender(); }
  setEdgesVisible(on) { this.edgesOn = on; for (const it of this.items.values()) if (it.edges) it.edges.visible = on && !it.ghost; this.requestRender(); }
  setColor(id, hex) { const it = this.items.get(id); if (it) { it.material.color.set(hex); this.requestRender(); } }

  resize() {
    const w = this.el.clientWidth || 1, h = this.el.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this._applyShift();
    this.requestRender();
  }

  // keep the model centred in the part of the view a bottom panel leaves uncovered
  setViewShift(px) {
    this.shiftTarget = Math.max(0, Math.round(px));
    if (reduceMotion()) { this.shift = this.shiftTarget; this._applyShift(); }
    this.requestRender();
  }

  _applyShift() {
    const w = this.el.clientWidth || 1, h = this.el.clientHeight || 1;
    if (this.shift < 0.5) this.camera.clearViewOffset();
    else this.camera.setViewOffset(w, h, 0, this.shift, w, h);
    this.camera.updateProjectionMatrix();
  }

  requestRender() { if (!this._raf) this._raf = requestAnimationFrame(this._tick); }

  _tick(t) {
    this._raf = 0;
    let more = false;
    if (this.shift !== this.shiftTarget) {
      const d = this.shiftTarget - this.shift;
      this.shift = Math.abs(d) < 0.5 ? this.shiftTarget : this.shift + d * 0.22;
      this._applyShift();
      more = this.shift !== this.shiftTarget;
    }
    if (this.tween) more = this._stepTween(t) || more;
    if (this.controls.update()) more = true;
    this._scaleMarks();
    this.renderer.render(this.scene, this.camera);
    if (this.onFrame) this.onFrame();
    if (more) this.requestRender();
  }

  clear() {
    this.clearMeasure();
    this.setSection(null);
    for (const it of this.items.values()) it.material.dispose();
    const geos = new Set();
    this.root.traverse((o) => { if (o.geometry) geos.add(o.geometry); });
    geos.forEach((g) => g.dispose());
    this.root.clear();
    this.items.clear();
    this.explodeT = 0;
  }

  // items: [{ id, geometryKey, mesh:{positions,normals,indices,faces}, matrix:[16 row-vector], color }]
  load(items) {
    this.clear();
    const geoCache = new Map();
    let tris = 0;
    for (const it of items) {
      let g = geoCache.get(it.geometryKey);
      if (!g) {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(it.mesh.positions, 3));
        geometry.setAttribute('normal', new THREE.BufferAttribute(it.mesh.normals, 3));
        geometry.setIndex(new THREE.BufferAttribute(it.mesh.indices, 1));
        geometry.computeBoundingSphere();
        geometry.computeBoundingBox();
        const edges = it.mesh.triangles < 300000 ? new THREE.EdgesGeometry(geometry, 28) : null;
        g = { geometry, edges };
        geoCache.set(it.geometryKey, g);
      }
      tris += it.mesh.triangles;
      const material = new THREE.MeshStandardMaterial({
        color: new THREE.Color(it.color), metalness: 0.12, roughness: 0.52, side: THREE.DoubleSide,
        polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
      });
      const mesh = new THREE.Mesh(g.geometry, material);
      const a = it.matrix;
      mesh.matrixAutoUpdate = false;
      mesh.matrix.set(a[0], a[4], a[8], a[12], a[1], a[5], a[9], a[13], a[2], a[6], a[10], a[14], a[3], a[7], a[11], a[15]);
      mesh.userData.id = it.id;
      mesh.userData.faces = it.mesh.faces || null;
      let edges = null;
      if (g.edges) {
        edges = new THREE.LineSegments(g.edges, this.edgeMat);
        edges.raycast = () => {};
        edges.visible = this.edgesOn !== false;
        mesh.add(edges);
      }
      this.root.add(mesh);
      this.items.set(it.id, { mesh, edges, material, hidden: false, ghost: false, selected: false, base: mesh.matrix.clone(), dir: new THREE.Vector3() });
    }
    this.root.updateMatrixWorld(true);
    const box = this.box();
    const center = box.getCenter(new THREE.Vector3());
    for (const it of this.items.values()) {
      const b = it.mesh.geometry.boundingBox.clone().applyMatrix4(it.mesh.matrixWorld);
      it.dir = b.getCenter(new THREE.Vector3()).sub(center);
    }
    const size = box.getSize(new THREE.Vector3()).length() || 0.1;
    this.size = size;
    this.camera.near = size / 2000;
    this.camera.far = size * 200;
    this.camera.updateProjectionMatrix();
    this.controls.minDistance = size / 500;
    this.controls.maxDistance = size * 40;
    this.setView('iso', false);
    return { triangles: tris };
  }

  box(ids, includeHidden = false) {
    const box = new THREE.Box3();
    const list = ids ? ids.map((id) => this.items.get(id)).filter(Boolean) : [...this.items.values()].filter((i) => includeHidden || !i.hidden);
    for (const it of list) {
      const b = it.mesh.geometry.boundingBox.clone().applyMatrix4(it.mesh.matrixWorld);
      box.union(b);
    }
    return box;
  }

  _setLook(it) {
    const m = it.material;
    m.emissive.copy(it.selected ? this.selectColor : new THREE.Color(0));
    m.emissiveIntensity = it.selected ? 0.38 : 0;
    m.transparent = it.ghost;
    m.opacity = it.ghost ? 0.16 : 1;
    m.depthWrite = !it.ghost;
    m.needsUpdate = true;
    if (it.edges) { it.edges.visible = !it.ghost && this.edgesOn !== false; it.edges.renderOrder = it.selected ? 20 : 0; }
    if (it.cap) it.cap.visible = !it.ghost;
    it.mesh.visible = !it.hidden;
    it.mesh.renderOrder = it.ghost ? 2 : it.selected ? 20 : 0;
  }

  setSelected(ids) {
    const set = new Set(ids);
    for (const [id, it] of this.items) {
      const s = set.has(id);
      if (s !== it.selected) { it.selected = s; this._setLook(it); }
      // x-ray copy so a selected part stays visible behind the parts in front of it
      if (s && !it.xray) {
        it.xray = new THREE.Mesh(it.mesh.geometry, this.xrayMat);
        it.xray.raycast = () => {};
        it.xray.renderOrder = 10;
        it.mesh.add(it.xray);
      } else if (!s && it.xray) {
        it.mesh.remove(it.xray);
        it.xray = null;
      }
    }
    this.requestRender();
  }

  setHidden(id, hidden) { const it = this.items.get(id); if (it) { it.hidden = hidden; this._setLook(it); this.requestRender(); } }
  setGhost(id, ghost) { const it = this.items.get(id); if (it) { it.ghost = ghost; this._setLook(it); this.requestRender(); } }
  isolate(ids) {
    const keep = new Set(ids);
    for (const [id, it] of this.items) { it.hidden = !keep.has(id); it.ghost = false; this._setLook(it); }
    this.requestRender();
  }
  showAll() {
    for (const it of this.items.values()) { it.hidden = false; it.ghost = false; this._setLook(it); }
    this.requestRender();
  }

  // ---------- explode ----------
  setExplode(t) {
    this.explodeT = t;
    const k = t * 1.6;
    for (const it of this.items.values()) {
      it.mesh.matrix.copy(it.base);
      const e = it.mesh.matrix.elements;
      e[12] += it.dir.x * k;
      e[13] += it.dir.y * k;
      e[14] += it.dir.z * k;
    }
    this.root.updateMatrixWorld(true);
    if (this.section) this.setSection(this.section);
    this.requestRender();
  }

  // ---------- section ----------
  // s = { axis: 'x'|'y'|'z', t: 0..1, flip } or null to turn off
  setSection(s) {
    if (!s) {
      if (!this.section) return;
      this.section = null;
      for (const it of this.items.values()) {
        it.material.clippingPlanes = null;
        it.material.side = THREE.DoubleSide;
        it.material.needsUpdate = true;
        if (it.cap) { it.mesh.remove(it.cap); it.cap = null; }
      }
      this.edgeMat.clippingPlanes = null;
      this.xrayMat.clippingPlanes = null;
      this.edgeMat.needsUpdate = this.xrayMat.needsUpdate = true;
      this.planeHelper.visible = false;
      this.requestRender();
      return;
    }
    const first = !this.section;
    this.section = { ...s };
    const ax = AXES[s.axis];
    const box = this.box(null, true);
    const min = box.min.getComponent(ax), max = box.max.getComponent(ax);
    const pos = min + (max - min) * Math.min(0.999, Math.max(0.001, s.t));
    const n = new THREE.Vector3();
    n.setComponent(ax, s.flip ? 1 : -1);
    this.plane.set(n, -n.getComponent(ax) * pos);
    if (first) {
      for (const it of this.items.values()) {
        it.material.clippingPlanes = [this.plane];
        it.material.side = THREE.FrontSide;
        it.material.needsUpdate = true;
        it.cap = new THREE.Mesh(it.mesh.geometry, this.capMat);
        it.cap.raycast = () => {};
        it.cap.visible = !it.ghost;
        it.mesh.add(it.cap);
      }
      this.edgeMat.clippingPlanes = [this.plane];
      this.xrayMat.clippingPlanes = [this.plane];
      this.edgeMat.needsUpdate = this.xrayMat.needsUpdate = true;
    }
    // outline of the cutting plane
    const size = box.getSize(new THREE.Vector3());
    const ctr = box.getCenter(new THREE.Vector3());
    const h = this.planeHelper;
    h.position.copy(ctr).setComponent(ax, pos);
    h.rotation.set(0, 0, 0);
    if (ax === 0) { h.rotation.y = Math.PI / 2; h.scale.set(size.z * 1.12, size.y * 1.12, 1); }
    else if (ax === 1) { h.rotation.x = -Math.PI / 2; h.scale.set(size.x * 1.12, size.z * 1.12, 1); }
    else h.scale.set(size.x * 1.12, size.y * 1.12, 1);
    h.visible = true;
    this.requestRender();
  }

  // ---------- camera ----------
  _dir() { return this.camera.position.clone().sub(this.controls.target).normalize(); }

  frame(box, dir = this._dir(), animate = true) {
    if (box.isEmpty()) return;
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    const vfov = (this.camera.fov * Math.PI) / 180;
    const hfov = 2 * Math.atan(Math.tan(vfov / 2) * this.camera.aspect);
    const fov = Math.min(vfov, hfov);
    const dist = (Math.max(sphere.radius, 1e-5) / Math.sin(fov / 2)) * 1.08;
    this.flyTo(sphere.center, dir.clone().normalize(), dist, animate);
  }

  fitAll(animate = true) { this.frame(this.box(), this._dir(), animate); }
  zoomTo(id) { this.frame(this.box([id])); }
  setView(name, animate = true) {
    const v = VIEWS[name];
    if (v) this.frame(this.box(), new THREE.Vector3(...v), animate);
  }

  flyTo(target, dir, dist, animate) {
    const from = { target: this.controls.target.clone(), dir: this._dir(), dist: this.camera.position.distanceTo(this.controls.target) };
    if (!isFinite(from.dist) || from.dist === 0) { from.dir = dir; from.dist = dist; }
    const to = { target, dir, dist };
    if (!animate || reduceMotion()) { this._applyCam(to.target, to.dir, to.dist); this.requestRender(); return; }
    this.tween = { from, to, start: performance.now(), dur: 420 };
    this.requestRender();
  }

  _applyCam(target, dir, dist) {
    this.controls.target.copy(target);
    this.camera.position.copy(target).addScaledVector(dir, dist);
    this.camera.lookAt(target);
  }

  _stepTween() {
    const tw = this.tween;
    const k = Math.min(1, (performance.now() - tw.start) / tw.dur);
    const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
    const q = new THREE.Quaternion().setFromUnitVectors(tw.from.dir, tw.to.dir);
    const dir = tw.from.dir.clone().applyQuaternion(new THREE.Quaternion().slerp(q, e));
    const target = tw.from.target.clone().lerp(tw.to.target, e);
    const dist = tw.from.dist * Math.pow(tw.to.dist / tw.from.dist, e);
    this._applyCam(target, dir, dist);
    if (k >= 1) { this.tween = null; return false; }
    return true;
  }

  // ---------- picking ----------
  _ndc(clientX, clientY) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    return new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
  }

  _hit(clientX, clientY) {
    this.raycaster.setFromCamera(this._ndc(clientX, clientY), this.camera);
    const targets = [...this.items.values()].filter((i) => !i.hidden && !i.ghost).map((i) => i.mesh);
    const hits = this.raycaster.intersectObjects(targets, false);
    return hits.find((h) => !this.section || this.plane.distanceToPoint(h.point) >= -1e-7) || null;
  }

  pick(clientX, clientY) {
    const hit = this._hit(clientX, clientY);
    return hit ? hit.object.userData.id : null;
  }

  // screen position of a world point, in px relative to the canvas
  project(v) {
    const p = v.clone().project(this.camera);
    const w = this.el.clientWidth, h = this.el.clientHeight;
    return { x: (p.x + 1) * 0.5 * w, y: (1 - p.y) * 0.5 * h, visible: p.z > -1 && p.z < 1 };
  }

  // ---------- measuring ----------
  // returns { id, point, snapped, shape } where shape describes the SOLIDWORKS face under the finger
  measureAt(clientX, clientY) {
    const hit = this._hit(clientX, clientY);
    if (!hit) return null;
    const mesh = hit.object;
    const geo = mesh.geometry;
    const faces = mesh.userData.faces;
    const tri = hit.faceIndex;
    let face = null;
    if (faces) {
      let lo = 0, hi = faces.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (tri < faces[mid].t0) hi = mid - 1;
        else if (tri >= faces[mid].t1) lo = mid + 1;
        else { face = faces[mid]; break; }
      }
    }
    const mw = mesh.matrixWorld;
    const nm = new THREE.Matrix3().getNormalMatrix(mw);
    const P = geo.attributes.position, N = geo.attributes.normal;
    const pts = [], ns = [];
    if (face) {
      for (let v = face.v0; v < face.v1; v++) {
        pts.push(new THREE.Vector3().fromBufferAttribute(P, v).applyMatrix4(mw));
        ns.push(new THREE.Vector3().fromBufferAttribute(N, v).applyMatrix3(nm).normalize());
      }
    }
    // snap to the nearest face vertex within 14 px
    let point = hit.point.clone();
    let snapped = false;
    const rect = this.renderer.domElement.getBoundingClientRect();
    let best = 14 * 14;
    for (const p of pts) {
      const s = this.project(p);
      const dx = s.x + rect.left - clientX, dy = s.y + rect.top - clientY;
      const d2 = dx * dx + dy * dy;
      if (d2 < best) { best = d2; point = p.clone(); snapped = true; }
    }
    const shape = pts.length ? classifyFace(pts, ns) : { type: 'unknown' };
    return { id: mesh.userData.id, point, snapped, shape, mesh, face };
  }

  // marks: [{ point, mesh, face }] ; line between the first two
  setMeasureMarks(marks) {
    this.clearMeasure();
    for (const m of marks) {
      const dot = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), this.markMat);
      dot.position.copy(m.point);
      dot.renderOrder = 41;
      dot.raycast = () => {};
      this.measureGroup.add(dot);
      this.marks.push(dot);
      if (m.mesh && m.face) {
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', m.mesh.geometry.attributes.position);
        g.setIndex(new THREE.BufferAttribute(m.mesh.geometry.index.array.slice(m.face.t0 * 3, m.face.t1 * 3), 1));
        const f = new THREE.Mesh(g, this.faceMat);
        f.matrixAutoUpdate = false;
        f.matrix.copy(m.mesh.matrixWorld);
        f.raycast = () => {};
        f.renderOrder = 39;
        f.userData.own = true;
        this.measureGroup.add(f);
      }
    }
    if (marks.length >= 2) {
      const g = new THREE.BufferGeometry().setFromPoints([marks[0].point, marks[1].point]);
      const line = new THREE.Line(g, this.lineMat);
      line.renderOrder = 41;
      line.raycast = () => {};
      this.measureGroup.add(line);
    }
    this.requestRender();
  }

  clearMeasure() {
    for (const o of [...this.measureGroup.children]) {
      if (o.geometry) {
        // face highlights borrow the part's vertex buffer: detach it so dispose() leaves the part intact
        if (o.userData.own) o.geometry.deleteAttribute('position');
        o.geometry.dispose();
      }
      this.measureGroup.remove(o);
    }
    this.marks = [];
    this.requestRender();
  }

  _scaleMarks() {
    if (!this.marks.length) return;
    const k = Math.tan((this.camera.fov * Math.PI) / 360) * 2 / (this.el.clientHeight || 1);
    for (const m of this.marks) m.scale.setScalar(this.camera.position.distanceTo(m.position) * k * 5);
  }

  _bindPointer() {
    const el = this.renderer.domElement;
    const active = new Map();
    let gesture = null;
    let lastTap = null;
    el.addEventListener('pointerdown', (e) => {
      active.set(e.pointerId, true);
      if (active.size === 1) gesture = { x: e.clientX, y: e.clientY, t: performance.now(), multi: false };
      else if (gesture) gesture.multi = true;
      if (this.tween) this.tween = null;
    });
    const up = (e) => {
      active.delete(e.pointerId);
      if (!gesture || active.size) return;
      const g = gesture;
      gesture = null;
      const moved = Math.hypot(e.clientX - g.x, e.clientY - g.y);
      if (g.multi || moved > 8 || performance.now() - g.t > 400) return;
      const id = this.pick(e.clientX, e.clientY);
      const now = performance.now();
      const dbl = lastTap && now - lastTap.t < 330 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 30;
      lastTap = dbl ? null : { t: now, x: e.clientX, y: e.clientY };
      this.onTap(id, dbl, e.clientX, e.clientY);
    };
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', (e) => { active.delete(e.pointerId); gesture = null; });
  }
}

// ---------- face geometry ----------
// Eigen-decomposition of a symmetric 3x3 (Jacobi). Returns values ascending with matching unit vectors.
function eigSym3(A) {
  const a = A.map((r) => r.slice());
  const V = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 30; sweep++) {
    let off = Math.abs(a[0][1]) + Math.abs(a[0][2]) + Math.abs(a[1][2]);
    if (off < 1e-12) break;
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
      if (Math.abs(a[p][q]) < 1e-15) continue;
      const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
      const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < 3; k++) {
        const akp = a[k][p], akq = a[k][q];
        a[k][p] = c * akp - s * akq;
        a[k][q] = s * akp + c * akq;
      }
      for (let k = 0; k < 3; k++) {
        const apk = a[p][k], aqk = a[q][k];
        a[p][k] = c * apk - s * aqk;
        a[q][k] = s * apk + c * aqk;
      }
      for (let k = 0; k < 3; k++) {
        const vkp = V[k][p], vkq = V[k][q];
        V[k][p] = c * vkp - s * vkq;
        V[k][q] = s * vkp + c * vkq;
      }
    }
  }
  return [0, 1, 2]
    .map((i) => ({ value: a[i][i], vector: new THREE.Vector3(V[0][i], V[1][i], V[2][i]).normalize() }))
    .sort((x, y) => x.value - y.value);
}

// Classify a face from its vertices (which lie exactly on the true surface) and stored normals.
export function classifyFace(pts, ns) {
  const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const avg = new THREE.Vector3();
  for (const n of ns) {
    const v = [n.x, n.y, n.z];
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) M[i][j] += v[i] * v[j];
    avg.add(n);
  }
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) M[i][j] /= ns.length;
  const e = eigSym3(M);
  const centroid = pts.reduce((s, p) => s.add(p), new THREE.Vector3()).divideScalar(pts.length);
  if (e[2].value > 0.9995) return { type: 'plane', normal: avg.normalize(), point: centroid };
  if (e[0].value < 2e-3 && e[1].value > 2e-3) {
    const axis = e[0].vector;
    const u = new THREE.Vector3(1, 0, 0);
    if (Math.abs(axis.dot(u)) > 0.9) u.set(0, 1, 0);
    u.sub(axis.clone().multiplyScalar(axis.dot(u))).normalize();
    const w = new THREE.Vector3().crossVectors(axis, u);
    // distinct points in the cross-section plane, relative to the centroid
    const seen = new Set();
    const xy = [];
    for (const p of pts) {
      const d = p.clone().sub(centroid);
      const x = d.dot(u), y = d.dot(w);
      const key = `${Math.round(x * 1e7)},${Math.round(y * 1e7)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      xy.push([x, y]);
    }
    if (xy.length >= 3) {
      // algebraic (Kasa) circle fit: x²+y²+Dx+Ey+F=0
      let sxx = 0, sxy = 0, syy = 0, sx = 0, sy = 0, sxz = 0, syz = 0, sz = 0;
      for (const [x, y] of xy) {
        const z = x * x + y * y;
        sxx += x * x; sxy += x * y; syy += y * y; sx += x; sy += y; sxz += x * z; syz += y * z; sz += z;
      }
      const n = xy.length;
      const sol = solve3([[sxx, sxy, sx], [sxy, syy, sy], [sx, sy, n]], [-sxz, -syz, -sz]);
      if (sol) {
        const [D, E, F] = sol;
        const cx = -D / 2, cy = -E / 2;
        const r2 = cx * cx + cy * cy - F;
        if (r2 > 0) {
          const r = Math.sqrt(r2);
          let err = 0;
          const ang = [];
          for (const [x, y] of xy) {
            err += (Math.hypot(x - cx, y - cy) - r) ** 2;
            ang.push(Math.atan2(y - cy, x - cx));
          }
          err = Math.sqrt(err / n) / r;
          if (err < 0.01) {
            ang.sort((a, b) => a - b);
            let gap = ang[0] + 2 * Math.PI - ang[ang.length - 1];
            for (let i = 1; i < ang.length; i++) gap = Math.max(gap, ang[i] - ang[i - 1]);
            const sweep = ((2 * Math.PI - gap) * 180) / Math.PI;
            const center = centroid.clone().addScaledVector(u, cx).addScaledVector(w, cy);
            // concave (hole) when stored normals point toward the axis
            const p0 = pts[0].clone().sub(center);
            p0.sub(axis.clone().multiplyScalar(p0.dot(axis)));
            const hole = ns[0].dot(p0) < 0;
            return { type: 'cylinder', axis: axis.clone(), center, radius: r, full: sweep > 300, sweep, hole };
          }
        }
      }
    }
  }
  return { type: 'curved', point: centroid };
}

function solve3(A, b) {
  const m = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < 3; c++) {
    let p = c;
    for (let r = c + 1; r < 3; r++) if (Math.abs(m[r][c]) > Math.abs(m[p][c])) p = r;
    if (Math.abs(m[p][c]) < 1e-30) return null;
    [m[c], m[p]] = [m[p], m[c]];
    for (let r = 0; r < 3; r++) {
      if (r === c) continue;
      const f = m[r][c] / m[c][c];
      for (let k = c; k < 4; k++) m[r][k] -= f * m[c][k];
    }
  }
  return [m[0][3] / m[0][0], m[1][3] / m[1][1], m[2][3] / m[2][2]];
}
