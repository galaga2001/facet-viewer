import sys, zlib, struct, re
data = open(sys.argv[1], 'rb').read()
print('size', len(data))
marker = bytes([0x14, 0x00, 0x06, 0x00, 0x08, 0x00])
pos = [m.start() for m in re.finditer(re.escape(marker), data)]
print('markers', len(pos))

def rol(b, n):
    return ((b << n) | (b >> (8 - n))) & 0xFF

for p in pos:
    hdr = data[p:p+34]
    # try a few layouts: after 6-byte marker + 8 unknown: csize, usize, namelen
    for off in (14, 18):
        try:
            csize, usize, nlen = struct.unpack_from('<III', data, p + off)
        except struct.error:
            continue
        if 0 < nlen < 300 and 0 < csize < len(data) and usize < 200_000_000:
            raw = data[p + off + 12: p + off + 12 + nlen]
            best = None
            for n in range(8):
                nm = bytes(rol(c, n) for c in raw)
                if all(32 <= c < 127 for c in nm):
                    best = (n, nm.decode())
                    break
            start = p + off + 12 + nlen
            comp = data[start:start + csize]
            out = b''
            try:
                out = zlib.decompressobj(-15).decompress(comp)
            except Exception as e:
                out = b'ERR'
            print(f'@{p} off{off} c={csize} u={usize} name={best} dec={len(out)}')
            break
