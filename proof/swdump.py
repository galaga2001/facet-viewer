import sys, zlib, struct, re, os
src, outdir = sys.argv[1], sys.argv[2]
os.makedirs(outdir, exist_ok=True)
data = open(src, 'rb').read()
marker = bytes([0x14, 0x00, 0x06, 0x00, 0x08, 0x00])
def rol(b, n): return ((b << n) | (b >> (8 - n))) & 0xFF
for m in re.finditer(re.escape(marker), data):
    p = m.start()
    csize, usize, nlen = struct.unpack_from('<III', data, p + 14)
    if not (0 < nlen < 300): continue
    name = bytes(rol(c, 4) for c in data[p+26:p+26+nlen])
    if not all(32 <= c < 127 for c in name): continue
    try:
        out = zlib.decompressobj(-15).decompress(data[p+26+nlen:p+26+nlen+csize])
    except Exception:
        continue
    if len(out) != usize: continue
    fn = name.decode().replace('/', '__')
    open(os.path.join(outdir, fn), 'wb').write(out)
    print(fn, len(out))
