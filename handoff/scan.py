"""Mean, spread and exact-0 fraction of every level-10 cell. Writes handoff/scan.npz."""
import os, sys, time
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'pipeline'))
import numpy as np
from multiprocessing import Pool
import kaguya as k
D = os.path.join(k.BUILD, 'out', 't', 'g')
def one(name):
    a = k.atlas_cells(k.read_webp(f'{D}/{name}'))[:, :, 8:-8, 8:-8].astype(np.float32)
    mean = a.mean(axis=(2, 3)); std = a.std(axis=(2, 3)); zero = (a == 0).mean(axis=(2, 3))
    return np.stack([mean, std, zero]).astype(np.float32)
if __name__ == '__main__':
    names = sorted(n for n in os.listdir(D) if n.endswith('.webp'))
    t = time.time(); out = []
    with Pool() as p:
        for i, r in enumerate(p.imap(one, names, chunksize=32)):
            out.append(r)
            if i % 2000 == 0: print(i, len(names), round(time.time() - t), flush=True)
    np.savez(os.path.join(HERE, 'scan.npz'), names=np.array(names), stats=np.stack(out))
    print('done', time.time() - t, flush=True)
