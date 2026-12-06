// Fusion 360 design files (.f3d). An .f3d is a zip; newer ones compress with Zstandard (method 93),
// which fflate can't read, so the zip directory is read here. The shapes are stored only as exact
// B-rep in Autodesk Shape Manager's binary format ("ASM BinaryFile8", a fork of ACIS SAB) — there is
// no saved display mesh, so faces are tessellated here.
import * as THREE from 'three';

// ---------- zip ----------
export function readZip(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip');
  let count = dv.getUint16(eocd + 10, true);
  let cd = dv.getUint32(eocd + 16, true);
  // zip64
  if (cd === 0xffffffff || count === 0xffff) {
    const loc = eocd - 20;
    if (loc >= 0 && dv.getUint32(loc, true) === 0x07064b50) {
      const z64 = Number(dv.getBigUint64(loc + 8, true));
      count = Number(dv.getBigUint64(z64 + 32, true));
      cd = Number(dv.getBigUint64(z64 + 48, true));
    }
  }
  const dec = new TextDecoder();
  const entries = [];
  let p = cd;
  for (let i = 0; i < count && dv.getUint32(p, true) === 0x02014b50; i++) {
    const method = dv.getUint16(p + 10, true);
    let csize = dv.getUint32(p + 20, true), size = dv.getUint32(p + 24, true);
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    let off = dv.getUint32(p + 42, true);
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nlen));
    // zip64 extra field
    let x = p + 46 + nlen;
    const xe = x + xlen;
    while (x + 4 <= xe) {
      const id = dv.getUint16(x, true), len = dv.getUint16(x + 2, true);
      if (id === 1) {
        let q = x + 4;
        if (size === 0xffffffff) { size = Number(dv.getBigUint64(q, true)); q += 8; }
        if (csize === 0xffffffff) { csize = Number(dv.getBigUint64(q, true)); q += 8; }
        if (off === 0xffffffff) { off = Number(dv.getBigUint64(q, true)); }
      }
      x += 4 + len;
    }
    entries.push({ name, method, csize, size, off });
    p += 46 + nlen + xlen + clen;
  }
  const read = async (e) => {
    const lh = e.off;
    const start = lh + 30 + dv.getUint16(lh + 26, true) + dv.getUint16(lh + 28, true);
    const raw = u8.subarray(start, start + e.csize);
    if (e.method === 0) return raw;
    if (e.method === 8) return (await import('fflate')).inflateSync(raw, { out: new Uint8Array(e.size) });
    if (e.method === 93) return (await import('fzstd')).decompress(raw);
    throw new Error(`zip method ${e.method}`);
  };
  return { entries, read };
}

// ---------- SAB (ACIS / Shape Manager binary) ----------
// Each record is a list of tagged values ending in '#'. Tokens:
//   number (int or double), Ref (entity index or -1), string, true/false, [x,y,z] / [u,v],
//   Id (identifier, e.g. 'nubs'), OPEN '{', CLOSE '}'.
export class Ref { constructor(i) { this.i = i; } }
export class Id { constructor(s) { this.s = s; } }
export const OPEN = { toString: () => '{' };
export const CLOSE = { toString: () => '}' };

export function parseSab(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const dec = new TextDecoder('latin1');
  const magic = dec.decode(u8.subarray(0, 15));
  if (!/^(ASM|ACIS) BinaryFile/.test(magic)) throw new Error('not SAB');
  const wide = magic[14] === '8'; // "BinaryFile8": 8-byte integers and references
  const isz = wide ? 8 : 4;
  const int = (p) => (wide ? Number(dv.getBigInt64(p, true)) : dv.getInt32(p, true));
  let p = 15;
  const version = int(p); p += 4 * isz;
  const records = [];
  let rec = [];
  let unit = 1;
  // header strings and doubles come first (product, version, date, units, resabs, resnor)
  const head = [];
  const str = (n) => { const s = dec.decode(u8.subarray(p, p + n)); p += n; return s; };
  while (p < u8.length) {
    const t = u8[p++];
    switch (t) {
      case 2: rec.push(u8[p]); p += 1; break;
      case 3: rec.push(dv.getInt16(p, true)); p += 2; break;
      case 4: rec.push(int(p)); p += isz; break;
      case 5: rec.push(dv.getFloat32(p, true)); p += 4; break;
      case 6: rec.push(dv.getFloat64(p, true)); p += 8; break;
      case 7: { const n = u8[p]; p += 1; rec.push(str(n)); break; }
      case 8: { const n = dv.getUint16(p, true); p += 2; rec.push(str(n)); break; }
      case 9: case 18: { const n = dv.getUint32(p, true); p += 4; rec.push(str(n)); break; }
      case 10: rec.push(true); break;
      case 11: rec.push(false); break;
      case 12: rec.push(new Ref(int(p))); p += isz; break;
      case 13: case 14: { // identifier; 14 = "sub" part joined with '-' to the next one
        const n = u8[p]; p += 1;
        const s = str(n);
        const last = rec[rec.length - 1];
        if (last instanceof Id && last.sub) { last.s += '-' + s; last.sub = t === 14; } else { const id = new Id(s); id.sub = t === 14; rec.push(id); }
        break;
      }
      case 15: rec.push(OPEN); break;
      case 16: rec.push(CLOSE); break;
      case 17: // end of record
        if (!records.length && !head.length) { head.push(...rec); rec = []; }
        else { records.push(rec); rec = []; }
        break;
      case 19: case 20: rec.push([dv.getFloat64(p, true), dv.getFloat64(p + 8, true), dv.getFloat64(p + 16, true)]); p += 24; break;
      case 21: rec.push(int(p)); p += isz; break;
      case 22: rec.push([dv.getFloat64(p, true), dv.getFloat64(p + 8, true)]); p += 16; break;
      case 23: rec.push(Number(dv.getBigInt64(p, true))); p += 8; break;
      default: throw new Error(`SAB tag ${t} at ${p - 1}`);
    }
    // the header has no terminator: it ends where the first record name starts
    if (!head.length && !records.length && u8[p] === 13 && rec.length >= 6 && typeof rec[rec.length - 1] === 'number' && typeof rec[rec.length - 3] === 'number') {
      head.push(...rec); rec = [];
    }
  }
  // header: product, version, date, then mm per unit, resabs, resnor
  const nums = head.filter((v) => typeof v === 'number');
  if (nums.length >= 3) unit = nums[nums.length - 3];
  // records: first token is the type Id
  const ents = records.map((r) => {
    const id = r[0] instanceof Id ? r[0].s : '?';
    return { type: id, v: r.slice(1) };
  });
  // shared subtype objects ("{ ref n }" points back to the n-th one written)
  const subs = [];
  for (const e of ents) {
    for (let i = 0; i < e.v.length - 1; i++) {
      if (e.v[i] === OPEN && e.v[i + 1] instanceof Id && e.v[i + 1].s !== 'ref') subs.push({ e, i: i + 1 });
    }
  }
  return { version, wide, unit, head, ents, subs };
}

// ---------- B-splines (ACIS bs3_curve / bs3_surface) ----------
// ACIS stores knots as (value, multiplicity) pairs with end multiplicity = degree; the clamped form
// used here needs one more copy of each end knot.
const isNum = (x) => typeof x === 'number';
function knotList(v, i, nk) {
  const k = [];
  for (let j = 0; j < nk; j++) {
    const val = v[i + 2 * j], m = v[i + 2 * j + 1];
    if (!isNum(val) || !isNum(m) || m < 1 || m > 64) return null;
    for (let r = 0; r < m; r++) k.push(val);
  }
  return k;
}
// curve: nubs|nurbs deg closure nknots (val mult)* ctrl*
export function readBs3Curve(v, i, dim = 3) {
  const id = v[i];
  if (!(id instanceof Id) || (id.s !== 'nubs' && id.s !== 'nurbs')) return null;
  const rat = id.s === 'nurbs';
  if (v[i + 2] instanceof Id) { v = v.slice(); v.splice(i + 2, 1); } // rational curves name their kind after the degree
  const deg = v[i + 1], nk = v[i + 3];
  if (!isNum(deg) || deg < 1 || deg > 25 || !isNum(nk) || nk < 2) return null;
  const k = knotList(v, i + 4, nk);
  if (!k) return null;
  const n = k.length - deg + 1;
  const stride = dim + (rat ? 1 : 0);
  let p = i + 4 + 2 * nk;
  const ctrl = new Float64Array(n * dim), w = rat ? new Float64Array(n) : null;
  for (let j = 0; j < n; j++) {
    for (let a = 0; a < stride; a++) if (!isNum(v[p + a])) return null;
    for (let a = 0; a < dim; a++) ctrl[j * dim + a] = v[p + a];
    if (rat) w[j] = v[p + dim];
    p += stride;
  }
  const knots = [k[0], ...k, k[k.length - 1]];
  return { deg, knots, ctrl, w, n, dim, t0: k[0], t1: k[k.length - 1], closed: v[i + 2] !== 0, end: p };
}
// surface: nubs|nurbs degU degV closeU closeV singU singV nkU nkV (val mult)*U (val mult)*V ctrl*
export function readBs3Surface(v, i) {
  const id = v[i];
  if (!(id instanceof Id) || (id.s !== 'nubs' && id.s !== 'nurbs')) return null;
  const rat = id.s === 'nurbs';
  if (v[i + 3] instanceof Id) { v = v.slice(); v.splice(i + 3, 1); } // rational surfaces add 'u' / 'v' / 'both' after the degrees
  const [du, dvv, cu, cv, su, sv, nku, nkv] = v.slice(i + 1, i + 9);
  if (![du, dvv, cu, cv, su, sv, nku, nkv].every(isNum) || du < 1 || dvv < 1 || du > 25 || dvv > 25 || nku < 2 || nkv < 2) return null;
  const ku = knotList(v, i + 9, nku);
  if (!ku) return null;
  const kv = knotList(v, i + 9 + 2 * nku, nkv);
  if (!kv) return null;
  const nu = ku.length - du + 1, nv = kv.length - dvv + 1;
  const stride = 3 + (rat ? 1 : 0);
  let p = i + 9 + 2 * nku + 2 * nkv;
  const ctrl = new Float64Array(nu * nv * 3), w = rat ? new Float64Array(nu * nv) : null;
  // stored v-major: all u for the first v, then the next v
  for (let j = 0; j < nu * nv; j++) {
    for (let a = 0; a < stride; a++) if (!isNum(v[p + a])) return null;
    ctrl[3 * j] = v[p]; ctrl[3 * j + 1] = v[p + 1]; ctrl[3 * j + 2] = v[p + 2];
    if (rat) w[j] = v[p + 3];
    p += stride;
  }
  return {
    du, dv: dvv, nu, nv, ctrl, w,
    ku: [ku[0], ...ku, ku[ku.length - 1]], kv: [kv[0], ...kv, kv[kv.length - 1]],
    u0: ku[0], u1: ku[ku.length - 1], v0: kv[0], v1: kv[kv.length - 1],
    closeU: cu, closeV: cv, singU: su, singV: sv, end: p,
  };
}
function span(knots, deg, n, t) {
  if (t >= knots[n]) return n - 1;
  if (t <= knots[deg]) return deg;
  let lo = deg, hi = n;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (t < knots[m]) hi = m; else lo = m; }
  return lo;
}
function basis(knots, deg, s, t, N) {
  const left = [], right = [];
  N[0] = 1;
  for (let j = 1; j <= deg; j++) {
    left[j] = t - knots[s + 1 - j];
    right[j] = knots[s + j] - t;
    let saved = 0;
    for (let r = 0; r < j; r++) {
      const den = right[r + 1] + left[j - r];
      const tmp = den !== 0 ? N[r] / den : 0;
      N[r] = saved + right[r + 1] * tmp;
      saved = left[j - r] * tmp;
    }
    N[j] = saved;
  }
}
const NB = new Float64Array(32), NB2 = new Float64Array(32);
export function evalCurve(c, t, out) {
  t = Math.min(c.t1, Math.max(c.t0, t));
  const s = span(c.knots, c.deg, c.n, t);
  basis(c.knots, c.deg, s, t, NB);
  let x = 0, y = 0, z = 0, W = 0;
  for (let j = 0; j <= c.deg; j++) {
    const i = s - c.deg + j;
    const b = NB[j] * (c.w ? c.w[i] : 1);
    x += b * c.ctrl[i * c.dim];
    y += b * c.ctrl[i * c.dim + 1];
    if (c.dim === 3) z += b * c.ctrl[i * c.dim + 2];
    W += b;
  }
  out[0] = x / W; out[1] = y / W; out[2] = z / W;
  return out;
}
export function evalSurf(S, u, v, out) {
  u = Math.min(S.u1, Math.max(S.u0, u));
  v = Math.min(S.v1, Math.max(S.v0, v));
  const su = span(S.ku, S.du, S.nu, u), sv = span(S.kv, S.dv, S.nv, v);
  basis(S.ku, S.du, su, u, NB);
  basis(S.kv, S.dv, sv, v, NB2);
  let x = 0, y = 0, z = 0, W = 0;
  for (let b = 0; b <= S.dv; b++) {
    const jv = sv - S.dv + b;
    for (let a = 0; a <= S.du; a++) {
      const iu = su - S.du + a;
      const idx = jv * S.nu + iu;
      const c = NB[a] * NB2[b] * (S.w ? S.w[idx] : 1);
      x += c * S.ctrl[3 * idx]; y += c * S.ctrl[3 * idx + 1]; z += c * S.ctrl[3 * idx + 2];
      W += c;
    }
  }
  out[0] = x / W; out[1] = y / W; out[2] = z / W;
  return out;
}

// ---------- vectors ----------
const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len3 = (a) => Math.hypot(a[0], a[1], a[2]);
const unit3 = (a) => { const l = len3(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const TAU = 2 * Math.PI;
const wrapTo = (x, ref, P) => (P ? x - P * Math.round((x - ref) / P) : x); // x + kP nearest ref

// ---------- entity fields ----------
// Topology and geometry records start with: attribute, history id, (unused ref); fields follow.
const F = 3;
const rf = (e, k) => (e && e.v[F + k] instanceof Ref ? e.v[F + k].i : -1);

// the "{ ... }" of a spline surface or intcurve, following "{ ref n }" to the shared copy
function subtypeOf(sab, e) {
  const o = e.v.indexOf(OPEN);
  if (o < 0) return null;
  const id = e.v[o + 1];
  if (id instanceof Id && id.s === 'ref') { const t = sab.subs[e.v[o + 2]]; return t ? { v: t.e.v, i: t.i } : null; }
  return { v: e.v, i: o + 1 };
}
// first B-spline written at the top level of a subtype: the exact shape for exact_* subtypes and the
// stored approximation for procedural ones (extrusions, sweeps, blends, intersections)
function firstBs3(v, i, read) {
  let d = 0;
  for (let j = i + 1; j < v.length; j++) {
    const t = v[j];
    if (t === OPEN) d++;
    else if (t === CLOSE) { if (d === 0) break; d--; } else if (d === 0 && t instanceof Id && (t.s === 'nubs' || t.s === 'nurbs')) {
      const b = read(v, j);
      if (b) return b;
    }
  }
  return null;
}

// ---------- curves ----------
function makeCurve(sab, e) {
  if (!e) return null;
  if (e.type === 'straight-curve') return { kind: 'line' };
  if (e.type === 'ellipse-curve') {
    const C = e.v[F], N = unit3(e.v[F + 1]), M = e.v[F + 2], r = e.v[F + 3];
    const m = cross3(N, M).map((x) => x * r);
    return {
      kind: 'ellipse', R: Math.max(len3(M), len3(m)),
      at: (t) => { const c = Math.cos(t), s = Math.sin(t); return [C[0] + M[0] * c + m[0] * s, C[1] + M[1] * c + m[1] * s, C[2] + M[2] * c + m[2] * s]; },
    };
  }
  if (e.type === 'intcurve-curve') {
    const st = subtypeOf(sab, e);
    const c = st && firstBs3(st.v, st.i, (v, j) => readBs3Curve(v, j, 3));
    if (!c) return null;
    const rev = e.v[F] === true;
    const spans = new Set(c.knots).size - 1;
    return { kind: 'bs', spans, at: (t) => evalCurve(c, rev ? -t : t, [0, 0, 0]) };
  }
  return null;
}

// points along f from t0 to t1: n0 even steps, each split until the chord is within tol
function sampleCurve(f, t0, t1, n0, tol) {
  const out = [f(t0)];
  const rec = (a, pa, b, pb, depth) => {
    const m = (a + b) / 2, pm = f(m);
    const dev = Math.hypot(pm[0] - (pa[0] + pb[0]) / 2, pm[1] - (pa[1] + pb[1]) / 2, pm[2] - (pa[2] + pb[2]) / 2);
    if (dev > tol && depth < 7) { rec(a, pa, m, pm, depth + 1); rec(m, pm, b, pb, depth + 1); } else out.push(pb);
  };
  let pa = out[0];
  for (let i = 1; i <= n0; i++) {
    const a = t0 + ((t1 - t0) * (i - 1)) / n0, b = t0 + ((t1 - t0) * i) / n0;
    const pb = f(b);
    rec(a, pa, b, pb, 0);
    pa = pb;
  }
  return out;
}

// ---------- surfaces ----------
// Each surface gets: P(u,v) -> point, inv(p, hint) -> [u, v, singular?], per = [periodU, periodV],
// sc = [scaleU, scaleV] (rough metric, for triangle shape only).
function makeSurface(sab, e, tol) {
  if (!e) return null;
  const v = e.v;
  if (e.type === 'plane-surface') {
    const R = v[F], N = unit3(v[F + 1]), U = unit3(v[F + 2]), V = cross3(N, U);
    return {
      kind: 'plane', per: [0, 0], sc: [1, 1], planar: true,
      P: (u, w) => [R[0] + u * U[0] + w * V[0], R[1] + u * U[1] + w * V[1], R[2] + u * U[2] + w * V[2]],
      inv: (p) => { const d = sub3(p, R); return [dot3(d, U), dot3(d, V)]; },
    };
  }
  if (e.type === 'cone-surface') {
    const C = v[F], A = unit3(v[F + 1]), Mj = v[F + 2], ratio = v[F + 3] || 1;
    let k = F + 4;
    for (let b = 0; b < 2; b++) k += v[k] === true ? 2 : 1; // u range bounds
    const sn = v[k], cs = v[k + 1];
    const R = len3(Mj), Mu = unit3(Mj), Nn = cross3(A, Mu);
    const s = {
      kind: 'cone', per: [TAU, 0], sc: [R, 1], slope: 0, slopes: cs && sn ? [sn / cs, -sn / cs] : null,
      P: (t, h) => {
        const f = 1 + (s.slope * h) / R, c = Math.cos(t) * R * f, d = Math.sin(t) * R * ratio * f;
        return [C[0] + h * A[0] + c * Mu[0] + d * Nn[0], C[1] + h * A[1] + c * Mu[1] + d * Nn[1], C[2] + h * A[2] + c * Mu[2] + d * Nn[2]];
      },
      inv: (p) => {
        const d = sub3(p, C), h = dot3(d, A);
        const x = dot3(d, Mu), y = dot3(d, Nn) / ratio;
        return [Math.atan2(y, x), h, Math.hypot(x, y) < tol * 1e-3];
      },
      // a cone's slope sign isn't certain from the record alone: take the one its edges sit on
      fit(pts) {
        if (!s.slopes || s.fitted) return;
        let best = Infinity;
        for (const k2 of s.slopes) {
          let err = 0;
          for (const p of pts) {
            const d = sub3(p, C), h = dot3(d, A);
            err += Math.abs(Math.hypot(dot3(d, Mu), dot3(d, Nn) / ratio) - Math.abs(R + k2 * h));
          }
          if (err < best) { best = err; s.slope = k2; }
        }
        s.fitted = true;
        s.apex = -R / s.slope;
      },
    };
    return s;
  }
  if (e.type === 'sphere-surface') {
    const C = v[F], r = v[F + 1], Ux = unit3(v[F + 2]), Pole = unit3(v[F + 3]), Uy = cross3(Pole, Ux), ar = Math.abs(r);
    return {
      kind: 'sphere', per: [TAU, 0], sc: [ar, ar], dom: [-Math.PI / 2, Math.PI / 2],
      P: (t, f) => {
        const cf = Math.cos(f) * ar, a = Math.cos(t) * cf, b = Math.sin(t) * cf, c = Math.sin(f) * ar;
        return [C[0] + a * Ux[0] + b * Uy[0] + c * Pole[0], C[1] + a * Ux[1] + b * Uy[1] + c * Pole[1], C[2] + a * Ux[2] + b * Uy[2] + c * Pole[2]];
      },
      inv: (p) => {
        const d = unit3(sub3(p, C)), z = Math.max(-1, Math.min(1, dot3(d, Pole)));
        const x = dot3(d, Ux), y = dot3(d, Uy);
        return [Math.atan2(y, x), Math.asin(z), Math.hypot(x, y) < 1e-7];
      },
      out: (p) => { const d = unit3(sub3(p, C)); return r < 0 ? d.map((x) => -x) : d; },
    };
  }
  if (e.type === 'torus-surface') {
    const C = v[F], A = unit3(v[F + 1]), Rj = v[F + 2], rn = v[F + 3], Ux = unit3(v[F + 4]), Uy = cross3(A, Ux), ar = Math.abs(rn);
    return {
      kind: 'torus', per: [TAU, TAU], sc: [Rj + ar, ar],
      P: (t, f) => {
        const ct = Math.cos(t), st = Math.sin(t), q = Rj + ar * Math.cos(f), z = ar * Math.sin(f);
        return [C[0] + q * (ct * Ux[0] + st * Uy[0]) + z * A[0], C[1] + q * (ct * Ux[1] + st * Uy[1]) + z * A[1], C[2] + q * (ct * Ux[2] + st * Uy[2]) + z * A[2]];
      },
      inv: (p) => {
        const d = sub3(p, C), t = Math.atan2(dot3(d, Uy), dot3(d, Ux));
        const rad = [Math.cos(t) * Ux[0] + Math.sin(t) * Uy[0], Math.cos(t) * Ux[1] + Math.sin(t) * Uy[1], Math.cos(t) * Ux[2] + Math.sin(t) * Uy[2]];
        const q = sub3(d, rad.map((x) => x * Rj));
        return [t, Math.atan2(dot3(q, A), dot3(q, rad))];
      },
      out: (p) => {
        const d = sub3(p, C), t = Math.atan2(dot3(d, Uy), dot3(d, Ux));
        const rad = [Math.cos(t) * Ux[0] + Math.sin(t) * Uy[0], Math.cos(t) * Ux[1] + Math.sin(t) * Uy[1], Math.cos(t) * Ux[2] + Math.sin(t) * Uy[2]];
        const n = unit3(sub3(d, rad.map((x) => x * Rj)));
        return rn < 0 ? n.map((x) => -x) : n;
      },
    };
  }
  if (e.type === 'spline-surface') {
    const st = subtypeOf(sab, e);
    const S = st && firstBs3(st.v, st.i, readBs3Surface);
    if (!S) return null;
    return splineSurface(S, tol);
  }
  return null;
}

function splineSurface(S, tol) {
  const o = [0, 0, 0];
  const at = (u, v) => evalSurf(S, u, v, [0, 0, 0]);
  const su = S.u1 - S.u0, sv = S.v1 - S.v0;
  // closed directions behave like periodic ones (the seam is a real place on the surface)
  const closedIn = (dir) => {
    let worst = 0;
    for (let i = 0; i <= 8; i++) {
      const a = dir ? at(S.u0 + (su * i) / 8, S.v0) : at(S.u0, S.v0 + (sv * i) / 8);
      const b = dir ? at(S.u0 + (su * i) / 8, S.v1) : at(S.u1, S.v0 + (sv * i) / 8);
      worst = Math.max(worst, dist3(a, b));
    }
    return worst < tol * 0.1;
  };
  const per = [closedIn(0) ? su : 0, closedIn(1) ? sv : 0];
  // rows that collapse to a point (spline caps)
  const collapsed = (dir, end) => {
    const base = dir ? at(end, S.v0) : at(S.u0, end);
    for (let i = 1; i <= 8; i++) {
      const p = dir ? at(end, S.v0 + (sv * i) / 8) : at(S.u0 + (su * i) / 8, end);
      if (dist3(p, base) > tol * 0.1) return false;
    }
    return true;
  };
  const poles = [[S.v0, S.v1].filter((x) => collapsed(0, x)), [S.u0, S.u1].filter((x) => collapsed(1, x))]; // poles[0]: v rows, for u-winding loops
  const wrapIn = (x, a, P) => (P ? a + ((((x - a) % P) + P) % P) : x);
  const P = (u, v) => evalSurf(S, wrapIn(u, S.u0, per[0]), wrapIn(v, S.v0, per[1]), [0, 0, 0]);
  let grid = null;
  const G = 28;
  const nearest = (p) => {
    if (!grid) {
      grid = [];
      for (let i = 0; i <= G; i++) for (let j = 0; j <= G; j++) {
        const u = S.u0 + (su * i) / G, v = S.v0 + (sv * j) / G;
        grid.push([u, v, at(u, v)]);
      }
    }
    let best = Infinity, b = grid[0];
    for (const g of grid) { const d = dist3(g[2], p); if (d < best) { best = d; b = g; } }
    return [b[0], b[1]];
  };
  const newton = (p, u, v) => {
    const hu = su * 1e-6, hv = sv * 1e-6;
    for (let it = 0; it < 24; it++) {
      const c = P(u, v);
      const r = sub3(p, c);
      if (len3(r) < tol * 1e-4) break;
      const a1 = P(u + hu, v), a0 = P(u - hu, v), b1 = P(u, v + hv), b0 = P(u, v - hv);
      const Su = sub3(a1, a0).map((x) => x / (2 * hu)), Sv = sub3(b1, b0).map((x) => x / (2 * hv));
      const A = dot3(Su, Su), B = dot3(Su, Sv), Cc = dot3(Sv, Sv), d1 = dot3(Su, r), d2 = dot3(Sv, r);
      const det = A * Cc - B * B;
      if (!(Math.abs(det) > 1e-30)) break;
      let du = (Cc * d1 - B * d2) / det, dv = (A * d2 - B * d1) / det;
      // keep steps modest so it doesn't jump across the surface
      const lim = 0.25;
      if (Math.abs(du) > su * lim) { const k = (su * lim) / Math.abs(du); du *= k; dv *= k; }
      if (Math.abs(dv) > sv * lim) { const k = (sv * lim) / Math.abs(dv); du *= k; dv *= k; }
      u += du; v += dv;
      if (!per[0]) u = Math.min(S.u1, Math.max(S.u0, u));
      if (!per[1]) v = Math.min(S.v1, Math.max(S.v0, v));
      if (Math.abs(du) < su * 1e-12 && Math.abs(dv) < sv * 1e-12) break;
    }
    return [u, v];
  };
  void o;
  // average speed along u and v, so triangles are shaped in something like real distances
  let gu = 0, gv = 0;
  for (let i = 0; i <= 4; i++) for (let j = 0; j <= 4; j++) {
    const u = S.u0 + (su * i) / 4, v = S.v0 + (sv * j) / 4, h = 1e-4;
    gu += dist3(at(Math.min(S.u1, u + su * h), v), at(Math.max(S.u0, u - su * h), v)) / (su * h * (i === 0 || i === 4 ? 1 : 2));
    gv += dist3(at(u, Math.min(S.v1, v + sv * h)), at(u, Math.max(S.v0, v - sv * h))) / (sv * h * (j === 0 || j === 4 ? 1 : 2));
  }
  return {
    kind: 'spline', per, sc: [gu / 25 || 1, gv / 25 || 1], S, poles,
    P,
    inv: (p, hint) => {
      let q = hint ? newton(p, hint[0], hint[1]) : null;
      if (!q || dist3(P(q[0], q[1]), p) > tol * 0.05) {
        const g = nearest(p);
        const q2 = newton(p, g[0], g[1]);
        if (!q || dist3(P(q2[0], q2[1]), p) < dist3(P(q[0], q[1]), p)) q = q2;
      }
      return q;
    },
  };
}

// natural normal Pu x Pv (not normalised), with small steps
function natNormal(s, u, v) {
  const hu = s.kind === 'spline' ? (s.S.u1 - s.S.u0) * 1e-5 : 1e-5 * (s.kind === 'plane' ? 1 : 1);
  const hv = s.kind === 'spline' ? (s.S.v1 - s.S.v0) * 1e-5 : 1e-5;
  let u0 = u - hu, u1 = u + hu, v0 = v - hv, v1 = v + hv;
  if (s.kind === 'spline') {
    const S = s.S;
    if (!s.per[0]) { u0 = Math.max(S.u0, u0); u1 = Math.min(S.u1, u1); }
    if (!s.per[1]) { v0 = Math.max(S.v0, v0); v1 = Math.min(S.v1, v1); }
  }
  const Pu = sub3(s.P(u1, v), s.P(u0, v)), Pv = sub3(s.P(u, v1), s.P(u, v0));
  return cross3(Pu, Pv);
}

const area2 = (pts) => {
  let a = 0;
  for (let i = 0, n = pts.length; i < n; i++) { const p = pts[i], q = pts[(i + 1) % n]; a += p[0] * q[1] - q[0] * p[1]; }
  return a / 2;
};

// ---------- parameter-space polygons ----------
// A loop that goes once around a periodic direction (a cylinder band's rim, a sphere cap's edge) is
// opened at coordinate `start` into a polyline that advances by one period along axis a.
function openAt(pts, a, start, P, w) {
  const n = pts.length;
  const sh = (p, k) => (a === 0 ? [p[0] + k, p[1]] : [p[0], p[1] + k]);
  const ext = pts.concat([sh(pts[0], w * P)]);
  const lo = Math.min(ext[0][a], ext[n][a]);
  let T0 = start + P * Math.ceil((lo - start) / P);
  for (const T of [T0, T0 + P, T0 - P]) {
    let j = -1, t = 0;
    for (let i = 0; i < n; i++) {
      const a0 = ext[i][a] - T, a1 = ext[i + 1][a] - T;
      if (a0 === 0) { j = i; t = 0; break; }
      if ((a0 < 0) !== (a1 < 0) || a1 === 0) { j = i; t = a0 / (a0 - a1); break; }
    }
    if (j < 0) continue;
    const X = [ext[j][0] + (ext[j + 1][0] - ext[j][0]) * t, ext[j][1] + (ext[j + 1][1] - ext[j][1]) * t];
    const out = [X];
    for (let i = j + 1; i <= n; i++) out.push(ext[i]);
    for (let i = 1; i <= j; i++) out.push(sh(ext[i], w * P));
    out.push(sh(X, w * P));
    const k = start - T;
    const res = [];
    for (const p of out) {
      const q = sh(p, k);
      const l = res[res.length - 1];
      if (!l || Math.abs(l[0] - q[0]) > 1e-12 || Math.abs(l[1] - q[1]) > 1e-12) res.push(q);
    }
    return res;
  }
  return null;
}

// ---------- B-rep -> triangles ----------
export class Tess {
  constructor(sab, tol) {
    this.sab = sab; this.E = sab.ents; this.tol = tol;
    this.edges = new Map(); this.curves = new Map(); this.surfs = new Map();
    this.skipped = {}; this.faults = 0;
  }
  pos(vi) { return this.E[rf(this.E[vi], 2)].v[F]; }
  curve(ci) {
    if (ci < 0) return null;
    if (!this.curves.has(ci)) this.curves.set(ci, makeCurve(this.sab, this.E[ci]));
    return this.curves.get(ci);
  }
  edgePts(ei) {
    let pts = this.edges.get(ei);
    if (pts) return pts;
    const e = this.E[ei];
    const P0 = this.pos(rf(e, 0)), P1 = this.pos(rf(e, 2));
    pts = [P0, P1];
    const ci = rf(e, 5);
    const c = this.curve(ci);
    if (c && c.kind !== 'line') {
      const t0 = e.v[F + 1], t1 = e.v[F + 3], rev = e.v[F + 6] === true;
      const tolE = Math.max(this.tol * 0.5, 1e-7);
      const fits = (g) => dist3(g(t0), P0) < tolE && dist3(g(t1), P1) < tolE;
      let f = (t) => c.at(rev ? -t : t);
      if (!fits(f)) { const g = (t) => c.at(rev ? t : -t); f = fits(g) ? g : null; }
      if (f && isNum(t0) && isNum(t1) && t1 !== t0) {
        let n0;
        if (c.kind === 'ellipse') {
          const step = Math.min(0.2618, 2 * Math.acos(Math.max(-1, 1 - this.tol / c.R)));
          n0 = Math.max(2, Math.ceil(Math.abs(t1 - t0) / step));
        } else n0 = Math.min(64, Math.max(4, c.spans * 2));
        pts = sampleCurve(f, t0, t1, n0, this.tol);
        pts[0] = P0; pts[pts.length - 1] = P1;
      } else this.skipped['edge curve'] = (this.skipped['edge curve'] || 0) + 1;
    } else if (ci >= 0 && !c) {
      const ty = this.E[ci]?.type || '?';
      this.skipped[ty] = (this.skipped[ty] || 0) + 1;
    }
    this.edges.set(ei, pts);
    return pts;
  }
  loopPts(li) {
    const E = this.E, out = [];
    const c0 = rf(E[li], 1);
    let c = c0, guard = 0;
    do {
      const C = E[c];
      if (!C) break;
      let pts = this.edgePts(rf(C, 3));
      if (C.v[F + 4] === true) pts = pts.slice().reverse();
      for (let k = out.length ? 1 : 0; k < pts.length; k++) out.push(pts[k]);
      c = rf(C, 0);
    } while (c !== c0 && c >= 0 && ++guard < 200000);
    const res = [];
    for (const p of out) if (!res.length || dist3(res[res.length - 1], p) > this.tol * 1e-3) res.push(p);
    while (res.length > 1 && dist3(res[0], res[res.length - 1]) <= this.tol * 1e-3) res.pop();
    return res;
  }
  // loop -> parameter space, continuous across periodic seams; poles split into two points
  toUV(s, pts) {
    const raw = [];
    let hint = null;
    for (const p of pts) {
      const q = s.inv(p, hint);
      if (!q[2]) hint = q;
      raw.push(q);
    }
    let i0 = raw.findIndex((q) => !q[2]);
    if (i0 < 0) return null;
    const rot = raw.slice(i0).concat(raw.slice(0, i0));
    const [pu, pv] = s.per;
    let last = null;
    const items = rot.map((q) => {
      if (q[2]) return { sing: true, v: q[1] };
      const it = { u: last ? wrapTo(q[0], last.u, pu) : q[0], v: last ? wrapTo(q[1], last.v, pv) : q[1] };
      last = it;
      return it;
    });
    const first = items[0];
    const wu = pu ? Math.round((wrapTo(first.u, last.u, pu) - first.u) / pu) : 0;
    const wv = pv ? Math.round((wrapTo(first.v, last.v, pv) - first.v) / pv) : 0;
    const uv = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it.sing) { uv.push([it.u, it.v]); continue; }
      let a = i - 1; while (items[a].sing) a--;
      let b = i + 1; while (b < items.length && items[b].sing) b++;
      const nb = b < items.length ? items[b] : { u: first.u + wu * pu, v: first.v + wv * pv };
      uv.push([items[a].u, it.v], [nb.u, it.v]);
    }
    return { uv, wu, wv };
  }
  // seam points between (x, v0) and (x, v1) on axis a, split until straight enough
  seam(s, a, x, b0, b1) {
    const at = (b) => (a === 0 ? s.P(x, b) : s.P(b, x));
    const out = [];
    const rec = (c0, p0, c1, p1, d) => {
      const m = (c0 + c1) / 2, pm = at(m);
      if (d < 8 && dist3(pm, [(p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2, (p0[2] + p1[2]) / 2]) > this.tol) {
        rec(c0, p0, m, pm, d + 1); out.push(m); rec(m, pm, c1, p1, d + 1);
      }
    };
    rec(b0, at(b0), b1, at(b1), 0);
    return out;
  }
  face(fi) {
    const E = this.E, fe = E[fi];
    const si = rf(fe, 4);
    let s = this.surfs.get(si);
    if (s === undefined) { s = makeSurface(this.sab, E[si], this.tol); this.surfs.set(si, s); }
    if (!s) { const ty = E[si]?.type || 'no surface'; this.skipped[ty] = (this.skipped[ty] || 0) + 1; return null; }
    const loops3 = [];
    for (let li = rf(fe, 1), g = 0; li >= 0 && g < 100000; li = rf(E[li], 0), g++) {
      const p = this.loopPts(li);
      if (p.length >= 2) loops3.push(p);
    }
    if (s.fit) s.fit(loops3.flat());
    const L = [];
    for (const p of loops3) {
      // a loop that is only a point (cone apex, sphere pole) adds nothing
      let ext = 0;
      for (const q of p) ext = Math.max(ext, dist3(q, p[0]));
      if (ext < this.tol * 0.01) continue;
      const r = this.toUV(s, p);
      if (r) L.push(r);
    }
    const faceSign = fe.v[F + 5] === true ? -1 : 1;
    const wantSign = (u, v) => { // orientation that makes the loops' material side the outside
      const n = natNormal(s, u, v), o = s.out(s.P(u, v));
      return Math.sign(dot3(n, o) * faceSign) || 1;
    };
    let outer, holes = [];
    const wind = L.filter((l) => l.wu || l.wv);
    const plain = L.filter((l) => !l.wu && !l.wv);
    const shiftInto = (pts, lo, hi) => { // move a loop by whole periods so it sits inside [lo, hi] (per axis)
      const c = [0, 0];
      for (const p of pts) { c[0] += p[0]; c[1] += p[1]; }
      c[0] /= pts.length; c[1] /= pts.length;
      const k = [0, 1].map((a) => (s.per[a] && lo ? Math.round(((lo[a] + hi[a]) / 2 - c[a]) / s.per[a]) * s.per[a] : 0));
      return pts.map((p) => [p[0] + k[0], p[1] + k[1]]);
    };
    const bounds = (pts) => {
      const lo = [Infinity, Infinity], hi = [-Infinity, -Infinity];
      for (const p of pts) for (let a = 0; a < 2; a++) { lo[a] = Math.min(lo[a], p[a]); hi[a] = Math.max(hi[a], p[a]); }
      return [lo, hi];
    };
    if (!L.length) {
      if (s.kind === 'sphere' || s.kind === 'torus') {
        const v0 = s.kind === 'sphere' ? -Math.PI / 2 : 0, v1 = s.kind === 'sphere' ? Math.PI / 2 : TAU;
        outer = [[0, v0], [TAU, v0], [TAU, v1], [0, v1]];
        if (wantSign(1, 0.3) < 0) outer.reverse();
      } else return null;
    } else if (!wind.length) {
      let best = -1, bi = 0;
      plain.forEach((l, i) => { const a = Math.abs(area2(l.uv)); if (a > best) { best = a; bi = i; } });
      outer = plain[bi].uv;
      const [lo, hi] = bounds(outer);
      holes = plain.filter((_, i) => i !== bi).map((l) => shiftInto(l.uv, lo, hi));
    } else {
      const a = wind[0].wu ? 0 : 1, b = 1 - a;
      const P = s.per[a];
      const w = (l) => (a === 0 ? l.wu : l.wv);
      if (wind.some((l) => (a === 0 ? l.wv : l.wu))) { this.faults++; return null; }
      if (wind.length === 2) {
        let [A, B] = wind;
        if (w(B) === w(A)) B = { uv: B.uv.slice().reverse(), wu: -B.wu, wv: -B.wv };
        const c = A.uv[0][a];
        const oa = openAt(A.uv, a, c, P, w(A));
        const ob = oa && openAt(B.uv, a, c + w(A) * P, P, w(B));
        if (!ob) { this.faults++; return null; }
        const x1 = c + w(A) * P;
        const s1 = this.seam(s, a, x1, oa[oa.length - 1][b], ob[0][b]).map((t) => (a === 0 ? [x1, t] : [t, x1]));
        const s2 = this.seam(s, a, c, ob[ob.length - 1][b], oa[0][b]).map((t) => (a === 0 ? [c, t] : [t, c]));
        outer = [...oa, ...s1, ...ob, ...s2];
      } else if (wind.length === 1) {
        const A = wind[0];
        const c = A.uv[0][a];
        const oa = openAt(A.uv, a, c, P, w(A));
        if (!oa) { this.faults++; return null; }
        let cands = [];
        if (s.kind === 'sphere' && a === 0) cands = [-Math.PI / 2, Math.PI / 2];
        else if (s.kind === 'cone' && a === 0 && isFinite(s.apex)) cands = [s.apex];
        else if (s.kind === 'spline') cands = s.poles[a];
        const close = (pv) => [...oa, a === 0 ? [c + w(A) * P, pv] : [pv, c + w(A) * P], a === 0 ? [c, pv] : [pv, c]];
        if (!cands.length) { this.faults++; return null; }
        if (cands.length === 1 || !s.out) outer = close(cands[0]);
        else {
          const want = wantSign(oa[0][0], oa[0][1]);
          outer = cands.map(close).find((poly) => Math.sign(area2(poly)) === want) || close(cands[0]);
        }
      } else { this.faults++; return null; }
      const [lo, hi] = bounds(outer);
      holes = plain.map((l) => shiftInto(l.uv, lo, hi));
    }
    return this.mesh(s, outer, holes);
  }
  mesh(s, outer, holes) {
    const sc = s.sc;
    const toV = (p) => new THREE.Vector2(p[0] * sc[0], p[1] * sc[1]);
    const cv = outer.map(toV), hv = holes.map((h) => h.map(toV));
    let tris;
    try { tris = THREE.ShapeUtils.triangulateShape(cv, hv); } catch { this.faults++; return null; }
    const U = [], V = [];
    for (const p of [cv, ...hv].flat()) { U.push(p.x / sc[0]); V.push(p.y / sc[1]); }
    const sigma = Math.sign(area2(cv.map((p) => [p.x, p.y]))) || 1;
    const T = [];
    for (const [a, b, c] of tris) {
      const ar = (U[b] - U[a]) * (V[c] - V[a]) - (U[c] - U[a]) * (V[b] - V[a]);
      if (Math.sign(ar) === -sigma) T.push(a, c, b); else T.push(a, b, c);
    }
    const X = U.map((u, i) => s.P(u, V[i]));
    if (!s.planar) {
      this.flip(U, V, T, sc);
      this.refine(s, U, V, X, T, sc);
    }
    // normals: Pu x Pv, turned to the outside; corner-averaged triangle normals where that degenerates
    const N = U.map((u, i) => {
      const n = natNormal(s, u, V[i]);
      const l = len3(n);
      return l > 1e-14 ? [(n[0] / l) * sigma, (n[1] / l) * sigma, (n[2] / l) * sigma] : null;
    });
    if (N.some((n) => !n)) {
      const acc = U.map(() => [0, 0, 0]);
      for (let t = 0; t < T.length; t += 3) {
        const a = X[T[t]], b = X[T[t + 1]], c = X[T[t + 2]];
        const g = cross3(sub3(b, a), sub3(c, a));
        for (let k = 0; k < 3; k++) { const q = acc[T[t + k]]; q[0] += g[0]; q[1] += g[1]; q[2] += g[2]; }
      }
      N.forEach((n, i) => { if (!n) N[i] = unit3(acc[i]); });
    }
    return { X, N, T };
  }
  // Lawson flips towards a Delaunay triangulation in (scaled) parameter space, boundary kept:
  // ear clipping fans long thin triangles across curved faces; flipping turns them into strips
  flip(U, V, T, sc) {
    const x = (i) => U[i] * sc[0], y = (i) => V[i] * sc[1];
    const orient = (a, b, c) => (x(b) - x(a)) * (y(c) - y(a)) - (x(c) - x(a)) * (y(b) - y(a));
    const inCircle = (a, b, c, d) => {
      const adx = x(a) - x(d), ady = y(a) - y(d), bdx = x(b) - x(d), bdy = y(b) - y(d), cdx = x(c) - x(d), cdy = y(c) - y(d);
      const det = (adx * adx + ady * ady) * (bdx * cdy - cdx * bdy) - (bdx * bdx + bdy * bdy) * (adx * cdy - cdx * ady) + (cdx * cdx + cdy * cdy) * (adx * bdy - bdx * ady);
      return orient(a, b, c) > 0 ? det > 1e-18 : det < -1e-18;
    };
    const K = 4194304;
    for (let round = 0; round < 40; round++) {
      const owner = new Map(); // directed edge a->b -> triangle
      for (let t = 0; t < T.length; t += 3) for (let k = 0; k < 3; k++) owner.set(T[t + k] * K + T[t + ((k + 1) % 3)], t);
      const touched = new Set();
      let flips = 0;
      for (let t = 0; t < T.length; t += 3) {
        if (touched.has(t)) continue;
        for (let k = 0; k < 3; k++) {
          const a = T[t + k], b = T[t + ((k + 1) % 3)], c = T[t + ((k + 2) % 3)];
          const t2 = owner.get(b * K + a);
          if (t2 === undefined || touched.has(t2)) continue;
          let d = -1;
          for (let j = 0; j < 3; j++) { const q = T[t2 + j]; if (q !== a && q !== b) d = q; }
          if (d < 0 || !inCircle(a, b, c, d)) continue;
          const o = Math.sign(orient(a, b, c));
          if (Math.sign(orient(a, d, c)) !== o || Math.sign(orient(d, b, c)) !== o) continue; // not convex
          T[t] = a; T[t + 1] = d; T[t + 2] = c;
          T[t2] = d; T[t2 + 1] = b; T[t2 + 2] = c;
          touched.add(t); touched.add(t2);
          flips++;
          break;
        }
      }
      if (!flips) break;
    }
  }
  refine(s, U, V, X, T, sc) {
    const cosMax = Math.cos((20 * Math.PI) / 180);
    const nrm = [];
    const nAt = (i) => nrm[i] || (nrm[i] = unit3(natNormal(s, U[i], V[i])));
    const K = 4194304;
    const key = (a, b) => (a < b ? a * K + b : b * K + a);
    for (let pass = 0; pass < 7 && U.length < 40000; pass++) {
      const cnt = new Map();
      for (let t = 0; t < T.length; t += 3) for (let k = 0; k < 3; k++) { const kk = key(T[t + k], T[t + ((k + 1) % 3)]); cnt.set(kk, (cnt.get(kk) || 0) + 1); }
      const mid = new Map();
      const add = (kk, a, b) => {
        if (mid.has(kk)) return;
        const u = (U[a] + U[b]) / 2, v = (V[a] + V[b]) / 2;
        U.push(u); V.push(v); X.push(s.P(u, v));
        mid.set(kk, U.length - 1);
      };
      for (const [kk, c] of cnt) {
        if (c !== 2) continue;
        const a = Math.floor(kk / K), b = kk % K;
        const pm = s.P((U[a] + U[b]) / 2, (V[a] + V[b]) / 2), xa = X[a], xb = X[b];
        const dev = Math.hypot(pm[0] - (xa[0] + xb[0]) / 2, pm[1] - (xa[1] + xb[1]) / 2, pm[2] - (xa[2] + xb[2]) / 2);
        let bend = false;
        if (dev <= this.tol) {
          const na = nAt(a), nb = nAt(b);
          bend = len3(na) > 0.5 && len3(nb) > 0.5 && dot3(na, nb) < cosMax;
        }
        if (dev > this.tol || bend) add(kk, a, b);
      }
      // triangles bulging in the middle: split their longest inner edge
      for (let t = 0; t < T.length; t += 3) {
        const a = T[t], b = T[t + 1], c = T[t + 2];
        const ks = [key(a, b), key(b, c), key(c, a)];
        if (ks.some((kk) => mid.has(kk))) continue;
        const pm = s.P((U[a] + U[b] + U[c]) / 3, (V[a] + V[b] + V[c]) / 3);
        const cx = [(X[a][0] + X[b][0] + X[c][0]) / 3, (X[a][1] + X[b][1] + X[c][1]) / 3, (X[a][2] + X[b][2] + X[c][2]) / 3];
        if (dist3(pm, cx) <= this.tol) continue;
        const ends = [[a, b], [b, c], [c, a]];
        let best = -1, bk = -1;
        ks.forEach((kk, i) => { if (cnt.get(kk) === 2) { const d = dist3(X[ends[i][0]], X[ends[i][1]]); if (d > best) { best = d; bk = i; } } });
        if (bk >= 0) add(ks[bk], ends[bk][0], ends[bk][1]);
      }
      if (!mid.size) break;
      const out = [];
      for (let t = 0; t < T.length; t += 3) {
        let a = T[t], b = T[t + 1], c = T[t + 2];
        let m = [mid.get(key(a, b)), mid.get(key(b, c)), mid.get(key(c, a))];
        const n = m.filter((x) => x !== undefined).length;
        if (n === 0) { out.push(a, b, c); continue; }
        if (n === 3) {
          const [ab, bc, ca] = m;
          out.push(a, ab, ca, ab, b, bc, ca, bc, c, ab, bc, ca);
          continue;
        }
        // rotate so the pattern is fixed: n=1 -> ab marked; n=2 -> ca unmarked
        for (let r = 0; r < 3; r++) {
          const ok = n === 1 ? m[0] !== undefined : m[2] === undefined;
          if (ok) break;
          [a, b, c] = [b, c, a];
          m = [m[1], m[2], m[0]];
        }
        if (n === 1) out.push(a, m[0], c, m[0], b, c);
        else out.push(m[0], b, m[1], a, m[0], m[1], a, m[1], c);
      }
      T.length = 0;
      for (const x of out) T.push(x);
      this.flip(U, V, T, sc);
    }
  }
  // all faces of a body; null for sheet-only bodies (sketch profiles, construction surfaces)
  body(bi) {
    const E = this.E, B = E[bi];
    const faces = [];
    for (let l = rf(B, 0), g1 = 0; l >= 0 && g1 < 1e5; l = rf(E[l], 0), g1++) {
      for (let sh = rf(E[l], 1), g2 = 0; sh >= 0 && g2 < 1e5; sh = rf(E[sh], 0), g2++) {
        for (let f = rf(E[sh], 2), g3 = 0; f >= 0 && g3 < 1e6; f = rf(E[f], 0), g3++) faces.push(f);
      }
    }
    if (!faces.length || faces.every((f) => E[f].v[F + 6] === true)) return null;
    // open shells (edges with a coedge on one side only) are sketch regions or surface patches
    let open = false;
    for (const f of faces) {
      for (let li = rf(E[f], 1), g = 0; li >= 0 && g < 1e5 && !open; li = rf(E[li], 0), g++) {
        const c0 = rf(E[li], 1);
        let c = c0, n = 0;
        do { if (rf(E[c], 2) < 0) { open = true; break; } c = rf(E[c], 0); } while (c !== c0 && c >= 0 && ++n < 1e6);
      }
      if (open) break;
    }
    // body transform (rows, translation, scale; its record has no third prefix field)
    let xf = null;
    const ti = rf(B, 2);
    if (ti >= 0 && E[ti]?.type === 'transform') {
      const t = E[ti].v, k = t[6] || 1;
      const r = [t[2], t[3], t[4]], o = t[5];
      const id = r[0][0] === 1 && r[1][1] === 1 && r[2][2] === 1 && !o[0] && !o[1] && !o[2] && k === 1;
      if (!id) xf = (p, vec) => {
        const q = [0, 1, 2].map((j) => (p[0] * r[0][j] + p[1] * r[1][j] + p[2] * r[2][j]) * (vec ? 1 : k));
        return vec ? q : [q[0] + o[0], q[1] + o[1], q[2] + o[2]];
      };
    }
    const P = [], N = [], I = [], fl = [];
    for (const f of faces) {
      let m = null;
      try { m = this.face(f); } catch (err) { console.warn('f3d face', f, err); this.faults++; }
      if (!m || !m.T.length) continue;
      const v0 = P.length / 3, t0 = I.length / 3;
      for (let i = 0; i < m.X.length; i++) {
        const p = xf ? xf(m.X[i]) : m.X[i], n = xf ? xf(m.N[i], true) : m.N[i];
        P.push(p[0], p[1], p[2]); N.push(n[0], n[1], n[2]);
      }
      for (const x of m.T) I.push(x + v0);
      fl.push({ t0, t1: I.length / 3, v0, v1: P.length / 3 });
    }
    return { P, N, I, faces: fl, open };
  }
}

// ---------- design structure (components, occurrences, placement) ----------
// BulkStream.dat is a stream of objects, each "u32 n, n ASCII digits (class number), u32 id, fields".
// Class numbers differ between files, so objects are recognised by content:
//   occurrence = has the text "GatedByParent"; first reference = its component, last = the parent
//                component's occurrence list; may hold a 4x4 (row-major, p' = M p, cm) local matrix
//   override   = holds a 4x4 and references only occurrences/components: the absolute placement of the
//                occurrence path made of those occurrences (assembly-context moves, joints)
//   BREP link  = holds "BREP.<guid>.smb"; references an object that references the owning component
// A reference is 0x01, u32 id, u32 0.
export function readDesign(d) {
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const latin = new TextDecoder('latin1');
  const objs = [];
  for (let p = 0; p + 12 < d.length; p++) {
    const n = dv.getUint32(p, true);
    if (n < 1 || n > 4) continue;
    let ok = true;
    for (let k = 0; k < n; k++) { const c = d[p + 4 + k]; if (c < 48 || c > 57) { ok = false; break; } }
    if (!ok) continue;
    const id = dv.getUint32(p + 4 + n, true);
    if (id < 100000) objs.push({ p, id });
  }
  objs.forEach((o, i) => { o.end = i + 1 < objs.length ? objs[i + 1].p : d.length; });
  const byId = new Map();
  for (const o of objs) { if (!byId.has(o.id)) byId.set(o.id, []); byId.get(o.id).push(o); }
  const refs = (o) => {
    const r = [];
    for (let p = o.p + 8; p + 9 <= o.end; p++) {
      if (d[p] !== 1) continue;
      const id = dv.getUint32(p + 1, true);
      if (id > 0 && byId.has(id) && dv.getUint32(p + 5, true) === 0) r.push(id);
    }
    return r;
  };
  const text = (o) => latin.decode(d.subarray(o.p, o.end));
  const u16 = (o) => {
    const out = [];
    for (let p = o.p; p + 4 < o.end; p++) {
      const n = dv.getUint32(p, true);
      if (n < 2 || n > 200 || p + 4 + 2 * n > o.end) continue;
      let s = '', ok = true;
      for (let k = 0; k < n; k++) { const c = dv.getUint16(p + 4 + 2 * k, true); if (c < 32 || c > 0xfff0) { ok = false; break; } s += String.fromCharCode(c); }
      if (ok) { out.push(s); p += 3 + 2 * n; }
    }
    return out;
  };
  // 4x4 row-major with last row 0 0 0 1 and unit rotation columns
  const matrix = (o) => {
    for (let p = o.p; p + 128 <= o.end; p++) {
      if (dv.getFloat64(p + 120, true) !== 1 || dv.getFloat64(p + 96, true) !== 0 || dv.getFloat64(p + 104, true) !== 0 || dv.getFloat64(p + 112, true) !== 0) continue;
      const m = [];
      for (let k = 0; k < 16; k++) m.push(dv.getFloat64(p + 8 * k, true));
      if (!m.every(Number.isFinite)) continue;
      if (Math.abs(Math.hypot(m[0], m[4], m[8]) - 1) > 1e-6 || Math.abs(Math.hypot(m[1], m[5], m[9]) - 1) > 1e-6) continue;
      return m;
    }
    return null;
  };
  const occs = new Map();
  for (const o of objs) o.cls = latin.decode(d.subarray(o.p + 4, o.p + 4 + dv.getUint32(o.p, true)));
  for (const o of objs) {
    if (!text(o).includes('GatedByParent')) continue;
    const r = refs(o);
    if (r.length < 2) continue;
    occs.set(o.id, { id: o.id, comp: r[0], holder: r[r.length - 1], local: matrix(o) });
  }
  // up axis: in the AssetSettings object the first u32 that is 1 or 2 between runs of zeros; 1 = Z up
  let upZ = false;
  const head = latin.decode(d.subarray(0, Math.min(d.length, 8192)));
  const a = head.indexOf('AssetSettings');
  if (a >= 0) {
    for (let p = a + 13; p < a + 200 && p + 12 < d.length; p++) {
      const v = dv.getUint32(p, true);
      if ((v === 1 || v === 2) && d[p - 1] === 0 && dv.getUint32(p + 4, true) === 0) { upZ = v === 1; break; }
    }
  }
  if (!occs.size) return { upZ, instances: new Map(), rootName: '' };
  const comps = new Set([...occs.values()].map((x) => x.comp));
  // occurrence list (holder) -> component that owns it
  const owner = new Map();
  for (const c of comps) for (const o of byId.get(c) || []) for (const r of refs(o)) if (!owner.has(r)) owner.set(r, c);
  const children = new Map();
  for (const oc of occs.values()) {
    const parent = owner.get(oc.holder);
    if (parent === undefined || parent === oc.comp) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(oc);
  }
  const isChild = new Set([...children.values()].flat().map((x) => x.comp));
  const root = [...comps].find((c) => !isChild.has(c) && children.has(c)) ?? [...comps].find((c) => !isChild.has(c));
  // absolute placements of occurrence paths
  // (several classes can hold a matrix and occurrence references, e.g. joints: use the commonest)
  const cand = [];
  for (const o of objs) {
    if (occs.has(o.id)) continue;
    const path = [...new Set(refs(o).filter((x) => occs.has(x)))].sort((a, b) => a - b);
    if (!path.length) continue;
    const m = matrix(o);
    if (m) cand.push({ cls: o.cls, key: path.join(','), m });
  }
  const count = new Map();
  for (const c of cand) count.set(c.cls, (count.get(c.cls) || 0) + 1);
  const ovCls = [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
  const overrides = new Map();
  for (const c of cand) if (c.cls === ovCls) overrides.set(c.key, c.m);
  const name = (c) => {
    const s = (byId.get(c) || []).flatMap(u16).filter((x) => !/^[0-9A-Fa-f]{8}-[0-9A-Fa-f-]{20,}$/.test(x) && !/^(Prism|Part Number$|Description$|NOT SPECIFIED$)/.test(x) && !/^BREP\./.test(x));
    return s[s.length - 1] || '';
  };
  // which component each BREP blob belongs to
  const brepComp = new Map();
  for (const o of objs) {
    const s = u16(o).find((x) => /^BREP\.[0-9a-f-]+\.smb$/i.test(x));
    if (!s) continue;
    const guid = s.slice(5, -4).toLowerCase();
    let c = refs(o).find((x) => comps.has(x));
    if (c === undefined) for (const r of refs(o)) { for (const q of byId.get(r) || []) { c = refs(q).find((x) => comps.has(x)); if (c !== undefined) break; } if (c !== undefined) break; }
    if (c !== undefined) brepComp.set(guid, c);
  }
  const mul = (a, b) => {
    const m = new Array(16).fill(0);
    for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) for (let k = 0; k < 4; k++) m[4 * i + j] += a[4 * i + k] * b[4 * k + j];
    return m;
  };
  const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  // every placement of every component, walking the occurrence tree from the root
  const places = new Map([[root, [{ m: null, path: '' }]]]);
  const walk = (c, M, path, depth) => {
    if (depth > 32) return;
    for (const oc of children.get(c) || []) {
      const p2 = [...path, oc.id];
      const key = [...p2].sort((a, b) => a - b).join(',');
      const W = overrides.get(key) || mul(M, oc.local || I);
      if (!places.has(oc.comp)) places.set(oc.comp, []);
      places.get(oc.comp).push({ m: W, path: key });
      walk(oc.comp, W, p2, depth + 1);
    }
  };
  walk(root, I, [], 0);
  const instances = new Map();
  for (const [guid, c] of brepComp) instances.set(guid, { name: name(c), places: places.get(c) || [] });
  return { upZ, instances, rootName: name(root) };
}

// ---------- file ----------
// Returns { bodies: [{ name, P, N, I, faces }] (metres, Y up), preview: png bytes or null, stats }.
export async function readF3D(bytes, progress = () => {}) {
  const zip = readZip(bytes);
  // the design asset ([Active] marks whichever workspace was open: Design, or Toolpath when saved from CAM)
  const active = zip.entries.filter((e) => /^FusionAssetName(\[Active\])?\//.test(e.name));
  const breps = active.filter((e) => /Breps\.BlobParts\/[^/]+\.smb$/i.test(e.name));
  const pv = active.find((e) => /Previews\/small\.png$/i.test(e.name));
  const preview = pv ? await zip.read(pv) : null;
  // component tree and placements (BulkStream of the design segment; "Design1" in older files)
  let design = null;
  const bs = active.find((e) => /(FusionDesignSegmentType1|Design1)\/BulkStream\.dat$/i.test(e.name));
  if (bs) { try { design = readDesign(await zip.read(bs)); } catch (err) { console.warn('f3d design', err); } }
  const upZ = !!design?.upZ;
  const bodies = [];
  const skipped = {};
  let faults = 0, sheets = 0, placed = 0;
  const tick = () => new Promise((r) => setTimeout(r, 0));
  for (const [k, e] of breps.entries()) {
    progress(`Reading geometry ${k + 1}/${breps.length}`);
    await tick();
    let sab;
    try { sab = parseSab(await zip.read(e)); } catch (err) { console.warn('f3d brep', e.name, err); faults++; continue; }
    // size of the part, for the tessellation tolerance
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (const en of sab.ents) {
      if (en.type !== 'point') continue;
      const p = en.v[F];
      for (let a = 0; a < 3; a++) { if (p[a] < lo[a]) lo[a] = p[a]; if (p[a] > hi[a]) hi[a] = p[a]; }
    }
    const diag = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) || 1;
    const tess = new Tess(sab, diag * 3e-4);
    const s = sab.unit / 1000; // model units -> metres
    const guid = (e.name.match(/BREP\.([0-9a-f-]+)\.smb$/i)?.[1] || '').toLowerCase();
    const inst = design?.instances.get(guid);
    const places = inst?.places.length ? inst.places : [{ m: null }];
    if (inst?.places.length) placed++;
    const own = [];
    for (const [bi, en] of sab.ents.entries()) {
      if (en.type !== 'body') continue;
      const b = tess.body(bi);
      if (!b) { sheets++; continue; }
      if (b.I.length) own.push(b);
    }
    // name bodies among the ones that will be shown (open sheets are dropped when solids exist)
    const named = own.some((b) => !b.open) ? own.filter((b) => !b.open) : own;
    for (const b of own) {
      const j = named.indexOf(b);
      const base = inst?.name || '';
      const name = base ? (named.length > 1 && j >= 0 ? `${base} Body ${j + 1}` : base) : '';
      for (const pl of places) {
        const M = pl.m;
        const n = b.P.length;
        const P = new Array(n), N = new Array(n);
        for (let i = 0; i < n; i += 3) {
          let x = b.P[i], y = b.P[i + 1], z = b.P[i + 2], nx = b.N[i], ny = b.N[i + 1], nz = b.N[i + 2];
          if (M) {
            [x, y, z] = [M[0] * x + M[1] * y + M[2] * z + M[3], M[4] * x + M[5] * y + M[6] * z + M[7], M[8] * x + M[9] * y + M[10] * z + M[11]];
            [nx, ny, nz] = [M[0] * nx + M[1] * ny + M[2] * nz, M[4] * nx + M[5] * ny + M[6] * nz, M[8] * nx + M[9] * ny + M[10] * nz];
          }
          if (upZ) { [y, z] = [z, -y]; [ny, nz] = [nz, -ny]; } // the viewer is Y up
          P[i] = x * s; P[i + 1] = y * s; P[i + 2] = z * s;
          N[i] = nx; N[i + 1] = ny; N[i + 2] = nz;
        }
        bodies.push({ name, P, N, I: b.I, faces: b.faces, open: b.open });
      }
      await tick();
    }
    for (const [ty, n] of Object.entries(tess.skipped)) skipped[ty] = (skipped[ty] || 0) + n;
    faults += tess.faults;
  }
  // keep open bodies only when there are no solids at all (a surface-only design)
  const solids = bodies.filter((b) => !b.open);
  const shown = solids.length ? solids : bodies;
  let k = 0;
  for (const b of shown) if (!b.name) b.name = `Body ${++k}`;
  return {
    bodies: shown, preview, skipped, faults, sheets: sheets + bodies.length - shown.length,
    breps: breps.length, placed: design ? placed : 0, upZ, title: design?.rootName || '',
  };
}