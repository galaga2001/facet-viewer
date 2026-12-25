import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { setPattern } from './pattern.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';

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

    // move / rotate handle (acts on a pivot; the parts follow it)
    this.pivot = new THREE.Object3D();
    this.scene.add(this.pivot);
    this.tc = new TransformControls(this.camera, r.domElement);
    this.tc.setSize(1.25);
    this.tc.setSpace('world');
    this.tc.setRotationSnap(THREE.MathUtils.degToRad(15));
    this.tc.enabled = false;
    this.tcHelper = this.tc.getHelper();
    this.tcHelper.visible = false;
    this.scene.add(this.tcHelper);
    this.tc.addEventListener('dragging-changed', (e) => { this.controls.enabled = !e.value; });
    this.tc.addEventListener('change', () => this.requestRender());
    this.tc.addEventListener('objectChange', () => this._applyMove());
    this.moveIds = [];

    this._makeFloor(accent);
    this._makeTriad();
    this._makePlanes(accent);
    this.look = 'grid';
    this.onGrid = null;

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

  setEdgeColor(hex) { this.edgeColor = hex; if (this.look !== 'blueprint') this.edgeMat.color.set(hex); this.requestRender(); }
  setGridColor(hex) { this.gridColor = hex; if (this.look !== 'blueprint') this.gridUniforms.uColor.value.set(hex); this.requestRender(); }
  setEdgesVisible(on) { this.edgesOn = on; for (const it of this.items.values()) if (it.edges) it.edges.visible = on && !it.ghost; this.requestRender(); }
  setColor(id, hex) {
    const it = this.items.get(id);
    if (!it) return;
    it.baseColor = hex;
    this._applyFinish(it);
    this.requestRender();
  }

  // on: parts show the finish and see-through amount named in their file; off: one plain look for all
  // own: faces with their own appearance keep it; off: the whole part takes one colour
  setFinishes(on, own = true) {
    if (this.finishes === on && this.ownFaces === own) return;
    this.finishes = on;
    this.ownFaces = own;
    for (const it of this.items.values()) this._applyFinish(it);
  }

  _applyFinish(it) {
    it.mats.forEach((m, k) => this._finishMaterial(it, m, k && this.ownFaces !== false ? it.faceLooks[k - 1] : null));
    this._setLook(it);
  }

  // face: the look of a group of faces that differ from the rest of the part
  _finishMaterial(it, m, face) {
    const bp = this.look === 'blueprint';
    const from = face || it;
    const f = this.finishes && !bp ? from.finish : null;
    m.color.set(bp ? 0x2d5d96 : face ? face.color : it.baseColor);
    m.roughness = bp ? 0.8 : f ? f.roughness : 0.52;
    m.metalness = f ? f.metalness : 0.12;
    // metal is all reflection: give it the full-strength surroundings, or it would look nearly black
    const shiny = !!f && (f.metalness > 0.4 || f.roughness < 0.2);
    m.envMap = shiny ? this.scene.environment : null;
    m.envMapIntensity = shiny && f.metalness > 0.4 ? 1.15 : 0.45; // more than this turns glass into a white glare, less greys pale clear parts
    setPattern(m, f?.pattern, it.mesh.geometry, it.seed);
    m.userData.opacity = this.finishes && !bp ? Math.max(0.15, 1 - from.clear) : 1;
  }

  // ---------- background: measured grid floor + soft shadow ----------
  _makeFloor(accent) {
    const r = this.renderer;
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFSoftShadowMap;
    r.shadowMap.autoUpdate = false; // the light is fixed: redraw the shadow only when the model changes
    this.sun = new THREE.DirectionalLight(0xffffff, 0.35);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(1024, 1024);
    this.scene.add(this.sun, this.sun.target);

    this.shadowPlane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShadowMaterial({ opacity: 0.2, depthWrite: false }));
    this.shadowPlane.rotation.x = -Math.PI / 2;
    this.shadowPlane.receiveShadow = true;
    this.shadowPlane.renderOrder = -1;
    this.shadowPlane.raycast = () => {};
    this.scene.add(this.shadowPlane);

    this.gridUniforms = {
      uSpacing: { value: 0.001 },
      uCenter: { value: new THREE.Vector2() },
      uFade: { value: 1 },
      uColor: { value: new THREE.Color(0x3b4a5a) },
      uAxisX: { value: new THREE.Color(0xd6453d) },
      uAxisZ: { value: new THREE.Color(accent) },
      uOpacity: { value: 0.5 },
    };
    const grid = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShaderMaterial({
      uniforms: this.gridUniforms,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      vertexShader: `
        varying vec3 vWorld;
        void main() {
          vec4 w = modelMatrix * vec4(position, 1.0);
          vWorld = w.xyz;
          gl_Position = projectionMatrix * viewMatrix * w;
        }`,
      fragmentShader: `
        uniform float uSpacing; uniform vec2 uCenter; uniform float uFade;
        uniform vec3 uColor; uniform vec3 uAxisX; uniform vec3 uAxisZ; uniform float uOpacity;
        varying vec3 vWorld;
        float lines(vec2 p, float s) {
          vec2 c = p / s;
          vec2 g = abs(fract(c - 0.5) - 0.5) / fwidth(c);
          return 1.0 - min(min(g.x, g.y), 1.0);
        }
        void main() {
          vec2 p = vWorld.xz;
          float density = max(fwidth(p.x), fwidth(p.y)) / uSpacing;
          float minor = lines(p, uSpacing) * (1.0 - smoothstep(0.12, 0.45, density));
          float major = lines(p, uSpacing * 10.0);
          float ax = 1.0 - min(abs(p.y) / fwidth(p.y) / 1.5, 1.0); // X axis runs along z = 0
          float az = 1.0 - min(abs(p.x) / fwidth(p.x) / 1.5, 1.0); // Z axis runs along x = 0
          float a = max(minor * 0.28, major * 0.6);
          vec3 col = uColor;
          if (ax > 0.01) { col = mix(col, uAxisX, ax); a = max(a, ax * 0.9); }
          if (az > 0.01) { col = mix(col, uAxisZ, az); a = max(a, az * 0.9); }
          float d = length(p - uCenter) / uFade;
          a *= 1.0 - smoothstep(0.45, 1.0, d);
          if (a < 0.003) discard;
          gl_FragColor = vec4(col, a * uOpacity);
        }`,
    }));
    grid.rotation.x = -Math.PI / 2;
    grid.renderOrder = -2;
    grid.raycast = () => {};
    this.grid = grid;
    this.scene.add(grid);
    this.gridSpacing = 0;
  }

  _layoutFloor() {
    const box = this.box(null, true);
    if (box.isEmpty()) return;
    const size = box.getSize(new THREE.Vector3());
    const ctr = box.getCenter(new THREE.Vector3());
    const L = Math.max(size.x, size.y, size.z, 1e-4);
    const y = box.min.y - L * 0.004;
    this.grid.position.set(ctr.x, y, ctr.z);
    this.grid.scale.set(L * 60, L * 60, 1);
    this.gridUniforms.uCenter.value.set(ctr.x, ctr.z);
    this.gridUniforms.uFade.value = L * 3.2;
    this.shadowPlane.position.set(ctr.x, y + L * 0.0005, ctr.z);
    this.shadowPlane.scale.set(L * 6, L * 6, 1);
    // light from above and a little in front, so the shadow sits just behind the model
    this.sun.position.set(ctr.x + L * 0.25, y + L * 4, ctr.z + L * 0.6);
    this.sun.target.position.set(ctr.x, y, ctr.z);
    this.sun.target.updateMatrixWorld();
    const cam = this.sun.shadow.camera;
    const half = L * 1.4;
    cam.left = -half; cam.right = half; cam.top = half; cam.bottom = -half;
    cam.near = L * 0.5; cam.far = L * 8;
    cam.updateProjectionMatrix();
    this.sun.shadow.bias = -L * 0.0002;
    this._shadowDirty();
  }

  _shadowDirty() { this.renderer.shadowMap.needsUpdate = true; this.requestRender(); }

  setGridBase(base) {
    if (this.gridBase === base) return;
    this.gridBase = base;
    this.gridSpacing = null;
    this._updateGrid();
    this.requestRender();
  }

  _updateGrid() {
    if (!this.grid.visible) return;
    const dist = this.camera.position.distanceTo(this.controls.target);
    const perPx = (2 * dist * Math.tan((this.camera.fov * Math.PI) / 360)) / (this.el.clientHeight || 1);
    const base = this.gridBase || 1; // 1 m (metric) or 0.0254 m (inch grid)
    const s = base * Math.pow(10, Math.ceil(Math.log10((perPx * 9) / base))); // minor squares at least ~9 px
    if (s > 0 && Number.isFinite(s) && s !== this.gridSpacing) {
      this.gridSpacing = s;
      this.gridUniforms.uSpacing.value = s;
      if (this.onGrid) this.onGrid(s);
    }
  }

  // look: 'grid' (floor + shadow), 'plain' (gradient only), 'blueprint' (drafting paper)
  setLook(look) {
    this.look = look;
    const bp = look === 'blueprint';
    this.grid.visible = look !== 'plain';
    this.shadowPlane.visible = look === 'grid';
    this.gridUniforms.uColor.value.set(bp ? 0xffffff : this.gridColor || 0x3b4a5a);
    this.planeFill.color.set(bp ? 0xffffff : this.planeAccent);
    this.planeEdge.color.set(bp ? 0xffffff : this.planeAccent);
    this.gridUniforms.uOpacity.value = bp ? 0.55 : 0.5;
    this.edgeMat.color.set(bp ? 0xffffff : this.edgeColor || 0x1b242d);
    this.edgeMat.opacity = bp ? 0.85 : 0.55;
    for (const it of this.items.values()) this._applyFinish(it);
    this.gridSpacing = 0;
    this._shadowDirty();
  }

  // ---------- view cube with XYZ axes ----------
  _makeTriad() {
    this.triadScene = new THREE.Scene();
    this.triadCam = new THREE.OrthographicCamera(-1.12, 1.12, 1.12, -1.12, 0.1, 10);
    const face = (text) => {
      const c = document.createElement('canvas');
      c.width = c.height = 128;
      const g = c.getContext('2d');
      g.fillStyle = '#f3f5f8';
      g.fillRect(0, 0, 128, 128);
      g.strokeStyle = '#9aa6b4';
      g.lineWidth = 6;
      g.strokeRect(3, 3, 122, 122);
      g.fillStyle = '#1b2a3a';
      g.font = `600 ${text.length > 5 ? 24 : 28}px "IBM Plex Sans Condensed", "Arial Narrow", sans-serif`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(text, 64, 66);
      const t = new THREE.CanvasTexture(c);
      t.colorSpace = THREE.SRGBColorSpace;
      return new THREE.MeshBasicMaterial({ map: t, toneMapped: false });
    };
    // BoxGeometry face order: +x, -x, +y, -y, +z, -z
    this.triadViews = ['right', 'left', 'top', 'bottom', 'front', 'back'];
    const box = new THREE.BoxGeometry(1, 1, 1);
    this.triadCube = new THREE.Mesh(box, ['RIGHT', 'LEFT', 'TOP', 'BOTTOM', 'FRONT', 'BACK'].map(face));
    this.triadCube.add(new THREE.LineSegments(new THREE.EdgesGeometry(box), new THREE.LineBasicMaterial({ color: 0x5b6878 })));
    this.triadScene.add(this.triadCube);
    const axis = (dir, color, label) => {
      const pts = [new THREE.Vector3(...dir).multiplyScalar(0.5), new THREE.Vector3(...dir).multiplyScalar(0.86)];
      const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color, toneMapped: false }));
      const c = document.createElement('canvas');
      c.width = c.height = 64;
      const g = c.getContext('2d');
      g.fillStyle = color;
      g.font = '700 44px "IBM Plex Mono", monospace';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(label, 32, 34);
      const tex = new THREE.CanvasTexture(c);
      tex.colorSpace = THREE.SRGBColorSpace;
      const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, toneMapped: false, depthTest: false }));
      s.position.copy(new THREE.Vector3(...dir).multiplyScalar(0.98));
      s.scale.setScalar(0.27);
      this.triadScene.add(line, s);
    };
    axis([1, 0, 0], '#d6453d', 'X');
    axis([0, 1, 0], '#2f9e5b', 'Y');
    axis([0, 0, 1], '#2b59c3', 'Z');
    this.triadRect = null;
  }

  // where the cube sits, in px relative to the canvas: { x, y, size }
  setTriadRect(r) { this.triadRect = r; this.requestRender(); }

  _renderTriad() {
    const t = this.triadRect;
    if (!t || !t.size) return;
    const r = this.renderer;
    this.triadCam.position.copy(this._dir()).multiplyScalar(4);
    this.triadCam.up.copy(this.camera.up);
    this.triadCam.lookAt(0, 0, 0);
    const H = this.el.clientHeight;
    r.autoClear = false;
    r.setScissorTest(true);
    r.setScissor(t.x, H - t.y - t.size, t.size, t.size);
    r.setViewport(t.x, H - t.y - t.size, t.size, t.size);
    r.clearDepth();
    r.render(this.triadScene, this.triadCam);
    r.setScissorTest(false);
    r.setViewport(0, 0, this.el.clientWidth, H);
    r.autoClear = true;
  }

  _triadPick(clientX, clientY) {
    const t = this.triadRect;
    if (!t) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const x = clientX - rect.left - t.x, y = clientY - rect.top - t.y;
    if (x < 0 || y < 0 || x > t.size || y > t.size) return null;
    this.raycaster.setFromCamera(new THREE.Vector2((x / t.size) * 2 - 1, -(y / t.size) * 2 + 1), this.triadCam);
    const hit = this.raycaster.intersectObject(this.triadCube, false)[0];
    return hit ? this.triadViews[hit.face.materialIndex] : 'inside';
  }

  // ---------- origin planes (Front, Top, Right) ----------
  _makePlanes(accent) {
    this.planes = new THREE.Group();
    this.planeAccent = accent;
    const fill = (this.planeFill = new THREE.MeshBasicMaterial({ color: accent, transparent: true, opacity: 0.06, side: THREE.DoubleSide, depthWrite: false }));
    const edge = (this.planeEdge = new THREE.LineBasicMaterial({ color: accent, transparent: true, opacity: 0.55 }));
    const g = new THREE.PlaneGeometry(1, 1);
    const eg = new THREE.EdgesGeometry(g);
    for (const rot of [[0, 0, 0], [-Math.PI / 2, 0, 0], [0, Math.PI / 2, 0]]) {
      const m = new THREE.Mesh(g, fill);
      m.rotation.set(...rot);
      m.add(new THREE.LineSegments(eg, edge));
      m.raycast = () => {};
      this.planes.add(m);
    }
    const ax = (dir, color) => {
      const l = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(...dir).multiplyScalar(0.18)]),
        new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true }));
      l.renderOrder = 30;
      this.planes.add(l);
    };
    ax([1, 0, 0], '#d6453d');
    ax([0, 1, 0], '#2f9e5b');
    ax([0, 0, 1], '#2b59c3');
    this.planes.visible = false;
    this.scene.add(this.planes);
  }

  setPlanesVisible(on) { this.planes.visible = on; this.requestRender(); }

  _layoutPlanes() {
    const box = this.box(null, true);
    if (box.isEmpty()) return;
    const m = Math.max(...box.min.toArray().map(Math.abs), ...box.max.toArray().map(Math.abs), 1e-4);
    this.planes.scale.setScalar(m * 2.1);
  }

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
    this._updateGrid();
    this.renderer.render(this.scene, this.camera);
    this._renderTriad();
    if (this.onFrame) this.onFrame();
    if (more) this.requestRender();
  }

  clear() {
    this.endMove();
    this.clearMeasure();
    this.setSection(null);
    for (const it of this.items.values()) it.mats.forEach((m) => m.dispose());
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
        polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1, clipShadows: true,
      });
      const mats = [material];
      let geometry = g.geometry;
      if (it.faceLooks) {
        // same mesh data, split into draw groups so faces with their own appearance get their own material
        const kind = new Uint8Array(it.mesh.faces.length);
        it.faceLooks.forEach((l, k) => { l.faces.forEach((f) => { kind[f] = k + 1; }); mats.push(material.clone()); });
        geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', g.geometry.attributes.position);
        geometry.setAttribute('normal', g.geometry.attributes.normal);
        geometry.setIndex(g.geometry.index);
        geometry.boundingBox = g.geometry.boundingBox.clone();
        geometry.boundingSphere = g.geometry.boundingSphere.clone();
        let run = null;
        it.mesh.faces.forEach((f, k) => {
          if (run && run.kind === kind[k]) run.t1 = f.t1;
          else { if (run) geometry.addGroup(run.t0 * 3, (run.t1 - run.t0) * 3, run.kind); run = { kind: kind[k], t0: f.t0, t1: f.t1 }; }
        });
        geometry.addGroup(run.t0 * 3, (run.t1 - run.t0) * 3, run.kind);
      }
      const mesh = new THREE.Mesh(geometry, mats.length > 1 ? mats : material);
      mesh.castShadow = true;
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
      this.items.set(it.id, { mesh, edges, material, mats, faceLooks: it.faceLooks || null, baseColor: it.color, finish: it.finish || null, clear: it.clear || 0, seed: this.items.size + 1, hidden: false, ghost: false, selected: false, base: mesh.matrix.clone(), origBase: mesh.matrix.clone(), dir: new THREE.Vector3() });
    }
    for (const it of this.items.values()) this._applyFinish(it);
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
    this._layoutFloor();
    this._layoutPlanes();
    if (this.look === 'blueprint') this.setLook(this.look);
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
    for (const m of it.mats) {
      const opacity = m.userData.opacity ?? 1;
      m.emissive.copy(it.selected ? this.selectColor : new THREE.Color(0));
      m.emissiveIntensity = it.selected ? 0.38 : 0;
      m.transparent = it.ghost || opacity < 0.99;
      m.opacity = it.ghost ? 0.16 : opacity;
      m.depthWrite = !m.transparent;
      m.needsUpdate = true;
    }
    if (it.edges) { it.edges.visible = !it.ghost && this.edgesOn !== false; it.edges.renderOrder = it.selected ? 20 : 0; }
    if (it.cap) it.cap.visible = !it.ghost;
    it.mesh.visible = !it.hidden;
    it.mesh.renderOrder = it.ghost ? 2 : it.selected ? 20 : 0;
    it.mesh.castShadow = !it.ghost && (it.material.userData.opacity ?? 1) > 0.6;
    this._shadowDirty();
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

  // ---------- move / rotate ----------
  startMove(ids, mode = 'translate') {
    this.endMove();
    const list = ids.filter((id) => this.items.has(id));
    if (!list.length) return;
    this.moveIds = list;
    const c = this.box(list).getCenter(new THREE.Vector3());
    this.pivot.position.copy(c);
    this.pivot.quaternion.identity();
    this.pivot.scale.set(1, 1, 1);
    this.pivot.updateMatrixWorld(true);
    this.pivotStartInv = this.pivot.matrixWorld.clone().invert();
    this.moveStart = list.map((id) => this.items.get(id).base.clone());
    this.tc.attach(this.pivot);
    this.tc.setMode(mode);
    this.tc.enabled = true;
    this.tcHelper.visible = true;
    this.requestRender();
  }

  setMoveMode(mode) { this.tc.setMode(mode); this.requestRender(); }
  setMoveSnap(m) { this.tc.setTranslationSnap(m || null); }

  endMove() {
    if (!this.moveIds.length) return;
    this.tc.detach();
    this.tc.enabled = false;
    this.tcHelper.visible = false;
    this.moveIds = [];
    this.controls.enabled = true;
    this.requestRender();
  }

  _applyMove() {
    this.pivot.updateMatrixWorld(true);
    const delta = this.pivot.matrixWorld.clone().multiply(this.pivotStartInv);
    this.moveIds.forEach((id, k) => { this.items.get(id).base.copy(delta).multiply(this.moveStart[k]); });
    this.setExplode(this.explodeT);
    if (this.onMove) this.onMove();
  }

  isMoved(id) { const it = this.items.get(id); return !!it && !it.base.equals(it.origBase); }
  anyMoved() { return [...this.items.keys()].some((id) => this.isMoved(id)); }

  resetMoves(ids) {
    for (const id of ids || this.items.keys()) { const it = this.items.get(id); if (it) it.base.copy(it.origBase); }
    const again = this.moveIds.slice();
    const mode = this.tc.getMode();
    this.setExplode(this.explodeT);
    if (again.length) this.startMove(again, mode);
  }

  // local -> world (metres) for export: includes moves, not the exploded spread
  worldMatrix(id) { const it = this.items.get(id); return it ? it.base.clone() : null; }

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
    this._layoutFloor();
  }

  // ---------- section ----------
  // s = { axis: 'x'|'y'|'z', t: 0..1, flip } or null to turn off
  setSection(s) {
    if (!s) {
      if (!this.section) return;
      this.section = null;
      for (const it of this.items.values()) {
        for (const m of it.mats) { m.clippingPlanes = null; m.side = THREE.DoubleSide; m.needsUpdate = true; }
        if (it.cap) { it.mesh.remove(it.cap); it.cap = null; }
      }
      this.edgeMat.clippingPlanes = null;
      this.xrayMat.clippingPlanes = null;
      this.edgeMat.needsUpdate = this.xrayMat.needsUpdate = true;
      this.planeHelper.visible = false;
      this._shadowDirty();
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
        for (const m of it.mats) { m.clippingPlanes = [this.plane]; m.side = THREE.FrontSide; m.needsUpdate = true; }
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
    this._shadowDirty();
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
      // a touch on the move handle is a drag of the handle, never a tap on a part
      if (gesture && this.tc.enabled && (this.tc.axis !== null || this.tc.dragging)) gesture.multi = true;
      if (this.tween) this.tween = null;
    });
    const up = (e) => {
      active.delete(e.pointerId);
      if (!gesture || active.size) return;
      const g = gesture;
      gesture = null;
      const moved = Math.hypot(e.clientX - g.x, e.clientY - g.y);
      if (g.multi || moved > 8 || performance.now() - g.t > 400) return;
      const view = this._triadPick(e.clientX, e.clientY);
      if (view) { if (view !== 'inside') this.setView(view); return; }
      const id = this.pick(e.clientX, e.clientY);
      const now = performance.now();
      const dbl = lastTap && now - lastTap.t < 330 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 30;
      lastTap = dbl ? null : { t: now, x: e.clientX, y: e.clientY };
      this.lastTapAt = { t: now, x: e.clientX, y: e.clientY }; // the app swallows the click iOS sends after this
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
