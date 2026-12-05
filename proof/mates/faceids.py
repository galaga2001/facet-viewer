"""Face id strings in the mate list vs. those in each part's DisplayLists (and the assembly's FaceTessellations)."""
import glob, os, re, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from mates_scan import sections  # noqa: E402

folder = sys.argv[1]
idpat_a = re.compile(rb'mo[A-Za-z0-9]*SurfIdRep_c,[0-9,\- ]*')
idpat_u = re.compile(rb'(?:m\x00o\x00(?:[A-Za-z0-9]\x00)*S\x00u\x00r\x00f\x00I\x00d\x00R\x00e\x00p\x00_\x00c\x00(?:[0-9,\- ]\x00)*)')


def ids(d):
    a = [m.group().decode() for m in idpat_a.finditer(d)]
    u = [m.group().decode('utf-16-le') for m in idpat_u.finditer(d)]
    return a, u


asm = glob.glob(os.path.join(folder, '*.SLDASM'))[0]
s = sections(open(asm, 'rb').read())
a, u = ids(s['Contents/Config-0-MatesList'])
print('mate list ids (ascii):', a)
print('mate list ids (utf16):', u)
for n in s:
    if n.startswith('FaceTessellations/') and n != 'FaceTessellations/Directory':
        aa, uu = ids(s[n])
        print(n, 'ids:', len(aa), len(uu), (aa + uu)[:12])
for p in sorted(glob.glob(os.path.join(folder, '*.SLDPRT'))):
    ps = sections(open(p, 'rb').read())
    aa, uu = ids(ps.get('Contents/DisplayLists', b''))
    print(os.path.basename(p), 'DisplayLists ids:', aa + uu)
