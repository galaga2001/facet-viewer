// Everything that isn't a SOLIDWORKS file: STL, OBJ, 3MF meshes, and STEP / IGES / BREP through
// OpenCascade (occt-import-js, WebAssembly, loaded only when a CAD file is opened).
// Output matches swfile.js buildModel: { kind, title, fileName, items, notes, props, preview, stats }.
import * as THREE from 'three';

export const MESH_EXT = /\.(stl|obj|3mf)$/i;
export const CAD_EXT = /\.(step|stp|iges|igs|brep|brp)$/i;
export const FUSION_EXT = /\.(f3d|f3z)$/i;
export const isOtherName = (n) => MESH_EXT.test(n) || CAD_EXT.test(n) || FUSION_EXT.test(n);

const baseName = (n) => n.replace(/^.*[\\/]/, '');
const stem = (n) => baseName(n).replace(/\.[^.]+$/, '');
const ext = (n) => (n.match(/\.([^.]+)$/)?.[1] || '').toLowerCase();
const hex = (r, g, b) => '#' + [r, g, b].map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join('');
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const tick = () => new Promise((r) => setTimeout(r, 0));

// ---------- triangle soup -> viewer mesh ----------
// Meshes have no faces of their own, so triangles are grouped into smooth regions (split at edges sharper
// than SPLIT_DEG). A flat face, a hole wall or a fillet each become one "face" that Measure can classify,
// and normals are smoothed inside a region only, so curves look round and edges stay crisp.
const SPLIT_DEG = 22;

export function meshFromSoup(soup, scale = 0.001, upZ = false) {
  const nt = Math.floor(soup.length / 9);
  // bounding box for welding
  let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < nt * 9; i += 3) {
    for (let a = 0; a < 3; a++) {
      const v = soup[i + a];
      if (v < lo[a]) lo[a] = v;
      if (v > hi[a]) hi[a] = v;
    }
  }
  const span = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) || 1;
  const q = (1 << 17) - 1;
  const inv = q / span;
  // weld identical corners (17 bits per axis keeps the key exact in a double)
  const keyOf = new Map();
  const vid = new Uint32Array(nt * 3);
  const wpos = [];
  for (let c = 0; c < nt * 3; c++) {
    const x = soup[3 * c], y = soup[3 * c + 1], z = soup[3 * c + 2];
    const k = Math.round((x - lo[0]) * inv) * 17179869184 + Math.round((y - lo[1]) * inv) * 131072 + Math.round((z - lo[2]) * inv);
    let id = keyOf.get(k);
    if (id === undefined) { id = wpos.length / 3; keyOf.set(k, id); wpos.push(x, y, z); }
    vid[c] = id;
  }
  const nv = wpos.length / 3;
  // triangle normals and areas
  const tn = new Float32Array(nt * 3);
  const area = new Float32Array(nt);
  for (let t = 0; t < nt; t++) {
    const a = vid[3 * t] * 3, b = vid[3 * t + 1] * 3, c = vid[3 * t + 2] * 3;
    const ux = wpos[b] - wpos[a], uy = wpos[b + 1] - wpos[a + 1], uz = wpos[b + 2] - wpos[a + 2];
    const vx = wpos[c] - wpos[a], vy = wpos[c + 1] - wpos[a + 1], vz = wpos[c + 2] - wpos[a + 2];
    const gx = uy * vz - uz * vy, gy = uz * vx - ux * vz, gz = ux * vy - uy * vx;
    const len = Math.hypot(gx, gy, gz);
    area[t] = len / 2;
    if (len > 0) { tn[3 * t] = gx / len; tn[3 * t + 1] = gy / len; tn[3 * t + 2] = gz / len; }
  }
  // neighbours across shared edges
  const adj = new Int32Array(nt * 3).fill(-1);
  const open = new Map();
  const link = (t, o) => {
    for (let s = 0; s < 3; s++) if (adj[3 * t + s] === -1) { adj[3 * t + s] = o; return; }
  };
  for (let t = 0; t < nt; t++) {
    for (let e = 0; e < 3; e++) {
      const a = vid[3 * t + e], b = vid[3 * t + ((e + 1) % 3)];
      if (a === b) continue;
      const k = a < b ? a * nv + b : b * nv + a;
      const o = open.get(k);
      if (o === undefined) open.set(k, t);
      else { open.delete(k); link(t, o); link(o, t); }
    }
  }
  // flood fill smooth regions
  const cosT = Math.cos((SPLIT_DEG * Math.PI) / 180);
  const region = new Int32Array(nt).fill(-1);
  const order = new Uint32Array(nt);
  const regionStart = [];
  let filled = 0, nr = 0;
  const stack = [];
  for (let s = 0; s < nt; s++) {
    if (region[s] !== -1) continue;
    regionStart.push(filled);
    region[s] = nr;
    stack.push(s);
    while (stack.length) {
      const t = stack.pop();
      order[filled++] = t;
      for (let k = 0; k < 3; k++) {
        const o = adj[3 * t + k];
        if (o < 0 || region[o] !== -1) continue;
        const d = tn[3 * t] * tn[3 * o] + tn[3 * t + 1] * tn[3 * o + 1] + tn[3 * t + 2] * tn[3 * o + 2];
        if (d >= cosT || area[o] === 0 || area[t] === 0) { region[o] = nr; stack.push(o); }
      }
    }
    nr++;
  }
  regionStart.push(nt);
  // write out region by region: each region gets its own copy of its corners
  const stamp = new Int32Array(nv).fill(-1);
  const local = new Uint32Array(nv);
  const P = [], N = [];
  const indices = new Uint32Array(nt * 3);
  const faces = [];
  let count = 0;
  for (let r = 0; r < nr; r++) {
    const v0 = count;
    for (let i = regionStart[r]; i < regionStart[r + 1]; i++) {
      const t = order[i];
      for (let c = 0; c < 3; c++) {
        const v = vid[3 * t + c];
        if (stamp[v] !== r) {
          stamp[v] = r;
          local[v] = count++;
          P.push(wpos[3 * v], wpos[3 * v + 1], wpos[3 * v + 2]);
          N.push(0, 0, 0);
        }
        const li = local[v];
        indices[3 * i + c] = li;
        N[3 * li] += tn[3 * t] * area[t];
        N[3 * li + 1] += tn[3 * t + 1] * area[t];
        N[3 * li + 2] += tn[3 * t + 2] * area[t];
      }
    }
    faces.push({ t0: regionStart[r], t1: regionStart[r + 1], v0, v1: count });
  }
  return finishMesh(P, N, indices, faces, scale, upZ);
}

// scale to metres, optionally turn Z-up (printing files) into the viewer's Y-up, normalise normals, bounds
function finishMesh(P, N, indices, faces, scale, upZ) {
  const n = P.length / 3;
  const positions = new Float32Array(n * 3);
  const normals = new Float32Array(n * 3);
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) {
    let x = P[3 * i] * scale, y = P[3 * i + 1] * scale, z = P[3 * i + 2] * scale;
    let nx = N[3 * i], ny = N[3 * i + 1], nz = N[3 * i + 2];
    if (upZ) { [y, z] = [z, -y]; [ny, nz] = [nz, -ny]; }
    const l = Math.hypot(nx, ny, nz) || 1;
    positions[3 * i] = x; positions[3 * i + 1] = y; positions[3 * i + 2] = z;
    normals[3 * i] = nx / l; normals[3 * i + 1] = ny / l; normals[3 * i + 2] = nz / l;
    if (x < min[0]) min[0] = x; if (y < min[1]) min[1] = y; if (z < min[2]) min[2] = z;
    if (x > max[0]) max[0] = x; if (y > max[1]) max[1] = y; if (z > max[2]) max[2] = z;
  }
  return { positions, normals, indices, triangles: indices.length / 3, min, max, faces };
}

// ---------- STL ----------
function stlSoup(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const head = new TextDecoder().decode(u8.subarray(0, Math.min(u8.length, 512)));
  const binSize = u8.length >= 84 ? 84 + dv.getUint32(80, true) * 50 : -1;
  const ascii = binSize !== u8.length && /^\s*solid/i.test(head) && /facet|vertex/i.test(new TextDecoder().decode(u8.subarray(0, Math.min(u8.length, 4096))));
  if (ascii) {
    const text = new TextDecoder().decode(u8);
    const re = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/g;
    const out = [];
    let m;
    while ((m = re.exec(text))) out.push(+m[1], +m[2], +m[3]);
    return new Float32Array(out.slice(0, out.length - (out.length % 9)));
  }
  const n = Math.min(dv.getUint32(80, true), Math.floor((u8.length - 84) / 50));
  const out = new Float32Array(n * 9);
  for (let t = 0; t < n; t++) {
    const o = 84 + t * 50 + 12;
    for (let k = 0; k < 9; k++) out[t * 9 + k] = dv.getFloat32(o + 4 * k, true);
  }
  return out;
}

// ---------- 3MF (core spec + production extension, as written by Bambu Studio, PrusaSlicer, Cura) ----------
const UNIT = { micron: 1e-6, millimeter: 1e-3, centimeter: 1e-2, inch: 0.0254, foot: 0.3048, meter: 1 };
const attrLocal = (el, local) => {
  for (const a of el.attributes) if (a.localName === local || a.name === local) return a.value;
  return null;
};
// 3MF transforms are 3x4, row-vector: p' = [x y z 1] * M
const parseT = (s) => (s ? s.trim().split(/\s+/).map(Number) : null);
const mulT = (a, b) => (!a ? b : !b ? a : [ // a then b
  a[0] * b[0] + a[1] * b[3] + a[2] * b[6], a[0] * b[1] + a[1] * b[4] + a[2] * b[7], a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
  a[3] * b[0] + a[4] * b[3] + a[5] * b[6], a[3] * b[1] + a[4] * b[4] + a[5] * b[7], a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
  a[6] * b[0] + a[7] * b[3] + a[8] * b[6], a[6] * b[1] + a[7] * b[4] + a[8] * b[7], a[6] * b[2] + a[7] * b[5] + a[8] * b[8],
  a[9] * b[0] + a[10] * b[3] + a[11] * b[6] + b[9], a[9] * b[1] + a[10] * b[4] + a[11] * b[7] + b[10], a[9] * b[2] + a[10] * b[5] + a[11] * b[8] + b[11],
]);
const detT = (m) => (m ? m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]) : 1);

async function read3MF(bytes) {
  const { unzipSync } = await import('fflate');
  const zip = unzipSync(bytes, { filter: (f) => /\.model$/i.test(f.name) || /model_settings\.config$/i.test(f.name) });
  const dec = new TextDecoder();
  const docs = new Map();
  for (const [name, data] of Object.entries(zip)) {
    if (/\.model$/i.test(name)) docs.set('/' + name.replace(/^\/+/, ''), new DOMParser().parseFromString(dec.decode(data), 'application/xml'));
  }
  const rootPath = [...docs.keys()].find((p) => /^\/3D\/3dmodel\.model$/i.test(p)) || [...docs.keys()][0];
  if (!rootPath) throw new Error('no model');
  const root = docs.get(rootPath);
  const scale = UNIT[root.documentElement.getAttribute('unit') || 'millimeter'] || 1e-3;
  // object names Bambu Studio / PrusaSlicer keep in their settings file
  const cfgNames = new Map();
  const cfg = Object.entries(zip).find(([n]) => /model_settings\.config$/i.test(n));
  if (cfg) {
    const x = new DOMParser().parseFromString(dec.decode(cfg[1]), 'application/xml');
    for (const o of x.getElementsByTagName('object')) {
      const nm = [...o.children].find((m) => m.tagName === 'metadata' && m.getAttribute('key') === 'name');
      if (nm) cfgNames.set(o.getAttribute('id'), nm.getAttribute('value'));
    }
  }
  const objects = new Map(); // `${path}#${id}` -> element
  const colors = new Map();  // `${path}#${pid}` -> [hex]
  for (const [path, doc] of docs) {
    for (const o of doc.getElementsByTagName('object')) objects.set(`${path}#${o.getAttribute('id')}`, o);
    for (const bm of doc.getElementsByTagName('basematerials')) {
      colors.set(`${path}#${bm.getAttribute('id')}`, [...bm.getElementsByTagName('base')].map((b) => (b.getAttribute('displaycolor') || '').slice(0, 7) || null));
    }
  }
  const objColor = (path, o) => {
    const pid = o.getAttribute('pid');
    return pid ? colors.get(`${path}#${pid}`)?.[+(o.getAttribute('pindex') || 0)] || null : null;
  };
  // flatten an object (mesh or components) into a triangle soup
  const collect = (path, id, T, out, depth = 0) => {
    const o = objects.get(`${path}#${id}`);
    if (!o || depth > 16) return null;
    let color = objColor(path, o);
    const mesh = [...o.children].find((c) => c.localName === 'mesh');
    if (mesh) {
      const vs = mesh.getElementsByTagName('vertex');
      const V = new Float64Array(vs.length * 3);
      for (let i = 0; i < vs.length; i++) {
        const x = +vs[i].getAttribute('x'), y = +vs[i].getAttribute('y'), z = +vs[i].getAttribute('z');
        if (T) {
          V[3 * i] = x * T[0] + y * T[3] + z * T[6] + T[9];
          V[3 * i + 1] = x * T[1] + y * T[4] + z * T[7] + T[10];
          V[3 * i + 2] = x * T[2] + y * T[5] + z * T[8] + T[11];
        } else { V[3 * i] = x; V[3 * i + 1] = y; V[3 * i + 2] = z; }
      }
      const flip = detT(T) < 0;
      for (const t of mesh.getElementsByTagName('triangle')) {
        const a = +t.getAttribute('v1'), b = +t.getAttribute(flip ? 'v3' : 'v2'), c = +t.getAttribute(flip ? 'v2' : 'v3');
        out.push(V[3 * a], V[3 * a + 1], V[3 * a + 2], V[3 * b], V[3 * b + 1], V[3 * b + 2], V[3 * c], V[3 * c + 1], V[3 * c + 2]);
      }
    }
    const comps = [...o.children].find((c) => c.localName === 'components');
    if (comps) {
      for (const c of comps.children) {
        const p = attrLocal(c, 'path') || path;
        const col = collect(p, c.getAttribute('objectid'), mulT(parseT(c.getAttribute('transform')), T), out, depth + 1);
        color = color || col;
      }
    }
    return color;
  };
  const bodies = [];
  const build = [...root.getElementsByTagName('build')][0];
  const items = build ? [...build.getElementsByTagName('item')] : [];
  for (const [i, it] of items.entries()) {
    const id = it.getAttribute('objectid');
    const path = attrLocal(it, 'path') || rootPath;
    const out = [];
    const color = collect(path, id, parseT(it.getAttribute('transform')), out);
    if (!out.length) continue;
    const o = objects.get(`${path}#${id}`);
    const name = o?.getAttribute('name') || cfgNames.get(id) || (items.length > 1 ? `Object ${i + 1}` : '');
    bodies.push({ name, color, soup: new Float32Array(out) });
  }
  return { scale, bodies };
}

// soup of a three.js mesh in its world position
function soupOfObject(obj) {
  obj.updateWorldMatrix(true, false);
  const g = obj.geometry;
  const pos = g.attributes.position;
  const idx = g.index;
  const n = idx ? idx.count : pos.count;
  const out = new Float32Array(n * 3);
  const v = new THREE.Vector3();
  for (let i = 0; i < n; i++) {
    v.fromBufferAttribute(pos, idx ? idx.getX(i) : i).applyMatrix4(obj.matrixWorld);
    out[3 * i] = v.x; out[3 * i + 1] = v.y; out[3 * i + 2] = v.z;
  }
  // a mirrored transform flips the winding
  if (obj.matrixWorld.determinant() < 0) {
    for (let t = 0; t < n; t += 3) for (let k = 0; k < 3; k++) [out[3 * t + 3 + k], out[3 * t + 6 + k]] = [out[3 * t + 6 + k], out[3 * t + 3 + k]];
  }
  return out;
}
const colorOfMaterial = (mat) => {
  const m = Array.isArray(mat) ? mat[0] : mat;
  if (!m?.color) return null;
  const h = '#' + m.color.getHexString();
  return h === '#ffffff' ? null : h;
};

// ---------- STEP / IGES / BREP via OpenCascade in a worker ----------
const OCCT = 'https://cdn.jsdelivr.net/npm/occt-import-js@0.0.23/dist/';
let occtWorker = null;
let occtQueue = Promise.resolve();
function occtRead(format, bytes) {
  if (!occtWorker) {
    const src = `importScripts('${OCCT}occt-import-js.js');
const ready = occtimportjs({ locateFile: (p) => '${OCCT}' + p });
onmessage = async (e) => {
  try {
    const occt = await ready;
    const r = occt.ReadFile(e.data.format, e.data.bytes, e.data.params);
    if (!r.success) { postMessage({ success: false }); return; }
    const transfer = [];
    const meshes = r.meshes.map((m) => {
      const position = new Float32Array(m.attributes.position.array);
      const normal = m.attributes.normal ? new Float32Array(m.attributes.normal.array) : null;
      const index = new Uint32Array(m.index.array);
      transfer.push(position.buffer, index.buffer);
      if (normal) transfer.push(normal.buffer);
      return { name: m.name, color: m.color || null, faces: m.brep_faces.map((f) => [f.first, f.last, f.color]), position, normal, index };
    });
    postMessage({ success: true, root: r.root, meshes }, transfer);
  } catch (err) { postMessage({ success: false, error: String(err && err.message || err) }); }
};`;
    occtWorker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
  }
  const job = occtQueue.then(() => new Promise((resolve, reject) => {
    occtWorker.onmessage = (e) => resolve(e.data);
    occtWorker.onerror = (e) => { e.preventDefault?.(); occtWorker.terminate(); occtWorker = null; reject(new Error(e.message || 'CAD reader failed to start')); };
    occtWorker.postMessage({
      format, bytes,
      params: { linearUnit: 'meter', linearDeflectionType: 'bounding_box_ratio', linearDeflection: 0.0008, angularDeflection: 0.3 },
    });
  }));
  occtQueue = job.catch(() => {});
  return job;
}

function cadItems(res, fileName, src) {
  const items = [];
  const walk = (node, depth, path) => {
    const name = (node.name || '').trim();
    const kids = node.children || [];
    let d = depth;
    // named nodes with children are subassemblies; the unnamed top wrapper is skipped
    if (kids.length && name && (depth > 0 || kids.length > 1 || node.meshes.length)) {
      items.push({ kind: 'assembly', id: path, label: name, path, depth, group: true, partName: name });
      d = depth + 1;
    }
    node.meshes.forEach((mi, k) => {
      const m = res.meshes[mi];
      if (!m.index.length) return;
      const partName = (m.name || '').trim() || name || `Body ${mi + 1}`;
      const label = node.meshes.length === 1 && name ? name : partName;
      const faces = [];
      const fcol = new Map();
      for (const [first, last, color] of m.faces) {
        if (last < first) continue;
        let v0 = Infinity, v1 = -1;
        for (let i = first * 3; i < (last + 1) * 3; i++) { const v = m.index[i]; if (v < v0) v0 = v; if (v > v1) v1 = v; }
        faces.push({ t0: first, t1: last + 1, v0, v1: v1 + 1 });
        if (color) { const h = hex(...color); fcol.set(h, (fcol.get(h) || 0) + (last - first + 1)); }
      }
      const nrm = m.normal || new Float32Array(m.position.length);
      const mesh = finishMesh(m.position, nrm, m.index, faces, 1, false);
      if (!m.normal) {
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3));
        g.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
        g.computeVertexNormals();
        mesh.normals = g.attributes.normal.array;
      }
      const faceColor = [...fcol.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
      const id = `${path}/${k}`;
      items.push({
        kind: 'part', id, label, path: id, depth: d, partName, fileName, matrix: IDENTITY.slice(),
        mesh, props: [], material: null, swColor: m.color ? hex(...m.color) : faceColor, source: src, geometryKey: `${fileName}:${id}`,
      });
    });
    kids.forEach((c, i) => walk(c, d, `${path}/${i}`));
  };
  walk(res.root, 0, stem(fileName));
  return items;
}

// ---------- model building ----------
const KIND_WORD = { stl: 'STL', obj: 'OBJ', '3mf': '3MF', step: 'STEP', stp: 'STEP', iges: 'IGES', igs: 'IGES', brep: 'BREP', brp: 'BREP', f3d: 'Fusion', f3z: 'Fusion' };

export async function buildOtherModel(entries, progress = () => {}) {
  const notes = [];
  const files = []; // { name, items, fmt }
  for (const e of entries) {
    const name = baseName(e.name);
    const x = ext(name);
    const fmt = KIND_WORD[x];
    progress(`Reading ${name}`);
    await tick();
    try {
      if (FUSION_EXT.test(name)) {
        const { readF3D, readZip } = await import('./f3d.js');
        // .f3z is a zip of .f3d designs (a design plus the ones it references)
        let designs = [{ name, bytes: e.bytes }];
        if (x === 'f3z') {
          const z = readZip(e.bytes);
          designs = [];
          for (const en of z.entries) if (/\.f3d$/i.test(en.name)) designs.push({ name: baseName(en.name), bytes: await z.read(en) });
        }
        const items = [];
        let preview = null, unplaced = 0, lost = 0;
        for (const d of designs) {
          const r = await readF3D(d.bytes, (t) => progress(`${name}: ${t}`));
          preview = preview || r.preview;
          if (r.breps > 1) unplaced += r.breps - r.placed;
          lost += r.faults + Object.values(r.skipped).reduce((a, b) => a + b, 0);
          const many = r.bodies.length > 1 || designs.length > 1;
          for (const [i, b] of r.bodies.entries()) {
            progress(`Building ${name} (${i + 1}/${r.bodies.length})`);
            await tick();
            const label = many ? `${designs.length > 1 ? stem(d.name) + ' ' : ''}${b.name}` : stem(d.name);
            const mesh = finishMesh(b.P, b.N, new Uint32Array(b.I), b.faces, 1, false);
            items.push(meshItem(label, name, mesh, null, 'Fusion design', `${name}:${d.name}:${i}`));
          }
        }
        if (!items.length) throw new Error('no solids');
        if (unplaced) notes.push(`${unplaced} component${unplaced === 1 ? '' : 's'} in ${name} couldn't be placed (older Fusion files keep positions differently), so ${unplaced === 1 ? 'it' : 'they'} may sit apart from where ${unplaced === 1 ? 'it belongs' : 'they belong'}.`);
        if (lost) notes.push(`${lost} face${lost === 1 ? '' : 's'} in ${name} couldn't be drawn and ${lost === 1 ? 'is' : 'are'} missing.`);
        files.push({ name, fmt, items, preview });
        continue;
      }
      if (x === 'stl') {
        const soup = stlSoup(e.bytes);
        if (!soup.length) throw new Error('empty');
        progress(`Building ${name}`);
        await tick();
        files.push({ name, fmt, items: [meshItem(stem(name), name, meshFromSoup(soup, 0.001, true), null, 'STL file')] });
      } else if (x === '3mf') {
        const { scale, bodies } = await read3MF(e.bytes);
        if (!bodies.length) throw new Error('empty');
        const items = [];
        for (const [i, b] of bodies.entries()) {
          progress(`Building ${name} (${i + 1}/${bodies.length})`);
          await tick();
          const label = b.name || stem(name);
          items.push(meshItem(label, name, meshFromSoup(b.soup, scale, true), b.color, '3MF file', `${name}:${i}`));
        }
        files.push({ name, fmt, items });
      } else if (x === 'obj') {
        const group = new (await import('three/addons/loaders/OBJLoader.js')).OBJLoader().parse(new TextDecoder().decode(e.bytes));
        const objs = [];
        group.traverse((o) => { if (o.isMesh && o.geometry?.attributes?.position?.count) objs.push(o); });
        if (!objs.length) throw new Error('empty');
        const items = [];
        for (const [i, o] of objs.entries()) {
          progress(`Building ${name} (${i + 1}/${objs.length})`);
          await tick();
          const label = (o.name || o.parent?.name || '').trim() || (objs.length > 1 ? `Body ${i + 1}` : stem(name));
          items.push(meshItem(label, name, meshFromSoup(soupOfObject(o), 0.001, false), colorOfMaterial(o.material), 'OBJ file', `${name}:${i}`));
        }
        files.push({ name, fmt, items });
      } else if (CAD_EXT.test(name)) {
        progress(`Reading ${name} (first CAD file takes a moment)`);
        const format = fmt === 'STEP' ? 'step' : fmt === 'IGES' ? 'iges' : 'brep';
        const res = await occtRead(format, e.bytes);
        if (!res.success) throw new Error(res.error || 'read failed');
        const items = cadItems(res, name, `${fmt} file`);
        if (!items.some((it) => !it.group)) throw new Error('no solids');
        files.push({ name, fmt, items });
      } else {
        notes.push(`${name} isn't a file type Facet can open, so it was skipped.`);
      }
    } catch (err) {
      console.error(err);
      notes.push(`${name} couldn't be read. It may be damaged or empty.`);
    }
  }
  if (!files.length) return { items: [], notes };

  // several files: lay them out in a row so they don't sit on top of each other
  if (files.length > 1) {
    let x = 0;
    for (const f of files) {
      const parts = f.items.filter((it) => !it.group);
      const lo = Math.min(...parts.map((it) => it.mesh.min[0]));
      const hi = Math.max(...parts.map((it) => it.mesh.max[0]));
      for (const it of parts) it.matrix[12] = x - lo;
      x += (hi - lo) + Math.max(hi - lo, 0.005) * 0.25;
    }
  }
  const items = files.flatMap((f) => f.items);
  // unique ids across files, quantities and SOLIDWORKS-style instance labels for repeated parts
  const seen = new Set();
  for (const it of items) { let id = it.id, n = 2; while (seen.has(id)) id = `${it.id}~${n++}`; it.id = it.path = id; seen.add(id); }
  const drawn = items.filter((it) => !it.group);
  const qty = new Map();
  for (const it of drawn) qty.set(it.partName, (qty.get(it.partName) || 0) + 1);
  const nth = new Map();
  for (const it of drawn) {
    it.qty = qty.get(it.partName);
    if (it.qty > 1) { const k = (nth.get(it.partName) || 0) + 1; nth.set(it.partName, k); it.label = `${it.label}<${k}>`; }
  }
  const one = files.length === 1 ? files[0] : null;
  const isAsm = drawn.length > 1 && one && CAD_EXT.test(one.name);
  return {
    kind: isAsm ? 'assembly' : drawn.length > 1 ? 'parts' : 'part',
    kindLabel: one ? (FUSION_EXT.test(one.name) ? 'Fusion design' : `${one.fmt} ${isAsm ? 'assembly' : drawn.length > 1 ? 'file' : MESH_EXT.test(one.name) ? 'mesh' : 'part'}`) : null,
    title: one ? stem(one.name) : `${files.length} files`,
    fileName: files[0].name,
    items,
    notes: notes.concat(files.some((f) => /^(STL|OBJ)$/.test(f.fmt)) ? ['Mesh files carry no units, so sizes are read as millimetres.'] : []),
    props: [],
    preview: one?.preview || null,
    stats: { instances: drawn.length, unique: qty.size, fromFiles: 0 },
  };
}

function meshItem(label, fileName, mesh, color, source, key) {
  return {
    kind: 'part', id: label, label, path: label, depth: 0, partName: label, fileName,
    matrix: IDENTITY.slice(), mesh, props: [], material: null, swColor: color, source, geometryKey: key || fileName, qty: 1,
  };
}
