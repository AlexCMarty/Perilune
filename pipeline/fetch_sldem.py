#!/usr/bin/env python3
"""Download SLDEM2015 (512 px/deg, ±60°) and the LOLA polar DEM.

Both come from the LOLA PDS Geosciences Node. SLDEM2015 is the LOLA + Kaguya
Terrain Camera merge at 59 m; the global JPEG2000 mosaic only goes to 256 px/deg,
so this fetches the 512 px/deg tiles. LOLA LDEM_128 fills latitudes poleward of
60°, which SLDEM2015 does not cover.

Re-running resumes a partial file. Needs curl.
"""
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from sample import BUILD

PDS = 'https://pds-geosciences.wustl.edu/lro/lro-l-lola-3-rdr-v1/lrolol_1xxx/data'
SLDEM_URL = PDS + '/sldem2015/tiles/jp2'
LOLA_URL = PDS + '/lola_gdr/cylindrical/img/ldem_128.img'

LAT_BANDS = ('60s_30s', '30s_00s', '00n_30n', '30n_60n')
LON_BANDS = (
    '000_045', '045_090', '090_135', '135_180',
    '180_225', '225_270', '270_315', '315_360',
)


def jobs():
    root = os.path.join(BUILD, 'src')
    sldem = os.path.join(root, 'sldem2015')
    lola = os.path.join(root, 'lola')
    os.makedirs(sldem, exist_ok=True)
    os.makedirs(lola, exist_ok=True)
    out = []
    for lat in LAT_BANDS:
        for lon in LON_BANDS:
            name = f'sldem2015_512_{lat}_{lon}.jp2'
            out.append((f'{SLDEM_URL}/{name}', os.path.join(sldem, name)))
    out.append((LOLA_URL, os.path.join(lola, 'ldem_128.img')))
    return out


def fetch(pair):
    url, dest = pair
    if os.path.isfile(dest) and os.path.getsize(dest) > 0:
        # curl -C - still checks the remote length and finishes a short file.
        pass
    subprocess.check_call(
        ['curl', '-fL', '--retry', '8', '--retry-all-errors', '--retry-delay', '2',
         '-C', '-', '--output', dest, url],
        stdout=subprocess.DEVNULL,
    )
    return dest, os.path.getsize(dest)


def main():
    pairs = jobs()
    total = 0
    with ThreadPoolExecutor(max_workers=4) as pool:
        futures = [pool.submit(fetch, pair) for pair in pairs]
        for fut in as_completed(futures):
            dest, size = fut.result()
            total += size
            print(f'{size / 1e9:.3f} GB  {dest}', flush=True)
    print(f'downloaded {len(pairs)} files, {total / 1e9:.2f} GB', flush=True)


if __name__ == '__main__':
    main()
