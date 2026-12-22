import contextlib
import os

import numpy as np
from cube import *

BUILD = os.environ.get('PERILUNE_BUILD', os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'build'))
WAC_PATH = os.path.join(BUILD, 'src', 'Lunar_LRO_LROC-WAC_Mosaic_global_100m_June2013.tif')
WAC_OFF = 874303
WAC_W, WAC_H = 109164, 54582
DEM_PATH = os.path.join(BUILD, 'src', 'ldem_128.img')
DEM_W, DEM_H = 46080, 23040

_wac = None
_dem = None


@contextlib.contextmanager
def replacing(path, mode='w'):
    """Write a file beside `path` and move it there once complete, so a kill never leaves half of it."""
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path + '.part', mode) as handle:
        yield handle
    os.replace(path + '.part', path)


def wac():
    global _wac
    if _wac is None:
        _wac = np.memmap(WAC_PATH, dtype=np.uint8, mode='r', offset=WAC_OFF, shape=(WAC_H, WAC_W))
    return _wac


def dem():
    global _dem
    if _dem is None:
        _dem = np.memmap(DEM_PATH, dtype='<i2', mode='r', shape=(DEM_H, DEM_W))
    return _dem


def bilinear(src, W, H, col, row):
    """col,row float arrays (pixel-centre coords). Columns wrap, rows clamp.
    Reads only the needed window."""
    c0 = np.floor(col).astype(np.int64)
    r0 = np.floor(row).astype(np.int64)
    fc = (col - c0).astype(np.float32)
    fr = (row - r0).astype(np.float32)
    r0c = np.clip(r0, 0, H - 1)
    r1c = np.clip(r0 + 1, 0, H - 1)
    rmin, rmax = int(r0c.min()), int(r1c.max())
    c0w = np.mod(c0, W)
    c1w = np.mod(c0 + 1, W)
    cmin = int(min(c0w.min(), c1w.min()))
    cmax = int(max(c0w.max(), c1w.max()))
    # if the column span is huge (wrap or pole) take full rows
    if cmax - cmin > W // 2:
        win = np.asarray(src[rmin:rmax + 1, :])
        cmin = 0
    else:
        win = np.asarray(src[rmin:rmax + 1, cmin:cmax + 1])
    a = win[r0c - rmin, c0w - cmin].astype(np.float32)
    b = win[r0c - rmin, c1w - cmin].astype(np.float32)
    c = win[r1c - rmin, c0w - cmin].astype(np.float32)
    d = win[r1c - rmin, c1w - cmin].astype(np.float32)
    top = a + (b - a) * fc
    bot = c + (d - c) * fc
    return top + (bot - top) * fr


def sample_wac(lat, lon, ground_px):
    """ground_px: output pixel ground size (m). Supersample along longitude where the
    equirect source is oversampled (high latitude) to avoid aliasing."""
    src = wac()
    col = (lon + 180.0) / 360.0 * WAC_W - 0.5
    row = (90.0 - lat) / 180.0 * WAC_H - 0.5
    coslat = np.maximum(np.cos(np.radians(lat)), 1e-4)
    src_dx = 100.0 * coslat                     # m per source column
    ratio = ground_px / src_dx                  # columns per output pixel
    K = int(min(48, np.ceil(ratio.max())))
    # latitude direction: source is 100 m, output ~ground_px; mild prefilter by 2 taps if needed
    rr = ground_px / 100.0
    rrm = float(np.max(rr))
    Kr = 1 if rrm < 1.5 else int(min(8, np.ceil(rrm)))
    if K <= 1 and Kr <= 1:
        return bilinear(src, WAC_W, WAC_H, col, row)
    acc = np.zeros(lat.shape, np.float32)
    n = 0
    for i in range(max(K, 1)):
        oc = ((i + 0.5) / max(K, 1) - 0.5) * np.maximum(ratio, 1.0)
        for j in range(Kr):
            orow = ((j + 0.5) / Kr - 0.5) * rr if Kr > 1 else 0.0
            acc += bilinear(src, WAC_W, WAC_H, col + oc, row + orow)
            n += 1
    return acc / n


def sample_dem(lat, lon, ground_px):
    """Returns height in metres relative to 1737.4 km."""
    src = dem()
    lon360 = np.mod(lon, 360.0)
    col = lon360 / 360.0 * DEM_W - 0.5
    row = (90.0 - lat) / 180.0 * DEM_H - 0.5
    coslat = np.maximum(np.cos(np.radians(lat)), 1e-4)
    src_dx = 237.0 * coslat
    ratio = ground_px / src_dx
    K = int(min(32, np.ceil(ratio.max())))
    if K <= 1:
        return bilinear(src, DEM_W, DEM_H, col, row) * 0.5
    acc = np.zeros(lat.shape, np.float32)
    for i in range(K):
        oc = ((i + 0.5) / K - 0.5) * np.maximum(ratio, 1.0)
        acc += bilinear(src, DEM_W, DEM_H, col + oc, row)
    return acc / K * 0.5
