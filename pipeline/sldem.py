#!/usr/bin/env python3
"""Retile SLDEM2015 into cube-sphere elevation levels 7 and 8.

Level 8 is sampled from the 512 px/deg SLDEM2015 tiles inside ±60° latitude
and from LOLA LDEM_128 poleward of 60°. Level 7 is the same [1, 2, 1] / 4
decimation the global tiler uses. Atlases are 8×8 elevation PNGs, the same
layout and residual encoding as `pack2.py` kind `c` (folders `d` and `e`).

    python3 fetch_sldem.py
    python3 sldem.py            # all six faces
    python3 sldem.py 4 5        # a subset, one process per face

Output is `$PERILUNE_BUILD/out/t/{d,e}` and is not copied into the git tree.
Existing atlases are left in place; pass --force to rebuild them.
"""
import os
import sys
import time

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cube import R_MOON, G_DEM, st_to_dir, dir_to_latlon
from pack2 import png_gray
from sample import BUILD, bilinear
from tiler import assemble, smooth_decimate

PPD = 512
LAT0 = 60.0
SLDEM_H = 120 * PPD
SLDEM_W = 360 * PPD
SRC_M = (2.0 * np.pi * R_MOON / 360.0) / PPD  # metres per SLDEM pixel at the equator
NODATA = -30000
G = G_DEM
STEP = G - 1  # 128


def residual_planes(h):
    """Paired-row residual planes, identical to tiler.enc_dem before zlib."""
    q = np.round(h).astype(np.int32)
    pred = np.zeros_like(q)
    pred[0, 1:] = q[0, :-1]
    pred[1:, 0] = q[:-1, 0]
    pred[1:, 1:] = q[1:, :-1] + q[:-1, 1:] - q[:-1, :-1]
    residual = q - pred
    zigzag = np.where(residual >= 0, 2 * residual, -2 * residual - 1).astype(np.int32)
    if int(zigzag.min()) < 0 or int(zigzag.max()) >= 65536:
        raise RuntimeError(f'residual out of uint16 range {int(zigzag.min())}..{int(zigzag.max())}')
    word = zigzag.astype(np.uint16)
    return np.vstack(((word >> 8).astype(np.uint8), (word & 255).astype(np.uint8)))


def decode_planes(planes):
    word = (planes[:G].astype(np.int32) << 8) | planes[G:].astype(np.int32)
    quant = np.zeros((G, G), np.int32)
    for j in range(G):
        for i in range(G):
            residual = -((int(word[j, i]) + 1) >> 1) if (word[j, i] & 1) else int(word[j, i]) >> 1
            if j == 0:
                predicted = 0 if i == 0 else int(quant[j, i - 1])
            elif i == 0:
                predicted = int(quant[j - 1, i])
            else:
                predicted = int(quant[j, i - 1]) + int(quant[j - 1, i]) - int(quant[j - 1, i - 1])
            quant[j, i] = predicted + residual
    return quant


class Lola:
    """LDEM_128, int16 half-metres, full globe. Poles keep this dataset."""

    def __init__(self, path):
        self.src = np.memmap(path, dtype='<i2', mode='r', shape=(23040, 46080))

    def metres(self, lat, lon):
        lon = np.mod(np.asarray(lon, np.float64), 360.0)
        col = lon / 360.0 * 46080.0 - 0.5
        row = (90.0 - np.asarray(lat, np.float64)) / 180.0 * 23040.0 - 0.5
        return bilinear(self.src, 46080, 23040, col, row) * np.float32(0.5)


class Sldem:
    def __init__(self, directory, lola):
        from osgeo import gdal
        gdal.UseExceptions()
        self.gdal = gdal
        self.lola = lola
        self.tiles = []
        self.open = {}
        for name in sorted(os.listdir(directory)):
            if not name.endswith('.jp2'):
                continue
            tile = parse_tile(name)
            tile['path'] = os.path.join(directory, name)
            self.tiles.append(tile)
        if len(self.tiles) != 32:
            raise RuntimeError(f'expected 32 SLDEM tiles in {directory}, found {len(self.tiles)}')

    def dataset(self, tile):
        ds = self.open.get(tile['path'])
        if ds is None:
            ds = self.gdal.Open(tile['path'])
            if ds is None:
                raise RuntimeError(f'failed to open {tile["path"]}')
            self.open[tile['path']] = ds
        return ds

    def metres(self, lat, lon, ground_m):
        lat = np.asarray(lat, np.float64)
        lon = np.asarray(lon, np.float64)
        coslat = np.maximum(np.cos(np.radians(lat)), 0.15)
        ratio = np.float64(ground_m) / (SRC_M * coslat)
        taps = int(min(4, max(1, np.ceil(float(np.max(ratio))))))
        if taps <= 1:
            return self._bilinear(lat, lon)
        acc = np.zeros(lat.shape, np.float32)
        for i in range(taps):
            shift = ((i + 0.5) / taps - 0.5) * np.maximum(ratio, 1.0) / PPD
            acc += self._bilinear(lat, lon + shift)
        return acc / taps

    def _bilinear(self, lat, lon):
        lon = np.mod(lon, 360.0)
        col = lon * PPD - 0.5
        row = (LAT0 - lat) * PPD - 0.5
        if float(np.max(col) - np.min(col)) > SLDEM_W / 2:
            col = np.where(col < SLDEM_W / 2, col + SLDEM_W, col)
        pad = 3
        c0 = int(np.floor(np.min(col))) - pad
        c1 = int(np.ceil(np.max(col))) + pad
        r0 = max(0, int(np.floor(np.min(row))) - pad)
        r1 = min(SLDEM_H - 1, int(np.ceil(np.max(row))) + pad)
        height = r1 - r0 + 1
        width = c1 - c0 + 1
        window = np.full((height, width), NODATA, np.float32)
        for tile in self.tiles:
            grow = int(round((LAT0 - tile['lat_max']) * PPD))
            gcol = int(round(tile['lon_min'] * PPD))
            for shift in (-SLDEM_W, 0, SLDEM_W):
                paste_tile(self, tile, window, r0, c0, grow, gcol + shift)
        bad = window <= NODATA
        if np.any(bad):
            rr, cc = np.nonzero(bad)
            glat = LAT0 - (r0 + rr + 0.5) / PPD
            glon = np.mod((c0 + cc + 0.5) / PPD, 360.0)
            window[bad] = self.lola.metres(glat, glon)
        local_c = col - c0
        local_r = row - r0
        return bilinear(window, width, height, local_c, local_r)


def parse_tile(name):
    # sldem2015_512_60s_30s_000_045.jp2 — south edge, north edge, west, east.
    body = name[len('sldem2015_512_'):-len('.jp2')]
    south, north, west, east = body.split('_')

    def deg(token):
        hemi = token[-1]
        value = int(token[:-1])
        return value if hemi == 'n' else -value

    return {
        'lat_min': deg(south),
        'lat_max': deg(north),
        'lon_min': int(west),
        'lon_max': int(east),
    }


def paste_tile(src, tile, window, r0, c0, grow, gcol):
    rh, rw = window.shape
    r1 = r0 + rh
    c1 = c0 + rw
    tr0, tr1 = grow, grow + 30 * PPD
    tc0, tc1 = gcol, gcol + 45 * PPD
    ir0, ir1 = max(r0, tr0), min(r1, tr1)
    ic0, ic1 = max(c0, tc0), min(c1, tc1)
    if ir0 >= ir1 or ic0 >= ic1:
        return
    ds = src.dataset(tile)
    data = ds.GetRasterBand(1).ReadAsArray(int(ic0 - gcol), int(ir0 - grow), int(ic1 - ic0), int(ir1 - ir0))
    # The JP2 stores half-metres (GDAL does not apply the PDS scale of 0.5). -32768 is empty.
    values = data.astype(np.float32) * np.float32(0.5)
    values[data <= -30000] = NODATA
    window[ir0 - r0:ir1 - r0, ic0 - c0:ic1 - c0] = values


def sample_block(face, x0, y0, sources):
    """Level-8 samples covering 16×16 tiles, row 0 at high t."""
    n = 16 * STEP + 1
    size = 2.0 / 256.0
    k = np.arange(n, dtype=np.float64)
    s = -1.0 + (x0 + k / STEP) * size
    t_high = -1.0 + (y0 + 16) * size
    t = t_high - (k / STEP) * size
    ss, tt = np.meshgrid(s, t)
    direction = st_to_dir(face, ss, tt)
    lat, lon = dir_to_latlon(direction)
    spacing = float(np.linalg.norm(np.diff(direction, axis=1), axis=-1).mean() * R_MOON)
    polar = np.abs(lat) > 60.0
    height = np.empty(lat.shape, np.float32)
    if np.any(polar):
        height[polar] = sources[1].metres(lat[polar], lon[polar])
    if np.any(~polar):
        height[~polar] = sources[0].metres(lat[~polar], lon[~polar], spacing)
    return height


def place(atlas, planes, cx, cy):
    atlas[cy * 2 * G:(cy + 1) * 2 * G, cx * G:(cx + 1) * G] = planes


def write_atlas(path, atlas):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + '.part'
    with open(tmp, 'wb') as handle:
        handle.write(png_gray(atlas))
    os.replace(tmp, path)


def block_paths(out, face, bx, by):
    # One level-7 atlas plus the four level-8 atlases it covers.
    paths = [os.path.join(out, 'd', f'{face}_{bx}_{by}.png')]
    for dy in (0, 1):
        for dx in (0, 1):
            paths.append(os.path.join(out, 'e', f'{face}_{bx * 2 + dx}_{by * 2 + dy}.png'))
    return paths


def build_block(face, bx, by, sources, out, force):
    paths = block_paths(out, face, bx, by)
    if not force and all(os.path.isfile(path) and os.path.getsize(path) > 0 for path in paths):
        return sum(os.path.getsize(path) for path in paths)
    height = sample_block(face, bx * 16, by * 16, sources)
    level8 = {(dx, dy): None for dy in range(16) for dx in range(16)}
    atlases8 = {}
    for dy in range(16):
        for dx in range(16):
            tile = height[(15 - dy) * STEP:(15 - dy) * STEP + G, dx * STEP:dx * STEP + G]
            if tile.shape != (G, G):
                raise RuntimeError(f'level-8 tile {face} {dx},{dy} has shape {tile.shape}')
            level8[(dx, dy)] = tile
            key = (dx // 8, dy // 8)
            atlas = atlases8.get(key)
            if atlas is None:
                atlas = np.zeros((8 * 2 * G, 8 * G), np.uint8)
                atlases8[key] = atlas
            place(atlas, residual_planes(tile), dx % 8, 7 - (dy % 8))
    atlas7 = np.zeros((8 * 2 * G, 8 * G), np.uint8)
    for ay in range(8):
        for ax in range(8):
            children = {}
            for j in (0, 1):
                for i in (0, 1):
                    children[(i, j)] = level8[(ax * 2 + i, ay * 2 + j)]
            coarse = smooth_decimate(assemble(children, G))
            place(atlas7, residual_planes(coarse), ax, 7 - ay)
    write_atlas(paths[0], atlas7)
    order = {(0, 0): 1, (1, 0): 2, (0, 1): 3, (1, 1): 4}
    for key, atlas in atlases8.items():
        write_atlas(paths[order[key]], atlas)
    return sum(os.path.getsize(path) for path in paths)


def build_face(face, out, force):
    t0 = time.time()
    root = os.path.join(BUILD, 'src')
    lola = Lola(os.path.join(root, 'lola', 'ldem_128.img'))
    sldem = Sldem(os.path.join(root, 'sldem2015'), lola)
    total = 0
    for by in range(16):
        for bx in range(16):
            total += build_block(face, bx, by, (sldem, lola), out, force)
        print(f'face {face} row {by + 1}/16  {time.strftime("%H:%M:%S")}', flush=True)
    print(f'FACE {face} complete in {time.time() - t0:.0f}s  bytes {total}', flush=True)
    return total


def self_test():
    planes = residual_planes(np.full((G, G), 42.2, np.float32))
    assert decode_planes(planes).min() == 42 and decode_planes(planes).max() == 42
    ramp = np.arange(G * G, dtype=np.float32).reshape(G, G)
    assert np.array_equal(decode_planes(residual_planes(ramp)), np.round(ramp).astype(np.int32))
    direction = st_to_dir(4, np.array([[0.0]]), np.array([[0.0]]))
    lat, _lon = dir_to_latlon(direction)
    assert abs(float(np.asarray(lat).reshape(-1)[0]) - 90.0) < 1e-6
    tile = parse_tile('sldem2015_512_60s_30s_315_360.jp2')
    assert tile == {'lat_min': -60, 'lat_max': -30, 'lon_min': 315, 'lon_max': 360}
    children = {(i, j): np.full((G, G), 10.0 * (i + 2 * j), np.float32) for j in (0, 1) for i in (0, 1)}
    coarse = smooth_decimate(assemble(children, G))
    assert coarse.shape == (G, G)
    print('sldem self-test ok')


def compare_sources():
    """Print SLDEM2015 against LOLA at a few sites. A factor-of-two gap means the scale is wrong."""
    root = os.path.join(BUILD, 'src')
    lola = Lola(os.path.join(root, 'lola', 'ldem_128.img'))
    sldem = Sldem(os.path.join(root, 'sldem2015'), lola)
    sites = (
        ('tranquillitatis', 8.0, 23.0),
        ('tycho', -43.3, -11.4),
        ('copernicus', 9.6, -20.1),
        ('boundary', 59.5, 10.0),
        ('just_past_60', 60.5, 10.0),
    )
    print(f'{"site":16} {"lat":7} {"lon":8} {"sldem":10} {"lola":10} {"delta":8}')
    for name, lat, lon in sites:
        point = np.array([[lat]], np.float64)
        east = np.array([[lon]], np.float64)
        if abs(lat) <= 60:
            have = float(np.asarray(sldem.metres(point, east, 60.0)).reshape(-1)[0])
        else:
            have = float('nan')
        base = float(np.asarray(lola.metres(point, east)).reshape(-1)[0])
        delta = have - base
        print(f'{name:16} {lat:7.2f} {lon:8.2f} {have:10.1f} {base:10.1f} {delta:8.1f}')


def main():
    args = [arg for arg in sys.argv[1:]]
    force = '--force' in args
    args = [arg for arg in args if arg != '--force']
    if args == ['--self-test']:
        self_test()
        return
    if args == ['--compare']:
        compare_sources()
        return
    if args and args[0] == '--one':
        face, bx, by = (int(arg) for arg in args[1:4])
        out = os.path.join(BUILD, 'out', 't')
        os.makedirs(os.path.join(out, 'd'), exist_ok=True)
        os.makedirs(os.path.join(out, 'e'), exist_ok=True)
        root = os.path.join(BUILD, 'src')
        lola = Lola(os.path.join(root, 'lola', 'ldem_128.img'))
        sldem = Sldem(os.path.join(root, 'sldem2015'), lola)
        t0 = time.time()
        size = build_block(face, bx, by, (sldem, lola), out, force)
        print(f'block {face} {bx} {by}  {size} bytes  {time.time() - t0:.1f}s', flush=True)
        return
    faces = [int(arg) for arg in args] if args else list(range(6))
    out = os.path.join(BUILD, 'out', 't')
    os.makedirs(os.path.join(out, 'd'), exist_ok=True)
    os.makedirs(os.path.join(out, 'e'), exist_ok=True)
    from multiprocessing import Pool
    if len(faces) == 1:
        build_face(faces[0], out, force)
        return
    jobs = [(face, by, out, force) for face in faces for by in range(16)]
    with Pool(4, initializer=_init_sources) as pool:
        sizes = pool.map(_build_row, jobs, chunksize=1)
    print(f'all faces {sum(sizes) / 1e9:.3f} GB', flush=True)


def _init_sources():
    global _sources
    root = os.path.join(BUILD, 'src')
    lola = Lola(os.path.join(root, 'lola', 'ldem_128.img'))
    _sources = (Sldem(os.path.join(root, 'sldem2015'), lola), lola)


def _build_row(job):
    face, by, out, force = job
    total = 0
    for bx in range(16):
        total += build_block(face, bx, by, _sources, out, force)
    print(f'face {face} row {by + 1}/16  {total} bytes  {time.strftime("%H:%M:%S")}', flush=True)
    return total


if __name__ == '__main__':
    main()
