// SOLIDWORKS mates -> how one part may move while every other part holds still.
// Each mate removes some freedom: a coincident or distance mate between flat faces stops sliding off the
// face and tilting; a concentric mate keeps the part on an axis; limit mates allow a range. What is left
// decides the move handle: which arrows show, which ring turns, and where it stops.
import * as THREE from 'three';
import { classifyFace } from './viewer.js';

const V = THREE.Vector3;
const LABEL = {
  coincident: 'Coincident', concentric: 'Concentric', distance: 'Distance', limitDistance: 'Distance limit', angle: 'Angle',
  limitAngle: 'Angle limit', parallel: 'Parallel', perpendicular: 'Perpendicular', tangent: 'Tangent', lock: 'Lock', width: 'Width',
  symmetric: 'Symmetric', gear: 'Gear', hinge: 'Hinge', slot: 'Slot', screw: 'Screw', rackPinion: 'Rack and pinion', cam: 'Cam',
  universal: 'Universal joint', path: 'Path', linearCoupler: 'Linear coupler', profileCenter: 'Profile center', other: 'Mate',
};
export const mateLabel = (k) => LABEL[k] || 'Mate';
const STD_PLANES = { 'Front Plane': [0, 0, 1], 'Top Plane': [0, 1, 0], 'Right Plane': [1, 0, 0] };

// shape of every mated face in its part's own coordinates, worked out once per model
export function prepareMates(mates, viewItems) {
  for (const m of mates) {
    for (const e of m.ents) {
      e.local = null;
      if (e.plane) {
        const n = STD_PLANES[e.plane];
        if (n) e.local = { type: 'plane', normal: new V(...n), point: new V() };
        continue;
      }
      const v = viewItems.get(e.itemId);
      if (!v) continue;
      const faces = v.mesh.userData.faces || [];
      let f = e.faceTag >= 0 ? faces.find((x) => x.tag === e.faceTag) : null;
      if (!f) {
        const same = faces.filter((x) => x.sid && x.sid === e.faceId);
        if (same.length === 1) f = same[0];
      }
      if (!f) continue;
      const P = v.mesh.geometry.attributes.position, N = v.mesh.geometry.attributes.normal;
      const pts = [], ns = [];
      for (let i = f.v0; i < f.v1; i++) { pts.push(new V().fromBufferAttribute(P, i)); ns.push(new V().fromBufferAttribute(N, i)); }
      const s = classifyFace(pts, ns);
      if (s.type === 'plane' || s.type === 'cylinder') e.local = s;
      e.face = f;
    }
  }
}

function world(e, mat) {
  if (!e.local || (!e.itemId && !e.ground)) return null; // a part inside a subassembly: not followed yet
  const m = e.itemId ? mat(e.itemId) : new THREE.Matrix4();
  if (!m) return null;
  const nm = new THREE.Matrix3().getNormalMatrix(m);
  if (e.local.type === 'plane') {
    return { type: 'plane', normal: e.local.normal.clone().applyMatrix3(nm).normalize(), point: e.local.point.clone().applyMatrix4(m) };
  }
  return { type: 'cylinder', axis: e.local.axis.clone().applyMatrix3(nm).normalize(), center: e.local.center.clone().applyMatrix4(m), radius: e.local.radius };
}

// directions left in `basis` once motion along n is forbidden
function removeDir(basis, n) {
  const out = [];
  for (const b of basis) {
    const v = b.clone().addScaledVector(n, -b.dot(n));
    for (const o of out) v.addScaledVector(o, -v.dot(o));
    if (v.length() > 1e-6) out.push(v.normalize());
  }
  return out;
}
// motion only along a, if the basis still allows it
function keepAlong(basis, a) {
  const r = a.clone();
  for (const b of basis) r.addScaledVector(b, -a.dot(b));
  return r.length() < 1e-4 ? [a.clone()] : [];
}
const parallel = (u, v) => Math.abs(u.dot(v)) > 0.9995;
const angleOf = (a, b) => Math.acos(Math.min(1, Math.max(-1, a.dot(b))));

// how part `id` may move, holding every other part still. mat(id) = that part's current matrix.
export function motionOf(id, mates, mat, fixedIds) {
  const mine = mates.filter((m) => m.ents.length >= 2 && m.ents.some((e) => e.itemId === id) && m.ents.some((e) => e.itemId !== id));
  const res = { mates: mine, fixed: null, basis: [], rot: null, checks: [], ignored: [] };
  if (fixedIds.has(id)) { res.fixed = 'fixed'; return res; }
  let basis = [new V(1, 0, 0), new V(0, 1, 0), new V(0, 0, 1)];
  const lines = [], dirs = [], angleFix = [];
  for (const m of mine) {
    const me = m.ents.find((e) => e.itemId === id);
    const other = m.ents.find((e) => e.itemId !== id);
    if (m.kind === 'lock') { res.fixed = m.name; return res; }
    const a = world(me, mat), b = world(other, mat);
    const k = m.kind;
    if (!a || !b) { res.ignored.push(m); continue; }
    if (k === 'concentric' && a.type === 'cylinder' && b.type === 'cylinder') {
      basis = keepAlong(basis, b.axis);
      lines.push({ axis: b.axis, point: b.center });
    } else if (['coincident', 'distance', 'limitDistance', 'parallel', 'tangent'].includes(k) && a.type === 'plane' && b.type === 'plane') {
      dirs.push(b.normal);
      if (k === 'limitDistance' && m.limits) {
        // the distance keeps the side it starts on: the part can't pass through the other face
        const s0 = a.point.clone().sub(b.point).dot(b.normal);
        const sign = s0 < -1e-9 ? -1 : 1;
        const d0 = s0 * sign;
        if (d0 >= m.limits[0] - 1e-5 && d0 <= m.limits[1] + 1e-5) res.checks.push({ kind: 'dist', me, other, lo: m.limits[0], hi: m.limits[1], sign, name: m.name });
      } else if (k !== 'parallel') basis = removeDir(basis, b.normal);
    } else if (['coincident', 'tangent', 'distance'].includes(k) && (a.type === 'plane') !== (b.type === 'plane')) {
      const n = a.type === 'plane' ? a.normal : b.normal; // a round face resting on a flat one
      basis = removeDir(basis, n);
      dirs.push(n);
    } else if ((k === 'angle' || k === 'limitAngle') && a.type === 'plane' && b.type === 'plane') {
      if (k === 'limitAngle' && m.limits) {
        // signed angle about the hinge axis (set once the axis is known), so the limit has a direction
        res.checks.push({ kind: 'angle', me, other, lo: m.limits[0], hi: m.limits[1], value: m.value, name: m.name });
      } else angleFix.push([a.normal, b.normal]);
    } else {
      res.ignored.push(m);
    }
  }
  res.basis = basis;
  let rot = null;
  if (lines.length) {
    const L = lines[0];
    const onLine = (l) => parallel(l.axis, L.axis) && l.point.clone().sub(L.point).cross(L.axis).length() < 2e-5;
    if (lines.every(onLine) && dirs.every((d) => parallel(d, L.axis))) rot = { axis: L.axis.clone(), point: L.point.clone() };
  } else if (dirs.length) {
    if (dirs.every((d) => parallel(d, dirs[0]))) rot = { axis: dirs[0].clone(), point: null };
  } else rot = 'free';
  if (rot && angleFix.length) {
    if (rot === 'free') rot = null;
    else if (!angleFix.every(([n1, n2]) => parallel(rot.axis, n1) || parallel(rot.axis, n2))) rot = null;
  }
  res.rot = rot;
  // angle limits: measure about the turning axis; pick the sign and the 180° flip that match the stored value
  res.checks = res.checks.filter((c) => {
    if (c.kind !== 'angle') return true;
    const a = world(c.me, mat), b = world(c.other, mat);
    const axis = rot && rot !== 'free' ? rot.axis.clone() : a.normal.clone().cross(b.normal);
    if (axis.length() < 1e-6) return false;
    c.axis = axis.normalize();
    const s0 = signedAngle(a.normal, b.normal, c.axis);
    let best = null;
    for (const sign of [1, -1]) {
      for (const flip of [false, true]) {
        const v = measure(s0, sign, flip);
        const err = c.value != null ? Math.abs(v - c.value) : (v >= c.lo && v <= c.hi ? 0 : 1);
        if (!best || err < best.err) best = { sign, flip, err, v };
      }
    }
    Object.assign(c, { sign: best.sign, flip: best.flip });
    return best.v >= c.lo - 1e-3 && best.v <= c.hi + 1e-3;
  });
  return res;
}
const signedAngle = (n1, n2, axis) => Math.atan2(n2.clone().cross(n1).dot(axis), n1.dot(n2));
// angle as SOLIDWORKS reports it: one turning direction, optionally measured from the flipped face
function measure(s, sign, flip) {
  let v = s * sign;
  if (flip) v = Math.PI - v;
  while (v > Math.PI) v -= 2 * Math.PI;
  while (v < -Math.PI) v += 2 * Math.PI;
  return v;
}

// are the limit mates still inside their ranges? mat(id) gives the proposed matrices
export function checksOk(checks, mat) {
  for (const c of checks) {
    const a = world(c.me, mat), b = world(c.other, mat);
    if (!a || !b) continue;
    if (c.kind === 'dist') {
      const d = a.point.clone().sub(b.point).dot(b.normal) * c.sign;
      if (d < c.lo - 1e-6 || d > c.hi + 1e-6) return false;
    } else {
      const ang = measure(signedAngle(a.normal, b.normal, c.axis), c.sign, c.flip);
      if (ang < c.lo - 1e-4 || ang > c.hi + 1e-4) return false;
    }
  }
  return true;
}

// where the move handle sits and which arrows / ring it shows
export function gizmoFrame(mo, mode, center) {
  const all = { pos: center, q: new THREE.Quaternion(), show: { x: true, y: true, z: true }, space: 'world' };
  const toward = (x, yHint) => {
    let y = yHint ? yHint.clone() : (Math.abs(x.y) < 0.9 ? new V(0, 1, 0) : new V(1, 0, 0));
    y.addScaledVector(x, -y.dot(x)).normalize();
    const z = x.clone().cross(y).normalize();
    return new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, z));
  };
  if (mode === 'translate') {
    const b = mo.basis;
    if (b.length === 3) return all;
    if (!b.length) return null;
    return { pos: center, q: toward(b[0], b[1]), show: { x: true, y: b.length > 1, z: false }, space: 'local' };
  }
  if (mo.rot === 'free') return all;
  if (!mo.rot) return null;
  let pos = center;
  if (mo.rot.point) {
    const t = center.clone().sub(mo.rot.point).dot(mo.rot.axis);
    pos = mo.rot.point.clone().addScaledVector(mo.rot.axis, t);
  }
  return { pos, q: toward(mo.rot.axis), show: { x: true, y: false, z: false }, space: 'local' };
}

// a short sentence for the move panel
export function describeMotion(mo, mode) {
  if (mo.fixed) return mo.fixed === 'fixed' ? 'Fixed in place (the first part of an assembly is fixed).' : `Locked by ${mo.fixed}.`;
  const lim = (k) => mo.checks.find((c) => c.kind === k);
  if (!mo.basis.length && !mo.rot && !mo.checks.length) return 'Held in place by its mates.';
  let s;
  if (mode === 'translate') {
    const n = mo.basis.length;
    const d = lim('dist');
    const range = d ? `, ${+(d.lo * 1000).toFixed(2)} to ${+(d.hi * 1000).toFixed(2)} mm (${d.name})` : '';
    s = n === 0 ? 'Its mates don\'t let it slide. Try Rotate.' : n === 1 ? `Slides along one line${range}.` : n === 2 ? `Slides across a face${range}.` : 'Free to slide.';
  } else {
    const a = lim('angle');
    const range = a ? `, ${+(a.lo * 180 / Math.PI).toFixed(1)}° to ${+(a.hi * 180 / Math.PI).toFixed(1)}° (${a.name})` : '';
    s = !mo.rot ? 'Its mates don\'t let it turn. Try Move.' : mo.rot === 'free' ? 'Free to turn.' : mo.rot.point ? `Turns about its axis${range}.` : `Turns on its face${range}.`;
  }
  if (mo.ignored.length) s += ` Not followed yet: ${mo.ignored.map((m) => m.name).join(', ')}.`;
  return s;
}
