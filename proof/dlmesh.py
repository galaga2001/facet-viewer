import sys, struct
d = open(sys.argv[1], 'rb').read()
mode = sys.argv[3] if len(sys.argv) > 3 else 'strip'
hdrs = []
for i in range(0, len(d) - 16):
    a, b = struct.unpack_from('<ii', d, i)
    if a == 12 and b == 100:
        k, n = struct.unpack_from('<ii', d, i + 8)
        hdrs.append((i, n))
tris = []
blocks = 0; fails = 0
j = 0
while j < len(hdrs):
    i, n = hdrs[j]
    if n > 0 and j + 1 < len(hdrs) and hdrs[j+1][0] == i + 16 + 12 * n and hdrs[j+1][1] == n:
        verts = [struct.unpack_from('<3f', d, i + 16 + 12 * v) for v in range(n)]
        # walk backwards for count list summing to n
        counts = []; s = 0; p = i - 4
        while p > 0 and s < n:
            c = struct.unpack_from('<i', d, p)[0]
            if c <= 0 or c > n: break
            counts.insert(0, c); s += c; p -= 4
        if s != n:
            fails += 1
            if fails < 4: print('no count list for block', i, n, 'sum', s, counts[:10])
        else:
            blocks += 1
            base = 0
            for c in counts:
                vv = verts[base:base + c]
                if mode == 'strip':
                    for t in range(c - 2):
                        a, b, cc = vv[t], vv[t+1], vv[t+2]
                        tris.append((a, b, cc) if t % 2 == 0 else (b, a, cc))
                else:
                    for t in range(1, c - 1):
                        tris.append((vv[0], vv[t], vv[t+1]))
                base += c
        j += 2
    else:
        j += 1
print('blocks ok', blocks, 'fail', fails, 'tris', len(tris))
with open(sys.argv[2], 'w') as f:
    f.write('solid dl\n')
    for t in tris:
        f.write(' facet normal 0 0 0\n  outer loop\n')
        for v in t: f.write(f'   vertex {v[0]*1000:.5f} {v[1]*1000:.5f} {v[2]*1000:.5f}\n')
        f.write('  endloop\n endfacet\n')
    f.write('endsolid dl\n')
