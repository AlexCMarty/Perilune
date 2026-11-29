import sys, os, io, time, zlib, numpy as np
from PIL import Image
from sample import *

OUT = os.path.join(BUILD, 'tiles')
WEBP_Q = 82
DEM_STEP = 1.0   # metres per DEM unit

def ground(d):
    dx = np.linalg.norm(np.diff(d, axis=1), axis=-1)
    dy = np.linalg.norm(np.diff(d, axis=0), axis=-1)
    g = np.empty(d.shape[:2]); g[:, :-1] = dx; g[:, -1] = dx[:, -1]
    g2 = np.empty(d.shape[:2]); g2[:-1] = dy; g2[-1] = dy[-1]
    return np.maximum(g, g2) * R_MOON

def smooth_decimate(a):
    # a: (2n-1)x(2n-1) edge-centred -> n x n with [1,2,1]/4 prefilter
    p = np.pad(a, 1, mode='edge')
    h = (p[:, :-2] + 2 * p[:, 1:-1] + p[:, 2:]) * 0.25
    v = (h[:-2] + 2 * h[1:-1] + h[2:]) * 0.25
    return v[::2, ::2]

def assemble(ch, n):
    # ch[(i,j)] with i in s (cols), j in t (y up); rows top = high t
    a = np.empty((2 * n - 1, 2 * n - 1), np.float32)
    for (i, j), c in ch.items():
        r0 = 0 if j == 1 else n - 1
        c0 = 0 if i == 0 else n - 1
        a[r0:r0 + n, c0:c0 + n] = c
    return a

def enc_img(img):
    im = Image.fromarray(np.clip(img + 0.5, 0, 255).astype(np.uint8), 'L')
    b = io.BytesIO(); im.save(b, 'WEBP', quality=WEBP_Q, method=5)
    return b.getvalue()

def enc_dem(h):
    q = np.round(h / DEM_STEP).astype(np.int32)
    # planar predictor: p = left + up - upleft (first row/col: left or up)
    pred = np.zeros_like(q)
    pred[0, 1:] = q[0, :-1]
    pred[1:, 0] = q[:-1, 0]
    pred[1:, 1:] = q[1:, :-1] + q[:-1, 1:] - q[:-1, :-1]
    r = q - pred
    z = np.where(r >= 0, 2 * r, -2 * r - 1).astype(np.uint32)
    assert z.max() < 65536
    z = z.astype(np.uint16)
    planes = np.concatenate([(z >> 8).astype(np.uint8).ravel(), (z & 255).astype(np.uint8).ravel()])
    return zlib.compress(planes.tobytes(), 9)

def save(face, L, x, y, img, dem):
    d = f'{OUT}/{L}/{face}'
    os.makedirs(d, exist_ok=True)
    open(f'{d}/{x}_{y}.webp', 'wb').write(enc_img(img))
    open(f'{d}/{x}_{y}.dem', 'wb').write(enc_dem(dem))

def build(face, L, x, y):
    if L == MAX_IMG_LEVEL:
        S, T = tile_st(L, x, y, P_IMG); d = st_to_dir(face, S, T)
        lat, lon = dir_to_latlon(d)
        img = sample_wac(lat, lon, ground(d))
        S, T = tile_st(L, x, y, G_DEM); d = st_to_dir(face, S, T)
        lat, lon = dir_to_latlon(d)
        dem = sample_dem(lat, lon, ground(d))
    else:
        ci, cd = {}, {}
        for j in (0, 1):
            for i in (0, 1):
                a, b = build(face, L + 1, 2 * x + i, 2 * y + j)
                ci[(i, j)] = a; cd[(i, j)] = b
        img = smooth_decimate(assemble(ci, P_IMG))
        dem = smooth_decimate(assemble(cd, G_DEM))
    save(face, L, x, y, img, dem)
    if L <= 2:
        print(f'face {face} L{L} {x},{y} done {time.strftime("%H:%M:%S")}', flush=True)
    return img, dem

if __name__ == '__main__':
    faces = [int(a) for a in sys.argv[1:]]
    for f in faces:
        t = time.time()
        build(f, 0, 0, 0)
        print(f'FACE {f} complete in {time.time()-t:.0f}s', flush=True)
