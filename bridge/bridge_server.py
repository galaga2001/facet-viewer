"""Facet bridge service: lets the Facet app on a paired phone slice on this PC.

    python bridge_server.py serve      # run the service (http://127.0.0.1:8780, this PC only)
    python bridge_server.py pair       # show a one-time QR code to pair a phone (10 minutes)
    python bridge_server.py devices    # list paired phones;  forget NAME  removes one
    python bridge_server.py install    # copy to %LOCALAPPDATA%, start at sign-in, share over Tailscale
    python bridge_server.py uninstall  # undo install

How the phone reaches it: the service only listens on 127.0.0.1. `tailscale serve` puts it on
this PC's Tailscale HTTPS name (https://<pc>.<tailnet>.ts.net), which only devices signed in to
the same tailnet can open. Every request except pairing needs the phone's own key; keys are
stored here only as SHA-256 hashes, in %APPDATA%/FacetBridge/config.json.

Nothing in this file sends anything to the printer yet.
"""
import argparse
import base64
import hashlib
import hmac
import html
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import facet_bridge as fb  # noqa: E402

VERSION = '0.1'
PORT = 8780
APP_URL = 'https://galaga2001.github.io/facet-viewer/'
ORIGINS = {'https://galaga2001.github.io', 'http://localhost:8765', 'http://127.0.0.1:8765',
           'capacitor://localhost'}  # the App Store app (Capacitor serves the page from this origin on iOS)
# Not under AppData: the Microsoft Store build of Python silently redirects AppData writes into its
# own package folder, where nothing else (or the person) would find them.
DATA = Path.home() / 'FacetBridge'
CONFIG = DATA / 'config.json'
JOBS = DATA / 'jobs'
LOG = DATA / 'bridge.log'
INSTALL_DIR = DATA / 'app'
STARTUP = Path(os.environ.get('APPDATA', '')) / 'Microsoft' / 'Windows' / 'Start Menu' / 'Programs' / 'Startup' / 'Facet bridge.vbs'
PAIR_MINUTES = 10
IDLE_STATES = {'IDLE', 'FINISH', 'FAILED'}  # the printer only takes files / jobs in these states
MAX_UPLOAD = 200 * 1024 * 1024
KEEP_JOBS = 20

_lock = threading.Lock()        # config file
_slice_lock = threading.Lock()  # one slice at a time


def log(msg):
    DATA.mkdir(parents=True, exist_ok=True)
    line = f'{time.strftime("%Y-%m-%d %H:%M:%S")} {msg}'
    try:
        if LOG.exists() and LOG.stat().st_size > 1_000_000:
            LOG.replace(LOG.with_suffix('.log.1'))
        with LOG.open('a', encoding='utf-8') as f:
            f.write(line + '\n')
    except OSError:
        pass
    if sys.stdout and not sys.executable.lower().endswith('pythonw.exe'):
        print(line, flush=True)


def sha(s):
    return hashlib.sha256(s.encode()).hexdigest()


def load_config():
    with _lock:
        try:
            return json.loads(CONFIG.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            return {'devices': [], 'pair': None}


def save_config(cfg):
    with _lock:
        DATA.mkdir(parents=True, exist_ok=True)
        tmp = CONFIG.with_suffix('.tmp')
        tmp.write_text(json.dumps(cfg, indent=1), encoding='utf-8')
        tmp.replace(CONFIG)


# ---------------------------------------------------------------- Tailscale

def tailscale_exe():
    for p in (shutil.which('tailscale'), r'C:\Program Files\Tailscale\tailscale.exe'):
        if p and Path(p).exists():
            return p
    return None


def tailscale_status():
    exe = tailscale_exe()
    if not exe:
        return None
    try:
        out = subprocess.run([exe, 'status', '--json'], capture_output=True, text=True, timeout=15, creationflags=_NO_WINDOW)
        return json.loads(out.stdout)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def public_url():
    st = tailscale_status()
    name = ((st or {}).get('Self') or {}).get('DNSName', '').rstrip('.')
    return f'https://{name}' if name else None


_NO_WINDOW = getattr(subprocess, 'CREATE_NO_WINDOW', 0)


# ---------------------------------------------------------------- printers seen on the network

class PrinterWatch(threading.Thread):
    """Listens for Bambu printer announcements now and then (no connection to the printer)."""

    def __init__(self):
        super().__init__(daemon=True)
        self.printers = {}

    def run(self):
        import test_sd_upload as bambu
        while True:
            try:
                found = bambu.discover(seconds=8)
            except Exception as e:  # noqa: BLE001 - keep the service alive
                log(f'printer discovery failed: {e}')
                found = {}
            now = time.time()
            for serial, p in found.items():
                self.printers[serial] = {**p, 'serial': serial, 'last_seen': now}
            time.sleep(60)


# ---------------------------------------------------------------- presets (cached)

class PresetCache:
    def __init__(self):
        self.at = 0
        self.presets = None
        self.lists = {}

    def get(self):
        if not self.presets or time.time() - self.at > 300:
            self.presets = fb.Presets()
            self.lists = {}
            self.at = time.time()
        return self.presets

    def names(self, kind, machine):
        p = self.get()
        key = (kind, machine)
        if key not in self.lists:
            self.lists[key] = [{'name': n, 'mine': n in p.user[kind]} for n in p.names(kind, printer=machine)]
        return self.lists[key]

    def filament_for(self, idx, ftype, machine):
        """The filament preset for an AMS spool: same Bambu filament id, made for this printer if
        possible; else Generic <type>."""
        p = self.get()
        key = ('fid', machine)
        if key not in self.lists:
            by_id = {}
            for item in self.names('filament', machine):
                fid = p.resolve('filament', item['name']).get('filament_id')
                if fid:
                    by_id.setdefault(fid, []).append(item['name'])
            self.lists[key] = by_id
        model = machine.split(' 0.')[0].replace('Bambu Lab ', '')  # "P1S"
        cands = self.lists[key].get(idx or '', [])
        rank = lambda n: (f'@BBL {model}' not in n, '@BBL X1C' not in n, len(n))  # noqa: E731
        if cands:
            return sorted(cands, key=rank)[0]
        generic = [i['name'] for i in self.names('filament', machine) if i['name'].lower().startswith(f'generic {ftype.lower()} ')
                   or i['name'].lower() == f'generic {ftype.lower()}']
        return sorted(generic, key=rank)[0] if generic else None


class PrinterStatus:
    """Reads a printer's status over its local MQTT port (read only: subscribe + pushall, the same
    request Bambu Studio sends), at most every 20 s. Uses the access code Bambu Studio saved; the
    code stays in memory and is never logged or sent anywhere else."""

    def __init__(self):
        self.cache = {}

    def get(self, printer):
        import test_sd_upload as bambu
        serial = printer['serial']
        hit = self.cache.get(serial)
        if hit and time.time() - hit[0] < 20:
            return hit[1]
        code = bambu.saved_codes().get(serial)
        if not code:
            out = {'error': 'Bambu Studio on this PC has no saved access code for this printer.'}
        else:
            ok, rep = bambu.printer_report(printer['ip'], serial, code, quiet=True)
            out = {'error': 'The printer refused the saved access code.'} if not ok else ({'report': rep} if rep else {'error': 'no answer'})
        self.cache[serial] = (time.time(), out)
        return out


def _hex(c):
    c = (c or '').strip()
    return '#' + c[:6].upper() if len(c) >= 6 else None


def describe_printer(p, st, presets, machine):
    """What the phone needs: state, progress, AMS slots with matching presets."""
    out = {k: p[k] for k in ('serial', 'name', 'model', 'last_seen') if k in p}
    # 'cloud' or 'lan', as the printer announces it. In cloud mode current Bambu firmware ignores
    # start commands sent over the local network (files can still be copied to the SD card).
    out['connect'] = p.get('mode') or ''
    if 'error' in st:
        out['error'] = st['error']
        return out
    rep = st['report']
    out['state'] = rep.get('gcode_state')
    if out['state'] in ('RUNNING', 'PAUSE', 'PREPARE'):
        out['job'] = rep.get('subtask_name') or ''
        out['percent'] = rep.get('mc_percent')
        out['minutes_left'] = rep.get('mc_remaining_time')
    slots = []
    for unit in (rep.get('ams') or {}).get('ams') or []:
        u = int(unit.get('id', 0))
        for t in unit.get('tray') or []:
            n = int(t.get('id', 0))
            slot = {'slot': f'{"ABCD"[u % 4]}{n + 1}', 'tray': u * 4 + n}
            if not t.get('tray_type'):
                slot['empty'] = True
            else:
                slot.update({'type': t['tray_type'], 'color': _hex(t.get('tray_color')),
                             'brand': t.get('tray_sub_brands') or '', 'id': t.get('tray_info_idx') or '',
                             'preset': presets.filament_for(t.get('tray_info_idx'), t['tray_type'], machine)})
            slots.append(slot)
    vt = rep.get('vt_tray') or {}
    if vt.get('tray_type'):
        slots.append({'slot': 'Ext', 'tray': 254, 'type': vt['tray_type'], 'color': _hex(vt.get('tray_color')),
                      'brand': vt.get('tray_sub_brands') or '', 'id': vt.get('tray_info_idx') or '',
                      'preset': presets.filament_for(vt.get('tray_info_idx'), vt['tray_type'], machine)})
    out['slots'] = slots
    return out


# ---------------------------------------------------------------- HTTP

class Handler(BaseHTTPRequestHandler):
    server_version = f'FacetBridge/{VERSION}'

    def log_message(self, fmt, *args):  # one short line per request, into our log (never the key)
        log(f'{self.command} {self.path.split("?")[0]} {args[1] if len(args) > 1 else ""}')

    # --- helpers
    def _cors(self):
        origin = self.headers.get('Origin', '')
        if origin in ORIGINS:
            self.send_header('Access-Control-Allow-Origin', origin)
            self.send_header('Vary', 'Origin')
            self.send_header('Access-Control-Allow-Headers', 'Authorization, Content-Type')
            self.send_header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
            self.send_header('Access-Control-Max-Age', '600')

    def _send(self, code, obj=None, body=None, ctype='application/json'):
        data = body if body is not None else json.dumps(obj).encode()
        self.send_response(code)
        self._cors()
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(data)

    def _err(self, code, msg):
        self._send(code, {'error': msg})

    def _body(self):
        n = int(self.headers.get('Content-Length') or 0)
        if n > MAX_UPLOAD:
            raise ValueError('file too large')
        return self.rfile.read(n) if n else b''

    def _device(self):
        auth = self.headers.get('Authorization', '')
        if not auth.startswith('Bearer '):
            return None
        h = sha(auth[7:].strip())
        cfg = load_config()
        for d in cfg['devices']:
            if hmac.compare_digest(d['token_sha256'], h):
                if time.time() - d.get('last_seen', 0) > 300:
                    d['last_seen'] = time.time()
                    save_config(cfg)
                return d
        return None

    # --- verbs
    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_GET(self):
        self._route('GET')

    def do_POST(self):
        self._route('POST')

    def do_DELETE(self):
        self._route('DELETE')

    def _route(self, verb):
        url = urlparse(self.path)
        q = parse_qs(url.query)
        path = url.path.rstrip('/') or '/'
        try:
            if verb == 'GET' and path in ('/', '/api/hello'):
                return self._send(200, {'app': 'Facet bridge', 'version': VERSION})
            if verb == 'POST' and path == '/api/pair':
                return self._pair()
            dev = self._device()
            if not dev:
                return self._err(401, 'This phone is not paired with this PC.')
            if verb == 'GET' and path == '/api/status':
                return self._status(dev)
            if verb == 'GET' and path == '/api/presets':
                machine = (q.get('machine') or [fb.DEFAULTS['machine']])[0]
                return self._send(200, {
                    'machine': machine,
                    'processes': self.server.presets.names('process', machine),
                    'filaments': self.server.presets.names('filament', machine),
                    'beds': fb.BEDS,
                    'defaults': fb.DEFAULTS,
                })
            if verb == 'POST' and path == '/api/slice':
                return self._slice(q, dev)
            if verb == 'POST' and path.startswith('/api/jobs/') and path.endswith('/send'):
                return self._send_job(path.split('/')[3], dev)
            if verb == 'POST' and path.startswith('/api/jobs/') and path.endswith('/start'):
                return self._start_job(path.split('/')[3], q, dev)
            if verb == 'GET' and path.startswith('/api/jobs/'):
                return self._job_file(path)
            if verb == 'DELETE' and path == '/api/device':
                cfg = load_config()
                cfg['devices'] = [d for d in cfg['devices'] if d['id'] != dev['id']]
                save_config(cfg)
                log(f'phone "{dev["name"]}" unpaired itself')
                return self._send(200, {'ok': True})
            return self._err(404, 'unknown request')
        except Exception as e:  # noqa: BLE001
            log(f'error on {verb} {path}: {e}\n{traceback.format_exc()}')
            return self._err(500, str(e))

    def _pair(self):
        try:
            req = json.loads(self._body() or b'{}')
        except ValueError:
            return self._err(400, 'bad request')
        code = str(req.get('code') or '')
        cfg = load_config()
        pend = cfg.get('pair')
        if not pend or time.time() > pend['expires'] or not code or not hmac.compare_digest(pend['code_sha256'], sha(code)):
            return self._err(403, 'That pairing code has expired or was already used. Run "pair" on the PC again.')
        token = secrets.token_urlsafe(32)
        name = str(req.get('device') or 'Phone')[:60]
        dev = {'id': secrets.token_hex(6), 'name': name, 'token_sha256': sha(token), 'paired_at': time.time(), 'last_seen': time.time()}
        cfg['devices'].append(dev)
        cfg['pair'] = None  # one use only
        save_config(cfg)
        log(f'paired phone "{name}"')
        return self._send(200, {'token': token, 'pc': os.environ.get('COMPUTERNAME', 'PC'), 'version': VERSION})

    def _status(self, dev):
        printers = sorted(self.server.watch.printers.values(), key=lambda p: p.get('name', ''))
        try:
            studio = str(fb.studio_exe())
        except SystemExit:
            studio = None
        machine = fb.DEFAULTS['machine']
        return self._send(200, {
            'pc': os.environ.get('COMPUTERNAME', 'PC'),
            'version': VERSION,
            'device': dev['name'],
            'studio': bool(studio),
            'printers': [describe_printer(p, self.server.status.get(p), self.server.presets, machine) for p in printers],
            'busy': _slice_lock.locked(),
        })

    def _slice(self, q, dev):
        data = self._body()
        if not data:
            return self._err(400, 'no model sent')
        name = os.path.basename((q.get('name') or ['model.3mf'])[0]) or 'model.3mf'
        ext = os.path.splitext(name)[1].lower()
        if ext not in ('.3mf', '.stl', '.step', '.stp', '.obj'):
            return self._err(400, 'send a .3mf, .stl, .step or .obj file')
        overrides = {}
        for kv in q.get('set', []):
            k, _, v = kv.partition('=')
            if k.strip():
                overrides[k.strip()] = v.strip()
        job = time.strftime('%Y%m%d-%H%M%S-') + secrets.token_hex(3)
        jdir = JOBS / job
        jdir.mkdir(parents=True)
        src = jdir / f'model{ext}'
        src.write_bytes(data)
        if not _slice_lock.acquire(timeout=600):
            return self._err(503, 'the PC is busy slicing something else')
        try:
            r = fb.slice_model(src, jdir / 'plate.gcode.3mf',
                               machine=(q.get('machine') or [None])[0],
                               process=(q.get('process') or [None])[0],
                               filaments=q.get('filament') or None,
                               bed=(q.get('bed') or [None])[0],
                               overrides=overrides, orient=(q.get('orient') or ['0'])[0] == '1',
                               arrange=(q.get('arrange') or ['1'])[0] == '1',
                               filament_colors=q.get('color') or None,
                               presets=self.server.presets.get(), log=log)
        except (RuntimeError, KeyError, ValueError) as e:
            shutil.rmtree(jdir, ignore_errors=True)
            return self._err(422, str(e))
        finally:
            _slice_lock.release()
        import zipfile
        with zipfile.ZipFile(jdir / 'plate.gcode.3mf') as z:
            for pl in r['plates']:
                if pl.get('picture'):
                    (jdir / f'plate_{pl["index"]}.png').write_bytes(z.read(pl['picture']))
        info = {'job': job, 'name': name, 'device': dev['name'], 'created': time.time(),
                **{k: r[k] for k in ('plates', 'machine', 'process', 'filaments', 'bed', 'overrides', 'slice_seconds')}}
        (jdir / 'job.json').write_text(json.dumps(info, indent=1), encoding='utf-8')
        log(f'sliced {name} for "{dev["name"]}": ' + ', '.join(f'{fb.fmt_time(p["seconds"])} {p["grams"]} g' for p in r['plates']))
        prune_jobs()
        return self._send(200, info)

    # ---- to the printer: copy to the SD card, then (separately) ask it to start

    def _job(self, job):
        if not job or not all(c.isalnum() or c == '-' for c in job):
            return None, None
        jdir = JOBS / job
        try:
            return jdir, json.loads((jdir / 'job.json').read_text(encoding='utf-8'))
        except (OSError, ValueError):
            return None, None

    def _ready_printer(self):
        """(printer, report) for the first printer, read fresh; or (None, error message)."""
        import test_sd_upload as bambu
        printers = sorted(self.server.watch.printers.values(), key=lambda p: p.get('name', ''))
        if not printers:
            return None, 'No printer has been seen on the network yet.'
        p = printers[0]
        self.server.status.cache.pop(p['serial'], None)  # never act on an old reading
        st = self.server.status.get(p)
        if 'error' in st:
            return None, st['error']
        state = (st['report'] or {}).get('gcode_state')
        if state not in IDLE_STATES:
            what = {'RUNNING': 'printing', 'PAUSE': 'paused', 'PREPARE': 'getting ready to print'}.get(state, f'busy ({state})')
            return None, f'The printer is {what}. Try again when it has finished.'
        code = bambu.saved_codes().get(p['serial'])
        return {**p, 'code': code}, st['report']

    def _send_job(self, job, dev):
        import test_sd_upload as bambu
        jdir, info = self._job(job)
        if not info:
            return self._err(404, 'That sliced plate is no longer on the PC. Slice it again.')
        p, rep = self._ready_printer()
        if not p:
            return self._err(409, rep)
        stem = re.sub(r'[^A-Za-z0-9_-]+', '_', os.path.splitext(info.get('name') or 'facet')[0]).strip('_')[:48] or 'facet'
        remote = f'{stem}_{job[-6:]}.gcode.3mf'
        try:
            bambu.upload_file(p['ip'], p['code'], (jdir / 'plate.gcode.3mf').read_bytes(), remote)
        except Exception as e:  # noqa: BLE001
            log(f'upload to the printer failed: {e}')
            return self._err(502, f'Copying to the printer failed: {e}')
        info['sent'] = {'file': remote, 'serial': p['serial'], 'at': time.time()}
        (jdir / 'job.json').write_text(json.dumps(info, indent=1), encoding='utf-8')
        log(f'sent {remote} to {p.get("name")} for "{dev["name"]}"')
        return self._send(200, {'ok': True, 'file': remote, 'printer': p.get('name')})

    def _start_job(self, job, q, dev):
        import test_sd_upload as bambu
        jdir, info = self._job(job)
        if not info or not info.get('sent'):
            return self._err(409, 'Send the plate to the printer first.')
        p, rep = self._ready_printer()
        if not p:
            return self._err(409, rep)
        tray = int((q.get('tray') or ['-1'])[0])
        remote = info['sent']['file']
        plate = (info.get('plates') or [{}])[0].get('index', 1)
        payload = {'print': {
            'sequence_id': str(int(time.time()) % 100000), 'command': 'project_file',
            'param': f'Metadata/plate_{plate}.gcode', 'url': f'file:///sdcard/{remote}', 'file': remote, 'md5': '',
            'project_id': '0', 'profile_id': '0', 'task_id': '0', 'subtask_id': '0',
            'subtask_name': os.path.splitext(os.path.splitext(remote)[0])[0],
            'timelapse': False, 'bed_type': 'auto', 'bed_levelling': True, 'flow_cali': False,
            'vibration_cali': False, 'layer_inspect': False,
            'use_ams': 0 <= tray < 254, 'ams_mapping': [tray] if 0 <= tray < 254 else [],
        }}
        ok, reports = bambu.send_command(p['ip'], p['serial'], p['code'], payload, wait=12)
        if not ok:
            return self._err(502, 'The printer refused the connection.')
        answer = next((r for r in reports if r.get('command') == 'project_file'), None)
        states = [r.get('gcode_state') for r in reports if r.get('gcode_state')]
        started = any(s in ('PREPARE', 'RUNNING', 'SLICING') for s in states) or (answer or {}).get('result', '').lower() == 'success'
        log(f'start {remote} for "{dev["name"]}": answer={json.dumps(answer)[:600] if answer else None} states={states[-3:]}')
        if started:
            info['started'] = time.time()
            (jdir / 'job.json').write_text(json.dumps(info, indent=1), encoding='utf-8')
            return self._send(200, {'ok': True, 'printer': p.get('name')})
        reason = (answer or {}).get('reason') or (answer or {}).get('result') or 'no answer'
        return self._send(200, {'ok': False, 'reason': reason, 'file': remote,
                                'hint': f'Start it in Bambu Handy: Printer > SD card > {remote}.'})

    def _job_file(self, path):
        parts = path.split('/')
        if len(parts) != 5:
            return self._err(404, 'unknown file')
        job, fname = parts[3], parts[4]
        if not all(c.isalnum() or c == '-' for c in job) or fname not in [f'plate_{i}.png' for i in range(1, 51)] + ['job.json']:
            return self._err(404, 'unknown file')
        f = JOBS / job / fname
        if not f.exists():
            return self._err(404, 'not found')
        return self._send(200, body=f.read_bytes(), ctype='image/png' if fname.endswith('.png') else 'application/json')


def prune_jobs():
    if not JOBS.exists():
        return
    jobs = sorted((p for p in JOBS.iterdir() if p.is_dir()), key=lambda p: p.name)
    for old in jobs[:-KEEP_JOBS]:
        shutil.rmtree(old, ignore_errors=True)


def serve(port=PORT):
    srv = ThreadingHTTPServer(('127.0.0.1', port), Handler)
    srv.daemon_threads = True
    srv.presets = PresetCache()
    srv.watch = PrinterWatch()
    srv.status = PrinterStatus()
    srv.watch.start()
    # read the presets once now, so the phone's first Print screen opens quickly
    threading.Thread(target=lambda: [srv.presets.names(k, fb.DEFAULTS['machine']) for k in ('process', 'filament')],
                     daemon=True).start()
    log(f'Facet bridge {VERSION} listening on http://127.0.0.1:{port} (share it with: tailscale serve --bg {port})')
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


# ---------------------------------------------------------------- pairing page

QR_PAGE = """<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pair a phone with Facet</title>
<style>body{font:16px system-ui,sans-serif;max-width:560px;margin:40px auto;padding:0 16px;color:#1b242d}
#qr svg{width:300px;height:300px}code{word-break:break-all;font-size:12px;background:#f1f3f5;padding:6px;display:block;border-radius:6px}
.small{color:#5b6672;font-size:14px}</style></head><body>
<h1>Pair a phone with Facet</h1>
<p>On the iPhone, open the Camera and point it at this code, then tap the link.</p>
<div id="qr"></div>
<p class="small">Using Facet from the Home Screen? Copy this link into Facet's <b>Print &gt; Pair</b> box instead:</p>
<code id="link">%(link)s</code>
<p class="small">Works once, until %(until)s. Then close this page.</p>
<script src="https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js"></script>
<script>const q=qrcode(0,'M');q.addData(document.getElementById('link').textContent);q.make();
document.getElementById('qr').innerHTML=q.createSvgTag({cellSize:6,margin:2,scalable:true});</script>
</body></html>"""


def start_pairing(open_page=True):
    url = public_url()
    if not url:
        sys.exit('Tailscale is not running on this PC (or not signed in). Start Tailscale and try again.')
    code = secrets.token_urlsafe(12)
    cfg = load_config()
    cfg['pair'] = {'code_sha256': sha(code), 'expires': time.time() + PAIR_MINUTES * 60}
    save_config(cfg)
    payload = base64.urlsafe_b64encode(json.dumps({'u': url, 'c': code, 'n': os.environ.get('COMPUTERNAME', 'PC')},
                                                  separators=(',', ':')).encode()).decode().rstrip('=')
    link = f'{APP_URL}#pair={payload}'
    until = time.strftime('%H:%M', time.localtime(time.time() + PAIR_MINUTES * 60))
    page = DATA / 'pair.html'
    page.write_text(QR_PAGE % {'link': html.escape(link), 'until': until}, encoding='utf-8')
    print(f'Pairing open until {until}. Scan the QR code on the page that just opened, or use this link:\n{link}')
    if open_page:
        os.startfile(str(page))  # noqa: S606 - opens the local page in the default browser
    return link


# ---------------------------------------------------------------- install

FILES = ('bridge_server.py', 'facet_bridge.py', 'test_sd_upload.py')


def install():
    INSTALL_DIR.mkdir(parents=True, exist_ok=True)
    for f in FILES:
        shutil.copyfile(HERE / f, INSTALL_DIR / f)
    pyw = Path(sys.executable).with_name('pythonw.exe')
    if not pyw.exists():
        pyw = Path(sys.executable)
    _write_real(STARTUP, 'CreateObject("WScript.Shell").Run """{}"" ""{}"" serve", 0, False\r\n'.format(
        pyw, INSTALL_DIR / 'bridge_server.py'))
    if not _exists_real(STARTUP):
        print('Could not add it to Startup; start it yourself with: pythonw bridge_server.py serve')
    print(f'Copied the bridge to {INSTALL_DIR}')
    print(f'It starts at sign-in ({STARTUP})')
    # start it now (if not already running)
    if not _running():
        subprocess.Popen([str(pyw), str(INSTALL_DIR / 'bridge_server.py'), 'serve'], creationflags=_NO_WINDOW,
                         close_fds=True, cwd=str(INSTALL_DIR))
        time.sleep(2)
    print('Service running.' if _running() else 'The service did not start; see ' + str(LOG))
    exe = tailscale_exe()
    if not exe:
        print('Tailscale not found: install it, then run install again.')
        return
    # When Serve is not yet allowed on the tailnet, tailscale prints a link and waits; don't hang on it.
    try:
        r = subprocess.run([exe, 'serve', '--bg', str(PORT)], capture_output=True, text=True, timeout=20,
                           creationflags=_NO_WINDOW)
        ok, out = r.returncode == 0, (r.stdout + r.stderr).strip()
    except subprocess.TimeoutExpired as e:
        ok = False
        out = ((e.stdout or b'') + (e.stderr or b'')).decode('utf-8', 'replace').strip() if isinstance(e.stdout, bytes) \
            else ((e.stdout or '') + (e.stderr or '')).strip()
    if ok:
        print(f'Shared over Tailscale: {public_url()}')
    else:
        print('Tailscale could not share it yet:\n  ' + (out or 'no answer').replace('\n', '\n  '))
        print('Open that link to allow Serve (and HTTPS) on your tailnet, then run install again.')


def uninstall():
    exe = tailscale_exe()
    if exe:
        subprocess.run([exe, 'serve', '--https=443', 'off'], capture_output=True, timeout=30)
    _ps(f"Remove-Item -LiteralPath '{STARTUP}' -ErrorAction SilentlyContinue")
    print('No longer starts at sign-in and no longer shared over Tailscale.')
    print(f'Stop the running copy from Task Manager (pythonw.exe) or sign out. Files left in {INSTALL_DIR} and {DATA}.')


def _ps(script):
    """Run PowerShell in its own process: the Store build of Python redirects AppData writes
    made by Python itself, but not those of a separate program."""
    enc = base64.b64encode(script.encode('utf-16-le')).decode()
    return subprocess.run(['powershell', '-NoProfile', '-NonInteractive', '-EncodedCommand', enc],
                          capture_output=True, text=True, timeout=30, creationflags=_NO_WINDOW)


def _write_real(path, text):
    b64 = base64.b64encode(text.encode('utf-8')).decode()
    _ps(f"New-Item -ItemType Directory -Force -Path '{path.parent}' | Out-Null; "
        f"[IO.File]::WriteAllBytes('{path}', [Convert]::FromBase64String('{b64}'))")


def _exists_real(path):
    return _ps(f"Test-Path -LiteralPath '{path}'").stdout.strip() == 'True'


def _running():
    import urllib.request
    try:
        with urllib.request.urlopen(f'http://127.0.0.1:{PORT}/api/hello', timeout=2) as r:
            return json.loads(r.read()).get('app') == 'Facet bridge'
    except (OSError, ValueError):
        return False


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd', required=True)
    s = sub.add_parser('serve')
    s.add_argument('--port', type=int, default=PORT)
    p = sub.add_parser('pair')
    p.add_argument('--no-open', action='store_true')
    sub.add_parser('devices')
    f = sub.add_parser('forget')
    f.add_argument('name')
    sub.add_parser('install')
    sub.add_parser('uninstall')
    a = ap.parse_args(argv)
    if a.cmd == 'serve':
        serve(a.port)
    elif a.cmd == 'pair':
        start_pairing(not a.no_open)
    elif a.cmd == 'devices':
        devs = load_config()['devices']
        for d in devs:
            print(f'{d["name"]}  paired {time.strftime("%Y-%m-%d %H:%M", time.localtime(d["paired_at"]))}, '
                  f'last seen {time.strftime("%Y-%m-%d %H:%M", time.localtime(d.get("last_seen", 0)))}')
        print(f'{len(devs)} paired phone(s).')
    elif a.cmd == 'forget':
        cfg = load_config()
        before = len(cfg['devices'])
        cfg['devices'] = [d for d in cfg['devices'] if d['name'] != a.name]
        save_config(cfg)
        print(f'Removed {before - len(cfg["devices"])} phone(s).')
    elif a.cmd == 'install':
        install()
    elif a.cmd == 'uninstall':
        uninstall()


if __name__ == '__main__':
    main()
