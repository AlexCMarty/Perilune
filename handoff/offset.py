import os, sys
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'pipeline'))
import numpy as np
from PIL import Image
from scipy import ndimage as ndi
import kaguya as k
import sldem
from cube import FACES, P_IMG, G_DEM, R_MOON, st_to_dir, dir_to_latlon
OUT = os.path.join(k.BUILD, 'out', 't')
G = G_DEM; P = P_IMG
M = np.pi * R_MOON / 180.0

def latlon_to_face(lat, lon):
    la, lo = np.radians(lat), np.radians(lon)
    d = np.array([np.cos(la)*np.cos(lo), np.cos(la)*np.sin(lo), np.sin(la)])
    face = max(range(6), key=lambda f: d @ FACES[f][0])
    n, r, u = FACES[face]
    a, b = d @ r / (d @ n), d @ u / (d @ n)
    return face, np.arctan(a)*4/np.pi, np.arctan(b)*4/np.pi

def dem_tile(face, x, y):
    bx, by = x >> 3, y >> 3
    path = os.path.join(HERE, 'dem', f'{face}_{bx}_{by}.png')
    if not os.path.exists(path):
        import subprocess
        os.makedirs(os.path.dirname(path), exist_ok=True)
        subprocess.check_call(['curl', '-sf', '-o', path, f'https://tiles.alexmarty.dev/t/e/{face}_{bx}_{by}.png'])
    img = np.asarray(Image.open(path))
    cx, cy = x & 7, 7 - (y & 7)
    plane = img[cy*2*G:(cy+1)*2*G, cx*G:(cx+1)*G]
    return sldem.decode_planes(plane).astype(np.float32)

_cache = {}
def atlas(level, face, bx, by):
    key = (level, face, bx, by)
    if key not in _cache:
        _cache[key] = k.read_webp(k.atlas_path(OUT, level, face, bx, by))
    return _cache[key]

def img_tile(level, face, x, y):
    return k.tile_from_atlas(atlas(level, face, x >> 3, y >> 3), x, y)

def mosaics(face, x8, y8, n8=4, level=10):
    """n8 x n8 block of level-8 tiles with lower-left (x8,y8). Returns dem (513), ortho (n*4*383+1)."""
    r = 1 << (level - 8)
    dem = np.zeros((n8*128+1, n8*128+1), np.float32)
    for j in range(n8):
        for i in range(n8):
            t = dem_tile(face, x8+i, y8+j)
            row0 = (n8-1-j)*128; col0 = i*128
            dem[row0:row0+G, col0:col0+G] = t
    step = P - 1
    nt = n8 * r
    ortho = np.zeros((nt*step+1, nt*step+1), np.uint8)
    for j in range(nt):
        for i in range(nt):
            t = img_tile(level, face, x8*r+i, y8*r+j)
            row0 = (nt-1-j)*step; col0 = i*step
            ortho[row0:row0+P, col0:col0+P] = t
    return dem, ortho

def jacobian(face, x8, y8, n8, level_px):
    """metres east/north per mosaic col,row step at block centre; mosaic is fraction f in [0,1]."""
    size = 2.0 / 256
    s0 = -1 + x8*size; t0 = -1 + y8*size
    ext = n8*size
    def ll(f_col, f_row):
        s = s0 + ext*f_col; t = t0 + ext*(1-f_row)
        d = st_to_dir(face, np.array([[s]]), np.array([[t]]))[0, 0]
        return dir_to_latlon(d)
    la, lo = ll(.5, .5); h = 1e-3
    la1, lo1 = ll(.5+h, .5); la2, lo2 = ll(.5, .5+h)
    def en(la_, lo_):
        dlo = (lo_ - lo + 180) % 360 - 180
        return np.array([dlo*np.cos(np.radians(la))*M, (la_-la)*M])
    ex = en(la1, lo1)/ (h*level_px); ey = en(la2, lo2)/(h*level_px)
    return np.stack([ex, ey], axis=1), la, lo   # [east,north] = J @ [dcol, drow]

def feature(a, sigma, kind):
    a = ndi.gaussian_filter(a.astype(np.float32), sigma)
    gy, gx = np.gradient(a)
    g = np.hypot(gx, gy)
    return g

def xcorr(fa, fb, maxpx):
    def prep(f):
        f = f - f.mean()
        w = np.outer(np.hanning(f.shape[0]), np.hanning(f.shape[1])).astype(np.float32)
        f = f * w
        return f / (np.sqrt((f**2).sum()) + 1e-9)
    A, B = np.fft.rfft2(prep(fa)), np.fft.rfft2(prep(fb))
    c = np.fft.fftshift(np.fft.irfft2(A*np.conj(B), s=fa.shape))
    cy, cx = c.shape[0]//2, c.shape[1]//2
    sub = c[cy-maxpx:cy+maxpx+1, cx-maxpx:cx+maxpx+1]
    py, px = np.unravel_index(int(sub.argmax()), sub.shape)
    peak = float(sub[py, px])
    # subpixel parabola
    def para(m, c0, p):
        return 0.5*(m - p)/(m - 2*c0 + p) if (m - 2*c0 + p) != 0 else 0.0
    sy = para(sub[py-1, px], sub[py, px], sub[py+1, px]) if 0 < py < sub.shape[0]-1 else 0
    sx = para(sub[py, px-1], sub[py, px], sub[py, px+1]) if 0 < px < sub.shape[1]-1 else 0
    s2 = sub.copy(); s2[max(0, py-3):py+4, max(0, px-3):px+4] = -1
    return (px - maxpx + sx), (py - maxpx + sy), peak, float(s2.max()), float(sub.std())


def pcorr(fa, fb, maxpx, mw, lo_m=150.0, hi_m=1500.0, excl=8):
    n = fa.shape[0]
    w = np.outer(np.hanning(n), np.hanning(n)).astype(np.float32)
    A = np.fft.fft2((fa - fa.mean())*w); B = np.fft.fft2((fb - fb.mean())*w)
    fx = np.fft.fftfreq(n, d=mw)               # cycles per metre
    fr = np.hypot(*np.meshgrid(fx, fx))
    band = ((fr > 1/hi_m) & (fr < 1/lo_m)).astype(np.float32)
    X = A*np.conj(B); X = X/(np.abs(X)+1e-3*np.abs(X).max())*band
    c = np.fft.fftshift(np.fft.ifft2(X).real)
    cy = cx = n//2
    sub = c[cy-maxpx:cy+maxpx+1, cx-maxpx:cx+maxpx+1]
    py, px = np.unravel_index(int(sub.argmax()), sub.shape)
    peak = float(sub[py, px])
    def para(m, c0, p):
        den = (m - 2*c0 + p)
        return 0.5*(m - p)/den if den != 0 else 0.0
    sy = para(sub[py-1, px], sub[py, px], sub[py+1, px]) if 0 < py < sub.shape[0]-1 else 0
    sx = para(sub[py, px-1], sub[py, px], sub[py, px+1]) if 0 < px < sub.shape[1]-1 else 0
    s2 = sub.copy(); s2[max(0, py-excl):py+excl+1, max(0, px-excl):px+excl+1] = -1
    return (px - maxpx + sx), (py - maxpx + sy), peak, float(s2.max())

def measure(name, lat, lon, n8=4, dec=3, level=10, synth=None, verbose=True, sun0=None, dx8=0, dy8=0):
    face, s, t = latlon_to_face(lat, lon)
    x8 = int(np.clip(np.floor((s+1)/2*256) - n8//2 + dx8, 0, 256-n8)); y8 = int(np.clip(np.floor((t+1)/2*256) - n8//2 + dy8, 0, 256-n8))
    dem, ortho = mosaics(face, x8, y8, n8, level)
    No = ortho.shape[0]
    # working grid: ortho px p = dec*j, fractional coord f=p/(No-1); dem coord i=f*(Nd-1)
    nj = (No-1)//dec + 1
    p = np.arange(nj) * dec
    f = p / (No - 1)
    di = f * (dem.shape[0]-1)
    gy, gx = np.meshgrid(di, di, indexing='ij')
    px_m = (No-1)/ (nj-1) if False else dec
    # metres per working px
    J, la, lo = jacobian(face, x8, y8, n8, No-1)
    mpp = np.hypot(*J[:, 0])  # metres per ortho px
    sig_o = 40.0/mpp
    o = ndi.gaussian_filter(ortho.astype(np.float32), sig_o)
    og = o[::dec, ::dec][:nj, :nj]
    if synth is not None:   # shift DEM content east/north by synth metres (positive = content moves east/north)
        dcol_row = np.linalg.solve(J, np.array(synth))   # shift in ortho px (col,row)
        dgx = gx - dcol_row[0]/(No-1)*(dem.shape[0]-1); dgy = gy - dcol_row[1]/(No-1)*(dem.shape[0]-1)
    else:
        dgx, dgy = gx, gy
    d = ndi.map_coordinates(dem, [dgy, dgx], order=3, mode='nearest')
    d = ndi.gaussian_filter(d, 40.0/(mpp*dec)*0.5)
    results = {}
    mw = mpp*dec                       # metres per working px
    maxpx = int(round(1500/mw))
    big = 800.0/mw
    ob = og - ndi.gaussian_filter(og, big)
    dgy_, dgx_ = np.gradient(d)
    def fit(shift_px):
        # least-squares sun direction: ob(p) ~ a*gx(p - s) + b*gy(p - s)
        sx, sy = shift_px
        gxs = ndi.shift(dgx_, (sy, sx), order=1, mode='nearest'); gys = ndi.shift(dgy_, (sy, sx), order=1, mode='nearest')
        c = 60
        A = np.stack([gxs[c:-c, c:-c].ravel(), gys[c:-c, c:-c].ravel()], 1)
        y = ob[c:-c, c:-c].ravel()
        coef, *_ = np.linalg.lstsq(A, y, rcond=None)
        return coef, gxs, gys
    shift = (0.0, 0.0)
    for it in range(4):
        coef, _, _ = fit(shift)
        if sun0 is not None and it == 0:
            u = np.array([np.cos(np.radians(sun0)), np.sin(np.radians(sun0))])
            coef = u * np.hypot(*coef)
        hs = coef[0]*dgx_ + coef[1]*dgy_
        dx, dy, peak, second = pcorr(ob, hs, maxpx, mw)
        shift = (dx, dy)
    east, north = J @ np.array([dx*dec, dy*dec])
    results['hs'] = (float(east), float(north), peak, second)
    fo = np.hypot(*np.gradient(og)); fd = np.hypot(*np.gradient(d))
    dx2, dy2, pk2, sc2, _ = xcorr(fo, fd, maxpx)
    e2, n2 = J @ np.array([dx2*dec, dy2*dec])
    results['grad'] = (float(e2), float(n2), pk2, sc2)
    results['sun'] = (float(np.degrees(np.arctan2(coef[1], coef[0]))), float(np.hypot(*coef)))
    if verbose:
        for kind in ('hs', 'grad'):
            e, n_, pk, sc = results[kind]
            print(f'{name:13s}n{n8} {kind:5s} lat {la:6.1f} lon {lon:7.1f} f{face}  shift east {e:7.1f} m north {n_:7.1f} m  peak {pk:.3f} second {sc:.3f} ratio {pk/(sc+1e-9):.2f}  sunang {results["sun"][0]:.0f}', flush=True)
    results['blk'] = (x8, y8)
    return results

if __name__ == '__main__':
    sites = [('Tycho', -43.3, -11.4), ('Copernicus', 9.6, -20.1), ('Aristarchus', 23.7, -47.4), ('Taurus-Litt.', 20.2, 30.8),
             ('Tsiolkovskiy', -20.4, 129.1), ('King', 5.5, 120.5), ('Korolev', -4.4, -157.4), ('Ingenii', -33.7, 163.5)]
    only = sys.argv[1:] 
    for n, la, lo in sites:
        if only and n not in only: continue
        measure(n, la, lo)
