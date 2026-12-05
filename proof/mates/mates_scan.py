"""For every .SLDASM under a folder: size of Config-0-MatesList and mate class counts in Contents/Config-0."""
import collections, os, re, sys, zlib

marker = bytes([0x14, 0, 6, 0, 8, 0])
pat = re.compile(rb'mo[A-Za-z0-9]*Mate[A-Za-z0-9_]*_c')


def sections(u8):
    out = {}
    p = 0
    while True:
        p = u8.find(marker, p)
        if p < 0:
            return out
        cs, us, nl = (int.from_bytes(u8[p + 14 + 4 * i:p + 18 + 4 * i], 'little') for i in range(3))
        if 0 < nl < 300 and p + 26 + nl + cs <= len(u8):
            name = bytes((((b << 4) | (b >> 4)) & 0xff) for b in u8[p + 26:p + 26 + nl])
            if all(32 <= c < 127 for c in name):
                try:
                    d = zlib.decompress(u8[p + 26 + nl:p + 26 + nl + cs], -15)
                    if len(d) == us:
                        out[name.decode()] = d
                except Exception:
                    pass
        p += 1


rows = []
for root, _, files in os.walk(sys.argv[1]):
    for f in files:
        if f.lower().endswith('.sldasm') and not f.startswith('~$'):
            path = os.path.join(root, f)
            s = sections(open(path, 'rb').read())
            ml = len(s.get('Contents/Config-0-MatesList', b''))
            hits = collections.Counter()
            for n, d in s.items():
                if n.startswith('Contents/'):
                    hits.update(m.group().decode() for m in pat.finditer(d))
            rows.append((ml, path, hits))
rows.sort(key=lambda r: -r[0])
for ml, path, hits in rows[:15]:
    print(f'{ml:7d}  {path}')
    for k, v in hits.most_common(12):
        print(f'           {v:4d} {k}')
