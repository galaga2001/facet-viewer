import { unzipSync } from 'fflate';
import * as THREE from 'three';
import { Viewer } from './viewer.js';
import { buildModel, isSolidWorksName, baseName } from './swfile.js';
import { toSTL, to3MF, toSTEP } from './export.js';
import { PlateEditor } from './plate.js';
import { buildOtherModel, isOtherName } from './formats.js';

const $ = (id) => document.getElementById(id);
const APP_VERSION = 'v36'; // keep in step with VERSION in sw.js (shown on the Recent sheet)
// inside the App Store app (Capacitor shell, ios/): native share sheet for saving, no service worker
const NATIVE = !!window.Capacitor?.isNativePlatform?.();
const PALETTE = ['#9aa9b8', '#c8b596', '#8fb4a2', '#b7a2c6', '#d29d89', '#a6c0da', '#c6c18c', '#9cc3c1', '#c9a2ae', '#aeb99d', '#d0b27c', '#8ea4c8'];
const DEFAULT_PART = '#aab5c0';
// stored as base64 text because the host only serves text and web media types
const SAMPLE = { url: 'samples/TR-A-000_Tricorder.b64.txt', name: 'TR-A-000_Tricorder.SLDASM' };

const cssVar = (n, fb) => getComputedStyle(document.documentElement).getPropertyValue(n).trim() || fb;
const viewer = new Viewer($('stage'), {
  selectColor: cssVar('--select', '#e8a317'),
  cutColor: cssVar('--cut', '#c8553d'),
  accent: cssVar('--accent', '#2b59c3'),
  onTap: (id, dbl, x, y) => {
    if (tool === 'measure') return measureTap(x, y);
    if (dbl) { id ? viewer.zoomTo(id) : viewer.fitAll(); if (id) select(id); return; }
    select(id);
  },
});
window.facetViewer = viewer; // handy for debugging from the browser console
// iOS sends a click ~0-300 ms after a tap lifts, aimed at whatever is under the finger by then. A tap on the
// model opens the part card, so that late click could land on Isolate/Hide/... in the card. Swallow it.
document.addEventListener('click', (e) => {
  const t = viewer.lastTapAt;
  if (!t || e.target === viewer.renderer.domElement) return;
  if (performance.now() - t.t < 600 && Math.hypot(e.clientX - t.x, e.clientY - t.y) < 40) {
    e.preventDefault();
    e.stopPropagation();
    viewer.lastTapAt = null;
  }
}, true);
const syncEdges = () => {
  viewer.setEdgeColor(cssVar('--edge', '#1b242d'));
  viewer.setGridColor(cssVar('--grid-line', '#3b4a5a'));
};
syncEdges();
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', syncEdges);
new MutationObserver(syncEdges).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

let model = null;
let selected = null;
let selectedIds = [];
let colorMode = 'sw';
let tool = null;
let layout = null;
const byId = new Map();

// ---------- helpers ----------
let toastTimer = 0;
function toast(msg, ms = 4200) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}
function busy(text) {
  $('busy').hidden = !text;
  if (text) $('busyText').textContent = text;
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const prop = (it, name) => (it.props || []).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1] || '';
const partNoOf = (it) => prop(it, 'PartNo') || prop(it, 'Part Number') || prop(it, 'PartNumber');
// length units for everything the app shows (measure, sizes, section depth, grid, move snap), remembered on this device.
// f: units per metre; d: decimals below t[0], below t[1], above (measurements; sizes show one fewer)
const UNITS = {
  mm: { f: 1000, d: [3, 2, 1], t: [100, 1000] },
  cm: { f: 100, d: [3, 2, 1], t: [10, 100] },
  m: { f: 1, d: [4, 3, 2], t: [1, 10] },
  in: { f: 1 / 0.0254, d: [4, 3, 2], t: [10, 100] },
  ft: { f: 1 / 0.3048, d: [4, 3, 2], t: [1, 10] },
};
let unit = 'mm';
try { const u = localStorage.getItem('facet.units'); if (UNITS[u]) unit = u; } catch (e) { /* storage blocked */ }
const imperial = () => unit === 'in' || unit === 'ft';
const places = (a, less = 0) => {
  const u = UNITS[unit];
  return Math.max(0, (a >= u.t[1] ? u.d[2] : a >= u.t[0] ? u.d[1] : u.d[0]) - less);
};
// a size or position, signed, without the unit (e.g. "25.40")
const num = (m) => {
  const v = m * UNITS[unit].f;
  return v.toFixed(places(Math.abs(v), 1));
};
// a measured length, always positive, with the unit (e.g. "25.400 mm", "1.0000 in")
const len = (m) => {
  const v = Math.abs(m) * UNITS[unit].f;
  return `${v.toFixed(places(v))} ${unit}`;
};

// ---------- open ----------
async function entriesFromFiles(fileList) {
  const out = [];
  for (const f of fileList) {
    const bytes = new Uint8Array(await f.arrayBuffer());
    if (/\.zip$/i.test(f.name)) {
      const z = unzipSync(bytes, { filter: (fi) => (isSolidWorksName(fi.name) || isOtherName(fi.name)) && !fi.name.startsWith('__MACOSX') });
      for (const [n, b] of Object.entries(z)) out.push({ name: baseName(n), bytes: b });
      if (!Object.keys(z).length) toast(`${f.name} has no parts, assemblies or 3D files inside.`);
    } else out.push({ name: f.name, bytes });
  }
  return out;
}

let openSeq = 0; // the newest open wins (e.g. a file handed over by the Files app while the sample still loads)
async function open(entries, { save = true, sample = false } = {}) {
  const seq = ++openSeq;
  busy('Reading files');
  let m;
  try {
    // SOLIDWORKS files are read natively; STL/OBJ/3MF/STEP/IGES go through formats.js
    const sw = entries.filter((e) => isSolidWorksName(e.name) || /\.sld(prt|asm)$/i.test(e.name));
    const other = entries.filter((e) => !sw.includes(e));
    if (sw.length) {
      m = await buildModel(sw, (t) => busy(t));
      if (other.length) m.notes.push(`Open ${other.length === 1 ? other[0].name : 'the other files'} on ${other.length === 1 ? 'its' : 'their'} own to view ${other.length === 1 ? 'it' : 'them'}.`);
    } else {
      m = await buildOtherModel(other, (t) => busy(t));
    }
  } catch (err) {
    console.error(err);
    if (seq !== openSeq) return;
    busy(null);
    toast('Something went wrong reading those files. Try opening them again.');
    return;
  }
  if (seq !== openSeq) return; // something newer was opened meanwhile
  busy(null);
  if (!m.items.length) {
    toast(m.notes[0] || 'Nothing to show in those files.');
    return;
  }
  show(m, { sample });
  if (m.notes.length) toast(m.notes.join(' '), 6500);
  if (save && !sample) saveRecent(entries, m).catch(() => {});
}

// put a built model on screen; parent = the assembly a single part was opened from
function show(m, { sample = false, parent = null } = {}) {
  setTool(null);
  closeSheets();
  model = m;
  model.sample = sample;
  model.parent = parent;
  // two colour sets: the SOLIDWORKS appearance colours, and one distinct colour per part
  const colorOf = new Map();
  for (const it of m.items) {
    if (it.group || it.partColor) continue;
    if (m.kind === 'part') it.partColor = it.material?.color || DEFAULT_PART;
    else {
      if (!colorOf.has(it.partName)) colorOf.set(it.partName, PALETTE[colorOf.size % PALETTE.length]);
      it.partColor = colorOf.get(it.partName);
    }
  }
  const hasSw = m.items.some((it) => it.swColor);
  colorMode = hasSw ? 'sw' : 'part';
  for (const it of m.items) if (!it.group) it.color = shownColor(it);
  syncColorButtons(hasSw);
  syncFinish();
  byId.clear();
  m.items.forEach((it) => byId.set(it.id, it));
  const drawn = m.items.filter((it) => !it.group);
  const { triangles } = viewer.load(drawn);
  for (const it of drawn) if (it.hidden) viewer.setHidden(it.id, true);
  m.triangles = triangles;
  selected = null;
  selectedIds = [];
  syncExplodeUI();
  renderHeader();
  renderTree();
  renderInfo();
  updateResetChip();
}

// open one part of the assembly on its own, in its own coordinates (like opening the .SLDPRT)
function openPart(it) {
  if (!it || it.group) return;
  const part = {
    ...it, id: it.partName, label: it.partName, path: it.partName, depth: 0, qty: 1, hidden: false,
    matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  };
  show({
    kind: 'part', title: it.partName, fileName: it.fileName, items: [part], notes: [], props: it.props, preview: null,
    stats: { instances: 1, unique: 1, fromFiles: it.source === 'Part file' ? 1 : 0 },
  }, { parent: model });
}
$('backBtn').onclick = () => { if (model?.parent) show(model.parent, { sample: model.parent.sample, parent: model.parent.parent }); };

function renderHeader() {
  $('backBtn').hidden = !model.parent;
  if (model.parent) $('backLabel').textContent = model.parent.title;
  $('docKind').textContent = model.parent ? 'Part from assembly' : model.sample ? 'Sample assembly' : model.kindLabel ? model.kindLabel : model.kind === 'assembly' ? 'Assembly' : model.kind === 'parts' ? 'Parts' : 'Part';
  $('docTitle').textContent = model.title;
  const s = model.stats;
  $('docMeta').textContent = model.kind === 'assembly'
    ? `${s.instances} components · ${s.unique} unique parts`
    : `${model.triangles.toLocaleString()} triangles`;
  document.title = `${model.title} · Facet`;
}

// ---------- colours ----------
const shownColor = (it) => (colorMode === 'sw' && it.swColor ? it.swColor : it.partColor);
function applyColors() {
  for (const it of model.items) {
    if (it.group) continue;
    it.color = shownColor(it);
    viewer.setColor(it.id, it.color);
  }
  syncFinish();
  renderTree();
  if (!$('bomSheet').hidden) renderBom();
}
function syncColorButtons(hasSw) {
  $('colSw').disabled = !hasSw;
  $('colSw').setAttribute('aria-pressed', String(colorMode === 'sw'));
  $('colPart').setAttribute('aria-pressed', String(colorMode === 'part'));
}
$('colSw').onclick = () => { if (!model) return; colorMode = 'sw'; syncColorButtons(true); applyColors(); };
$('colPart').onclick = () => { if (!model) return; colorMode = 'part'; syncColorButtons(!$('colSw').disabled); applyColors(); };
// backdrop (grid floor / plain / blueprint) and origin planes, remembered on this device
const pref = (k, fb) => { try { return localStorage.getItem(k) ?? fb; } catch (e) { return fb; } };
const savePref = (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* storage blocked */ } };
// finishes (metal, gloss, see-through) go with the file's own colours; "one per part" is always plain
function syncFinish() {
  const real = pref('facet.finish', 'real') !== 'plain';
  const has = !!model?.items.some((it) => it.finish || it.clear || it.faceLooks?.some((l) => l.finish || l.clear));
  const usable = has && colorMode === 'sw';
  viewer.setFinishes(real && usable, colorMode === 'sw');
  $('finReal').disabled = !usable;
  $('finReal').setAttribute('aria-pressed', String(real && usable));
  $('finPlain').setAttribute('aria-pressed', String(!(real && usable)));
}
$('finReal').onclick = () => { savePref('facet.finish', 'real'); syncFinish(); };
$('finPlain').onclick = () => { savePref('facet.finish', 'plain'); syncFinish(); };
function setLook(look) {
  viewer.setLook(look);
  document.documentElement.dataset.look = look;
  for (const b of document.querySelectorAll('[data-look]')) b.setAttribute('aria-pressed', String(b.dataset.look === look));
  savePref('facet.look', look);
}
function setPlanes(on) {
  viewer.setPlanesVisible(on);
  $('planesOn').setAttribute('aria-pressed', String(on));
  $('planesOff').setAttribute('aria-pressed', String(!on));
  savePref('facet.planes', on ? '1' : '0');
}
for (const b of document.querySelectorAll('[data-look]')) b.onclick = () => setLook(b.dataset.look);
$('planesOn').onclick = () => setPlanes(true);
$('planesOff').onclick = () => setPlanes(false);
const fmtGrid = (s) => {
  if (imperial()) {
    const v = +(s / 0.0254).toPrecision(1);
    return v >= 12 && unit === 'ft' ? `${+(v / 12).toPrecision(3)} ft` : `${v} in`;
  }
  const v = +(s * 1000).toPrecision(1);
  return v >= 1000 ? `${v / 1000} m` : v >= 10 && unit === 'cm' ? `${v / 10} cm` : `${v} mm`;
};
viewer.onGrid = (s) => { $('gridLabel').textContent = `Grid ${fmtGrid(s)}`; };
setLook(pref('facet.look', 'grid'));
setPlanes(pref('facet.planes', '0') === '1');
function syncTriad() {
  const b = $('triadBox').getBoundingClientRect(), s = $('stage').getBoundingClientRect();
  viewer.setTriadRect({ x: b.left - s.left, y: b.top - s.top, size: b.width });
}

$('edgeOn').onclick = () => { viewer.setEdgesVisible(true); $('edgeOn').setAttribute('aria-pressed', 'true'); $('edgeOff').setAttribute('aria-pressed', 'false'); };
$('edgeOff').onclick = () => { viewer.setEdgesVisible(false); $('edgeOn').setAttribute('aria-pressed', 'false'); $('edgeOff').setAttribute('aria-pressed', 'true'); };

// ---------- selection & info ----------
function select(id, { fly = false, fromTree = false, all = false } = {}) {
  const it = id ? byId.get(id) : null;
  if (!it || it.group) { selected = null; selectedIds = []; }
  else {
    selected = id;
    selectedIds = all ? model.items.filter((x) => !x.group && x.partName === it.partName).map((x) => x.id) : [id];
  }
  viewer.setSelected(selectedIds);
  if (fly && selected) viewer.zoomTo(selected);
  if (tool === 'move') { moveGroup = null; startMoveTool(); }
  renderInfo();
  markTreeSelection(fromTree);
  markBomSelection();
  if (!$('exportSheet').hidden && model) {
    // Export docked beside the model: picking another part changes what "This part" means
    if (!selected && exp.scope === 'part') exp.scope = 'model';
    pendingFile = null;
    syncExportUI();
  }
}

function renderInfo() {
  const card = $('infoCard');
  const it = selected && byId.get(selected);
  // while moving a part on a phone, the move panel replaces the card
  if (!it || (tool === 'move' && layout === 'phone')) { card.hidden = true; updateViewShift(); return; }
  $('openPartBtn').hidden = model.kind !== 'assembly';
  const v = viewer.items.get(it.id);
  const size = [0, 1, 2].map((a) => num(it.mesh.max[a] - it.mesh.min[a]));
  const partNo = partNoOf(it);
  const desc = prop(it, 'Description');
  const shown = new Set(['partno', 'part number', 'partnumber', 'description']);
  const extra = (it.props || []).filter(([k]) => !shown.has(k.toLowerCase()));
  const rows = [];
  if (partNo) rows.push(['Part no.', partNo]);
  if (it.material) rows.push(['SW material', it.material.name]);
  rows.push(['Size', `${size[0]} × ${size[1]} × ${size[2]} ${unit}`]);
  if (model.kind === 'assembly') rows.push(['Qty here', String(it.qty || 1)]);
  for (const [k, val] of extra) rows.push([k, val]);
  if (it.swColor) rows.push(['Color', it.swColor.toUpperCase()]);
  if (it.finish) rows.push(['Finish', it.finish.label]);
  if (it.faceLooks) rows.push(['Other faces', [...new Set(it.faceLooks.map((l) => l.finish?.label || l.color.toUpperCase()))].slice(0, 4).join(', ')]);
  if (it.clear > 0.01) rows.push(['See-through', `${Math.round(it.clear * 100)}%`]);
  rows.push(['Triangles', it.mesh.triangles.toLocaleString()]);
  rows.push(['Shape from', it.source]);
  $('infoSummary').textContent = partNo ? `${partNo} · ${size.join(' × ')} ${unit}` : `${size.join(' × ')} ${unit}`;
  $('infoKind').textContent = model.kind === 'assembly' ? (selectedIds.length > 1 ? `Component × ${selectedIds.length}` : 'Component') : 'Part';
  $('infoTitle').textContent = selectedIds.length > 1 ? it.partName : it.label;
  $('infoDesc').textContent = desc;
  $('infoDesc').hidden = !desc;
  $('infoRows').innerHTML = rows.map(([k, val]) => `<dt>${esc(k)}</dt><dd>${esc(val)}</dd>`).join('');
  $('ghostBtn').setAttribute('aria-pressed', String(!!v?.ghost));
  $('ghostBtn').querySelector('span').textContent = v?.ghost ? 'Solid' : 'See-through';
  $('hideBtn').querySelector('span').textContent = v?.hidden ? 'Show' : 'Hide';
  card.style.setProperty('--part-color', it.color || '#aab5c0');
  card.hidden = false;
  updateViewShift();
}
$('infoMore').addEventListener('toggle', updateViewShift);
// While a finger is on the model (orbit, pinch, drag), the floating card and the plate's buttons fade
// back so the model is in full view; they return when the finger lifts. A quick tap doesn't flicker them.
function fadeWhileTouching(surface, target, cls, only = null) {
  let timer = 0;
  const down = new Set();
  // capture phase: the plate stops a grabbed part's touch before it reaches the canvas
  surface.addEventListener('pointerdown', (e) => {
    if (only && e.target !== only) return;
    down.add(e.pointerId);
    clearTimeout(timer);
    timer = setTimeout(() => { if (down.size) target().classList.add(cls); }, 140);
  }, true);
  const up = (e) => {
    down.delete(e.pointerId);
    if (!down.size) { clearTimeout(timer); target().classList.remove(cls); }
  };
  for (const t of ['pointerup', 'pointercancel']) window.addEventListener(t, up, true);
}
fadeWhileTouching($('stage'), () => $('infoCard'), 'dim');
fadeWhileTouching($('plateBlock'), () => $('plateBlock'), 'busy', $('plateCv'));

// phone layout: slide the picture up so the model stays centred above the card and tool panel
function updateViewShift() {
  if (layout !== 'phone') { viewer.setViewShift(0); return; }
  let top = Infinity;
  for (const id of ['infoCard', 'toolPanel']) {
    const el = $(id);
    if (!el.hidden) top = Math.min(top, el.getBoundingClientRect().top);
  }
  const s = $('stage').getBoundingClientRect();
  viewer.setViewShift(top === Infinity ? 0 : (s.bottom - top - 80) / 2);
}

function updateResetChip() {
  const any = [...viewer.items.values()].some((i) => i.hidden || i.ghost);
  $('resetChip').hidden = !any;
}

$('infoClose').onclick = () => select(null);
$('zoomBtn').onclick = () => selected && viewer.frame(viewer.box(selectedIds));
$('hideBtn').onclick = () => {
  if (!selected) return;
  const hide = !viewer.items.get(selected).hidden;
  for (const id of selectedIds) viewer.setHidden(id, hide);
  if (hide) select(null); else renderInfo();
  refreshTreeRow();
  updateResetChip();
};
$('isolateBtn').onclick = () => {
  if (!selected) return;
  viewer.isolate(selectedIds);
  viewer.frame(viewer.box(selectedIds));
  renderInfo();
  renderTree();
  updateResetChip();
};
$('ghostBtn').onclick = () => {
  if (!selected) return;
  const ghost = !viewer.items.get(selected).ghost;
  for (const id of selectedIds) viewer.setGhost(id, ghost);
  renderInfo();
  updateResetChip();
};
$('moveBtn').onclick = () => { if (selected) setTool('move'); };
$('openPartBtn').onclick = () => { if (selected) openPart(byId.get(selected)); };
$('exportBtn').onclick = () => openExport('part');

$('resetChip').onclick = () => {
  viewer.showAll();
  renderTree();
  renderInfo();
  updateResetChip();
  viewer.fitAll();
};

// ---------- tree ----------
function renderTree() {
  if (!model) return;
  const q = $('partSearch').value.trim().toLowerCase();
  const list = $('partList');
  const sel = new Set(selectedIds);
  const rows = [];
  for (const it of model.items) {
    const desc = it.group ? 'Subassembly' : prop(it, 'Description');
    const hay = `${it.label} ${desc} ${partNoOf(it)}`.toLowerCase();
    if (q && !hay.includes(q)) continue;
    const v = viewer.items.get(it.id);
    const hidden = v?.hidden;
    rows.push(`<li class="row${it.group ? ' group' : ''}${hidden ? ' off' : ''}${sel.has(it.id) ? ' sel' : ''}" data-id="${esc(it.id)}" style="--depth:${q ? 0 : it.depth}">
      ${it.group ? '<span class="swatch grp"></span>' : `<span class="swatch" style="background:${it.color}"></span>`}
      <button class="row-main" type="button"><span class="row-name">${esc(it.label)}</span>${desc ? `<span class="row-desc">${esc(desc)}</span>` : ''}</button>
      ${it.group ? '' : `<button class="eye" type="button" aria-label="${hidden ? 'Show' : 'Hide'} ${esc(it.label)}" aria-pressed="${!hidden}">${hidden ? EYE_OFF : EYE}</button>`}
    </li>`);
  }
  list.innerHTML = rows.join('') || '<li class="empty">No parts match that search.</li>';
  $('partCount').textContent = model.kind === 'assembly' ? `${model.stats.instances} components` : `${model.items.length} part${model.items.length > 1 ? 's' : ''}`;
}
function refreshTreeRow() { if (!$('partsSheet').hidden) renderTree(); }
function markTreeSelection(fromTree) {
  if ($('partsSheet').hidden) return;
  const sel = new Set(selectedIds);
  for (const li of $('partList').querySelectorAll('.row')) li.classList.toggle('sel', sel.has(li.dataset.id));
  if (!fromTree && selected) $('partList').querySelector(`.row[data-id="${CSS.escape(selected)}"]`)?.scrollIntoView({ block: 'nearest' });
}
$('partList').addEventListener('click', (e) => {
  const li = e.target.closest('.row');
  if (!li) return;
  const id = li.dataset.id;
  if (e.target.closest('.eye')) {
    const v = viewer.items.get(id);
    viewer.setHidden(id, !v.hidden);
    if (!v.hidden && selected === id) renderInfo();
    if (v.hidden && selected === id) select(null);
    renderTree();
    updateResetChip();
    return;
  }
  const it = byId.get(id);
  // while moving, tapping a subassembly in the list moves that whole subassembly
  if (it.group) {
    if (tool === 'move') { moveScope = 'sub'; moveGroup = it; startMoveTool(); }
    return;
  }
  if (viewer.items.get(id).hidden) { viewer.setHidden(id, false); updateResetChip(); renderTree(); }
  if (tool === 'measure') setTool(null);
  select(id, { fromTree: true });
  if (layout === 'phone') closeSheets();
});
$('partSearch').addEventListener('input', renderTree);

// ---------- bill of materials ----------
function bomRows() {
  const groups = new Map();
  for (const it of model.items) {
    if (it.group || it.excludeFromBOM) continue;
    if (!groups.has(it.partName)) groups.set(it.partName, { it, ids: [] });
    groups.get(it.partName).ids.push(it.id);
  }
  return [...groups.values()].map((g, i) => ({
    n: i + 1,
    partName: g.it.partName,
    partNo: partNoOf(g.it),
    desc: prop(g.it, 'Description'),
    material: prop(g.it, 'Material') || g.it.material?.name || '',
    qty: g.ids.length,
    first: g.ids[0],
    color: g.it.color,
  }));
}
function renderBom() {
  if (!model) return;
  const rows = bomRows();
  $('bomCount').textContent = `${rows.length} unique part${rows.length === 1 ? '' : 's'} · ${rows.reduce((s, r) => s + r.qty, 0)} total`;
  $('bomBody').innerHTML = rows.map((r) => `<tr data-id="${esc(r.first)}" data-part="${esc(r.partName)}">
    <td class="n">${r.n}</td>
    <td><div class="bom-name"><span class="swatch" style="background:${r.color}"></span><span class="pn">${esc(r.partNo || r.partName)}</span></div>
      ${r.partNo && r.partNo !== r.partName ? `<div class="desc">${esc(r.partName)}</div>` : ''}
      ${r.desc ? `<div class="desc">${esc(r.desc)}</div>` : ''}</td>
    <td class="q">${r.qty}</td>
    <td class="mat">${esc(r.material)}</td>
  </tr>`).join('');
  markBomSelection();
}
function markBomSelection() {
  if ($('bomSheet').hidden) return;
  const part = selected && byId.get(selected)?.partName;
  for (const tr of $('bomBody').querySelectorAll('tr')) {
    const on = tr.dataset.part === part;
    tr.classList.toggle('sel', on);
    // docked beside the model: a part tapped there scrolls its row into view
    if (on && layout !== 'phone') tr.scrollIntoView({ block: 'nearest' });
  }
}
$('bomBody').addEventListener('click', (e) => {
  const tr = e.target.closest('tr');
  if (!tr) return;
  if (tool === 'measure') setTool(null);
  for (const id of model.items.filter((x) => x.partName === tr.dataset.part).map((x) => x.id)) {
    if (viewer.items.get(id)?.hidden) viewer.setHidden(id, false);
  }
  updateResetChip();
  select(tr.dataset.id, { all: true });
  if (layout === 'phone') closeSheets();
});
function bomCsv() {
  const q = (s) => `"${String(s).replace(/"/g, '""')}"`;
  return ['Item,Part number,Name,Description,Material,Qty']
    .concat(bomRows().map((r) => [r.n, q(r.partNo), q(r.partName), q(r.desc), q(r.material), r.qty].join(',')))
    .join('\r\n');
}
// Saving a file only works on the hosted app (claude.ai blocks downloads): share sheet on iPhone, download elsewhere
const topLevel = (() => { try { return window.top === window.self; } catch (e) { return false; } })();
$('bomSave').hidden = !topLevel;
$('bomSave').onclick = () => {
  if (!model) return;
  saveFile(new File([bomCsv()], `${model.title} BOM.csv`, { type: 'text/csv' }));
};
$('bomCopy').onclick = () => {
  if (!model) return;
  const csv = bomCsv();
  const done = () => toast('Bill of materials copied. Paste it into Excel, Numbers or Google Sheets.');
  const fallback = () => {
    const ta = $('bomText');
    ta.value = csv;
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ok ? done() : toast(NATIVE ? "Couldn't copy. Use Save CSV instead." : "Couldn't copy here. Try again from Safari.");
  };
  try { navigator.clipboard.writeText(csv).then(done, fallback); } catch (e) { fallback(); }
};

// ---------- sheets ----------
// On an open foldable (or any wide screen) these take the pane's screen and leave the model on the other
const DOCKABLE = ['bomSheet', 'libSheet', 'exportSheet'];
const relayout = () => (window.facetRelayout ? window.facetRelayout() : window.facetPlacePlate?.());
function openSheet(id) {
  closeSheets(false);
  $(id).hidden = false;
  $('scrim').hidden = false;
  document.querySelector(`[data-sheet="${id}"]`)?.setAttribute('aria-expanded', 'true');
  relayout();
}
function closeSheets(again = true) {
  for (const s of document.querySelectorAll('.sheet')) if (!(s.id === 'partsSheet' && layout !== 'phone')) s.hidden = true;
  $('scrim').hidden = true;
  for (const b of document.querySelectorAll('[data-sheet]')) b.setAttribute('aria-expanded', 'false');
  markTreeSelection(false);
  if (again) relayout();
}
$('scrim').onclick = closeSheets;
for (const b of document.querySelectorAll('[data-close]')) b.onclick = closeSheets;
$('partsBtn').onclick = () => {
  if (naturalLayout !== 'phone') return setPaneOpen(true); // wide screen with the list hidden: dock it again
  if (!$('partsSheet').hidden) return closeSheets();
  renderTree();
  openSheet('partsSheet');
  markTreeSelection(false);
};
$('bomBtn').onclick = () => {
  if (!$('bomSheet').hidden) return closeSheets();
  openSheet('bomSheet');
  renderBom();
};
$('libBtn').onclick = async () => {
  if (!$('libSheet').hidden) return closeSheets();
  await renderLibrary();
  openSheet('libSheet');
};
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { closeSheets(); setTool(null); select(null); }
  if (e.target.matches('input, textarea')) return;
  if (e.key === 'f') viewer.fitAll();
});

// ---------- tools: views, measure, section, explode ----------
const TOOL_TITLES = { views: 'Views', measure: 'Measure', section: 'Section view', explode: 'Exploded view', move: 'Move' };
function setTool(name) {
  if (name && name === tool) name = null;
  if (tool === 'measure') { measure = []; viewer.clearMeasure(); $('mLabel').hidden = true; }
  if (tool === 'section' && name !== 'section') viewer.setSection(null);
  if (tool === 'move' && name !== 'move') { viewer.endMove(); moveGroup = null; viewer.setSelected(selectedIds); tool = null; renderInfo(); }
  tool = name;
  syncToolButtons();
  const panel = $('toolPanel');
  if (!tool) {
    panel.hidden = true;
    updateToolHeight();
    updateViewShift();
    return;
  }
  for (const p of panel.querySelectorAll('[data-pane]')) p.hidden = p.dataset.pane !== tool;
  $('tpTitle').textContent = TOOL_TITLES[tool];
  panel.hidden = false;
  if (layout === 'phone') closeSheets();
  if (tool === 'measure') {
    if (viewer.explodeT > 0) setExplode(0);
    select(null);
    measure = [];
    renderMeasure();
  }
  if (tool === 'section') applySection();
  if (tool === 'explode') syncExplodeUI();
  if (tool === 'move') {
    startMoveTool();
    renderInfo();
  }
  updateToolHeight();
  updateViewShift();
}

// move / rotate
let moveMode = 'translate';
let moveScope = 'part'; // what moves: 'part' (the selection), 'sub' (a subassembly), 'all' (every part together)
let moveGroup = null; // the subassembly picked in the parts list; otherwise the selected part's own
const drawnParts = () => model.items.filter((x) => !x.group);
// the innermost subassembly that holds a part
function groupOf(it) {
  let best = null;
  for (const g of model.items) if (g.group && it.path.startsWith(`${g.path}/`) && (!best || g.path.length > best.path.length)) best = g;
  return best;
}
function moveSub() {
  if (moveGroup) return moveGroup;
  const it = selected && byId.get(selected);
  const g = it && groupOf(it);
  // a subassembly that is the whole model is the same as "whole assembly"
  return g && drawnParts().some((x) => !x.path.startsWith(`${g.path}/`)) ? g : null;
}
function moveTargets() {
  if (!model) return [];
  if (moveScope === 'all') return drawnParts().map((x) => x.id);
  const g = moveScope === 'sub' && moveSub();
  if (g) return drawnParts().filter((x) => x.path.startsWith(`${g.path}/`)).map((x) => x.id);
  return selectedIds;
}
function startMoveTool() {
  const ids = moveTargets();
  if (ids.length) viewer.startMove(ids, moveMode); else viewer.endMove();
  // show what is about to move: the subassembly glows; the whole model needs no glow
  viewer.setSelected(moveScope === 'sub' && moveSub() ? ids : selectedIds);
  syncMoveUI();
}
function syncMoveUI() {
  for (const b of document.querySelectorAll('[data-move]')) b.setAttribute('aria-pressed', String(b.dataset.move === moveMode));
  $('snapSeg').hidden = moveMode !== 'translate';
  $('rotNote').hidden = moveMode !== 'rotate';
  const many = model && drawnParts().length > 1;
  const sub = many && moveSub();
  const scope = moveScope === 'sub' && !sub ? 'part' : moveScope;
  $('scopeRow').hidden = !many;
  $('scopeSub').hidden = !model?.items.some((x) => x.group);
  $('scopeSub').disabled = !sub;
  $('scopeSub').textContent = sub ? `Subassembly: ${sub.label}` : 'Subassembly';
  $('scopeAll').textContent = model?.kind === 'assembly' ? 'Whole assembly' : 'All parts';
  for (const b of document.querySelectorAll('[data-mscope]')) b.setAttribute('aria-pressed', String(b.dataset.mscope === scope));
  const it = selected && byId.get(selected);
  const how = 'drag an arrow to slide it, or a ring to turn it.';
  $('moveHint').textContent = scope === 'all'
    ? `${model?.kind === 'assembly' ? 'The whole assembly' : 'All parts'}: ${how} Parts keep their places relative to each other.`
    : scope === 'sub' ? `${sub.label} (${moveTargets().length} parts): ${how}`
      : it ? `${selectedIds.length > 1 ? `${it.partName} × ${selectedIds.length}` : it.label}: ${how}`
        : 'Tap a part to move it.';
  $('moveReset').hidden = scope === 'all';
  $('moveReset').textContent = scope === 'sub' ? 'Put this subassembly back' : 'Put this part back';
  $('moveReset').disabled = !moveTargets().some((id) => viewer.isMoved(id));
  $('moveResetAll').disabled = !viewer.anyMoved();
}
viewer.onMove = () => { $('moveReset').disabled = false; $('moveResetAll').disabled = false; };
for (const b of document.querySelectorAll('[data-mscope]')) b.onclick = () => {
  moveScope = b.dataset.mscope;
  moveGroup = null;
  startMoveTool();
};
for (const b of document.querySelectorAll('[data-move]')) b.onclick = () => { moveMode = b.dataset.move; viewer.setMoveMode(moveMode); syncMoveUI(); };
// move snap steps follow the units: 1 / 10 mm, or 0.1 / 1 in
const SNAPS = { metric: [[0.001, '1 mm'], [0.01, '10 mm']], imperial: [[0.00254, '0.1 in'], [0.0254, '1 in']] };
let snapIdx = 0; // 0 = free, 1 = fine, 2 = coarse
function syncSnap() {
  const steps = SNAPS[imperial() ? 'imperial' : 'metric'];
  viewer.setMoveSnap(snapIdx ? steps[snapIdx - 1][0] : 0);
  for (const x of document.querySelectorAll('[data-snap]')) {
    const i = Number(x.dataset.snap);
    if (i) x.textContent = steps[i - 1][1];
    x.setAttribute('aria-pressed', String(i === snapIdx));
  }
}
for (const b of document.querySelectorAll('[data-snap]')) b.onclick = () => { snapIdx = Number(b.dataset.snap); syncSnap(); };

function setUnit(u) {
  if (!UNITS[u]) return;
  unit = u;
  savePref('facet.units', u);
  for (const b of document.querySelectorAll('[data-unit]')) b.setAttribute('aria-pressed', String(b.dataset.unit === u));
  viewer.setGridBase(imperial() ? 0.0254 : 1);
  syncSnap();
  if (selected) renderInfo();
  if (tool === 'measure') renderMeasure();
  if (tool === 'section') applySection();
}
for (const b of document.querySelectorAll('[data-unit]')) b.onclick = () => setUnit(b.dataset.unit);
$('moveReset').onclick = () => { viewer.resetMoves(moveTargets()); syncMoveUI(); };
$('moveResetAll').onclick = () => { viewer.resetMoves(); syncMoveUI(); };

// ---------- export ----------
const exp = { scope: 'part', fmt: 'stl', axes: 'z' };
let pendingFile = null;
const EXPORT_NOTES = {
  stl: 'Triangle mesh in millimetres. Opens in any slicer or CAD program.',
  '3mf': 'Mesh in millimetres with part names and colors. Bambu Studio, Orca and Prusa open it directly.',
  step: 'Faceted STEP: the shape as flat triangles. SOLIDWORKS, Fusion and FreeCAD open it as a mesh-based body, not exact curved surfaces.',
};
function openExport(scope) {
  if (!model) return;
  setTool(null);
  exp.scope = scope === 'part' && selected ? 'part' : 'model';
  pendingFile = null;
  expPreviewKey = ''; // parts may have been moved or hidden since: lay the preview out again
  syncExportUI();
  openSheet('exportSheet');
}
function syncExportUI() {
  const it = selected && byId.get(selected);
  const partBtn = document.querySelector('[data-scope="part"]');
  partBtn.disabled = !it;
  for (const b of document.querySelectorAll('[data-scope]')) b.setAttribute('aria-pressed', String(b.dataset.scope === exp.scope));
  for (const b of document.querySelectorAll('[data-fmt]')) b.setAttribute('aria-pressed', String(b.dataset.fmt === exp.fmt));
  for (const b of document.querySelectorAll('[data-axes]')) b.setAttribute('aria-pressed', String(b.dataset.axes === exp.axes));
  const visible = model.items.filter((x) => !x.group && !viewer.items.get(x.id)?.hidden).length;
  $('exportSub').textContent = exp.scope === 'part' && it ? it.partName : `${model.title} · ${visible} part${visible === 1 ? '' : 's'} shown`;
  $('exportNote').textContent = EXPORT_NOTES[exp.fmt] + (exp.axes === 'z' && exp.fmt !== 'step' ? ' Turned Z-up and set on a 256 mm plate.' : '');
  $('exportGo').textContent = pendingFile ? `Save ${pendingFile.name}` : `Export ${exp.fmt.toUpperCase()}`;
  syncExportPreview();
}
// Open foldable: the other screen shows the file as it will come out (Z up, centred on the plate).
// Kept in SOLIDWORKS axes, there is no plate: the model itself stays there instead.
let expPreview = null, expPreviewKey = '';
function syncExportPreview() {
  const want = !!model && !$('exportSheet').hidden && layout !== 'phone' && exp.axes === 'z';
  $('exportStage').hidden = !want;
  if (!want) return;
  if (!expPreview) expPreview = new PlateEditor($('exportCv'), { locked: true });
  const { bodies } = exportBodies();
  const key = `${model.title}|${exp.scope}|${exp.scope === 'part' ? selected : ''}|${bodies.map((b) => b.name).join(',')}`;
  if (key !== expPreviewKey) { expPreview.show(bodies); expPreviewKey = key; }
  expPreview.draw();
  const n = bodies.length;
  $('exportTag').textContent = `${exp.fmt.toUpperCase()} · ${n === 1 && exp.scope === 'part' ? 'this part' : `${n} parts`} · Z up on a 256 mm plate`;
}
for (const b of document.querySelectorAll('[data-scope]')) b.onclick = () => { exp.scope = b.dataset.scope; pendingFile = null; syncExportUI(); };
for (const b of document.querySelectorAll('[data-fmt]')) b.onclick = () => {
  exp.fmt = b.dataset.fmt;
  exp.axes = exp.fmt === 'step' ? 'sw' : 'z'; // CAD keeps its own axes; slicers want Z up
  pendingFile = null;
  syncExportUI();
};
for (const b of document.querySelectorAll('[data-axes]')) b.onclick = () => { exp.axes = b.dataset.axes; pendingFile = null; syncExportUI(); };
$('exportModelBtn').onclick = () => openExport('model');

function exportBodies(scope = exp.scope) {
  if (scope === 'part' && selected) {
    const it = byId.get(selected);
    // the part on its own, in its own coordinates
    return { name: it.partName, bodies: [{ name: it.partName, color: it.color, mesh: it.mesh, matrix: new THREE.Matrix4() }] };
  }
  const bodies = model.items
    .filter((x) => !x.group && !viewer.items.get(x.id)?.hidden)
    .map((x) => ({ name: x.label, color: x.color, mesh: x.mesh, matrix: viewer.worldMatrix(x.id) }));
  return { name: model.title, bodies };
}
// ---------- print (slices on the paired home PC: bridge/bridge_server.py) ----------
const BRIDGE_KEY = 'facet.bridge';
const pr = { scope: 'part', sup: '0', presets: null, status: null };
const bridge = () => { try { return JSON.parse(localStorage.getItem(BRIDGE_KEY)); } catch (e) { return null; } };
async function bridgeCall(path, { method = 'GET', body, type } = {}) {
  const b = bridge();
  if (!b) throw new Error('not paired');
  const headers = { Authorization: `Bearer ${b.token}` };
  if (type) headers['Content-Type'] = type;
  let res;
  try {
    res = await fetch(b.url + path, { method, body, headers, cache: 'no-store' });
  } catch (e) {
    throw new Error(`Can't reach ${b.pc}. Is the PC on, and is Tailscale on on this phone?`);
  }
  if (res.status === 401) { localStorage.removeItem(BRIDGE_KEY); throw new Error(`${b.pc} no longer knows this phone. Pair it again.`); }
  const ct = res.headers.get('Content-Type') || '';
  const data = ct.includes('json') ? await res.json() : await res.blob();
  if (!res.ok) throw new Error(data.error || `The PC said ${res.status}.`);
  return data;
}
async function pairWith(link) {
  const m = /#pair=([\w-]+)/.exec(link || '');
  if (!m) { toast('That is not a Facet pairing link.'); return false; }
  let info;
  try {
    const b64 = m[1].replace(/-/g, '+').replace(/_/g, '/');
    info = JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)));
  } catch (e) { toast('That pairing link is damaged. Copy it again.'); return false; }
  const device = /iPhone|iPad|Android/.exec(navigator.userAgent)?.[0] || 'Browser';
  busy(`Connecting to ${info.n}…`);
  try {
    const res = await fetch(`${info.u}/api/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: info.c, device }) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'pairing refused');
    localStorage.setItem(BRIDGE_KEY, JSON.stringify({ url: info.u, token: data.token, pc: data.pc || info.n }));
    toast(`Connected to ${data.pc || info.n}.`);
    return true;
  } catch (e) {
    toast(e instanceof TypeError ? `Can't reach ${info.n}. Turn on Tailscale on this phone and try again.` : e.message, 7000);
    return false;
  } finally { busy(null); }
}
// build plate (top view; drag to move, two fingers or "Turn 90°" to turn)
const plateEd = new PlateEditor($('plateCv'), { onChange: () => { if (pr.job && plateSig() !== pr.job.sig) clearJob(); syncPlateUI(); } });
// what the active plate holds and how (a slice is only good for exactly this)
function plateSig() {
  const k = plateEd.active;
  return JSON.stringify([k, plateEd.onPlate(k).map((it) => [it.name, it.x.toFixed(2), it.y.toFixed(2), it.rot, it.tilt.elements.map((v) => v.toFixed(4))])]);
}
// the sliced plate shown below belongs to one exact layout: any change on the plate drops it
function clearJob() {
  pr.job = null;
  $('prResult').hidden = true;
  $('prSend').hidden = true;
  $('prStart').hidden = true;
}
pr.together = true;
function buildPlate(force = true) {
  const { bodies } = exportBodies(pr.scope);
  // the same thing again (sheet closed and reopened): keep where the parts were put
  const key = `${model.title}|${pr.scope}|${pr.scope === 'part' ? selected : ''}|${pr.together}|${bodies.length}`;
  if (force || key !== pr.plateKey || !plateEd.items.length) plateEd.setBodies(bodies, pr.together);
  pr.plateKey = key;
  syncPlateUI();
}
function syncPlateUI() {
  const many = exportBodies(pr.scope).bodies.length > 1;
  $('plateModeRow').hidden = !many;
  for (const x of document.querySelectorAll('[data-ptog]')) x.setAttribute('aria-pressed', String((x.dataset.ptog === '1') === pr.together));
  // plate tabs
  const counts = plateEd.counts();
  $('plateTabs').innerHTML = counts.map((n, i) => `<button type="button" data-plate="${i}" aria-pressed="${i === plateEd.active}" title="Plate ${i + 1}: ${n} part${n === 1 ? '' : 's'}">${i + 1}</button>`).join('');
  $('plateDel').hidden = plateEd.plates < 2;
  // part tools appear when a part is picked
  const it = plateEd.selected();
  $('partTools').hidden = !it;
  $('plateSpin').setAttribute('aria-pressed', String(plateEd.mode === 'rotate'));
  $('plateLay').setAttribute('aria-pressed', String(plateEd.mode === 'face'));
  const tilted = it && !it.tilt.equals(new THREE.Matrix4());
  $('plateUpright').disabled = !tilted;
  const bad = plateEd.problems();
  const off = bad.filter((p) => p.why === 'off the plate').length;
  const corner = bad.filter((p) => p.why !== 'off the plate');
  const here = counts[plateEd.active] || 0;
  const msgs = [];
  if (off) msgs.push(`${off} part${off === 1 ? '' : 's'} ${off === 1 ? 'is' : 'are'} off the plates (tap Arrange).`);
  if (corner.length) msgs.push(`${corner.length === 1 ? corner[0].it.name : `${corner.length} parts`} ${corner.length === 1 ? 'is' : 'are'} in the front-left corner the printer keeps clear.`);
  const hint = plateEd.mode === 'face' ? 'Tap the face that should sit on the plate.'
    : plateEd.mode === 'rotate' ? (it ? `Drag to turn ${it.name} · ${Math.round(it.rot)}°` : 'Tap a part, then drag to turn it.')
      : null;
  $('plateNote').textContent = hint || (msgs.length ? msgs.join(' ')
    : it ? `${it.name}${it.rot ? ` · turned ${Math.round(it.rot)}°` : ''}${tilted ? ' · re-oriented' : ''}`
      : plateEd.plates > 1 ? `Plate ${plateEd.active + 1} of ${plateEd.plates} · ${here} part${here === 1 ? '' : 's'}`
        : 'Drag a part to move it. Drag empty space to look around, pinch to zoom.');
  $('prSlice').textContent = plateEd.plates > 1 ? `Slice plate ${plateEd.active + 1}` : 'Slice on my PC';
  $('prSlice').disabled = !pr.presets || !here;
}
for (const x of document.querySelectorAll('[data-ptog]')) x.onclick = () => { pr.together = x.dataset.ptog === '1'; clearJob(); buildPlate(); };
$('plateTabs').onclick = (e) => { const b = e.target.closest('[data-plate]'); if (b) plateEd.setActive(Number(b.dataset.plate)); };
$('plateAdd').onclick = () => plateEd.addPlate();
$('plateDel').onclick = () => {
  const n = plateEd.counts()[plateEd.active];
  if (n && !confirm(`Remove plate ${plateEd.active + 1}? Its ${n} part${n === 1 ? '' : 's'} will wait beside the plates until you tap Arrange.`)) return;
  plateEd.removePlate();
};
$('plateRot').onclick = () => plateEd.rotateSelected(90);
$('plateSpin').onclick = () => plateEd.setMode('rotate');
$('plateTipX').onclick = () => plateEd.tipSelected('x');
$('plateTipY').onclick = () => plateEd.tipSelected('y');
$('plateArrange').onclick = () => plateEd.arrange();
$('plateLay').onclick = () => plateEd.setMode('face');
$('plateFlatAll').onclick = () => plateEd.layAllFlat();
$('plateUpright').onclick = () => plateEd.resetTilt();
for (const x of document.querySelectorAll('[data-pview]')) x.onclick = () => {
  plateEd.view(x.dataset.pview);
  for (const y of document.querySelectorAll('[data-pview]')) y.setAttribute('aria-pressed', String(y === x));
};
// open Duo (split / stack): the plate takes the whole other screen; closed: it sits in the sheet
function placePlate() {
  const open = !$('printSheet').hidden;
  const root = document.documentElement;
  if (open) root.dataset.printing = '1'; else delete root.dataset.printing;
  if (bridge()) root.dataset.paired = '1'; else delete root.dataset.paired;
  // opening / closing Print on a wide screen with the parts list hidden changes the layout itself
  const want = open && naturalLayout !== 'phone' && !!bridge();
  if (!layoutBusy && want && layout === 'phone') { applyLayout(); return; }
  if (!layoutBusy && !open && layout !== 'phone' && !paneOpen) { applyLayout(); return; }
  const docked = open && layout !== 'phone' && !!bridge();
  const block = $('plateBlock');
  if (docked && block.parentElement !== $('plateStage')) $('plateStage').append(block);
  if (!docked && block.parentElement !== $('printBox')) $('plateHome').after(block);
  plateEd.draw(); // the view fills its box and re-frames itself when the box changes size
}
window.facetPlacePlate = placePlate;
window.facetPlate = plateEd; // for console debugging, like window.facetViewer

async function openPrint() {
  if (!model) return;
  setTool(null);
  pr.scope = selected ? 'part' : 'model';
  clearJob();
  openSheet('printSheet');
  placePlate();
  if (bridge()) buildPlate(false);
  await syncPrint();
}
const fmtMin = (min) => { const h = Math.floor(min / 60), m = Math.round(min % 60); return h ? `${h} h ${m} min` : `${m} min`; };
function filamentOptions(printer) {
  const slots = (printer?.slots || []).filter((s) => !s.empty && s.preset);
  const cur = $('prFilament').value;
  const ams = slots.map((s) => `<option value="ams:${s.tray}">${esc(s.slot)} · ${esc(s.brand || s.type)} ${s.color ? `(${esc(colorName(s.color))})` : ''}</option>`).join('');
  const all = pr.presets.filaments.map((x) => `<option value="p:${esc(x.name)}">${esc(x.name)}</option>`).join('');
  $('prFilament').innerHTML = (ams ? `<optgroup label="Loaded in the printer">${ams}</optgroup>` : '') + `<optgroup label="All filament profiles">${all}</optgroup>`;
  // default: the loaded spool that matches the usual filament (same profile, else same type)
  const usual = pr.presets.defaults.filaments[0];
  const def = slots.find((s) => s.preset === usual) || slots.find((s) => new RegExp(`\\b${s.type}\\b`, 'i').test(usual)) || slots[0];
  $('prFilament').value = pr.filPicked && [...$('prFilament').options].some((o) => o.value === cur) ? cur
    : def ? `ams:${def.tray}` : `p:${usual}`;
}
// rough everyday colour names for AMS spools
function colorName(hex) {
  const n = parseInt(hex.slice(1), 16), r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 510, s = mx === mn ? 0 : (mx - mn) / (255 - Math.abs(mx + mn - 255));
  if (s < 0.18) return l > 0.85 ? 'white' : l < 0.15 ? 'black' : 'grey';
  let h = mx === r ? ((g - b) / (mx - mn)) % 6 : mx === g ? (b - r) / (mx - mn) + 2 : (r - g) / (mx - mn) + 4;
  h = (h * 60 + 360) % 360;
  const names = [[15, 'red'], [40, 'orange'], [70, 'yellow'], [165, 'green'], [200, 'cyan'], [255, 'blue'], [290, 'purple'], [335, 'pink'], [360, 'red']];
  return names.find(([lim]) => h < lim)[1];
}
async function syncPrint() {
  const b = bridge();
  $('pairBox').hidden = !!b;
  $('printBox').hidden = !b;
  placePlate();
  for (const x of document.querySelectorAll('[data-pscope]')) x.setAttribute('aria-pressed', String(x.dataset.pscope === pr.scope));
  document.querySelector('[data-pscope="part"]').disabled = !selected;
  for (const x of document.querySelectorAll('[data-psup]')) x.setAttribute('aria-pressed', String(x.dataset.psup === pr.sup));
  if (!b) { $('printSub').textContent = 'Not connected to a PC'; return; }
  if (!plateEd.items.length) buildPlate();
  $('printSub').textContent = `${b.pc} · checking…`;
  $('prNote').textContent = '';
  $('prSlice').disabled = !pr.presets;
  try {
    if (!pr.presets) {
      pr.presets = await bridgeCall('/api/presets');
      const opts = (list, def) => list.map((x) => `<option${x.name === def ? ' selected' : ''}>${esc(x.name)}</option>`).join('');
      const mineFirst = (l) => [...l.filter((x) => x.mine), ...l.filter((x) => !x.mine)];
      $('prProcess').innerHTML = opts(mineFirst(pr.presets.processes), pr.presets.defaults.process);
      $('prBed').innerHTML = pr.presets.beds.map((x) => `<option${x === pr.presets.defaults.bed ? ' selected' : ''}>${esc(x)}</option>`).join('');
      filamentOptions(null);
    }
    $('prSlice').disabled = false;
    pr.status = await bridgeCall('/api/status');
    const p = pr.status.printers[0];
    let line = `${pr.status.pc} · no printer seen yet`;
    if (p) {
      line = `${p.name} (${p.model})`;
      if (p.state === 'RUNNING' || p.state === 'PREPARE') line += ` · printing ${p.job || ''} ${p.percent ?? ''}%${p.minutes_left ? `, ${fmtMin(p.minutes_left)} left` : ''}`;
      else if (p.state === 'PAUSE') line += ' · paused';
      else if (p.state) line += ' · ready';
    }
    $('printSub').textContent = line;
    if (p?.error) $('prNote').textContent = p.error;
    if (!pr.status.studio) $('prNote').textContent = 'Bambu Studio is not installed on the PC.';
    filamentOptions(p);
  } catch (e) {
    $('printSub').textContent = b.pc;
    $('prNote').textContent = e.message;
    if (!bridge()) syncPrint();
  }
}
for (const x of document.querySelectorAll('[data-pscope]')) x.onclick = () => { pr.scope = x.dataset.pscope; clearJob(); buildPlate(); syncPrint(); };
for (const x of document.querySelectorAll('[data-psup]')) x.onclick = () => { pr.sup = x.dataset.psup; clearJob(); syncPrint(); };
for (const id of ['prProcess', 'prFilament', 'prBed']) $(id).onchange = () => { clearJob(); if (id === 'prFilament') pr.filPicked = true; };
$('printBtn').onclick = openPrint;
// App Store build: Print needs the home-PC bridge, which App Review (and most people) can't use yet; the website keeps it
const PRINT_IN_APP = false;
$('printBtn').hidden = NATIVE && !PRINT_IN_APP;
$('pairGo').onclick = async () => { if (await pairWith($('pairLink').value.trim())) { $('pairLink').value = ''; pr.presets = null; syncPrint(); } };
$('prUnpair').onclick = async () => {
  try { await bridgeCall('/api/device', { method: 'DELETE' }); } catch (e) { /* forget it here anyway */ }
  localStorage.removeItem(BRIDGE_KEY);
  pr.presets = null;
  syncPrint();
};
$('prSlice').onclick = async () => {
  const { name } = exportBodies(pr.scope);
  const k = plateEd.active;
  const bodies = plateEd.placedBodies(k);
  if (!bodies.length) { toast('This plate is empty.'); return; }
  const fv = $('prFilament').value;
  const slot = fv.startsWith('ams:') ? pr.status?.printers[0]?.slots.find((s) => `ams:${s.tray}` === fv) : null;
  const label = plateEd.plates > 1 ? `${name}_plate${k + 1}` : name;
  const q = new URLSearchParams({ name: `${label}.3mf`, process: $('prProcess').value, filament: slot ? slot.preset : fv.slice(2), bed: $('prBed').value, arrange: '0' });
  if (slot?.color) q.append('color', slot.color);
  q.append('set', `enable_support=${pr.sup}`);
  $('prSlice').disabled = true;
  $('prNote').textContent = `Slicing ${plateEd.plates > 1 ? `plate ${k + 1} ` : ''}on your PC…`;
  clearJob();
  try {
    const blob = to3MF(bodies, { placed: true });
    const job = await bridgeCall(`/api/slice?${q}`, { method: 'POST', body: blob, type: 'application/octet-stream' });
    const plate = job.plates[0];
    const h = Math.floor(plate.seconds / 3600), m = Math.round((plate.seconds % 3600) / 60);
    $('prTime').textContent = `${plateEd.plates > 1 ? `Plate ${k + 1} · ` : ''}${h ? `${h} h ${m} min` : `${m} min`}`;
    $('prUse').textContent = `${plate.grams} g ${plate.filaments.map((f) => f.type).join(' + ')} · ${job.process}`;
    const pic = await bridgeCall(`/api/jobs/${job.job}/plate_${plate.index}.png`);
    $('prPic').src = URL.createObjectURL(pic);
    $('prResult').hidden = false;
    pr.job = { id: job.job, plate: k, tray: slot ? slot.tray : -1, sig: plateSig() };
    $('prSend').hidden = false;
    $('prNote').textContent = 'Ready to send. The printer has to be idle.';
  } catch (e) {
    $('prNote').textContent = e.message;
  } finally {
    $('prSlice').disabled = false;
  }
};
// copy the sliced plate to the printer's SD card (the PC refuses unless the printer is idle)
$('prSend').onclick = async () => {
  if (!pr.job) return;
  $('prSend').disabled = true;
  $('prNote').textContent = 'Copying to the printer…';
  try {
    const r = await bridgeCall(`/api/jobs/${pr.job.id}/send`, { method: 'POST' });
    pr.job.file = r.file;
    $('prSend').hidden = true;
    // a printer in cloud mode ignores start commands from the local network: start it in Handy
    const lan = pr.status?.printers[0]?.connect === 'lan';
    $('prStart').hidden = !lan;
    $('prNote').textContent = lan
      ? `On the printer's SD card as ${r.file}. Tap Start print, or start it from Bambu Handy.`
      : `On the printer's SD card as ${r.file}. To print it, open Bambu Handy, tap your printer, then SD card, and pick ${r.file}. (In cloud mode the printer only takes a start from Bambu's own apps.)`;
  } catch (e) {
    $('prNote').textContent = e.message;
  } finally {
    $('prSend').disabled = false;
  }
};
// ask the printer to start it (after an explicit "is the plate clear?" check)
$('prStart').onclick = async () => {
  if (!pr.job?.file) return;
  const p = pr.status?.printers[0];
  if (!confirm(`Start printing ${pr.job.file} on ${p?.name || 'the printer'} now?\n\nMake sure the build plate is empty and the right plate type is in.`)) return;
  $('prStart').disabled = true;
  $('prNote').textContent = 'Asking the printer to start…';
  try {
    const r = await bridgeCall(`/api/jobs/${pr.job.id}/start?tray=${pr.job.tray}`, { method: 'POST' });
    if (r.ok) {
      $('prStart').hidden = true;
      $('prNote').textContent = `Printing started on ${r.printer}.`;
      toast('Printing started.');
    } else {
      $('prNote').textContent = `The printer didn't start it (${r.reason}). ${r.hint}`;
    }
  } catch (e) {
    $('prNote').textContent = e.message;
  } finally {
    $('prStart').disabled = false;
  }
};
// a pairing link opened from the PC's QR code
if (/#pair=/.test(location.hash)) {
  const link = location.href;
  history.replaceState(null, '', location.pathname + location.search);
  pairWith(link).then((ok) => { if (ok) toast('Connected. Open a part and tap Print to slice it on your PC.', 6000); });
}

$('exportGo').onclick = async () => {
  if (!model) return;
  if (!pendingFile) {
    const { name, bodies } = exportBodies();
    if (!bodies.length) { toast('Nothing to export: every part is hidden.'); return; }
    const opts = { zUp: exp.axes === 'z', plate: exp.axes === 'z' };
    let blob;
    try {
      blob = exp.fmt === 'stl' ? toSTL(bodies, opts) : exp.fmt === '3mf' ? to3MF(bodies, opts) : toSTEP(bodies, opts, name);
    } catch (err) {
      console.error(err);
      toast("That export didn't work. Try STL, or a single part.");
      return;
    }
    const ext = exp.fmt === 'step' ? 'step' : exp.fmt;
    pendingFile = new File([blob], `${name}.${ext}`, { type: blob.type || 'application/octet-stream' });
  }
  const ok = await saveFile(pendingFile);
  if (ok) { pendingFile = null; closeSheets(); toast('Exported.'); } else syncExportUI();
};

// hand a file to the phone: share sheet (Save to Files, AirDrop, Bambu Handy…) or a download elsewhere.
// Returns false when the phone wants a fresh tap first (large files take long enough for iOS to ask).
async function saveFile(file) {
  if (!topLevel) { toast('Saving files works in the installed app: galaga2001.github.io/facet-viewer'); return true; }
  if (NATIVE) {
    try { await saveFileNative(file); } catch (e) { console.error(e); toast("Couldn't hand the file over. Try again."); }
    return true;
  }
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: file.name }); return true; }
  } catch (e) {
    if (e.name === 'AbortError') return true;
    if (e.name === 'NotAllowedError') return false;
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  return true;
}
// App Store app: the web view can't download, so write the file to the app's cache and open the iOS share sheet
// (Capacitor Filesystem + Share plugins, called through the bridge Capacitor injects; no bundler needed)
async function saveFileNative(file) {
  const cap = window.Capacitor;
  const data = await new Promise((ok, bad) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result).split(',')[1] || '');
    r.onerror = () => bad(r.error);
    r.readAsDataURL(file);
  });
  const path = file.name.replace(/[\\/:*?"<>|]+/g, '_');
  const { uri } = await cap.nativePromise('Filesystem', 'writeFile', { path, data, directory: 'CACHE' });
  try {
    await cap.nativePromise('Share', 'share', { title: file.name, files: [uri] });
  } catch (e) {
    if (!/cancel/i.test(e?.message || '')) throw e; // closing the share sheet isn't an error
  }
}
function syncToolButtons() {
  for (const b of document.querySelectorAll('[data-tool]')) {
    const on = b.dataset.tool === tool || (b.dataset.tool === 'explode' && viewer.explodeT > 0);
    b.setAttribute('aria-pressed', String(on));
  }
}
function updateToolHeight() {
  const p = $('toolPanel');
  document.documentElement.style.setProperty('--tool-h', layout === 'phone' && !p.hidden ? `${p.offsetHeight + 8}px` : '0px');
}
new ResizeObserver(() => { updateToolHeight(); updateViewShift(); }).observe($('toolPanel'));
for (const b of document.querySelectorAll('[data-tool]')) b.onclick = () => { if (model) setTool(b.dataset.tool); };
$('tpClose').onclick = () => setTool(null);
for (const b of document.querySelectorAll('[data-view]')) b.onclick = () => viewer.setView(b.dataset.view);
$('fitBtn').onclick = () => viewer.fitAll();

// section
const sec = { axis: 'z', t: 0.5, flip: false };
function applySection() {
  viewer.setSection({ ...sec });
  const ax = { x: 0, y: 1, z: 2 }[sec.axis];
  const b = viewer.box(null, true);
  const lo = b.min.getComponent(ax), hi = b.max.getComponent(ax);
  $('secVal').textContent = `${'XYZ'[ax]} ${num(lo + (hi - lo) * sec.t)} ${unit}`;
  for (const btn of document.querySelectorAll('[data-axis]')) btn.setAttribute('aria-pressed', String(btn.dataset.axis === sec.axis));
  $('secFlip').setAttribute('aria-pressed', String(sec.flip));
}
for (const btn of document.querySelectorAll('[data-axis]')) btn.onclick = () => { sec.axis = btn.dataset.axis; sec.t = 0.5; $('secRange').value = 500; applySection(); };
$('secFlip').onclick = () => { sec.flip = !sec.flip; applySection(); };
$('secRange').addEventListener('input', (e) => { sec.t = e.target.value / 1000; applySection(); });

// explode
function setExplode(t) {
  viewer.setExplode(t);
  syncExplodeUI();
}
function syncExplodeUI() {
  $('expRange').value = Math.round(viewer.explodeT * 1000);
  $('expVal').textContent = `${Math.round(viewer.explodeT * 100)}%`;
  syncToolButtons();
}
$('expRange').addEventListener('input', (e) => setExplode(e.target.value / 1000));
$('expReset').onclick = () => {
  const from = viewer.explodeT;
  if (!from) return;
  const start = performance.now();
  const step = (now) => {
    const k = Math.min(1, (now - start) / 350);
    setExplode(from * (1 - k * (2 - k)));
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
};

// measure
let measure = [];
function measureTap(x, y) {
  const r = viewer.measureAt(x, y);
  if (!r) return;
  if (measure.length >= 2) measure = [];
  measure.push(r);
  viewer.setMeasureMarks(measure);
  renderMeasure();
}
function describe(s) {
  if (s.type === 'plane') return 'Flat face';
  if (s.type === 'cylinder') return s.full ? `${s.hole ? 'Hole' : 'Round'} Ø ${len(s.radius * 2)}` : `Round face R ${len(s.radius)}`;
  if (s.type === 'curved') return 'Curved face';
  return 'Point';
}
function relations(A, B) {
  const out = [];
  if (A.type === 'plane' && B.type === 'plane') {
    const c = Math.abs(A.normal.dot(B.normal));
    if (c > 0.99995) out.push(['Between faces', len(B.point.clone().sub(A.point).dot(A.normal))]);
    else out.push(['Angle between faces', `${((Math.acos(Math.min(1, c)) * 180) / Math.PI).toFixed(2)}°`]);
  }
  if (A.type === 'cylinder' && B.type === 'cylinder' && Math.abs(A.axis.dot(B.axis)) > 0.9999) {
    const w = B.center.clone().sub(A.center);
    w.sub(A.axis.clone().multiplyScalar(w.dot(A.axis)));
    out.push(['Center to center', len(w.length())]);
  }
  const cyl = A.type === 'cylinder' ? A : B.type === 'cylinder' ? B : null;
  const pl = A.type === 'plane' ? A : B.type === 'plane' ? B : null;
  if (cyl && pl && Math.abs(cyl.axis.dot(pl.normal)) < 1e-3) out.push(['Center to face', len(cyl.center.clone().sub(pl.point).dot(pl.normal))]);
  return out;
}
let labelAt = null;
function renderMeasure() {
  const el = $('mResult');
  labelAt = null;
  if (!measure.length) {
    el.innerHTML = '<div class="m-hint">Tap a corner, a flat face or a hole on the model.</div>';
    $('mLabel').hidden = true;
  } else if (measure.length === 1) {
    const a = measure[0];
    const s = a.shape;
    const big = s.type === 'cylinder' ? (s.full ? `Ø ${len(s.radius * 2)}` : `R ${len(s.radius)}`) : '';
    el.innerHTML = `<div class="m-pick"><b>A</b><span>${esc(describe(s))}${a.snapped ? ' · corner' : ''}</span></div>
      ${big ? `<div class="m-big">${big}</div>` : ''}
      <div class="m-hint">Tap a second spot to measure between them.</div>`;
    if (big) { labelAt = a.point; $('mLabel').textContent = big; }
  } else {
    const [a, b] = measure;
    const d = b.point.clone().sub(a.point);
    const rel = relations(a.shape, b.shape);
    const main = rel[0] || ['Distance', len(d.length())];
    const rows = [...rel.slice(1)];
    if (rel.length) rows.push(['Point to point', len(d.length())]);
    rows.push(['ΔX', len(d.x)], ['ΔY', len(d.y)], ['ΔZ', len(d.z)]);
    el.innerHTML = `<div class="m-pick"><b>${esc(main[0])}</b></div>
      <div class="m-big">${esc(main[1])}</div>
      <dl class="m-rows">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}
        <dt>A</dt><dd>${esc(describe(a.shape))}</dd><dt>B</dt><dd>${esc(describe(b.shape))}</dd></dl>
      <div class="m-hint">Tap again to start a new measurement.</div>`;
    labelAt = a.point.clone().add(b.point).multiplyScalar(0.5);
    $('mLabel').textContent = main[1];
  }
  $('mLabel').hidden = !labelAt;
  viewer.requestRender();
}
viewer.onFrame = () => {
  if (!labelAt) return;
  const p = viewer.project(labelAt);
  const l = $('mLabel');
  l.hidden = !p.visible;
  l.style.left = `${p.x}px`;
  l.style.top = `${p.y}px`; // the projection already includes the view shift
};

// ---------- file picking ----------
$('openBtn').onclick = () => $('fileInput').click();
$('fileInput').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (!files.length) return;
  closeSheets();
  open(await entriesFromFiles(files));
});
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; $('drop').hidden = false; });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('drop').hidden = true; } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('drop').hidden = true;
  const files = [...(e.dataTransfer?.files || [])];
  if (files.length) open(await entriesFromFiles(files));
});
// App Store app: "Open in Facet" from Files, Mail, the share sheet… iOS copies the file into the app's
// Documents/Inbox and the App plugin reports its file:// URL (held until we listen, so a cold start works too).
if (NATIVE) {
  window.Capacitor.addListener('App', 'appUrlOpen', (e) => {
    if (/^file:/i.test(e?.url || '')) openHandedFile(e.url);
  });
}
async function openHandedFile(url) {
  const cap = window.Capacitor;
  const name = decodeURIComponent(url.split('/').pop() || 'file');
  closeSheets();
  busy(`Opening ${name}`);
  try {
    const res = await fetch(cap.convertFileSrc(url));
    if (!res.ok) throw new Error(`read ${res.status}`);
    const file = new File([await res.blob()], name);
    await open(await entriesFromFiles([file]));
    console.info(`Facet opened handed file ${name}`);
  } catch (err) {
    console.error(err);
    busy(null);
    toast(`Couldn't open ${name}. Try the Open button instead.`);
  }
  cap.nativePromise('Filesystem', 'deleteFile', { path: url }).catch(() => {}); // the Inbox copy isn't needed any more
}

// ---------- recent files (this device only) ----------
const DB_NAME = 'facet-recent';
function db() {
  return new Promise((res, rej) => {
    try {
      const r = indexedDB.open(DB_NAME, 1);
      r.onupgradeneeded = () => r.result.createObjectStore('docs', { keyPath: 'id' });
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    } catch (err) { rej(err); }
  });
}
async function store(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction('docs', mode);
    const out = fn(tx.objectStore('docs'));
    tx.oncomplete = () => res(out?.result ?? out);
    tx.onerror = () => rej(tx.error);
  });
}
async function saveRecent(entries, m) {
  const total = entries.reduce((s, e) => s + e.bytes.length, 0);
  if (total > 250 * 1024 * 1024) return;
  // one entry per file (or set of files): opening a newer copy replaces the older one instead of sitting beside it
  const namesKey = (names) => names.map((n) => n.toLowerCase()).sort().join('|');
  const id = namesKey(entries.map((e) => e.name));
  const now = Date.now();
  const rec = {
    id, title: m.title, kind: m.kind, date: now, saved: now,
    meta: m.kind === 'assembly' ? `${m.stats.instances} components` : `${m.items.length} part${m.items.length > 1 ? 's' : ''}`,
    thumb: m.preview ? new Blob([m.preview], { type: 'image/png' }) : null,
    files: entries.map((e) => ({ name: e.name, blob: new Blob([e.bytes]) })),
  };
  const stale = (await store('readonly', (s) => s.getAll())).filter((r) => r.id !== id && namesKey(r.files.map((f) => f.name)) === id);
  await store('readwrite', (s) => { stale.forEach((r) => s.delete(r.id)); s.put(rec); });
  const all = await store('readonly', (s) => s.getAll());
  const old = all.sort((a, b) => b.date - a.date).slice(12);
  if (old.length) await store('readwrite', (s) => old.forEach((o) => s.delete(o.id)));
}
let thumbUrls = [];
async function renderLibrary() {
  let recs = [];
  try { recs = (await store('readonly', (s) => s.getAll())).sort((a, b) => b.date - a.date); } catch (e) { recs = []; }
  thumbUrls.forEach((u) => URL.revokeObjectURL(u));
  thumbUrls = [];
  const fmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const card = (r, sample) => {
    let img = '';
    if (r.thumb) { const u = URL.createObjectURL(r.thumb); thumbUrls.push(u); img = `<img src="${u}" alt="">`; }
    return `<li><button class="lib-item" type="button" data-id="${sample ? '__sample' : esc(r.id)}">
      <span class="thumb">${img}</span>
      <span class="lib-text"><span class="lib-name">${esc(r.title)}</span><span class="lib-meta">${esc(r.meta)} · ${sample ? 'Sample' : `copy from ${fmt.format(r.saved || r.date)}`}</span></span>
    </button></li>`;
  };
  $('libList').innerHTML = recs.map((r) => card(r, false)).join('') + card({ title: 'TR-A-000_Tricorder', meta: '46 components', thumb: sampleThumb }, true);
  $('libEmpty').hidden = recs.length > 0;
}
$('libList').addEventListener('click', async (e) => {
  const b = e.target.closest('.lib-item');
  if (!b) return;
  closeSheets();
  if (b.dataset.id === '__sample') return loadSample();
  const rec = await store('readonly', (s) => s.get(b.dataset.id));
  if (!rec) return;
  const entries = await Promise.all(rec.files.map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.blob.arrayBuffer()) })));
  open(entries, { save: false });
  rec.saved = rec.saved || rec.date; // older entries: the copy dates from their last open
  rec.date = Date.now();
  store('readwrite', (s) => s.put(rec)).catch(() => {});
});

// ---------- layout: phone / split / stack (iPhone Duo folded, open landscape, open upright or half-folded) ----------
let lastSize = null;
var naturalLayout = 'phone'; // what the screen shape calls for; the list can still be hidden on wide screens
var paneOpen = true;
try { paneOpen = localStorage.getItem('facet.paneOpen') !== '0'; } catch (e) { /* storage blocked */ }
function setPaneOpen(open) {
  paneOpen = open;
  try { localStorage.setItem('facet.paneOpen', open ? '1' : '0'); } catch (e) { /* storage blocked */ }
  applyLayout();
}
$('paneCollapse').onclick = () => setPaneOpen(false);
function foldSegments() {
  try {
    const s = window.viewport && window.viewport.segments;
    return s && s.length === 2 ? s : null;
  } catch (e) { return null; }
}
var layoutBusy = false;
function applyLayout() {
  layoutBusy = true;
  try { layoutNow(); } finally { layoutBusy = false; }
}
window.facetRelayout = () => { if (!layoutBusy) applyLayout(); };
function layoutNow() {
  const w = window.innerWidth, h = window.innerHeight;
  const root = document.documentElement;
  const segs = foldSegments();
  let mode = 'phone';
  if (segs) mode = Math.abs(segs[0].top - segs[1].top) < 1 ? 'split' : 'stack';
  else if (w >= 640 && w > h * 1.15) mode = 'split';
  else if (w >= 600 && h >= 760 && h > w) mode = 'stack';
  naturalLayout = mode;
  // the Print screen always uses both halves of an open foldable, even with the parts list hidden
  const printing = !$('printSheet').hidden && !!bridge();
  // ...and so do Recent, BOM and Export: they take the pane's screen, the model keeps the other
  const docking = DOCKABLE.some((id) => !$(id).hidden);
  if (mode !== 'phone' && !paneOpen && !printing && !docking) mode = 'phone';
  $('partsBtn').title = naturalLayout !== 'phone' ? 'Show parts list' : '';
  // Where the browser reports the fold, put the pane exactly on one side of it. Safari doesn't report
  // it, so a foldable-sized window (open iPhone Duo: 951 × 669 / 669 × 951) is split in exact halves,
  // one per screen; tablets and desktops keep a narrower pane.
  const foldable = Math.max(w, h) <= 1100 && Math.min(w, h) >= 560;
  if (foldable) root.dataset.foldable = w > h ? 'land' : 'port'; else delete root.dataset.foldable;
  // (a docked BOM or Recent wants a little more room than the parts list on a tablet or desktop)
  if (mode === 'split') root.style.setProperty('--pane-w', segs ? `${Math.round(segs[0].width)}px` : foldable ? `${Math.floor(w / 2)}px`
    : docking ? `${Math.round(Math.min(520, Math.max(340, w * 0.4)))}px` : `${Math.round(Math.min(380, Math.max(300, w * 0.34)))}px`);
  if (mode === 'stack') root.style.setProperty('--pane-h', segs ? `${Math.round(h - segs[1].top)}px` : foldable ? `${Math.floor(h / 2)}px` : '46%');

  const changed = mode !== layout;
  if (changed) {
    layout = mode;
    root.dataset.layout = mode;
    const sheet = $('partsSheet');
    const app = $('app');
    const before = $('scrim');
    if (mode === 'split') sheet.prepend($('topBar')); else app.insertBefore($('topBar'), before);
    if (mode === 'stack') sheet.prepend($('toolbar')); else app.insertBefore($('toolbar'), before);
    if (mode === 'phone') { app.insertBefore($('infoCard'), before); sheet.hidden = true; }
    else { sheet.append($('infoCard')); sheet.hidden = false; }
    $('scrim').hidden = true;
    if (mode === 'phone') {
      // folded shut: a docked sheet would come back as a sheet over the model; close it instead
      for (const id of DOCKABLE) $(id).hidden = true;
      for (const b of document.querySelectorAll('[data-sheet]')) b.setAttribute('aria-expanded', 'false');
    }
    if (model) { renderTree(); markTreeSelection(false); renderInfo(); }
  }
  const dockId = mode !== 'phone' && DOCKABLE.find((id) => !$(id).hidden);
  if (dockId) root.dataset.dock = dockId; else delete root.dataset.dock;
  syncExportPreview();
  updateToolHeight();
  updateViewShift();
  syncTriad();
  window.facetPlacePlate?.();
  // opening or closing the phone swaps screens: re-frame the model for the new view
  const flipped = lastSize && (w > h) !== (lastSize.w > lastSize.h);
  const ratio = lastSize ? (w * h) / (lastSize.w * lastSize.h) : 1;
  if (model && lastSize && (changed || flipped || ratio > 1.3 || ratio < 0.77)) {
    viewer.resize();
    viewer.fitAll();
  }
  lastSize = { w, h };
}
let layoutQueued = 0;
const queueLayout = () => { if (!layoutQueued) layoutQueued = requestAnimationFrame(() => { layoutQueued = 0; applyLayout(); }); };
window.addEventListener('resize', queueLayout);
window.addEventListener('orientationchange', queueLayout);
try { navigator.devicePosture?.addEventListener('change', queueLayout); } catch (e) { /* no posture API */ }
applyLayout();

// ---------- start ----------
let sampleThumb = null;
async function loadSample() {
  busy('Opening the sample');
  try {
    const res = await fetch(SAMPLE.url);
    if (!res.ok) throw new Error(`sample ${res.status}`);
    const bin = atob((await res.text()).trim());
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    await open([{ name: SAMPLE.name, bytes }], { sample: true, save: false });
    if (model?.preview) sampleThumb = new Blob([model.preview], { type: 'image/png' });
  } catch (err) {
    busy(null);
    console.error(err);
    toast('Open a part, assembly or 3D file to get started.');
  }
}

const EYE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18M10.6 5.6A10 10 0 0 1 12 5.5c6.4 0 10 6.5 10 6.5a17 17 0 0 1-3.2 3.9M6.6 6.7C3.9 8.5 2 12 2 12s3.6 6.5 10 6.5c1.8 0 3.3-.5 4.6-1.2"/></svg>';

loadSample();

// offline support and home-screen install on the hosted app (not inside claude.ai)
if (topLevel && 'serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').then((reg) => {
    // a Home Screen app is resumed, not reloaded: look for a new version whenever it comes back
    const check = () => reg.update().catch(() => {});
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
    setInterval(check, 30 * 60 * 1000);
  }).catch(() => {});
  let controlled = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!controlled) { controlled = true; return; } // first install: nothing new to show
    $('updateToast').hidden = false; // new version took over: offer a reload (keeps whatever is open until tapped)
  });
}
$('updateToast').onclick = () => location.reload();
$('appVersion').textContent = APP_VERSION;
setUnit(unit);
if (NATIVE) console.info(`Facet ${APP_VERSION} native ${window.Capacitor.getPlatform()} plugins=${['App', 'Filesystem', 'Share'].filter((p) => window.Capacitor.isPluginAvailable(p)).join(',')}`);
