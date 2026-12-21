"""Atlas count and size per level and face, against what a complete build holds."""
import os, sys, collections
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'pipeline'))
import kaguya as k
OUT = os.path.join(k.BUILD, 'out', 't')
for lvl, f in k.FOLDERS.items():
    n = 1 << (lvl - 3)
    per = collections.defaultdict(lambda: [0, 0])
    for name in os.listdir(f'{OUT}/{f}'):
        if not name.endswith('.webp'): continue
        face = int(name.split('_')[0])
        per[face][0] += 1; per[face][1] += os.path.getsize(f'{OUT}/{f}/{name}')
    print('level', lvl, 'expected/face', n*n, {face: (per[face][0], round(per[face][1]/1e9, 3)) for face in sorted(per)}, 'total GB', round(sum(s for c, s in per.values())/1e9, 3))
