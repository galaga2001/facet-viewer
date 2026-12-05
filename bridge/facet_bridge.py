"""Facet print bridge: runs on the home PC next to Bambu Studio.

Step 1 (this file so far): slice a model with Bambu Studio's own slicer and the
user's own presets, and report print time, filament grams and a plate picture.
Nothing here talks to the printer.

    python facet_bridge.py presets                 # list the presets it can use
    python facet_bridge.py slice model.3mf         # slice with the defaults below
    python facet_bridge.py slice model.stl --process "0.20mm Standard @BBL X1C" \
        --filament "PolyLite ABS @BBL X1C" --set sparse_infill_density=40% --out plate.gcode.3mf

Presets are read from Bambu Studio's folders (%APPDATA%/BambuStudio): the built-in
profiles under system/BBL and the user's own under user/<id>. The slicer's command
line does not follow a preset's "inherits" chain, so each preset is flattened here
(parent first, then its "include" templates, then its own values).
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import zipfile
from pathlib import Path

APPDATA = Path(os.environ.get('APPDATA', '')) / 'BambuStudio'
STUDIO_CANDIDATES = [
    Path(os.environ.get('ProgramFiles', r'C:\Program Files')) / 'Bambu Studio' / 'bambu-studio.exe',
    Path(os.environ.get('ProgramFiles(x86)', r'C:\Program Files (x86)')) / 'Bambu Studio' / 'bambu-studio.exe',
]
KINDS = ('machine', 'process', 'filament')

# Defaults = Robert's usual P1S setup (ABS, 0.20 Strength, textured PEI, top ironing).
DEFAULTS = {
    'machine': 'Bambu Lab P1S 0.4 nozzle',
    'process': '0.20mm Strength @BBL X1C',
    'filaments': ['PolyLite ABS @BBL X1C'],
    'bed': 'Textured PEI Plate',
    'set': {'ironing_type': 'top'},
}
BEDS = ['Cool Plate', 'Engineering Plate', 'High Temp Plate', 'Textured PEI Plate', 'Supertack Plate']


def studio_exe():
    for p in STUDIO_CANDIDATES:
        if p.exists():
            return p
    found = shutil.which('bambu-studio')
    if found:
        return Path(found)
    raise SystemExit('Bambu Studio not found. Install it from bambulab.com, or put bambu-studio.exe on PATH.')


class Presets:
    """Every preset JSON Bambu Studio knows about, by its "name"."""

    def __init__(self, root=APPDATA):
        self.files = {k: {} for k in KINDS}   # kind -> name -> path
        self.user = {k: set() for k in KINDS}  # names that are the user's own
        self.templates = {}                    # include name -> path (gcode templates etc.)
        sysdir = root / 'system' / 'BBL'
        for kind in KINDS:
            for p in sorted((sysdir / kind).rglob('*.json')) if (sysdir / kind).exists() else []:
                self._add(kind, p, False)
        users = root / 'user'
        for udir in sorted(users.iterdir()) if users.exists() else []:
            for kind in KINDS:
                for p in sorted((udir / kind).rglob('*.json')) if (udir / kind).exists() else []:
                    self._add(kind, p, True)

    def _add(self, kind, path, is_user):
        try:
            data = json.loads(path.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            return
        name = data.get('name') or path.stem
        if data.get('instantiation') == 'false' and ' template ' in name:
            self.templates[name] = path
        self.files[kind][name] = path
        if is_user:
            self.user[kind].add(name)

    def names(self, kind, printer=None, usable_only=True):
        out = []
        for name, path in self.files[kind].items():
            if name in self.templates:
                continue
            data = json.loads(path.read_text(encoding='utf-8'))
            if usable_only and name not in self.user[kind] and data.get('instantiation') != 'true':
                continue
            if printer and kind != 'machine':
                compat = self.resolve(kind, name).get('compatible_printers') or []
                if compat and printer not in compat:
                    continue
            out.append(name)
        return sorted(out)

    def resolve(self, kind, name, _seen=None):
        """The preset with everything it inherits filled in."""
        _seen = _seen or set()
        if name in _seen:
            raise ValueError(f'preset loop at {name}')
        _seen.add(name)
        path = self.files[kind].get(name)
        if not path:
            raise KeyError(f'No {kind} preset called "{name}".')
        data = json.loads(path.read_text(encoding='utf-8'))
        merged = {}
        parent = data.get('inherits')
        if parent:
            merged.update(self.resolve(kind, parent, _seen))
        for inc in data.get('include') or []:
            ip = self.templates.get(inc) or self.files[kind].get(inc)
            if ip:
                merged.update({k: v for k, v in json.loads(ip.read_text(encoding='utf-8')).items()
                               if k not in ('name', 'instantiation', 'type', 'from', 'inherits')})
        merged.update(data)
        return merged

    def system_root(self, kind, name):
        """The built-in preset a preset is based on (itself if it is one)."""
        seen = set()
        while name and name not in seen:
            seen.add(name)
            path = self.files[kind].get(name)
            if not path:
                return None
            data = json.loads(path.read_text(encoding='utf-8'))
            if name not in self.user[kind] and data.get('instantiation') == 'true':
                return name
            name = data.get('inherits')
        return None

    def flat(self, kind, name, overrides=None, printer=None):
        """A stand-alone copy the slicer's command line accepts. The slicer matches
        printer and process by the built-in preset each is based on: a built-in one
        must say from=system, a user one must name its built-in base in "inherits"."""
        d = self.resolve(kind, name)
        d.pop('include', None)
        root = self.system_root(kind, name)
        mine = name in self.user[kind] or not root
        d['inherits'] = (root or '') if mine else ''
        d['from'] = 'User' if mine else 'system'
        d['name'] = name
        d['type'] = kind
        d['instantiation'] = 'true'
        key = {'machine': 'printer_settings_id', 'process': 'print_settings_id', 'filament': 'filament_settings_id'}[kind]
        d[key] = [name] if kind == 'filament' else name
        if kind != 'machine' and printer:
            # we already checked the pairing; make sure the slicer sees the printer listed
            base = self.system_root('machine', printer) or printer
            compat = list(d.get('compatible_printers') or [])
            if compat and base not in compat:
                d['compatible_printers'] = compat + [base]
        for k, v in (overrides or {}).items():
            # keep the shape the preset uses (lists per extruder / per filament)
            d[k] = v if isinstance(v, list) else [v] * len(d[k]) if isinstance(d.get(k), list) else v
        return d


def slice_model(model, out=None, machine=None, process=None, filaments=None, bed=None, overrides=None,
                arrange=True, orient=False, presets=None, log=print, filament_colors=None):
    """Slice `model` (.3mf/.stl/.step/.obj). Returns a summary dict; the sliced
    plate (a .gcode.3mf the printer can run) is written to `out`."""
    presets = presets or Presets()
    machine = machine or DEFAULTS['machine']
    process = process or DEFAULTS['process']
    filaments = filaments or DEFAULTS['filaments']
    bed = bed or DEFAULTS['bed']
    if bed not in BEDS:
        raise ValueError(f'bed must be one of {BEDS}')
    overrides = {**DEFAULTS['set'], **(overrides or {})} if process == DEFAULTS['process'] else dict(overrides or {})
    model = Path(model).resolve()
    out = Path(out or model.with_name(re.sub(r'(\.gcode)?\.\w+$', '', model.name) + '.gcode.3mf')).resolve()

    work = Path(tempfile.mkdtemp(prefix='facet_slice_'))
    try:
        mfile = work / 'machine.json'
        pfile = work / 'process.json'
        mfile.write_text(json.dumps(presets.flat('machine', machine), indent=1), encoding='utf-8')
        pfile.write_text(json.dumps(presets.flat('process', process, overrides, printer=machine), indent=1), encoding='utf-8')
        ffiles = []
        for i, f in enumerate(filaments):
            fp = work / f'filament{i + 1}.json'
            col = (filament_colors or [None] * len(filaments))[i] if i < len(filament_colors or []) else None
            fo = {'filament_colour': [col], 'default_filament_colour': [col]} if col and re.fullmatch(r'#[0-9A-Fa-f]{6}', col) else None
            fp.write_text(json.dumps(presets.flat('filament', f, fo, printer=machine), indent=1), encoding='utf-8')
            ffiles.append(str(fp))
        outdir = work / 'out'
        outdir.mkdir()
        cmd = [str(studio_exe()),
               '--slice', '0',
               '--load-settings', f'{mfile};{pfile}',
               '--load-filaments', ';'.join(ffiles),
               '--curr-bed-type', bed,
               '--arrange', '1' if arrange else '0',
               '--orient', '1' if orient else '0',
               '--allow-newer-file',
               '--outputdir', str(outdir),
               '--export-3mf', 'plate.gcode.3mf',
               str(model)]
        log(f'Slicing {model.name}: {machine} / {process} / {", ".join(filaments)} / {bed}')
        t0 = time.time()
        proc = subprocess.run(cmd, capture_output=True, text=True, errors='replace', timeout=900, cwd=work)
        secs = time.time() - t0
        result = {}
        rj = outdir / 'result.json'
        if rj.exists():
            try:
                result = json.loads(rj.read_text(encoding='utf-8', errors='replace'))
            except ValueError:
                pass
        sliced = outdir / 'plate.gcode.3mf'
        if proc.returncode != 0 or not sliced.exists():
            msg = result.get('error_string') or (proc.stderr or proc.stdout or '').strip()[-800:]
            raise RuntimeError(f'Slicer failed (exit {proc.returncode}): {msg or "no message"}')
        shutil.copyfile(sliced, out)
        summary = read_sliced(out)
        summary.update({'file': str(out), 'slice_seconds': round(secs, 1), 'machine': machine, 'process': process,
                        'filaments': filaments, 'bed': bed, 'overrides': overrides})
        return summary
    finally:
        shutil.rmtree(work, ignore_errors=True)


def read_sliced(path):
    """Print time, filament use and plate picture from a sliced .gcode.3mf."""
    out = {'plates': []}
    with zipfile.ZipFile(path) as z:
        names = z.namelist()
        info = z.read('Metadata/slice_info.config').decode('utf-8', 'replace') if 'Metadata/slice_info.config' in names else ''
        for m in re.finditer(r'<plate>(.*?)</plate>', info, re.S):
            block = m.group(1)
            meta = dict(re.findall(r'<metadata key="([^"]+)" value="([^"]*)"', block))
            fils = [dict(re.findall(r'(\w+)="([^"]*)"', f)) for f in re.findall(r'<filament ([^>]*)/>', block)]
            idx = meta.get('index', '1')
            out['plates'].append({
                'index': int(idx),
                'seconds': int(float(meta.get('prediction', 0) or 0)),
                'grams': round(float(meta.get('weight', 0) or 0), 2),
                'filaments': [{'id': f.get('id'), 'type': f.get('type'), 'color': f.get('color'),
                               'grams': round(float(f.get('used_g', 0) or 0), 2),
                               'metres': round(float(f.get('used_m', 0) or 0), 2)} for f in fils],
                'gcode': f'Metadata/plate_{idx}.gcode' if f'Metadata/plate_{idx}.gcode' in names else None,
                'picture': f'Metadata/plate_{idx}.png' if f'Metadata/plate_{idx}.png' in names else None,
            })
    return out


def fmt_time(s):
    h, m = divmod(round(s / 60), 60)
    return f'{h} h {m} min' if h else f'{m} min'


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd', required=True)
    p = sub.add_parser('presets', help='list usable presets for the printer')
    p.add_argument('--machine', default=DEFAULTS['machine'])
    s = sub.add_parser('slice', help='slice a model')
    s.add_argument('model')
    s.add_argument('--out')
    s.add_argument('--machine')
    s.add_argument('--process')
    s.add_argument('--filament', action='append', help='once per AMS slot used, in order')
    s.add_argument('--bed', choices=BEDS)
    s.add_argument('--set', action='append', default=[], metavar='KEY=VALUE', help='override a process setting')
    s.add_argument('--orient', action='store_true', help='let the slicer turn the part to its best side')
    s.add_argument('--json', action='store_true', help='print the summary as JSON')
    a = ap.parse_args(argv)

    if a.cmd == 'presets':
        pr = Presets()
        for kind in ('process', 'filament'):
            names = pr.names(kind, printer=a.machine)
            mine = [n for n in names if n in pr.user[kind]]
            print(f'{kind}: {len(names)} for {a.machine}' + (f' (yours: {", ".join(mine)})' if mine else ''))
        return

    over = {}
    for kv in a.set:
        k, _, v = kv.partition('=')
        over[k.strip()] = v.strip()
    try:
        r = slice_model(a.model, a.out, a.machine, a.process, a.filament, a.bed, over, orient=a.orient)
    except (RuntimeError, KeyError, ValueError) as e:
        sys.exit(str(e))
    if a.json:
        print(json.dumps(r, indent=1))
        return
    for pl in r['plates']:
        used = ', '.join(f'{f["type"]} {f["color"]} {f["grams"]} g' for f in pl['filaments'])
        print(f'Plate {pl["index"]}: {fmt_time(pl["seconds"])}, {pl["grams"]} g ({used})')
    print(f'Sliced in {r["slice_seconds"]} s -> {r["file"]}')


if __name__ == '__main__':
    main()
