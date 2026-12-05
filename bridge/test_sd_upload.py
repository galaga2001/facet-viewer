"""
One-time test of the no-typing setup: can this PC find the Bambu printer on its own,
use the access code Bambu Studio already saved, and copy a file onto the printer's
SD card while the printer stays in normal (cloud) mode?

1. Listens on the home network for the printer's own announcement (the same way
   Bambu Studio finds printers). Nothing is sent to the printer in this step
   except a standard "who's there?" network query.
2. Reads the printer's LAN access code from Bambu Studio's settings on this PC,
   after asking you. The code is never printed, saved or sent anywhere else.
3. Uploads a tiny text file to the SD card over the encrypted file transfer
   (FTPS, port 990) Bambu Studio uses for "Send", checks it arrived, deletes it.

Nothing is printed and no printer settings are changed. Run it while the printer is idle.
If anything can't be found automatically, it asks you instead.

--auto: asks nothing. Uses the saved code, reads the printer's status first (read-only, the
same status messages Bambu Studio shows) and only uploads if the printer is idle.
"""
import argparse
import concurrent.futures
import ftplib
import getpass
import io
import json
import os
import re
import select
import socket
import ssl
import sys
import time

SSDP_GROUP = '239.255.255.250'
SSDP_PORTS = (2021, 1990)          # Bambu printers announce on these UDP ports
LISTEN_SECONDS = 20
MODELS = {
    'C11': 'P1P', 'C12': 'P1S', 'BL-P001': 'X1 Carbon', 'BL-P002': 'X1', 'C13': 'X1E',
    'N1': 'A1 mini', 'N2S': 'A1', 'O1D': 'H2D',
}


# ---------------------------------------------------------------- 1. find the printer

def _headers(text):
    out = {}
    for line in text.splitlines()[1:]:
        if ':' in line:
            k, v = line.split(':', 1)
            out[k.strip().lower()] = v.strip()
    return out


def discover(seconds=LISTEN_SECONDS):
    """Listen for Bambu printer announcements; returns {serial: {ip, name, model, ...}}."""
    socks = []
    for port in SSDP_PORTS:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind(('', port))
        except OSError as e:
            print(f'  (could not listen on port {port}: {e})')
            s.close()
            continue
        try:
            mreq = socket.inet_aton(SSDP_GROUP) + socket.inet_aton('0.0.0.0')
            s.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, mreq)
        except OSError:
            pass
        socks.append(s)
    if not socks:
        return {}

    # a standard SSDP search, so printers answer straight away instead of on their next announcement
    probe = ('M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1990\r\nMAN: "ssdp:discover"\r\n'
             'MX: 3\r\nST: urn:bambulab-com:device:3dprinter:1\r\n\r\n').encode()
    for port in SSDP_PORTS:
        try:
            socks[0].sendto(probe, (SSDP_GROUP, port))
        except OSError:
            pass

    found = {}
    end = time.time() + seconds
    quiet_after = None
    while time.time() < end:
        if quiet_after and time.time() > quiet_after:
            break
        ready, _, _ = select.select(socks, [], [], 0.5)
        for s in ready:
            try:
                data, addr = s.recvfrom(4096)
            except OSError:
                continue
            text = data.decode('utf-8', 'replace')
            if 'bambulab' not in text.lower():
                continue
            h = _headers(text)
            serial = h.get('usn', '').strip()
            if not serial or serial in found:
                continue
            ip = h.get('location', '').strip() or addr[0]
            ip = re.sub(r'^\w+://', '', ip).split('/')[0].split(':')[0]
            model = h.get('devmodel.bambu.com', '')
            found[serial] = {
                'ip': ip,
                'name': h.get('devname.bambu.com', ''),
                'model': MODELS.get(model, model or 'unknown model'),
                'mode': h.get('devconnect.bambu.com', ''),
            }
            print(f"  Heard: {found[serial]['name'] or 'printer'} ({found[serial]['model']}) at {ip}")
            quiet_after = time.time() + 4   # give other printers a moment, then stop
    for s in socks:
        s.close()
    return found


def local_ipv4():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(('10.255.255.255', 1))   # picks the LAN interface; no packet is sent
        return s.getsockname()[0]
    finally:
        s.close()


def scan_for_printers():
    """Fallback when announcements are blocked: hosts on this /24 with Bambu's ports 8883 and 990 open."""
    me = local_ipv4()
    base = '.'.join(me.split('.')[:3])

    def probe(ip):
        for port in (8883, 990):
            try:
                with socket.create_connection((ip, port), timeout=0.6):
                    pass
            except OSError:
                return None
        return ip

    with concurrent.futures.ThreadPoolExecutor(64) as pool:
        hits = [ip for ip in pool.map(probe, [f'{base}.{i}' for i in range(1, 255)]) if ip and ip != me]
    return hits


# ---------------------------------------------------------------- printer status (read-only MQTT)

def _varint(n):
    out = bytearray()
    while True:
        b = n % 128
        n //= 128
        out.append(b | (0x80 if n else 0))
        if not n:
            return bytes(out)


def _mstr(s):
    b = s.encode()
    return len(b).to_bytes(2, 'big') + b


def _packet(kind, body):
    return bytes([kind]) + _varint(len(body)) + body


def _read_packet(sock):
    head = sock.recv(1)
    if not head:
        raise ConnectionError('closed')
    mult, length = 1, 0
    while True:
        b = sock.recv(1)[0]
        length += (b & 0x7F) * mult
        if not b & 0x80:
            break
        mult *= 128
    body = b''
    while len(body) < length:
        chunk = sock.recv(length - len(body))
        if not chunk:
            raise ConnectionError('closed')
        body += chunk
    return head[0], body


def printer_report(ip, serial, code, wait=12, quiet=False):
    """Returns (login_ok, report dict or None): the printer's full status ("print" section of its
    reply to pushall: gcode_state, ams trays, ...). Read only, same as printer_state."""
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    try:
        raw = socket.create_connection((ip, 8883), timeout=8)
        sock = ctx.wrap_socket(raw, server_hostname=ip)
    except OSError as e:
        if not quiet:
            print(f'  Status connection failed: {e}')
        return False, None
    report = {}
    try:
        cid = f'facet-bridge-{int(time.time())}'
        body = _mstr('MQTT') + bytes([4, 0xC2]) + (60).to_bytes(2, 'big') + _mstr(cid) + _mstr('bblp') + _mstr(code)
        sock.sendall(_packet(0x10, body))
        kind, ack = _read_packet(sock)
        if kind != 0x20 or len(ack) < 2 or ack[1] != 0:
            return False, None
        sock.sendall(_packet(0x82, (1).to_bytes(2, 'big') + _mstr(f'device/{serial}/report') + b'\x00'))
        req = json.dumps({'pushing': {'sequence_id': '0', 'command': 'pushall'}}).encode()
        sock.sendall(_packet(0x30, _mstr(f'device/{serial}/request') + req))
        end = time.time() + wait
        sock.settimeout(1.0)
        while time.time() < end:
            try:
                kind, body = _read_packet(sock)
            except socket.timeout:
                continue
            if kind >> 4 != 3:
                continue
            tlen = int.from_bytes(body[:2], 'big')
            payload = body[2 + tlen + (2 if kind & 0x06 else 0):]
            try:
                msg = json.loads(payload)
            except ValueError:
                continue
            pr = msg.get('print')
            if isinstance(pr, dict):
                report.update(pr)
                if 'ams' in pr and 'gcode_state' in report:   # the full status has arrived
                    break
        return True, report or None
    except (OSError, ConnectionError, IndexError) as e:
        if not quiet:
            print(f'  Status read failed: {e}')
        return False, report or None
    finally:
        try:
            sock.sendall(b'\xe0\x00')   # DISCONNECT
        except OSError:
            pass
        sock.close()


def printer_state(ip, serial, code, wait=12):
    """Returns (login_ok, gcode_state or None). Only subscribes to status reports and asks for a
    full status message ("pushall"), the same request Bambu Studio sends when it connects."""
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    try:
        raw = socket.create_connection((ip, 8883), timeout=8)
        sock = ctx.wrap_socket(raw, server_hostname=ip)
    except OSError as e:
        print(f'  Status connection failed: {e}')
        return False, None
    try:
        cid = f'facet-test-{int(time.time())}'
        body = _mstr('MQTT') + bytes([4, 0xC2]) + (60).to_bytes(2, 'big') + _mstr(cid) + _mstr('bblp') + _mstr(code)
        sock.sendall(_packet(0x10, body))
        kind, ack = _read_packet(sock)
        if kind != 0x20 or len(ack) < 2 or ack[1] != 0:
            return False, None
        sock.sendall(_packet(0x82, (1).to_bytes(2, 'big') + _mstr(f'device/{serial}/report') + b'\x00'))
        req = json.dumps({'pushing': {'sequence_id': '0', 'command': 'pushall'}}).encode()
        sock.sendall(_packet(0x30, _mstr(f'device/{serial}/request') + req))
        end = time.time() + wait
        sock.settimeout(1.0)
        while time.time() < end:
            try:
                kind, body = _read_packet(sock)
            except socket.timeout:
                continue
            if kind >> 4 != 3:
                continue
            tlen = int.from_bytes(body[:2], 'big')
            payload = body[2 + tlen + (2 if kind & 0x06 else 0):]
            try:
                msg = json.loads(payload)
            except ValueError:
                continue
            state = (msg.get('print') or {}).get('gcode_state')
            if state:
                return True, state
        return True, None
    except (OSError, ConnectionError, IndexError) as e:
        print(f'  Status read failed: {e}')
        return False, None
    finally:
        try:
            sock.sendall(b'\xe0\x00')   # DISCONNECT
        except OSError:
            pass
        sock.close()


# ---------------------------------------------------------------- 2. the saved access code

def bambu_conf_path():
    return os.path.join(os.environ.get('APPDATA', ''), 'BambuStudio', 'BambuStudio.conf')


def saved_codes():
    """{serial: code} from Bambu Studio's settings file. Values are never printed."""
    path = bambu_conf_path()
    if not os.path.isfile(path):
        return {}
    with open(path, encoding='utf-8') as f:
        text = '\n'.join(l for l in f.read().splitlines() if not l.lstrip().startswith('#'))
    try:
        conf = json.loads(text)
    except ValueError:
        return {}
    codes = {}
    for key in ('user_access_code', 'access_code'):   # user_access_code = typed by the user, wins
        section = conf.get(key)
        if isinstance(section, dict):
            for serial, code in section.items():
                if isinstance(code, str) and code.strip() and serial not in codes:
                    codes[serial] = code.strip()
    return codes


# ---------------------------------------------------------------- 3. upload over FTPS

class ImplicitFTPS(ftplib.FTP_TLS):
    """Bambu printers speak FTP inside TLS from the first byte (implicit FTPS)."""

    def __init__(self, *a, **k):
        super().__init__(*a, **k)
        self._sock = None

    @property
    def sock(self):
        return self._sock

    @sock.setter
    def sock(self, value):
        if value is not None and not isinstance(value, ssl.SSLSocket):
            value = self.context.wrap_socket(value, server_hostname=self.host)
        self._sock = value

    def ntransfercmd(self, cmd, rest=None):
        # the printer wants the data connection to reuse the control connection's TLS session
        conn, size = ftplib.FTP.ntransfercmd(self, cmd, rest)
        if self._prot_p:
            conn = self.context.wrap_socket(conn, server_hostname=self.host, session=self.sock.session)
        return conn, size

    def storbinary(self, cmd, fp, blocksize=8192, callback=None, rest=None):
        # same as the standard one, minus the TLS shutdown handshake the printer never answers
        self.voidcmd('TYPE I')
        with self.transfercmd(cmd, rest) as conn:
            while True:
                buf = fp.read(blocksize)
                if not buf:
                    break
                conn.sendall(buf)
                if callback:
                    callback(buf)
        return self.voidresp()


def upload_file(ip, code, data, remote_name):
    """Put `data` (bytes) on the printer's SD card as `remote_name` (card root). Raises on failure."""
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE  # the printer uses its own self-signed certificate
    ftp = ImplicitFTPS(context=ctx, timeout=30)
    ftp.connect(ip, 990)
    try:
        ftp.login('bblp', code)
        ftp.prot_p()
        ftp.storbinary(f'STOR {remote_name}', io.BytesIO(data))
        files = ftp.nlst()
        if remote_name not in files and f'/{remote_name}' not in files:
            raise OSError('the file did not show up on the SD card')
    finally:
        try:
            ftp.quit()
        except Exception:
            pass


def send_command(ip, serial, code, payload, wait=10):
    """Publish one request to the printer and collect what it reports back for `wait` seconds.
    Returns (login_ok, [print sections of the reports])."""
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    raw = socket.create_connection((ip, 8883), timeout=8)
    sock = ctx.wrap_socket(raw, server_hostname=ip)
    seen = []
    try:
        cid = f'facet-bridge-{int(time.time())}'
        body = _mstr('MQTT') + bytes([4, 0xC2]) + (60).to_bytes(2, 'big') + _mstr(cid) + _mstr('bblp') + _mstr(code)
        sock.sendall(_packet(0x10, body))
        kind, ack = _read_packet(sock)
        if kind != 0x20 or len(ack) < 2 or ack[1] != 0:
            return False, seen
        sock.sendall(_packet(0x82, (1).to_bytes(2, 'big') + _mstr(f'device/{serial}/report') + b'\x00'))
        time.sleep(0.3)
        sock.sendall(_packet(0x30, _mstr(f'device/{serial}/request') + json.dumps(payload).encode()))
        end = time.time() + wait
        sock.settimeout(1.0)
        while time.time() < end:
            try:
                kind, body = _read_packet(sock)
            except socket.timeout:
                continue
            if kind >> 4 != 3:
                continue
            tlen = int.from_bytes(body[:2], 'big')
            try:
                msg = json.loads(body[2 + tlen + (2 if kind & 0x06 else 0):])
            except ValueError:
                continue
            if isinstance(msg.get('print'), dict):
                seen.append(msg['print'])
        return True, seen
    finally:
        try:
            sock.sendall(b'\xe0\x00')   # DISCONNECT
        except OSError:
            pass
        sock.close()


def upload_test(ip, code):
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE  # the printer uses its own self-signed certificate
    name = f'facet_bridge_test_{int(time.time())}.txt'
    print(f'\nConnecting to {ip}:990 ...')
    try:
        ftp = ImplicitFTPS(context=ctx, timeout=15)
        ftp.connect(ip, 990)
        ftp.login('bblp', code)
        ftp.prot_p()
        print('  Logged in.')
        ftp.storbinary(f'STOR {name}', io.BytesIO(b'Facet bridge test file. Safe to delete.\n'))
        print(f'  Uploaded {name} to the SD card.')
        files = ftp.nlst()
        print(f'  The SD card holds {len(files)} item(s).')
        found = name in files or f'/{name}' in files
        print('  Test file seen on the card: ' + ('yes' if found else 'NO'))
        ftp.delete(name)
        print('  Test file deleted again.')
        try:
            ftp.quit()
        except Exception:
            pass
        return 'PASS' if found else 'UNCLEAR'
    except ftplib.error_perm as e:
        print(f'  Refused by the printer: {e}')
        return 'REFUSED'
    except (socket.timeout, ConnectionRefusedError, OSError) as e:
        print(f'  Could not connect: {e}')
        return 'COULD NOT CONNECT'


# ---------------------------------------------------------------- main

def main():
    print(__doc__)
    if input('Is the printer idle (not printing)? [y/N] ').strip().lower() != 'y':
        print('OK, run this again once the printer is idle.')
        return 1

    found_ip = found_code = False

    print(f'\nStep 1: listening for printers on the home network (up to {LISTEN_SECONDS} s) ...')
    printers = discover()
    serial = ip = None
    if len(printers) == 1:
        serial, info = next(iter(printers.items()))
        ip = info['ip']
        found_ip = True
    elif len(printers) > 1:
        items = list(printers.items())
        for i, (s, info) in enumerate(items, 1):
            print(f"  {i}. {info['name'] or 'printer'} ({info['model']}) at {info['ip']}")
        pick = input('Which printer? Number: ').strip()
        if pick.isdigit() and 1 <= int(pick) <= len(items):
            serial, info = items[int(pick) - 1]
            ip = info['ip']
            found_ip = True
    if not ip:
        print('  No printer heard. (Windows may have blocked Python from listening: if a firewall\n'
              '  box popped up, allow it on Private networks and run this again.)')
        ip = input('Printer IP address (printer screen: Settings > WLAN): ').strip()

    print('\nStep 2: the LAN access code.')
    code = None
    codes = saved_codes()
    match = codes.get(serial) if serial else (next(iter(codes.values())) if len(codes) == 1 else None)
    if match:
        ans = input('  Bambu Studio on this PC has saved the access code for this printer.\n'
                    '  Use it for this test? It is not shown, saved or sent anywhere else. [Y/n] ').strip().lower()
        if ans in ('', 'y', 'yes'):
            code = match
            found_code = True
    elif codes:
        print(f'  Bambu Studio has {len(codes)} saved code(s), but none for the printer that was heard.')
    else:
        print("  No saved code found in Bambu Studio's settings.")
    if not code:
        code = getpass.getpass('  LAN access code (hidden while you type): ').strip()
    if not ip or not code:
        print('Need both the IP address and the access code.')
        return 1

    print('\nStep 3: test upload.')
    result = upload_test(ip, code)

    print('\n' + '-' * 60)
    print(f"Printer found automatically:     {'yes' if found_ip else 'no (typed)'}")
    print(f"Access code found automatically: {'yes' if found_code else 'no (typed)'}")
    print(f'SD card upload:                  {result}')
    if result == 'PASS' and found_ip and found_code:
        print('\nRESULT: PASS. No-typing setup works: the bridge can find the printer, use the\n'
              'saved code and put sliced files on the SD card in cloud mode.')
    elif result == 'PASS':
        print('\nRESULT: PASS for the upload; part of the setup still needed typing (see above).')
    elif result == 'REFUSED':
        print('\nRESULT: REFUSED. If the code is right, the printer blocks uploads from outside apps in this mode.')
    else:
        print(f'\nRESULT: {result}.')
    return 0 if result == 'PASS' else 2


IDLE_STATES = {'IDLE', 'FINISH', 'FAILED'}


def auto_main():
    """No questions: find printer, use the saved code, check it's idle, then test the upload."""
    print('Automatic printer test (no questions asked)\n')
    codes = saved_codes()
    print(f"Saved access codes in Bambu Studio: {len(codes)}")

    print(f'\nStep 1: listening for printers (up to {LISTEN_SECONDS} s) ...')
    printers = discover()
    how = 'announcement'
    candidates = []   # (ip, serial)
    for serial, info in printers.items():
        candidates.append((info['ip'], serial))
    if not candidates:
        print('  Nothing heard (Windows may be blocking incoming announcements). Scanning the network ...')
        how = 'network scan'
        hosts = scan_for_printers()
        print(f'  Hosts with the printer ports open: {len(hosts)}')
        candidates = [(ip, serial) for ip in hosts for serial in codes]

    print('\nStep 2: logging in with the saved code and reading the printer status ...')
    chosen = None
    for ip, serial in candidates:
        code = codes.get(serial)
        if not code:
            print(f'  {ip}: no saved code for this printer')
            continue
        ok, state = printer_state(ip, serial, code)
        if ok:
            chosen = (ip, serial, code, state)
            print(f"  {ip}: login OK, printer status = {state or 'not reported'}")
            break
        print(f'  {ip}: login with the saved code did not work')

    print('\n' + '-' * 60)
    print(f"Printer found automatically:     {'yes, by ' + how if candidates else 'no'}")
    print(f"Saved code works:                {'yes' if chosen else 'no'}")
    if not chosen:
        print('\nRESULT: STOPPED before uploading (no printer + working saved code). Nothing was sent to the SD card.')
        return 2
    ip, serial, code, state = chosen
    print(f"Printer status:                  {state or 'unknown'}")
    if state not in IDLE_STATES:
        print('\nRESULT: SKIPPED the upload because the printer is not confirmed idle. Nothing was sent to the SD card.')
        return 3

    print('\nStep 3: test upload.')
    result = upload_test(ip, code)
    print(f'\nSD card upload:                  {result}')
    if result == 'PASS':
        print('\nRESULT: PASS. No-typing setup works: found the printer, used the saved code, read its\n'
              'status and put a file on the SD card in cloud mode.')
    else:
        print(f'\nRESULT: {result}.')
    return 0 if result == 'PASS' else 2


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--auto', action='store_true', help='ask nothing; only uploads if the printer reports idle')
    sys.exit(auto_main() if ap.parse_args().auto else main())
