# Perilune Phase 2 (Kaguya TC imagery, levels 7-10): status

Updated 2026-12-22.

- The imagery was rebuilt with corrected positions on an AWS VM, and uploaded (see below).
- **Cause.** The error is in the source. The mosaic is made of 3x3 degree JAXA tiles, each placed with its own error.
  Offsets step at tile edges in longitude and are close to constant inside a tile. Typical size is 200-350 m, up to
  about 550 m. The strip 105-102 W is about 2.2 km off between 42 S and 15 N, and a few other tiles are 2-3.6 km off.
- **Fix.** `pipeline/kaguya-shift.json` holds one east/north offset per tile, measured against the elevation tiles by
  `pipeline/kaguya_align.py`. The sampler undoes it. `kaguya.py --measure`, `--smoke` and the single global shift are gone.
- **Ingest is parallel** (`KAGUYA_WORKERS`, `KAGUYA_GROK_THREADS`) and can read a local copy of the mosaic (`KAGUYA_SOURCE`).
- **VM.** `pipeline/vm_build.sh` sets up an Ubuntu 26.04 machine, builds, measures the result against the terrain and
  powers off. `$PERILUNE_BUILD/state` then says `aligned`, `misaligned` or `failed`. It never uploads.
- The AWS account can only use EC2 in us-east-2 (Ohio). The source is downloaded there once.
- **The build finished on 2026-12-22**, on its first attempt, 3.5 h after the download. 1536/6144/24576/98304 atlases, 64.21 GB.
  Measured against the terrain: median error 12 m, 90% under 27 m, 95% under 44 m (6959 tiles). 156 tiles are over 100 m and
  12 over 300 m; 47 of the 53 over 150 m are poleward of 60 degrees. No undrawn cells and no unreadable file in the ones decoded (all of levels 7-8,
  1 in 8 of level 9, 1 in 20 of level 10; the build itself scanned all of level 10 for undrawn cells).
- **Known look of the source:** some JAXA strips were shot at low sun and have black shadows beside evenly lit neighbours,
  mostly near the poles. About 9% of the surface is in cells with over 5% black shadow, 87% of that poleward of 60 degrees;
  the rest is mainly 50-60 S near 180 and 10-30 N, 130-140 W. The old build shows the same patches.
- **Uploaded on 2026-12-22** with the user's OK: 130,560 files, 64.21 GB, in 14 minutes, through R2's S3 interface. Every object's
  size and MD5 matches the local file, and the 7,680 elevation PNGs are still there. 240 random URLs return 200 with CORS and
  `max-age=31536000`.
- **Viewer checked** at Tycho (desktop and narrow), Tsiolkovskiy and 57 S 170 W. Two shader/draw bugs found and fixed: imagery
  finer than 111 m was blended with a blurred copy, and missing imagery repeated an ancestor's whole picture.
- The VM is stopped with the output on its disk. Deleting it and the disk needs the user's OK.
