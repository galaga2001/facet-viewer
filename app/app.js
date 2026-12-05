import { unzipSync } from 'fflate';
import * as THREE from 'three';
import { Viewer } from './viewer.js';
import { buildModel, isSolidWorksName, baseName } from './swfile.js';
import { toSTL, to3MF, toSTEP } from './export.js';
import { buildOtherModel, isOtherName } from './formats.js';
import { prepareMates, motionOf, checksOk, gizmoFrame, describeMotion, mateLabel } from './mates.js';

const $ = (id) => document.getElementById(id);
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
const mm = (m) => {
  const v = m * 1000;
  return v >= 100 ? v.toFixed(1) : v >= 10 ? v.toFixed(2) : v.toFixed(3);
};
const mmLen = (m) => {
  const v = Math.abs(m) * 1000;
  return `${v.toFixed(v >= 1000 ? 1 : v >= 100 ? 2 : 3)} mm`;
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

async function open(entries, { save = true, sample = false } = {}) {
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
    busy(null);
    toast('Something went wrong reading those files. Try opening them again.');
    return;
  }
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
  byId.clear();
  m.items.forEach((it) => byId.set(it.id, it));
  const drawn = m.items.filter((it) => !it.group);
  const { triangles } = viewer.load(drawn);
  for (const it of drawn) if (it.hidden) viewer.setHidden(it.id, true);
  if (m.mates?.length) prepareMates(m.mates, viewer.items);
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
  const v = +(s * 1000).toPrecision(1);
  return v >= 1000 ? `${v / 1000} m` : `${v} mm`;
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
  if (tool === 'move') { beginMove(); syncMoveUI(); }
  renderInfo();
  markTreeSelection(fromTree);
  markBomSelection();
}

function renderInfo() {
  const card = $('infoCard');
  const it = selected && byId.get(selected);
  // while moving a part on a phone, the move panel replaces the card
  if (!it || (tool === 'move' && layout === 'phone')) { card.hidden = true; updateViewShift(); return; }
  $('openPartBtn').hidden = model.kind !== 'assembly';
  const v = viewer.items.get(it.id);
  const size = [0, 1, 2].map((a) => mm(it.mesh.max[a] - it.mesh.min[a]));
  const partNo = partNoOf(it);
  const desc = prop(it, 'Description');
  const shown = new Set(['partno', 'part number', 'partnumber', 'description']);
  const extra = (it.props || []).filter(([k]) => !shown.has(k.toLowerCase()));
  const rows = [];
  if (partNo) rows.push(['Part no.', partNo]);
  if (it.material) rows.push(['SW material', it.material.name]);
  rows.push(['Size', `${size[0]} × ${size[1]} × ${size[2]} mm`]);
  if (model.kind === 'assembly') rows.push(['Qty here', String(it.qty || 1)]);
  for (const [k, val] of extra) rows.push([k, val]);
  if (it.swColor) rows.push(['Color', it.swColor.toUpperCase()]);
  rows.push(['Triangles', it.mesh.triangles.toLocaleString()]);
  rows.push(['Shape from', it.source]);
  $('infoSummary').textContent = partNo ? `${partNo} · ${size.join(' × ')} mm` : `${size.join(' × ')} mm`;
  $('infoKind').textContent = model.kind === 'assembly' ? (selectedIds.length > 1 ? `Component × ${selectedIds.length}` : 'Component') : 'Part';
  $('infoTitle').textContent = selectedIds.length > 1 ? it.partName : it.label;
  $('infoDesc').textContent = desc;
  $('infoDesc').hidden = !desc;
  $('infoRows').innerHTML = rows.map(([k, val]) => `<dt>${esc(k)}</dt><dd>${esc(val)}</dd>`).join('');
  // this part's mates: tap one to see both parts it joins
  const mates = selectedIds.length === 1 ? (model.mates || []).filter((m) => m.ents.some((e) => e.itemId === it.id)) : [];
  $('mateMore').hidden = !mates.length;
  if (mates.length) {
    $('mateSummary').textContent = `Mates (${mates.length})`;
    const fmt = (m) => {
      const ang = /angle/i.test(m.kind);
      const f = (v) => (ang ? `${+(v * 180 / Math.PI).toFixed(1)}°` : `${+(v * 1000).toFixed(2)} mm`);
      if (m.limits) return `${f(m.limits[0])} to ${f(m.limits[1])}`;
      return m.value != null ? f(m.value) : '';
    };
    $('mateList').innerHTML = mates.map((m) => {
      const other = m.ents.find((e) => e.itemId !== it.id);
      const otherName = other?.itemId ? byId.get(other.itemId)?.label : other?.ground ? `the assembly's ${other.plane}` : (other?.comp || 'another part');
      const val = fmt(m);
      return `<li><button type="button" class="mate-row" data-other="${esc(other?.itemId || '')}">
        <span class="mate-name">${esc(m.name)}</span>
        <span class="mate-desc">${esc(mateLabel(m.kind))}${val ? ` · ${esc(val)}` : ''} · with ${esc(otherName || 'another part')}</span>
      </button></li>`;
    }).join('');
  }
  $('ghostBtn').setAttribute('aria-pressed', String(!!v?.ghost));
  $('ghostBtn').querySelector('span').textContent = v?.ghost ? 'Solid' : 'See-through';
  $('hideBtn').querySelector('span').textContent = v?.hidden ? 'Show' : 'Hide';
  card.hidden = false;
  updateViewShift();
}
$('infoMore').addEventListener('toggle', updateViewShift);
$('mateMore').addEventListener('toggle', updateViewShift);
$('mateList').addEventListener('click', (e) => {
  const b = e.target.closest('.mate-row');
  if (!b || !selected) return;
  const other = b.dataset.other;
  viewer.setSelected(other ? [selected, other] : [selected]);
  for (const x of $('mateList').querySelectorAll('.mate-row')) x.classList.toggle('on', x === b);
});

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
  if (it.group) return;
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
  for (const tr of $('bomBody').querySelectorAll('tr')) tr.classList.toggle('sel', tr.dataset.part === part);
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
    ok ? done() : toast("Couldn't copy here. Try again from Safari.");
  };
  try { navigator.clipboard.writeText(csv).then(done, fallback); } catch (e) { fallback(); }
};

// ---------- sheets ----------
function openSheet(id) {
  closeSheets();
  $(id).hidden = false;
  $('scrim').hidden = false;
  document.querySelector(`[data-sheet="${id}"]`)?.setAttribute('aria-expanded', 'true');
}
function closeSheets() {
  for (const s of document.querySelectorAll('.sheet')) if (!(s.id === 'partsSheet' && layout !== 'phone')) s.hidden = true;
  $('scrim').hidden = true;
  for (const b of document.querySelectorAll('[data-sheet]')) b.setAttribute('aria-expanded', 'false');
  markTreeSelection(false);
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
const TOOL_TITLES = { views: 'Views', measure: 'Measure', section: 'Section view', explode: 'Exploded view', move: 'Move part' };
function setTool(name) {
  if (name && name === tool) name = null;
  if (tool === 'measure') { measure = []; viewer.clearMeasure(); $('mLabel').hidden = true; }
  if (tool === 'section' && name !== 'section') viewer.setSection(null);
  if (tool === 'move' && name !== 'move') { viewer.endMove(); tool = null; renderInfo(); }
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
    beginMove();
    syncMoveUI();
    renderInfo();
  }
  updateToolHeight();
  updateViewShift();
}

// move / rotate (following SOLIDWORKS mates when the assembly has them)
let moveMode = 'translate';
let followMates = true;
let motion = null; // what the selected part's mates allow, while following mates
function fixedIds() {
  const first = model.items.find((x) => !x.group);
  return new Set(first ? [first.id] : []);
}
function beginMove() {
  motion = null;
  if (!selectedIds.length) { viewer.endMove(); return; }
  const useMates = followMates && model.mates?.length && selectedIds.length === 1;
  if (useMates) {
    const id = selectedIds[0];
    const mo = motionOf(id, model.mates, (x) => viewer.items.get(x)?.base, fixedIds());
    if (mo.mates.length) {
      motion = mo;
      if (mo.fixed) { viewer.endMove(); return; }
      const frame = gizmoFrame(mo, moveMode, viewer.box([id]).getCenter(new THREE.Vector3()));
      if (!frame) { viewer.endMove(); return; }
      const guard = mo.checks.length ? (mats) => checksOk(mo.checks, (x) => mats.get(x) || viewer.items.get(x)?.base) : null;
      viewer.startMove(selectedIds, moveMode, frame, guard);
      return;
    }
  }
  viewer.startMove(selectedIds, moveMode);
}
function syncMoveUI() {
  for (const b of document.querySelectorAll('[data-move]')) b.setAttribute('aria-pressed', String(b.dataset.move === moveMode));
  $('snapSeg').hidden = moveMode !== 'translate';
  $('rotNote').hidden = moveMode !== 'rotate';
  const hasMates = !!model?.mates?.length;
  $('mateFollowRow').hidden = !hasMates;
  for (const b of document.querySelectorAll('[data-follow]')) b.setAttribute('aria-pressed', String((b.dataset.follow === 'on') === followMates));
  const it = selected && byId.get(selected);
  const name = it ? (selectedIds.length > 1 ? `${it.partName} × ${selectedIds.length}` : it.label) : '';
  $('moveHint').textContent = !it ? 'Tap a part to move it.'
    : motion ? `${name}: ${describeMotion(motion, moveMode)}`
      : `${name}: drag an arrow to slide it, or a ring to turn it.`;
  $('moveReset').disabled = !selectedIds.some((id) => viewer.isMoved(id));
  $('moveResetAll').disabled = !viewer.anyMoved();
}
viewer.onMove = () => { $('moveReset').disabled = false; $('moveResetAll').disabled = false; };
viewer.onReset = () => { if (tool === 'move') { beginMove(); syncMoveUI(); } };
for (const b of document.querySelectorAll('[data-move]')) b.onclick = () => { moveMode = b.dataset.move; beginMove(); syncMoveUI(); };
for (const b of document.querySelectorAll('[data-follow]')) b.onclick = () => { followMates = b.dataset.follow === 'on'; beginMove(); syncMoveUI(); };
for (const b of document.querySelectorAll('[data-snap]')) b.onclick = () => {
  viewer.setMoveSnap(Number(b.dataset.snap) / 1000);
  for (const x of document.querySelectorAll('[data-snap]')) x.setAttribute('aria-pressed', String(x === b));
};
$('moveReset').onclick = () => { viewer.resetMoves(selectedIds); syncMoveUI(); };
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

function exportBodies() {
  if (exp.scope === 'part') {
    const it = byId.get(selected);
    // the part on its own, in its own coordinates
    return { name: it.partName, bodies: [{ name: it.partName, color: it.color, mesh: it.mesh, matrix: new THREE.Matrix4() }] };
  }
  const bodies = model.items
    .filter((x) => !x.group && !viewer.items.get(x.id)?.hidden)
    .map((x) => ({ name: x.label, color: x.color, mesh: x.mesh, matrix: viewer.worldMatrix(x.id) }));
  return { name: model.title, bodies };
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
  $('secVal').textContent = `${'XYZ'[ax]} ${mm(lo + (hi - lo) * sec.t)} mm`;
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
  if (s.type === 'cylinder') return s.full ? `${s.hole ? 'Hole' : 'Round'} Ø ${mmLen(s.radius * 2)}` : `Round face R ${mmLen(s.radius)}`;
  if (s.type === 'curved') return 'Curved face';
  return 'Point';
}
function relations(A, B) {
  const out = [];
  if (A.type === 'plane' && B.type === 'plane') {
    const c = Math.abs(A.normal.dot(B.normal));
    if (c > 0.99995) out.push(['Between faces', mmLen(B.point.clone().sub(A.point).dot(A.normal))]);
    else out.push(['Angle between faces', `${((Math.acos(Math.min(1, c)) * 180) / Math.PI).toFixed(2)}°`]);
  }
  if (A.type === 'cylinder' && B.type === 'cylinder' && Math.abs(A.axis.dot(B.axis)) > 0.9999) {
    const w = B.center.clone().sub(A.center);
    w.sub(A.axis.clone().multiplyScalar(w.dot(A.axis)));
    out.push(['Center to center', mmLen(w.length())]);
  }
  const cyl = A.type === 'cylinder' ? A : B.type === 'cylinder' ? B : null;
  const pl = A.type === 'plane' ? A : B.type === 'plane' ? B : null;
  if (cyl && pl && Math.abs(cyl.axis.dot(pl.normal)) < 1e-3) out.push(['Center to face', mmLen(cyl.center.clone().sub(pl.point).dot(pl.normal))]);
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
    const big = s.type === 'cylinder' ? (s.full ? `Ø ${mmLen(s.radius * 2)}` : `R ${mmLen(s.radius)}`) : '';
    el.innerHTML = `<div class="m-pick"><b>A</b><span>${esc(describe(s))}${a.snapped ? ' · corner' : ''}</span></div>
      ${big ? `<div class="m-big">${big}</div>` : ''}
      <div class="m-hint">Tap a second spot to measure between them.</div>`;
    if (big) { labelAt = a.point; $('mLabel').textContent = big; }
  } else {
    const [a, b] = measure;
    const d = b.point.clone().sub(a.point);
    const rel = relations(a.shape, b.shape);
    const main = rel[0] || ['Distance', mmLen(d.length())];
    const rows = [...rel.slice(1)];
    if (rel.length) rows.push(['Point to point', mmLen(d.length())]);
    rows.push(['ΔX', mmLen(d.x)], ['ΔY', mmLen(d.y)], ['ΔZ', mmLen(d.z)]);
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
    tx.oncomplete = () => res(out.result ?? out);
    tx.onerror = () => rej(tx.error);
  });
}
async function saveRecent(entries, m) {
  const total = entries.reduce((s, e) => s + e.bytes.length, 0);
  if (total > 250 * 1024 * 1024) return;
  const id = entries.map((e) => `${e.name}:${e.bytes.length}`).sort().join('|');
  const rec = {
    id, title: m.title, kind: m.kind, date: Date.now(),
    meta: m.kind === 'assembly' ? `${m.stats.instances} components` : `${m.items.length} part${m.items.length > 1 ? 's' : ''}`,
    thumb: m.preview ? new Blob([m.preview], { type: 'image/png' }) : null,
    files: entries.map((e) => ({ name: e.name, blob: new Blob([e.bytes]) })),
  };
  await store('readwrite', (s) => s.put(rec));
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
      <span class="lib-text"><span class="lib-name">${esc(r.title)}</span><span class="lib-meta">${esc(r.meta)} · ${sample ? 'Sample' : fmt.format(r.date)}</span></span>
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
  rec.date = Date.now();
  store('readwrite', (s) => s.put(rec)).catch(() => {});
});

// ---------- layout: phone / split / stack (iPhone Duo folded, open landscape, open upright or half-folded) ----------
let lastSize = null;
let naturalLayout = 'phone'; // what the screen shape calls for; the list can still be hidden on wide screens
let paneOpen = true;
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
function applyLayout() {
  const w = window.innerWidth, h = window.innerHeight;
  const root = document.documentElement;
  const segs = foldSegments();
  let mode = 'phone';
  if (segs) mode = Math.abs(segs[0].top - segs[1].top) < 1 ? 'split' : 'stack';
  else if (w >= 640 && w > h * 1.15) mode = 'split';
  else if (w >= 600 && h >= 760 && h > w) mode = 'stack';
  naturalLayout = mode;
  if (mode !== 'phone' && !paneOpen) mode = 'phone';
  $('partsBtn').title = naturalLayout !== 'phone' ? 'Show parts list' : '';
  // where the browser reports the fold, put the pane exactly on one side of it
  if (mode === 'split') root.style.setProperty('--pane-w', segs ? `${Math.round(segs[0].width)}px` : `${Math.round(Math.min(380, Math.max(300, w * 0.34)))}px`);
  if (mode === 'stack') root.style.setProperty('--pane-h', segs ? `${Math.round(h - segs[1].top)}px` : '46%');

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
    $('libSheet').hidden = true;
    $('bomSheet').hidden = true;
    for (const b of document.querySelectorAll('[data-sheet]')) b.setAttribute('aria-expanded', 'false');
    if (model) { renderTree(); markTreeSelection(false); }
  }
  updateToolHeight();
  updateViewShift();
  syncTriad();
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
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
