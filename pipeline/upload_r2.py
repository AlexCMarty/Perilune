#!/usr/bin/env python3
"""Upload elevation atlases to the public R2 bucket.

Reads `$PERILUNE_BUILD/out/t`. Elevation PNGs in `d` and `e`, and Kaguya
imagery WebPs in `d`, `e`, `f`, and `g`, are PUT to the same key on the
bucket named by PERILUNE_R2_BUCKET (default `perilune-tiles`).

Requires CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID. Re-running skips a
key whose local size matches the ledger at `$PERILUNE_BUILD/out/r2-ledger.json`.

R2's free tier (checked on each run) is 10 GB-month of storage, 1,000,000
Class A operations, and 10,000,000 Class B operations. Egress is free. This
script prints the upload against those limits and stops before sending if the
bytes would pass 10 GB, unless --over-free is given.
"""
import json
import os
import sys
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from sample import BUILD

BUCKET = os.environ.get('PERILUNE_R2_BUCKET', 'perilune-tiles')
FREE_STORAGE = 10 * 10**9
FREE_CLASS_A = 1_000_000
FREE_CLASS_B = 10_000_000


def objects(root):
    found = []
    for folder, exts in (('d', ('.png', '.webp')), ('e', ('.png', '.webp')), ('f', ('.webp',)), ('g', ('.webp',))):
        directory = os.path.join(root, folder)
        if not os.path.isdir(directory):
            continue
        for name in sorted(os.listdir(directory)):
            if not name.endswith(exts):
                continue
            path = os.path.join(directory, name)
            found.append((path, f't/{folder}/{name}', os.path.getsize(path)))
    return found


def put(token, account, path, key):
    with open(path, 'rb') as handle:
        body = handle.read()
    url = f'https://api.cloudflare.com/client/v4/accounts/{account}/r2/buckets/{BUCKET}/objects/{key}'
    request = urllib.request.Request(url, data=body, method='PUT', headers={
        'Authorization': f'Bearer {token}',
        'Content-Type': 'image/webp' if key.endswith('.webp') else 'image/png',
    })
    with urllib.request.urlopen(request, timeout=120) as response:
        status = response.status
    if status not in (200, 201):
        raise RuntimeError(f'{status} {key}')
    return len(body)


def main():
    over = '--over-free' in sys.argv
    token = os.environ.get('CLOUDFLARE_API_TOKEN', '')
    account = os.environ.get('CLOUDFLARE_ACCOUNT_ID', '')
    if not token or not account:
        raise SystemExit('set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID')
    root = os.path.join(BUILD, 'out', 't')
    ledger_path = os.path.join(BUILD, 'out', 'r2-ledger.json')
    ledger = {}
    if os.path.isfile(ledger_path):
        with open(ledger_path) as handle:
            ledger = json.load(handle)
    pending = []
    total = 0
    for path, key, size in objects(root):
        total += size
        if ledger.get(key) == size:
            continue
        pending.append((path, key, size))
    class_a = len(pending)
    print(f'atlases {len(objects(root))}  stored {total / 1e9:.3f} GB of {FREE_STORAGE / 1e9:.0f} GB free storage')
    print(f'uploads {class_a} Class A of {FREE_CLASS_A} free  (Class B reads are the viewers, limit {FREE_CLASS_B})')
    if total > FREE_STORAGE and not over:
        raise SystemExit('upload would pass the 10 GB free storage tier; rerun with --over-free to send it')
    if not pending:
        print('nothing to upload')
        return
    sent = 0

    def one(item):
        path, key, _size = item
        return key, put(token, account, path, key)

    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = [pool.submit(one, item) for item in pending]
        for fut in as_completed(futures):
            key, size = fut.result()
            ledger[key] = size
            sent += size
            if len(ledger) % 100 == 0:
                with open(ledger_path, 'w') as handle:
                    json.dump(ledger, handle)
                print(f'uploaded {len(ledger)}  {sent / 1e6:.1f} MB this run', flush=True)
    with open(ledger_path, 'w') as handle:
        json.dump(ledger, handle)
    print(f'done {len(pending)} objects, {sent / 1e9:.3f} GB')


if __name__ == '__main__':
    try:
        main()
    except urllib.error.HTTPError as exc:
        raise SystemExit(f'{exc.code} {exc.read()[:300]!r}') from exc
