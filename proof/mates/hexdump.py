"""Hex dump of an assembly section with UTF-16 / ASCII strings marked. Usage: hexdump.py file section [start] [length]"""
import os, re, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from mates_scan import sections  # noqa: E402

s = sections(open(sys.argv[1], 'rb').read())
d = s[sys.argv[2]]
start = int(sys.argv[3]) if len(sys.argv) > 3 else 0
length = int(sys.argv[4]) if len(sys.argv) > 4 else len(d)
end = min(len(d), start + length)

marks = []
for m in re.finditer(rb'(?:[\x20-\x7e]\x00){3,}', d):
    marks.append((m.start(), m.end(), 'U"' + m.group().decode('utf-16-le') + '"'))
for m in re.finditer(rb'[A-Za-z_][A-Za-z0-9_]{5,}', d):
    if not any(a <= m.start() < b for a, b, _ in marks):
        marks.append((m.start(), m.end(), 'A"' + m.group().decode() + '"'))
marks.sort()

p = start
for a, b, txt in marks + [(end, end, None)]:
    if b <= start or a >= end and txt:
        continue
    a = max(a, p)
    while p < a:
        n = min(16, a - p)
        print(f'{p:6d}  {d[p:p + n].hex(" ")}')
        p += n
    if txt is None:
        break
    print(f'{p:6d}  >>> {txt}  (len {b - a})')
    p = b
