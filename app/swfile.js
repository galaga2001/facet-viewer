// Reads SOLIDWORKS 2015+ .SLDPRT / .SLDASM files directly in the browser.
// Format notes (reverse engineered for interoperability, see ../README.md):
//   section  = 14 00 06 00 08 00 | 8 bytes | u32 compSize | u32 rawSize | u32 nameLen | name (each byte rotated left 4 bits) | raw deflate data
//   Contents/DisplayLists           saved display mesh: blocks (12,100,k,N) + N xyz float32 (metres), then (12,100,k,N) + N normals;
//                                   the int32 list just before the vertices holds triangle-strip lengths summing to N
//   swXmlContents/COMPINSTANCETREE  assembly tree XML (files, instances, 4x4 row-vector transforms, hidden/suppressed)
//   FaceTessellations/*             assembly-embedded copy of each unique part's display mesh
import { inflateSync } from 'fflate';

const td8 = new TextDecoder('utf-8');
const td16 = new TextDecoder('utf-16le');

export const baseName = (p) => String(p).split(/[\\/]/).pop();
const stem = (p) => baseName(p).replace(/\.[^.]+$/, '');
export const isSolidWorksName = (n) => /\.(sldprt|sldasm)$/i.test(n) && !baseName(n).startsWith('~$');

// ---------- container ----------
export function readContainer(bytes) {
  const u8 = bytes;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const sections = new Map();
  const end = u8.length - 26;
  for (let p = 0; p < end; p++) {
    if (u8[p] !== 0x14 || u8[p + 1] !== 0 || u8[p + 2] !== 6 || u8[p + 3] !== 0 || u8[p + 4] !== 8 || u8[p + 5] !== 0) continue;
    const csize = dv.getUint32(p + 14, true);
    const usize = dv.getUint32(p + 18, true);
    const nlen = dv.getUint32(p + 22, true);
    if (nlen === 0 || nlen >= 300 || p + 26 + nlen + csize > u8.length) continue;
    let name = '';
    let ok = true;
    for (let i = 0; i < nlen; i++) {
      const b = u8[p + 26 + i];
      const c = ((b << 4) | (b >> 4)) & 0xff;
      if (c < 32 || c > 126) { ok = false; break; }
      name += String.fromCharCode(c);
    }
    if (!ok) continue;
    if (!sections.has(name)) sections.set(name, []);
    sections.get(name).push({ start: p + 26 + nlen, csize, usize });
  }
  const cache = new Map();
  return {
    names: [...sections.keys()],
    has: (name) => sections.has(name),
    get(name) {
      if (cache.has(name)) return cache.get(name);
      let out = null;
      for (const s of sections.get(name) || []) {
        try {
          if (s.usize === 0) { out = new Uint8Array(0); break; }
          const d = inflateSync(u8.subarray(s.start, s.start + s.csize), { out: new Uint8Array(s.usize) });
          if (d.length === s.usize) { out = d; break; }
        } catch (e) { /* stale copy of the section: try the next one */ }
      }
      cache.set(name, out);
      return out;
    },
  };
}

function formatProblem(bytes) {
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) return 'old';
  return 'unknown';
}

// ---------- display mesh ----------
// Each face's id string ("moEndFaceSurfIdRep_c,32,1,0, ") is written twice before its mesh block. The copy
// that carries the face's persistent number has int32 N at -16 (N = the 32/40 inside the string), the number
// at -8 and zero at -4. Mates name faces by this number.
// The assembly's own copy of the meshes (FaceTessellations) has only the untagged copy, so faces there are
// matched by the id string itself (unique within simple parts).
function faceTags(u8, dv) {
  const out = [];
  for (let p = 16; p + 8 < u8.length; p++) {
    if (u8[p] !== 0xff || u8[p + 1] !== 0xfe || u8[p + 2] !== 0xff || u8[p + 4] !== 0x6d || u8[p + 5] !== 0 || u8[p + 6] !== 0x6f) continue;
    const n = u8[p + 3];
    if (p + 4 + 2 * n > u8.length) continue;
    let s = '';
    for (let i = 0; i < n; i++) s += String.fromCharCode(u8[p + 4 + 2 * i]);
    const m = /SurfIdRep_c,(\d+),/.exec(s);
    if (!m) continue;
    const tagged = dv.getInt32(p - 16, true) === +m[1] && dv.getInt32(p - 4, true) === 0;
    out.push({ p, tag: tagged ? dv.getInt32(p - 8, true) : null, sid: s.replace(/[\s\0,]+$/, '') });
    p += 3 + 2 * n;
  }
  return out;
}

export function decodeDisplayList(u8) {
  if (!u8 || u8.length < 48) return null;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const hdr = [];
  const last = u8.length - 16;
  for (let i = 0; i <= last; i++) {
    if (u8[i] === 12 && u8[i + 4] === 100 && u8[i + 1] === 0 && u8[i + 2] === 0 && u8[i + 3] === 0 &&
        u8[i + 5] === 0 && u8[i + 6] === 0 && u8[i + 7] === 0) hdr.push(i);
  }
  const posBlocks = [];
  const norBlocks = [];
  const idx = [];
  const faces = []; // one block = one SOLIDWORKS face: triangle range [t0,t1), vertex range [v0,v1), face number
  const spans = []; // [start, end) of each face's mesh data, to match face numbers afterwards
  let vbase = 0;
  for (let j = 0; j < hdr.length - 1; j++) {
    const i = hdr[j];
    const n = dv.getInt32(i + 12, true);
    if (n <= 0) continue;
    const nh = i + 16 + 12 * n;
    if (hdr[j + 1] !== nh || dv.getInt32(nh + 12, true) !== n) continue;
    const counts = [];
    let sum = 0;
    for (let p = i - 4; p >= 0 && sum < n; p -= 4) {
      const c = dv.getInt32(p, true);
      if (c <= 0 || c > n) break;
      counts.push(c);
      sum += c;
    }
    j++; // the normals header is consumed either way
    if (sum !== n) continue;
    counts.reverse();
    const P = new Float32Array(u8.slice(i + 16, i + 16 + 12 * n).buffer);
    const N = new Float32Array(u8.slice(nh + 16, nh + 16 + 12 * n).buffer);
    posBlocks.push(P);
    norBlocks.push(N);
    const t0 = idx.length / 3;
    let b = 0;
    for (const c of counts) {
      for (let t = 0; t < c - 2; t++) {
        let a = b + t, bb = b + t + 1;
        const cc = b + t + 2;
        if (t & 1) { const tmp = a; a = bb; bb = tmp; }
        if (a === bb || bb === cc || a === cc) continue;
        // keep every triangle facing the way the stored normals say
        const ax = P[3 * a], ay = P[3 * a + 1], az = P[3 * a + 2];
        const ux = P[3 * bb] - ax, uy = P[3 * bb + 1] - ay, uz = P[3 * bb + 2] - az;
        const vx = P[3 * cc] - ax, vy = P[3 * cc + 1] - ay, vz = P[3 * cc + 2] - az;
        const gx = uy * vz - uz * vy, gy = uz * vx - ux * vz, gz = ux * vy - uy * vx;
        const nx = N[3 * a] + N[3 * bb] + N[3 * cc], ny = N[3 * a + 1] + N[3 * bb + 1] + N[3 * cc + 1], nz = N[3 * a + 2] + N[3 * bb + 2] + N[3 * cc + 2];
        if (gx * nx + gy * ny + gz * nz < 0) idx.push(vbase + bb, vbase + a, vbase + cc);
        else idx.push(vbase + a, vbase + bb, vbase + cc);
      }
      b += c;
    }
    faces.push({ t0, t1: idx.length / 3, v0: vbase, v1: vbase + n, tag: -1 });
    spans.push([i, nh + 16 + 12 * n]);
    vbase += n;
  }
  // a face's number is written right after its mesh data, before the next face's
  const tags = faceTags(u8, dv);
  for (let k = 0, t = 0; k < faces.length; k++) {
    const next = k + 1 < spans.length ? spans[k + 1][0] : u8.length;
    while (t < tags.length && tags[t].p < spans[k][1]) t++;
    for (let u = t; u < tags.length && tags[u].p < next; u++) {
      if (!faces[k].sid) faces[k].sid = tags[u].sid;
      if (tags[u].tag !== null && faces[k].tag === -1) faces[k].tag = tags[u].tag;
    }
  }
  if (!idx.length) return null;
  const positions = new Float32Array(vbase * 3);
  const normals = new Float32Array(vbase * 3);
  let o = 0;
  for (let k = 0; k < posBlocks.length; k++) {
    positions.set(posBlocks[k], o);
    normals.set(norBlocks[k], o);
    o += posBlocks[k].length;
  }
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let k = 0; k < positions.length; k += 3) {
    for (let a = 0; a < 3; a++) {
      const v = positions[k + a];
      if (v < min[a]) min[a] = v;
      if (v > max[a]) max[a] = v;
    }
  }
  return { positions, normals, indices: Uint32Array.from(idx), triangles: idx.length / 3, min, max, faces };
}

// ---------- appearance colours ----------
// A visual-properties record is: class tag (inline "...moVisualProperties_c" or a 0x80nn class reference),
// R G B 00, 00000000, (c0c0c000 | 00000000), then an ff fe ff string.
const hex2 = (v) => v.toString(16).padStart(2, '0');
function findColors(u8, from = 0, to = u8.length) {
  const out = [];
  const end = Math.min(to, u8.length - 17);
  for (let i = Math.max(0, from); i < end; i++) {
    if (u8[i + 14] !== 0xff || u8[i + 15] !== 0xfe || u8[i + 16] !== 0xff) continue;
    if (u8[i + 5] | u8[i + 6] | u8[i + 7] | u8[i + 8] | u8[i + 9]) continue;
    const a = u8[i + 10], b = u8[i + 11], c = u8[i + 12], e = u8[i + 13];
    if (!((a === 0xc0 && b === 0xc0 && c === 0xc0 && e === 0) || (a | b | c | e) === 0)) continue;
    if (!(u8[i + 1] === 0x80 || (u8[i] === 0x5f && u8[i + 1] === 0x63))) continue;
    out.push({ pos: i, color: '#' + hex2(u8[i + 2]) + hex2(u8[i + 3]) + hex2(u8[i + 4]) });
  }
  return out;
}

// MFC-style strings: ff fe ff, length (u8, or ff + u16), UTF-16LE text
function utf16Strings(u8) {
  const out = [];
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  for (let p = 0; p + 4 <= u8.length; p++) {
    if (u8[p] !== 0xff || u8[p + 1] !== 0xfe || u8[p + 2] !== 0xff) continue;
    let L = u8[p + 3], start = p + 4;
    if (L === 0xff && p + 6 <= u8.length) { L = dv.getUint16(p + 4, true); start = p + 6; }
    if (start + 2 * L > u8.length) continue;
    out.push({ p, s: td16.decode(u8.subarray(start, start + 2 * L)) });
    p = start + 2 * L - 1;
  }
  return out;
}

export function readPartColor(c) {
  const dl = c.get('Contents/DisplayLists');
  return dl ? findColors(dl)[0]?.color || null : null;
}

// Per component instance ("Part-1"), from the assembly's own display data: appearance colour and description.
export function readInstanceInfo(c) {
  const out = new Map();
  const u8 = c.get('Contents/DisplayLists');
  if (!u8) return out;
  const strs = utf16Strings(u8);
  const comps = [];
  strs.forEach((x, k) => { if (x.s.includes('@') && !x.s.startsWith('<') && !/[\\/]/.test(x.s)) comps.push(k); });
  comps.forEach((k, j) => {
    const start = strs[k].p;
    const end = j + 1 < comps.length ? strs[comps[j + 1]].p : u8.length;
    const key = strs[k].s.split('@')[0];
    if (out.has(key)) return;
    const color = findColors(u8, start, end)[0]?.color || null;
    let description = '';
    let config = '';
    for (let q = k + 1; q < strs.length && strs[q].p < end; q++) {
      const s = strs[q].s;
      if (!config && s) config = s;
      if (/\.sld(prt|asm)$/i.test(s)) {
        const next = strs.slice(q + 1).find((x) => x.p < end && x.s);
        if (next && next.s !== config && !next.s.startsWith('<')) description = next.s;
        break;
      }
    }
    out.set(key, { color, description });
  });
  return out;
}

// ---------- metadata ----------
function parseXml(u8) {
  if (!u8) return null;
  const doc = new DOMParser().parseFromString(td8.decode(u8), 'application/xml');
  return doc.getElementsByTagName('parsererror').length ? null : doc;
}

export function readProperties(c) {
  const doc = parseXml(c.get('docProps/custom.xml'));
  const out = [];
  if (!doc) return out;
  for (const p of doc.getElementsByTagName('property')) {
    const name = p.getAttribute('name');
    if (!name) continue;
    const v = p.firstElementChild ? p.firstElementChild.textContent : '';
    if (v !== '') out.push([name, v]);
  }
  return out;
}

export function readMaterial(c) {
  const u8 = c.get('swXmlContents/MATERIALTREE');
  if (!u8) return null;
  const s = td8.decode(u8);
  const m = s.match(/<material\s+name="([^"]*)"/);
  if (!m) return null;
  const col = s.match(/<swatchcolor\s+RGB="([0-9a-fA-F]{6})"/);
  return { name: m[1].split('|').pop(), color: col ? '#' + col[1].toLowerCase() : null };
}

const ident = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
function mulRow(L, P) { // row-vector convention: p_world = p_local * L * P
  const C = new Array(16);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) {
    let s = 0;
    for (let k = 0; k < 4; k++) s += L[r * 4 + k] * P[k * 4 + c];
    C[r * 4 + c] = s;
  }
  return C;
}

export function readAssemblyTree(c) {
  const doc = parseXml(c.get('swXmlContents/COMPINSTANCETREE'));
  if (!doc) return null;
  const files = new Map();
  for (const f of doc.getElementsByTagName('swFile')) files.set(f.getAttribute('id'), { path: f.getAttribute('swPath') || '', type: f.getAttribute('swDocType') });
  const models = new Map();
  for (const m of doc.getElementsByTagName('swModel')) models.set(m.getAttribute('id'), m);
  const confs = [...doc.getElementsByTagName('swConfiguration')];
  const conf = confs.find((x) => x.getAttribute('swMostRecentConfiguration') === 'YES') || confs[0];
  let top = conf && models.get(conf.getAttribute('swModelRef'));
  if (!top) top = [...models.values()].find((m) => [...m.children].some((k) => k.tagName === 'swReference'));
  if (!top) return null;
  const instances = [];
  const referenced = new Set();
  const walk = (model, parent, prefix, depth, seen) => {
    for (const r of model.children) {
      if (r.tagName !== 'swReference' || r.getAttribute('swSuppressed') === 'YES') continue;
      const m = models.get(r.getAttribute('swModelRef'));
      if (!m) continue;
      const file = files.get(m.getAttribute('swFileRef')) || { path: '', type: 'PART' };
      referenced.add(baseName(file.path).toLowerCase());
      let local = (r.getAttribute('swTransform') || '').trim().split(/\s+/).map(Number);
      if (local.length !== 16 || local.some(isNaN)) local = ident();
      const world = mulRow(local, parent);
      const label = `${r.getAttribute('swName')}<${r.getAttribute('swReferenceNumber')}>`;
      const path = prefix ? `${prefix}/${label}` : label;
      const flags = {
        hidden: r.getAttribute('swHidden') === 'YES',
        excludeFromBOM: r.getAttribute('swExcludeFromBOM') === 'YES',
        config: r.getAttribute('swConfigurationName') || '',
      };
      if (file.type === 'ASSEMBLY' && !seen.has(m)) {
        instances.push({ kind: 'assembly', label, path, depth, file: file.path, ...flags });
        walk(m, world, path, depth + 1, new Set([...seen, m]));
      } else {
        instances.push({ kind: 'part', label, path, depth, partName: r.getAttribute('swName'), compKey: `${r.getAttribute('swName')}-${r.getAttribute('swReferenceNumber')}`, file: file.path, matrix: world, ...flags });
      }
    }
  };
  walk(top, ident(), '', 0, new Set([top]));
  return { instances, referenced, title: top.getAttribute('swName') };
}

function indexOfBytes(hay, needle, from = 0) {
  const first = needle[0], n = needle.length, end = hay.length - n;
  outer: for (let i = from; i <= end; i++) {
    if (hay[i] !== first) continue;
    for (let k = 1; k < n; k++) if (hay[i + k] !== needle[k]) continue outer;
    return i;
  }
  return -1;
}

// Meshes the assembly keeps for each unique part, keyed by component name without the instance number.
export function readEmbeddedMeshes(c) {
  const dir = c.get('FaceTessellations/Directory');
  const out = new Map();
  if (!dir) return out;
  const strs = [];
  for (let p = 0; p + 4 <= dir.length; p++) {
    if (dir[p] === 0xff && dir[p + 1] === 0xfe && dir[p + 2] === 0xff) {
      const L = dir[p + 3];
      strs.push({ p, s: td16.decode(dir.subarray(p + 4, p + 4 + 2 * L)) });
      p += 3 + 2 * L;
    }
  }
  const byChunk = new Map();
  for (let k = 0; k < strs.length - 1; k++) {
    const { s } = strs[k];
    if (!s.includes('@')) continue;
    const next = strs[k + 1];
    if (!next.s || next.s.includes('@')) continue; // repeated instance: shares the first one's mesh
    const comp = s.split('@')[0];
    const partName = comp.replace(/-\d+$/, '');
    if (!byChunk.has(next.s)) byChunk.set(next.s, []);
    byChunk.get(next.s).push({ guid: dir.slice(next.p - 8, next.p), partName });
  }
  for (const [chunk, recs] of byChunk) {
    const data = c.get('FaceTessellations/' + chunk);
    if (!data) continue;
    const starts = [];
    for (const r of recs) {
      const at = indexOfBytes(data, r.guid);
      if (at >= 0) starts.push({ at: Math.max(0, at - 4), partName: r.partName });
    }
    starts.sort((a, b) => a.at - b.at);
    starts.forEach((s, i) => {
      if (out.has(s.partName)) return;
      const end = i + 1 < starts.length ? starts[i + 1].at : data.length;
      const mesh = decodeDisplayList(data.subarray(s.at, end));
      if (mesh) out.set(s.partName, mesh);
    });
  }
  return out;
}

// ---------- mates ----------
// Contents/Config-0-MatesList is an object archive. Each mate: its class (written out the first time a type
// appears, e.g. "moMateConcentric", later only referenced), then 08 80 + its name. Each mated face: the face
// number at -32 from its id string, the id string, then 0a 00 01 00 00 00 + the component ("Pin-1@Asm").
// Plane references are strings like "Right Plane@Pin-1@Asm". A dimension ("D1") follows a distance or angle
// mate: its value is 22 bytes after the name, then a tolerance record (type 3 = limits, as +up / -down offsets).
const MATE_KINDS = [['LimitDistance', 'limitDistance'], ['LimitPlanarAngle', 'limitAngle'], ['LimitAngle', 'limitAngle'],
  ['PlanarAngle', 'angle'], ['Angle', 'angle'], ['Distance', 'distance'], ['Concentric', 'concentric'], ['Coincident', 'coincident'],
  ['Parallel', 'parallel'], ['Perpendicular', 'perpendicular'], ['Tangent', 'tangent'], ['Lock', 'lock'], ['Width', 'width'],
  ['Symmetric', 'symmetric'], ['Gear', 'gear'], ['Hinge', 'hinge'], ['Slot', 'slot'], ['Screw', 'screw'], ['RackPinion', 'rackPinion'],
  ['Cam', 'cam'], ['Universal', 'universal'], ['Path', 'path'], ['LinearCoupler', 'linearCoupler'], ['Profile', 'profileCenter']];
const mateKindOf = (s) => { for (const [k, v] of MATE_KINDS) if (s.includes(k)) return v; return null; };

function archiveStrings(d) {
  const out = [];
  for (let p = 0; p + 4 <= d.length; p++) {
    if (d[p] !== 0xff || d[p + 1] !== 0xfe || d[p + 2] !== 0xff) continue;
    let n = d[p + 3], q = p + 4;
    if (n === 0xff) { n = d[p + 4] | (d[p + 5] << 8); q = p + 6; }
    if (!n || q + 2 * n > d.length) continue;
    let s = '', ok = true;
    for (let i = 0; i < n; i++) {
      const ch = d[q + 2 * i] | (d[q + 2 * i + 1] << 8);
      if (ch < 32 && i === n - 1) break; // face id strings end in a newline
      if (ch < 32) { ok = false; break; }
      s += String.fromCharCode(ch);
    }
    if (!ok) continue;
    out.push({ p, end: q + 2 * n, s });
    p = q + 2 * n - 1;
  }
  return out;
}

// "Pin-1@Asm" -> "Pin-1"; nested "Sub-1/Pin-1@Asm" -> "Pin-1"
const compOf = (s) => {
  const a = s.lastIndexOf('@');
  const head = a > 0 ? s.slice(0, a) : s;
  return head.split('/').pop().split('@')[0];
};

export function readMates(c) {
  const d = c.get('Contents/Config-0-MatesList');
  if (!d || d.length < 64) return [];
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const strs = archiveStrings(d);
  // names follow a 2-byte reference that differs between files (08 80, 0c 80 ...): take it from the first
  // mate, whose class name ("moMate...") is written out in full just before it
  let r0 = 0x08, r1 = 0x80;
  const first = strs.find((s) => {
    let j = s.p - 2;
    while (j > 0 && /[A-Za-z0-9_]/.test(String.fromCharCode(d[j - 1]))) j--;
    return s.p - 2 - j > 6 && String.fromCharCode(...d.subarray(j, j + 6)) === 'moMate';
  });
  if (first) { r0 = d[first.p - 2]; r1 = d[first.p - 1]; }
  const named = strs.filter((s) => s.p >= 2 && d[s.p - 2] === r0 && d[s.p - 1] === r1);
  const heads = named.filter((s) => !/^D\d+$/.test(s.s));
  const mates = [];
  heads.forEach((h, k) => {
    const end = k + 1 < heads.length ? heads[k + 1].p : d.length;
    let j = h.p - 2;
    while (j > 0 && /[A-Za-z0-9_]/.test(String.fromCharCode(d[j - 1]))) j--;
    const cls = String.fromCharCode(...d.subarray(j, h.p - 2));
    const kind = (cls.startsWith('moMate') && mateKindOf(cls)) || mateKindOf(h.s.replace(/\d+$/, '')) || null;
    const inside = strs.filter((s) => s.p > h.p && s.p < end);
    const ents = [];
    const seen = new Set();
    for (let t = 0; t < inside.length; t++) {
      const s = inside[t], next = inside[t + 1];
      let e = null;
      if (/SurfIdRep_c,/.test(s.s) && next && next.p - s.end <= 12 && next.s.includes('@')) {
        e = { comp: compOf(next.s), faceTag: s.p >= 32 ? dv.getInt32(s.p - 32, true) : -1, faceId: s.s.replace(/[\s,]+$/, '') };
        t++;
      } else {
        const m = /^([^@]*Plane[^@]*)@(.+@.+)$/.exec(s.s);
        if (m) e = { comp: compOf(m[2]), plane: m[1] };
      }
      if (!e) continue;
      const key = `${e.comp}|${e.faceTag ?? e.plane}`;
      if (seen.has(key)) continue;
      seen.add(key);
      ents.push(e);
    }
    if (!ents.length) return;
    // a part plane mated to one of the assembly's own planes: only the part's side is named. Assume the
    // assembly plane of the same name (how plane-placed parts are usually mated).
    if (ents.length === 1 && ents[0].plane) ents.push({ comp: null, plane: ents[0].plane, ground: true });
    const mate = { name: h.s, kind: kind || 'other', ents };
    // dimension value and limits for distance / angle mates
    const dim = named.find((s) => /^D\d+$/.test(s.s) && s.p > h.p && s.p < end);
    if (dim) {
      try {
        const vAt = dim.end + 22;
        mate.value = dv.getFloat64(vAt, true);
        let q = vAt + 9;
        q += d[q] === 0xff && d[q + 1] === 0xff ? 6 + (d[q + 4] | (d[q + 5] << 8)) : 2;
        if (dv.getInt32(q, true) === 3) {
          const up = dv.getFloat64(q + 8, true), down = dv.getFloat64(q + 16, true);
          if (Number.isFinite(up) && Number.isFinite(down) && up >= -1e-9 && down <= 1e-9) mate.limits = [mate.value + down, mate.value + up];
        }
      } catch (e) { /* no readable dimension */ }
      if (!Number.isFinite(mate.value) || Math.abs(mate.value) > 1e3) delete mate.value;
    }
    mates.push(mate);
  });
  return mates;
}

// ---------- model building ----------
const tick = () => new Promise((r) => setTimeout(r, 0));

export async function buildModel(entries, progress = () => {}) {
  const notes = [];
  const docs = [];
  for (const e of entries) {
    if (!isSolidWorksName(e.name)) {
      if (!baseName(e.name).startsWith('~$')) notes.push(`${baseName(e.name)} isn't a SOLIDWORKS part or assembly, so it was skipped.`);
      continue;
    }
    progress(`Reading ${baseName(e.name)}`);
    await tick();
    const c = readContainer(e.bytes);
    if (!c.names.length) {
      notes.push(formatProblem(e.bytes) === 'old'
        ? `${baseName(e.name)} was saved by SOLIDWORKS 2014 or earlier. Save it in a newer version to open it here.`
        : `${baseName(e.name)} couldn't be read. It may be damaged or not a SOLIDWORKS file.`);
      continue;
    }
    docs.push({ name: baseName(e.name), kind: /\.sldasm$/i.test(e.name) ? 'assembly' : 'part', c, bytes: e.bytes });
  }
  if (!docs.length) return { items: [], notes };

  const parts = new Map(docs.filter((d) => d.kind === 'part').map((d) => [d.name.toLowerCase(), d]));
  const partCache = new Map();
  const partFromFile = (doc) => {
    if (!partCache.has(doc.name)) {
      const mesh = decodeDisplayList(doc.c.get('Contents/DisplayLists'));
      partCache.set(doc.name, { mesh, props: readProperties(doc.c), material: readMaterial(doc.c), color: readPartColor(doc.c) });
    }
    return partCache.get(doc.name);
  };

  const asms = docs.filter((d) => d.kind === 'assembly');
  if (asms.length) {
    for (const a of asms) a.tree = readAssemblyTree(a.c);
    const valid = asms.filter((a) => a.tree);
    if (!valid.length) {
      notes.push(`${asms[0].name} has no readable component list.`);
      return { items: [], notes };
    }
    const allRefs = new Set(valid.flatMap((a) => [...a.tree.referenced]));
    const root = valid.find((a) => !allRefs.has(a.name.toLowerCase())) || valid[0];
    progress(`Building ${root.name}`);
    await tick();
    const embedded = readEmbeddedMeshes(root.c);
    const info = readInstanceInfo(root.c);
    const items = [];
    const qty = new Map();
    let missing = 0, fromFiles = 0;
    for (const inst of root.tree.instances) {
      if (inst.kind === 'assembly') { items.push({ ...inst, id: inst.path, group: true }); continue; }
      const key = baseName(inst.file).toLowerCase();
      const pf = parts.get(key);
      let mesh = null, props = [], material = null, source = '', partColor = null;
      if (pf) {
        const r = partFromFile(pf);
        mesh = r.mesh; props = r.props; material = r.material; partColor = r.color; source = 'Part file';
        if (mesh) fromFiles++;
      }
      if (!mesh && embedded.has(inst.partName)) { mesh = embedded.get(inst.partName); source = 'Stored in the assembly'; }
      if (!mesh) { missing++; continue; }
      // repeat instances carry no record of their own: fall back to the part file, then to instance 1
      const mine = info.get(inst.compKey);
      const first = info.get(`${inst.partName}-1`);
      const swColor = mine?.color || partColor || first?.color || null;
      const desc = mine?.description || first?.description;
      if (!props.length && desc) props = [['Description', desc]];
      qty.set(inst.partName, (qty.get(inst.partName) || 0) + 1);
      items.push({ ...inst, id: inst.path, geometryKey: pf && source === 'Part file' ? 'file:' + key : 'emb:' + inst.partName, mesh, props, material, swColor, source, fileName: baseName(inst.file) });
    }
    for (const it of items) if (!it.group) it.qty = qty.get(it.partName);
    if (missing) notes.push(`${missing} component${missing > 1 ? 's' : ''} had no stored shape. Add ${missing > 1 ? 'their' : 'its'} .SLDPRT file${missing > 1 ? 's' : ''} to see ${missing > 1 ? 'them' : 'it'}.`);
    // mates: point each mated face or plane at the component it belongs to (top level first)
    let mates = [];
    try {
      const byComp = new Map();
      for (const it of items) if (!it.group && it.compKey && (!byComp.has(it.compKey) || it.depth < byComp.get(it.compKey).depth)) byComp.set(it.compKey, it);
      mates = readMates(root.c).map((m) => ({
        ...m, ents: m.ents.map((e) => ({ ...e, itemId: e.comp ? byComp.get(e.comp)?.id || null : null })),
      })).filter((m) => m.ents.some((e) => e.itemId));
    } catch (e) { console.warn('mates', e); }
    return {
      kind: 'assembly',
      mates,
      title: stem(root.name),
      fileName: root.name,
      items,
      notes,
      props: readProperties(root.c),
      preview: root.c.get('PreviewPNG'),
      stats: { instances: items.filter((i) => !i.group).length, unique: qty.size, fromFiles },
    };
  }

  // parts only: one part, or several laid out in a row
  const items = [];
  let x = 0;
  const list = [...parts.values()];
  for (const d of list) {
    progress(`Building ${d.name}`);
    await tick();
    const r = partFromFile(d);
    if (!r.mesh) {
      notes.push(`${d.name} was saved without display data. Open it in SOLIDWORKS, save it, then try again.`);
      continue;
    }
    const w = r.mesh.max[0] - r.mesh.min[0];
    const gap = list.length > 1 ? Math.max(w, 0.005) * 0.25 : 0;
    const tx = list.length > 1 ? x - r.mesh.min[0] : 0;
    x += w + gap;
    const name = stem(d.name);
    items.push({
      kind: 'part', id: name, label: name, path: name, depth: 0, partName: name, fileName: d.name,
      matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, 0, 0, 1],
      mesh: r.mesh, props: r.props, material: r.material, swColor: r.color, source: 'Part file', geometryKey: 'file:' + d.name.toLowerCase(), qty: 1,
    });
  }
  const first = list[0];
  return {
    kind: items.length > 1 ? 'parts' : 'part',
    title: items.length > 1 ? `${items.length} parts` : stem(first.name),
    fileName: first.name,
    items,
    notes,
    props: items.length === 1 ? items[0].props : [],
    preview: first.c.get('PreviewPNG'),
    stats: { instances: items.length, unique: items.length, fromFiles: items.length },
  };
}
