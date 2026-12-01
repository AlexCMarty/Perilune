import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = new URL('..', import.meta.url);

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (entry.endsWith('.ts')) out.push(full);
  }
  return out;
}

const banned = [
  /:\s*any\b/,
  /\bas\s+any\b/,
  /<\s*any\s*>/,
  /<\s*any\s*,/,
  /\bany\s*\[\]/,
  /Array<\s*any\s*>/,
  /@ts-ignore\b/,
  /@ts-expect-error\b/,
  /@ts-nocheck\b/,
];

describe('source guard', () => {
  it('keeps explicit any and suppressed type errors out of src', () => {
    const files = sourceFiles(path.join(fileURL(root), 'src'));
    const hits: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      const lines = text.split('\n');
      lines.forEach((line, index) => {
        if (banned.some((pattern) => pattern.test(line))) hits.push(`${path.relative(fileURL(root), file)}:${index + 1}: ${line.trim()}`);
      });
    }
    expect(hits).toEqual([]);
  });

  it('allows a single worker-scope cast and no others', () => {
    const files = sourceFiles(path.join(fileURL(root), 'src'));
    const casts: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      const count = text.split('as unknown as').length - 1;
      if (count) casts.push(`${path.relative(fileURL(root), file)} x${count}`);
    }
    expect(casts).toEqual(['src/worker.ts x1']);
  });
});

function fileURL(url: URL): string {
  return url.pathname;
}
