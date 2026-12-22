# Perilune Phase 2 (Kaguya TC imagery, levels 7-10): handoff status

Written 2026-12-15 by Claude for the next Claude session. Read this whole file first.

## Update 2026-12-21 (read this; it replaces the plan and VM sections below)

- Route (b) was chosen: a corrected rebuild on an AWS VM. It is built and uploaded (see below).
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
- The VM is stopped with the output on its disk. Deleting it and the disk needs the user's OK. So does merging PR #5.
- `handoff/offset.py` refines a single light direction iteratively; `kaguya_align.py` replaces it.

## One-paragraph summary

The overnight Kaguya imagery tiling run **finished and its output is structurally clean**
(all atlases present, no holes). But the ortho is **misregistered against SLDEM2015 by
100-500 m, and the offset varies by region**, so a single global shift cannot fix it.
Per the user's instruction, **nothing has been uploaded to R2** and **PR #5 is untouched**.
The user has decided the work should move off the laptop to a cloud VM (see "Cloud VM").
The next step is a decision from the user between: upload as is, per-region fix by rebuild
(recommended for quality), or post-process warp of the finished atlases.

## Fixed facts

- Repo: `~/Code/Perilune` (main). Phase 2 lives on branch `cursor/kaguya-tc-imagery-10d3`,
  PR #5 (AlexCMarty/Perilune), checked out as worktree `~/Code/Perilune-kaguya`. HEAD `5b3e6f0`.
- Build dir (`PERILUNE_BUILD`): `~/PeriluneTilesHere` (laptop). Output `out/t/{d,e,f,g}`
  = imagery levels 7,8,9,10 (`.webp`). 68 GB total in the build dir incl. 7 GB scratch.
- Log: `<BUILD>/kaguya-stream.log`. Supervisor: `pipeline/kaguya_supervise.py`. Launch recipe is in `<BUILD>/run.sh`
  (tmux session `kaguya`, `GRK_DECOMPRESS=$HOME/.local/bin/grk_decompress`, `KAGUYA_LOG`, `KAGUYA_LOCK`,
  `systemd-inhibit` wrapper; drop `systemd-inhibit` on a VM).
- Source: `https://asc-pds-services.s3.us-west-2.amazonaws.com/mosaic/Lunar_Kaguya_TC_Ortho_Global_4096ppd_v02.jp2`
  (195 GB JPEG2000, 296 source tiles, 4 bands x 74). Public S3 bucket in **us-west-2**.
- Decoder: Grok 21.2.0 `grk_decompress`. `kaguya.py` only uses `$GRK_DECOMPRESS` or `<BUILD>/grok/grk_decompress`, never PATH.
- Tiny sampler/strip helpers compiled from `pipeline/kaguya_sample.c`, `kaguya_strip.c` (`<BUILD>/kaguya_sample`).
- `kaguya.py --smoke` needs a `kaguya-tile0.j2k` nothing creates: its failure is not a bug. `--self-test` is the offline check.
- User rules (CLAUDE.md): Conventional Commits; end commits with
  `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`; PR bodies end with
  `🤖 Generated with [Claude Code](https://claude.com/claude-code)`. **Do not merge PR #5**; the user reviews.
  Do not hand-edit `t/`. Update README if controls/setup/layout change. No `any`/ts-ignore in `src/`.
- Per-session rule from the user: never upload (`upload_r2.py --over-free`) without an explicit OK after showing cost numbers.
- The user's global instruction: if WebFetch 403s, drive a real browser.

## Done

### 1. Run diagnosis (Branch C: success)
- No supervisor/`kaguya.py` running; tmux `kaguya` is an idle shell. Final log line:
  `finished: level 7 1536/1536, level 8 6144/6144, level 9 24576/24576, level 10 98304/98304`.
- Log history: attempts 1-4 with an old crash `EOFError: stream ended at 75498669112` on 2026-12-10 (fixed by earlier commits),
  stalls killed by the supervisor on 12-11, then the final resume on 2026-12-15 03:52 UTC sealed 1802 leftover
  level-10 atlases, repaired 3 with undrawn cells (`2_64_121, 2_64_49, 2_64_50`), rebuilt levels 9/8/7.
- No horizontal shift was applied (`kaguya-shift.json` absent, log says `shift 0 m east, 0 m north`).
- Pure per-tile processing time summed from the log: **18.5 h** (bands 8.2 / 4.0 / 4.5 / 1.3 h). Wall clock was days because of crashes.

### 2. Output validation
- Counts per level per face are exact: 256 / 1024 / 4096 / 16384 per face (levels 7-10); 130,560 total.
- Measured size (decimal GB, imagery webp only): L7 1.06, L8 3.88, L9 14.06, L10 45.43 = **64.4 GB**.
  Per face: f0 5.1, f1 9.8, f2 11.0, f3 8.5, f4 14.6, f5 15.5 GB.
- Full scan of all 98,304 level-10 atlases (6.29 M cells): **0 undrawn-hole cells**; 4,742 cells with >5% exact-0 px, only 15 with >20%;
  27,340 near-black cells (mean<3), 99% on polar faces 4 and 5 (permanent shadow: expected); 20,321 constant cells, same distribution.
- Quicklooks of all six faces (`handoff/faces_all.png`): WAC gap fill is seamless at mid latitudes; the polar caps (faces 4/5) show a
  visible contrast step where the low-sun ortho hands over to WAC. Log: `polar face 5 filled 66 of 148 cap tiles`.
- NOT done: full-resolution visual spot checks of individual atlases beyond the Tycho crop below.

### 3. Offset check (the important result)
Method (`handoff/offset.py`): for a site, stitch a 4x4 block of level-8 SLDEM2015 elevation tiles (DEM from
`https://tiles.alexmarty.dev/t/e/{face}_{bx}_{by}.png`, decoded with `sldem.decode_planes`) and the matching level-10 ortho, bring both to
a common ~15 m grid, band-pass, fit the sun direction by least squares (ortho ~ a*gx + b*gy of DEM), then phase-correlate the ortho
against that hillshade (band 150-1500 m), parabolic sub-pixel peak. Convention: positive east/north = **ortho sits east/north of SLDEM**.
Validated with synthetic shifts of +-300 m: recovered to ~2 m. 7 windows per site (block 3/4/5 tiles and +-2 tile centre moves).

| Site | East m | North m | window spread m | confidence |
|---|---|---|---|---|
| Tycho (-43.3, -11.4) | +284 | -435 | 4-8 | good |
| Copernicus | -121 | +183 | 7-12 | good |
| Aristarchus | -148 | +268 | 8-13 | good |
| Tsiolkovskiy | -193 | +153 | 5-9 | moderate |
| Ingenii | -270 | +281 | 9-13 | strong |
| King | -114 | +110 | 40-57 | weak |
| Taurus-Littrow | +21 | -80 | 63-74 | weak |
| Korolev | +16 | +1 | 5-12 | good |

Raw numbers: `handoff/offsets_all.json` / `.txt`. One level-10 pixel is ~7 m (5 m near face edges), so these are tens of pixels.
The shift is **not constant** (Tycho opposite in sign to most others, Korolev ~0) and each source tile spans 50 deg of latitude,
so a spatially varying correction is needed. Caveats: SLDEM tiles used were level-8 (83 m) not native 512 ppd; the sun direction in face
coordinates is ~-165 deg at most sites but ~+34 deg at Tycho (contrast sign flips there; the fit converges to it from any start);
poleward of 60 deg there is no SLDEM2015 (LOLA only) so caps cannot be measured the same way.

### 4. R2 cost (do not forget the price rise)
- Cloudflare announced 2026-12-08: R2 Standard storage **$0.015 -> $0.0185 per GB-month** (new/restarted PAYG plans 2027-01-01,
  existing PAYG 2027-03-15). Class A $4.50/M, Class B $0.36/M (10 M free), 10 GB-month and 1 M Class A free, egress free.
  The Cloudflare docs page still showed $0.015 when read; only secondary coverage confirms the rise. Re-check before quoting.
- Stored 68.4 GB (64.4 new + 4.0 existing Phase 1 PNGs) -> 58.4 GB-month billable -> **$0.88/mo at $0.015, $1.08/mo at $0.0185**.
- Class A: ~130,560 PUTs for this upload (+~7,700 already used) <<1 M free.

### 5. Cloud research (see "Cloud VM")
Done in chat; findings reproduced below.

## Not done / TODO (in order)

0. **Ask the user** which route: (a) upload as is (they were told the offset is significant; get an explicit decision),
   (b) rebuild with per-region shifts (recommended), (c) post-process warp. Do not upload before that.
1. If (b) or (c): build the **shift map**. Measure on a grid (~2 deg lat/lon, |lat|<=55; ~10,000 windows, ~5 s each; ~3 h on 8 cores,
   ~1.5 h on 16) with `handoff/offset.py`'s `measure()`. Needs level-8 DEM PNGs from R2 (~0.6 MB each, cached in `handoff/dem/`) and the
   current level-10 atlases for the "before" measure, OR (better for a rebuild) measure against the raw ortho windows via `kaguya.py --measure`
   (needs SLDEM2015 jp2 + LOLA ldem_128 from `pipeline/fetch_sldem.py`; large downloads, confirm with the user).
   Decide smoothing/interpolation of the field; flag weak sites (ratio < 2.5, spread > 30 m) and reject them; keep poles unshifted or extrapolated.
2. **Implement per-region shift** in `pipeline/kaguya.py` (currently `load_shift()` reads one global `{east,north}` from
   `<BUILD>/out/kaguya-shift.json`; sampling is in `kaguya_sample.c`/`sample_batch`). Make the shift a function of (lat, lon) or source tile,
   with unit tests and an update to `--self-test`. Atlases are skipped when already on disk, so a rebuild must go to a fresh output dir
   (or delete level 7-10 `.webp` only; never touch Phase 1 `.png` in `d`/`e`).
3. Run `npm test`, `npm run typecheck`, `python3 pipeline/kaguya.py --self-test`; commit (Conventional Commits) and push to the PR branch.
4. **Run the rebuild on a cloud VM** (below). Expect ~20-24 h of tile processing plus finish. Same supervisor, resumable.
5. Re-run `handoff/offset.py` on the new output at all 8 sites (+ a few more): residuals should be near zero (target < ~1-2 level-10 px).
   Re-run `handoff/validate.py` (counts/sizes) and `handoff/scan.py` (hole scan, ~45 min on 8 cores).
6. **Upload to R2**: show the cost numbers again (use $0.0185), wait for the user's explicit OK, then
   `python3 pipeline/upload_r2.py --over-free` with CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY set.
   The live Phase 1 objects have **no** `cache-control` header
   (checked `HEAD https://tiles.alexmarty.dev/t/e/0_11_0.png`: content-type image/png, `access-control-allow-origin: *`, no max-age).
   The user wants `cache-control: max-age=31536000` on level 7-10 `.webp`: the script now sends it; verify after the upload.
   The Cloudflare MCP (`mcp__plugin_cloudflare_cloudflare__*`) is connected, but it is logged in to a different account than Claude.
7. Verify sample level 7-10 `.webp` URLs return 200 with CORS and the cache header; compare bucket object count/size with local.
8. `npm run dev` and check the viewer at Tycho (~10 km altitude) and a far-side site: take screenshots, check the console, confirm a missing
   tile falls back to the coarser imagery without errors. Check desktop and narrow layouts (project rule).
9. Update PR #5's description with measured results (counts, 64.4 GB, per-face sizes, offsets before/after, costs) and check off its test plan.
   **Do not merge.**
10. Optional cleanups: `update README.md` if setup/layout changed; delete `handoff/` or move it into `pipeline/` tools if worth keeping.

## Cloud VM (decision pending with the user)

User concluded it is unreasonable to continue on the laptop. Research (aggregator prices; verify on provider pages):
- Recommended: **AWS us-west-2**, 16 vCPU (`c7i.4xlarge` / `c7a.4xlarge`, 32 GB), spot ~$0.22/h (on-demand ~$0.71/h), persistent
  **250 GB gp3 EBS** (output+scratch 70-100 GB; must survive spot interruption). Rebuild cost ~$5 spot / ~$17 on-demand + ~$1 EBS.
  Same region as the source bucket, so the 195 GB read is in-region. Supervisor resumes from checkpoint after interruption.
  AWS egress to R2 for 64 GB probably within the 100 GB/month free allowance (verify).
- Alternatives: Hetzner CCX33 (8 dedicated vCPU, ~EUR138/mo after 2026 price hikes, billed hourly, EU so the source read crosses the Atlantic);
  Oracle 16 OCPU ~$0.37/h; ARM (Hetzner CAX, Oracle Ampere) cheaper but sampler/Grok untested there; Vultr/DO ~2-3x worse.
- Core scaling beyond 8 cores is unmeasured (Grok `-H 4`, 2 worker threads, closing step <=4 procs). Profile before assuming 2x.
- Needed on the VM: Python 3 + numpy + Pillow (WebP), a C compiler for the helpers, Grok 21.2.0 `grk_decompress`, tmux, git;
  optionally GDAL (`osgeo`) only if using `kaguya.py --measure`/`sldem.py`. Copy the existing build dir (or start fresh into a new output dir).
- Offered but not done: a bootstrap script plus the exact `aws` CLI commands. Never create cloud resources without the user's OK.

## Files left for you

`~/Code/Perilune-kaguya/handoff/` (untracked; scripts' paths already point here):
- `offset.py`: offset measurement (`python3 offset.py [SiteName ...]`; plain `python3`, not `-I`, it needs scipy).
- `scan.py` (writes `handoff/scan.npz`), `validate.py` (counts/sizes), `montage.py` (face quicklooks), `offsets_all.*`, `faces_all.png`,
  `dem/` (the level-8 elevation PNGs already fetched from R2, ~16 MB).
Scratch output in `/tmp/claude-1000/...` may be gone; everything needed is above or in `handoff/`.
Paths in these scripts assume the laptop build dir; change `OUT` / `PERILUNE_BUILD` on another machine.

## Gotchas

- `kaguya.py` imports `BUILD` from `sample.py`, which reads `PERILUNE_BUILD`. Set it before importing.
- Level-10 atlas layout: 8x8 cells of 384 px, atlas row 0 = top (y&7 == 7); use `atlas_cells`, `tile_from_atlas`, `atlas_path` in `kaguya.py`.
  Tiles are edge-centred (384 samples span the tile inclusive; neighbours share an edge sample), so mosaics step by 383.
- Elevation PNG atlases (`t/e`): per cell 2*129 rows x 129 cols paired residual planes; cell (cx,cy) = (x&7, 7-(y&7)).
- The earlier agent's Plato phase correlation was inconclusive; the new method above supersedes it (avoid |lat| > 55).
- Sun azimuth in face coordinates is not constant across the globe; always refit it per site (done in `offset.py`).
