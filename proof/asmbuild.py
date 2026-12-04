import sys, os, zlib, struct, re
import xml.etree.ElementTree as ET
import numpy as np
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
from mpl_toolkits.mplot3d.art3d import Poly3DCollection

MARK = bytes([0x14, 0x00, 0x06, 0x00, 0x08, 0x00])
def rol(b, n): return ((b << n) | (b >> (8 - n))) & 0xFF

def streams(path):
    data = open(path, 'rb').read(); out = {}
    for m in re.finditer(re.escape(MARK), data):
        p = m.start()
        c, u, n = struct.unpack_from('<III', data, p + 14)
        if not (0 < n < 300): continue
        name = bytes(rol(x, 4) for x in data[p+26:p+26+n])
        if not all(32 <= x < 127 for x in name): continue
        try: dec = zlib.decompressobj(-15).decompress(data[p+26+n:p+26+n+c])
        except Exception: continue
        if len(dec) == u: out[name.decode()] = dec
    return out

def mesh(dl):
    hdr = []
    for i in range(len(dl) - 16):
        a, b = struct.unpack_from('<ii', dl, i)
        if a == 12 and b == 100: hdr.append((i, struct.unpack_from('<i', dl, i + 12)[0]))
    tris = []; j = 0
    while j < len(hdr):
        i, n = hdr[j]
        if n > 0 and j + 1 < len(hdr) and hdr[j+1] == (i + 16 + 12*n, n):
            V = np.frombuffer(dl, '<f4', 3*n, i + 16).reshape(-1, 3)
            counts = []; s = 0; p = i - 4
            while p > 0 and s < n:
                c = struct.unpack_from('<i', dl, p)[0]
                if c <= 0 or c > n: break
                counts.insert(0, c); s += c; p -= 4
            if s == n:
                base = 0
                for c in counts:
                    for t in range(c - 2):
                        a, b = base + t, base + t + 1
                        if t % 2: a, b = b, a
                        tris.append((V[a], V[b], V[base + t + 2]))
                    base += c
            j += 2
        else: j += 1
    return np.array(tris, dtype=np.float64).reshape(-1, 3, 3)

asm = sys.argv[1]; out = sys.argv[2]
adir = os.path.dirname(asm)
st = streams(asm)
xml = st['swXmlContents/COMPINSTANCETREE'].decode('utf-8', 'replace')
xml = re.sub(r'\sxmlns="[^"]+"', '', xml, count=1)
root = ET.fromstring(xml)
files = {f.get('id'): f.get('swPath') for f in root.iter('swFile')}
models = {m.get('id'): m for m in root.iter('swModel')}
def resolve(p):
    if os.path.exists(p): return p
    # portability: look by file name near the assembly
    fn = os.path.basename(p.replace('\\', '/'))
    for r, _, fs in os.walk(os.path.dirname(adir)):
        if fn in fs: return os.path.join(r, fn)
    return None
cache = {}; parts = []
top = [m for m in models.values() if m.find('swReference') is not None][0]
for ref in top.findall('swReference'):
    if ref.get('swSuppressed') == 'YES' or ref.get('swHidden') == 'YES': continue
    mdl = models[ref.get('swModelRef')]
    path = resolve(files[mdl.get('swFileRef')])
    if path is None: print('missing', mdl.get('swName')); continue
    if path not in cache:
        s = streams(path)
        cache[path] = mesh(s.get('Contents/DisplayLists', b''))
    T = np.array([float(x) for x in ref.get('swTransform').split()]).reshape(4, 4)
    M = cache[path]
    P = np.c_[M.reshape(-1, 3), np.ones(len(M) * 3)] @ T
    parts.append((ref.get('swName') + '-' + ref.get('swReferenceNumber'), P[:, :3].reshape(-1, 3, 3)))
print('instances', len(parts), 'unique parts', len(cache), 'tris', sum(len(p[1]) for p in parts))

fig = plt.figure(figsize=(14, 7))
cmap = plt.get_cmap('tab20')
allT = np.concatenate([p[1] for p in parts])
mn, mx = allT.reshape(-1,3).min(0), allT.reshape(-1,3).max(0); c=(mn+mx)/2; r=(mx-mn).max()/2
light = np.array([0.4, -0.5, 0.75]); light /= np.linalg.norm(light)
for k, (el, az) in enumerate([(20, -60), (20, 120)]):
    ax = fig.add_subplot(1, 2, k + 1, projection='3d')
    for idx, (nm, T) in enumerate(parts):
        n = np.cross(T[:,1]-T[:,0], T[:,2]-T[:,0]); ln = np.linalg.norm(n, axis=1, keepdims=True); ln[ln==0]=1; n/=ln
        sh = (0.35 + 0.65*np.abs(n @ light))[:, None]
        col = np.array(cmap(idx % 20)[:3])
        ax.add_collection3d(Poly3DCollection(T, facecolors=sh*col, edgecolor='none'))
    ax.set_xlim(c[0]-r,c[0]+r); ax.set_ylim(c[1]-r,c[1]+r); ax.set_zlim(c[2]-r,c[2]+r)
    ax.view_init(el, az); ax.set_axis_off()
fig.suptitle(f'{os.path.basename(asm)}: {len(parts)} instances read straight from SLDASM + SLDPRT files')
plt.savefig(out, dpi=85, bbox_inches='tight')
