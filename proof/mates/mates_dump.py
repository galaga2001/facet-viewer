"""Readable strings in an assembly's mate list and the mate-related part of Config-0."""
import re, sys, collections
import os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from mates_scan import sections  # noqa: E402

s = sections(open(sys.argv[1], 'rb').read())
for name in ('Contents/Config-0-MatesList', 'Contents/Config-0'):
    d = s.get(name, b'')
    print(f'===== {name} ({len(d)} bytes)')
    ascii_ = collections.Counter(m.group().decode() for m in re.finditer(rb'[A-Za-z_][A-Za-z0-9_]{5,}', d))
    print('ascii class-like names:')
    for k, v in ascii_.most_common(40):
        print(f'   {v:5d} {k}')
    u16 = [m.group().decode('utf-16-le') for m in re.finditer(rb'(?:[\x20-\x7e]\x00){4,}', d)]
    print(f'utf-16 strings ({len(u16)}), first 60 unique:')
    seen = []
    for x in u16:
        if x not in seen:
            seen.append(x)
    print('   ' + ' | '.join(seen[:60]))
