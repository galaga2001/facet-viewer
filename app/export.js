// Exporters: binary STL, 3MF (zip + XML, what Bambu/Prusa/Orca slicers open natively), and a mesh STEP
// (FACETED_BREP, AP214). All work from the display mesh, in millimetres.
// Input: bodies = [{ name, color, mesh: {positions, indices}, matrix: THREE.Matrix4 (local -> SOLIDWORKS world, metres) }]
import { zipSync, strToU8 } from 'fflate';
import * as THREE from 'three';

// SOLIDWORKS is Y-up; slicers are Z-up. (x, y, z) -> (x, -z, y)
const Z_UP = new THREE.Matrix4().set(1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1);

function prepare(bodies, { zUp, plate, placed }) {
  // placed: matrices already in plate millimetres (from plate.js), keep them exactly
  if (placed) return bodies.map((b) => ({ ...b, m: b.matrix.clone() }));
  const toMm = new THREE.Matrix4().makeScale(1000, 1000, 1000);
  const fix = zUp ? toMm.clone().multiply(Z_UP) : toMm;
  const out = bodies.map((b) => ({ ...b, m: fix.clone().multiply(b.matrix) }));
  if (zUp && plate) {
    // drop onto the bed and centre on a 256 mm plate (Bambu P1/X1/A1-sized)
    const box = new THREE.Box3();
    const v = new THREE.Vector3();
    for (const b of out) {
      const p = b.mesh.positions;
      for (let i = 0; i < p.length; i += 3) box.expandByPoint(v.set(p[i], p[i + 1], p[i + 2]).applyMatrix4(b.m));
    }
    const c = box.getCenter(new THREE.Vector3());
    const shift = new THREE.Matrix4().makeTranslation(128 - c.x, 128 - c.y, -box.min.z);
    for (const b of out) b.m.premultiply(shift);
  }
  return out;
}

// merge vertices that sit at the same spot (faces are stored separately) so shells close up
function weld(mesh, m) {
  const p = mesh.positions;
  const map = new Map();
  const verts = [];
  const remap = new Uint32Array(p.length / 3);
  const v = new THREE.Vector3();
  for (let i = 0; i < p.length / 3; i++) {
    v.set(p[3 * i], p[3 * i + 1], p[3 * i + 2]).applyMatrix4(m);
    const key = `${Math.round(v.x * 1e4)},${Math.round(v.y * 1e4)},${Math.round(v.z * 1e4)}`;
    let k = map.get(key);
    if (k === undefined) { k = verts.length / 3; map.set(key, k); verts.push(v.x, v.y, v.z); }
    remap[i] = k;
  }
  const tris = [];
  const idx = mesh.indices;
  for (let t = 0; t < idx.length; t += 3) {
    const a = remap[idx[t]], b = remap[idx[t + 1]], c = remap[idx[t + 2]];
    if (a !== b && b !== c && a !== c) tris.push(a, b, c);
  }
  return { verts, tris };
}

export function toSTL(bodies, opts) {
  const list = prepare(bodies, opts);
  let n = 0;
  for (const b of list) n += b.mesh.indices.length / 3;
  const buf = new ArrayBuffer(84 + 50 * n);
  const dv = new DataView(buf);
  const head = 'Facet export, millimetres';
  for (let i = 0; i < head.length; i++) dv.setUint8(i, head.charCodeAt(i));
  dv.setUint32(80, n, true);
  let o = 84;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), nrm = new THREE.Vector3(), e = new THREE.Vector3();
  for (const body of list) {
    const p = body.mesh.positions, idx = body.mesh.indices;
    for (let t = 0; t < idx.length; t += 3) {
      a.fromArray(p, idx[t] * 3).applyMatrix4(body.m);
      b.fromArray(p, idx[t + 1] * 3).applyMatrix4(body.m);
      c.fromArray(p, idx[t + 2] * 3).applyMatrix4(body.m);
      nrm.subVectors(b, a).cross(e.subVectors(c, a)).normalize();
      for (const v of [nrm, a, b, c]) { dv.setFloat32(o, v.x, true); dv.setFloat32(o + 4, v.y, true); dv.setFloat32(o + 8, v.z, true); o += 12; }
      o += 2;
    }
  }
  return new Blob([buf], { type: 'model/stl' });
}

export function to3MF(bodies, opts) {
  const list = prepare(bodies, opts);
  const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  const f = (x) => (Math.round(x * 1e4) / 1e4).toString();
  let objects = '';
  let items = '';
  let mats = '';
  list.forEach((b, i) => {
    const { verts, tris } = weld(b.mesh, b.m);
    const id = i + 2;
    mats += `<base name="${esc(b.name)}" displaycolor="${(b.color || '#AAB5C0').toUpperCase()}FF"/>`;
    let vs = '';
    for (let k = 0; k < verts.length; k += 3) vs += `<vertex x="${f(verts[k])}" y="${f(verts[k + 1])}" z="${f(verts[k + 2])}"/>`;
    let ts = '';
    for (let k = 0; k < tris.length; k += 3) ts += `<triangle v1="${tris[k]}" v2="${tris[k + 1]}" v3="${tris[k + 2]}"/>`;
    objects += `<object id="${id}" name="${esc(b.name)}" type="model" pid="1" pindex="${i}"><mesh><vertices>${vs}</vertices><triangles>${ts}</triangles></mesh></object>`;
    items += `<item objectid="${id}"/>`;
  });
  const model = `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
<metadata name="Application">Facet CAD Viewer</metadata>
<resources><basematerials id="1">${mats}</basematerials>${objects}</resources>
<build>${items}</build>
</model>`;
  const files = {
    '[Content_Types].xml': strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`),
    '_rels/.rels': strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>`),
    '3D/3dmodel.model': strToU8(model),
  };
  return new Blob([zipSync(files, { level: 6 })], { type: 'model/3mf' });
}

export function toSTEP(bodies, opts, title = 'Facet export') {
  const list = prepare(bodies, opts);
  const lines = [];
  let id = 0;
  const add = (s) => { id++; lines.push(`#${id}=${s};`); return id; };
  const num = (x) => { const v = Math.round(x * 1e5) / 1e5; return Number.isInteger(v) ? `${v}.` : `${v}`; };
  const str = (s) => `'${String(s).replace(/'/g, "''").replace(/[^\x20-\x7e]/g, '_')}'`;
  const app = add("APPLICATION_CONTEXT('automotive design')");
  add(`APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,#${app})`);
  const pctx = add(`PRODUCT_CONTEXT('',#${app},'mechanical')`);
  const prod = add(`PRODUCT(${str(title)},${str(title)},'',(#${pctx}))`);
  const form = add(`PRODUCT_DEFINITION_FORMATION('','',#${prod})`);
  const dctx = add(`PRODUCT_DEFINITION_CONTEXT('part definition',#${app},'design')`);
  const pdef = add(`PRODUCT_DEFINITION('design','',#${form},#${dctx})`);
  const pshape = add(`PRODUCT_DEFINITION_SHAPE('','',#${pdef})`);
  const len = add('(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.))');
  const ang = add('(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.))');
  const sol = add('(NAMED_UNIT(*)SI_UNIT($,.STERADIAN.)SOLID_ANGLE_UNIT())');
  const unc = add(`UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-03),#${len},'distance_accuracy_value','')`);
  const gctx = add(`(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#${unc}))GLOBAL_UNIT_ASSIGNED_CONTEXT((#${len},#${ang},#${sol}))REPRESENTATION_CONTEXT('',''))`);
  const o = add("CARTESIAN_POINT('',(0.,0.,0.))");
  const z = add("DIRECTION('',(0.,0.,1.))");
  const x = add("DIRECTION('',(1.,0.,0.))");
  const axis = add(`AXIS2_PLACEMENT_3D('',#${o},#${z},#${x})`);
  const breps = [];
  for (const b of list) {
    const { verts, tris } = weld(b.mesh, b.m);
    const pts = [];
    for (let k = 0; k < verts.length; k += 3) pts.push(add(`CARTESIAN_POINT('',(${num(verts[k])},${num(verts[k + 1])},${num(verts[k + 2])}))`));
    const faces = [];
    for (let k = 0; k < tris.length; k += 3) {
      const loop = add(`POLY_LOOP('',(#${pts[tris[k]]},#${pts[tris[k + 1]]},#${pts[tris[k + 2]]}))`);
      const bound = add(`FACE_OUTER_BOUND('',#${loop},.T.)`);
      faces.push(add(`FACE('',(#${bound}))`));
    }
    const shell = add(`CLOSED_SHELL('',(${faces.map((f) => `#${f}`).join(',')}))`);
    breps.push(add(`FACETED_BREP(${str(b.name)},#${shell})`));
  }
  const rep = add(`FACETED_BREP_SHAPE_REPRESENTATION(${str(title)},(#${axis},${breps.map((b) => `#${b}`).join(',')}),#${gctx})`);
  add(`SHAPE_DEFINITION_REPRESENTATION(#${pshape},#${rep})`);
  add(`PRODUCT_RELATED_PRODUCT_CATEGORY('part',$,(#${prod}))`);
  const stamp = new Date().toISOString().slice(0, 19);
  const text = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('Faceted (mesh) export from Facet CAD Viewer'),'2;1');
FILE_NAME(${str(title)},'${stamp}',(''),(''),'Facet CAD Viewer','Facet CAD Viewer','');
FILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));
ENDSEC;
DATA;
${lines.join('\n')}
ENDSEC;
END-ISO-10303-21;
`;
  return new Blob([text], { type: 'model/step' });
}
