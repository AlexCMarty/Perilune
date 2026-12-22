#!/usr/bin/env python3
"""Upload elevation atlases to the public R2 bucket.

Reads `$PERILUNE_BUILD/out/t`. Elevation PNGs in `d` and `e`, and Kaguya
imagery WebPs in `d`, `e`, `f`, and `g`, are PUT to the same key on the
bucket named by PERILUNE_R2_BUCKET (default `perilune-tiles`).

Requires CLOUDFLARE_ACCOUNT_ID and an R2 API token's R2_ACCESS_KEY_ID and
R2_SECRET_ACCESS_KEY (Object Read & Write on the bucket). Uploads use R2's S3
interface, because Cloudflare's general API has a low request limit. Re-running
skips a key whose local size matches the ledger at
`$PERILUNE_BUILD/out/r2-ledger.json`. Imagery is sent with a one-year
Cache-Control header.

R2's free tier (checked on each run) is 10 GB-month of storage, 1,000,000
Class A operations, and 10,000,000 Class B operations. Egress is free. This
script prints the upload against those limits and stops before sending if the
bytes would pass 10 GB, unless --over-free is given.
"""
import datetime
import hashlib
import hmac
import http.client
import json
import os
import sys
import threading
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor, as_completed

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cube import FOLDERS, MAX_DEM_LEVEL, MAX_IMG_LEVEL, MAX_WAC_LEVEL
from sample import BUILD, replacing

BUCKET = os.environ.get('PERILUNE_R2_BUCKET', 'perilune-tiles')
FREE_STORAGE = 10 * 10**9
FREE_CLASS_A = 1_000_000
FREE_CLASS_B = 10_000_000
HEADERS = {
    '.png': {'content-type': 'image/png'},
    '.webp': {'content-type': 'image/webp', 'cache-control': 'max-age=31536000'},
}
WORKERS = int(os.environ.get('PERILUNE_R2_WORKERS', '32'))
ATTEMPTS = 6
local = threading.local()


class Refused(RuntimeError):
    """An answer that a retry will not change, such as a bad key."""


def objects(root):
    found = []
    for level in range(MAX_WAC_LEVEL + 1, max(MAX_DEM_LEVEL, MAX_IMG_LEVEL) + 1):
        folder = FOLDERS[level]
        exts = tuple(ext for ext, finest in (('.png', MAX_DEM_LEVEL), ('.webp', MAX_IMG_LEVEL)) if level <= finest)
        directory = os.path.join(root, folder)
        if not os.path.isdir(directory):
            continue
        for name in sorted(os.listdir(directory)):
            if not name.endswith(exts):
                continue
            path = os.path.join(directory, name)
            found.append((path, f't/{folder}/{name}', os.path.getsize(path)))
    return found


def endpoint(account):
    """Where requests go: R2, or the S3-compatible server a test names."""
    return urllib.parse.urlsplit(os.environ.get('PERILUNE_R2_ENDPOINT') or f'https://{account}.r2.cloudflarestorage.com')


def signed_headers(access, secret, host, path, body, extra, now):
    """AWS Signature Version 4 headers for a PUT of `body` to `path`."""
    stamp = now.strftime('%Y%m%dT%H%M%SZ')
    digest = hashlib.sha256(body).hexdigest()
    headers = {**extra, 'host': host, 'x-amz-content-sha256': digest, 'x-amz-date': stamp}
    names = ';'.join(sorted(headers))
    canonical = '\n'.join(['PUT', path, '', *(f'{name}:{headers[name]}' for name in sorted(headers)), '', names, digest])
    scope = f'{stamp[:8]}/auto/s3/aws4_request'
    text = '\n'.join(['AWS4-HMAC-SHA256', stamp, scope, hashlib.sha256(canonical.encode()).hexdigest()])
    key = f'AWS4{secret}'.encode()
    for part in (stamp[:8], 'auto', 's3', 'aws4_request'):
        key = hmac.new(key, part.encode(), hashlib.sha256).digest()
    signature = hmac.new(key, text.encode(), hashlib.sha256).hexdigest()
    headers['authorization'] = f'AWS4-HMAC-SHA256 Credential={access}/{scope}, SignedHeaders={names}, Signature={signature}'
    return headers


def send(url, access, secret, path, body, extra):
    """One PUT on this thread's kept-open connection."""
    if getattr(local, 'connection', None) is None:
        kind = http.client.HTTPSConnection if url.scheme == 'https' else http.client.HTTPConnection
        local.connection = kind(url.netloc, timeout=60)
    try:
        now = datetime.datetime.now(datetime.timezone.utc)
        local.connection.request('PUT', path, body, signed_headers(access, secret, url.netloc, path, body, extra, now))
        response = local.connection.getresponse()
        return response.status, response.read()
    except (OSError, http.client.HTTPException):
        local.connection.close()
        local.connection = None
        raise


def put(url, access, secret, path, key):
    with open(path, 'rb') as handle:
        body = handle.read()
    extra = HEADERS[os.path.splitext(key)[1]]
    for attempt in range(1, ATTEMPTS + 1):
        try:
            status, answer = send(url, access, secret, f'/{BUCKET}/{key}', body, extra)
        except (OSError, http.client.HTTPException) as exc:
            problem = repr(exc)
        else:
            if status == 200:
                return len(body)
            problem = f'{status} {answer[:300]!r}'
            if status < 500 and status not in (408, 429):
                raise Refused(f'{key}: {problem}')
        if attempt < ATTEMPTS:
            time.sleep(2 ** attempt)
    raise RuntimeError(f'{key}: {problem} after {ATTEMPTS} attempts')


def save(ledger_path, ledger):
    with replacing(ledger_path) as handle:
        json.dump(ledger, handle)


def main():
    over = '--over-free' in sys.argv
    account = os.environ.get('CLOUDFLARE_ACCOUNT_ID', '')
    access = os.environ.get('R2_ACCESS_KEY_ID', '')
    secret = os.environ.get('R2_SECRET_ACCESS_KEY', '')
    if not (account and access and secret):
        raise SystemExit('set CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY')
    root = os.path.join(BUILD, 'out', 't')
    ledger_path = os.path.join(BUILD, 'out', 'r2-ledger.json')
    ledger = {}
    if os.path.isfile(ledger_path):
        with open(ledger_path) as handle:
            ledger = json.load(handle)
    pending = []
    total = 0
    found = objects(root)
    for path, key, size in found:
        total += size
        if ledger.get(key) == size:
            continue
        pending.append((path, key))
    class_a = len(pending)
    print(f'atlases {len(found)}  stored {total / 1e9:.3f} GB of {FREE_STORAGE / 1e9:.0f} GB free storage')
    print(f'uploads {class_a} Class A of {FREE_CLASS_A} free  (Class B reads are the viewers, limit {FREE_CLASS_B})')
    if total > FREE_STORAGE and not over:
        raise SystemExit('upload would pass the 10 GB free storage tier; rerun with --over-free to send it')
    if not pending:
        print('nothing to upload')
        return
    sent = done = 0
    url = endpoint(account)

    def one(item):
        path, key = item
        return key, put(url, access, secret, path, key)

    pool = ThreadPoolExecutor(max_workers=WORKERS)
    try:
        for fut in as_completed([pool.submit(one, item) for item in pending]):
            key, size = fut.result()
            ledger[key] = size
            sent += size
            done += 1
            if done % 1000 == 0:
                save(ledger_path, ledger)
                print(f'uploaded {done} of {len(pending)}  {sent / 1e9:.2f} GB this run', flush=True)
    finally:
        # One failure stops the run; what was already sent stays in the ledger.
        pool.shutdown(cancel_futures=True)
        save(ledger_path, ledger)
    print(f'done {done} objects, {sent / 1e9:.3f} GB')


if __name__ == '__main__':
    try:
        main()
    except RuntimeError as exc:
        raise SystemExit(f'stopped: {exc}') from exc
