import { latLonToDir } from '../geo/cube';
import type { Vec3 } from '../geo/constants';

export interface LunarFeature {
  name: string;
  ascii: string;
  key: string;
  lat: number;
  lon: number;
  /** Diameter in kilometres. */
  d: number;
  type: number;
  dir: Vec3;
}

export type NameRow = [string, string, number, number, number, number];

export interface NameCatalog {
  types: string[];
  rows: NameRow[];
}

export const FEATURED_NAMES = [
  'Tycho',
  'Copernicus',
  'Mare Imbrium',
  'Mons Huygens',
  'Aristarchus',
  'Clavius',
  'Plato',
  'Oceanus Procellarum',
] as const;

const COMBINING_MARKS = /[\u0300-\u036f]/g;

export function foldName(value: string): string {
  return value.normalize('NFD').replace(COMBINING_MARKS, '').toLowerCase();
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      case "'": return '&#39;';
      default: return ch;
    }
  });
}

export function shortType(types: readonly string[], index: number): string {
  const raw = types[index] ?? '';
  const head = raw.split(',')[0]?.trim() ?? '';
  return head === 'Satellite Feature' ? 'Satellite crater' : head;
}

export function diameterLabel(km: number): string {
  return km >= 10 ? String(Math.round(km)) : km.toFixed(1);
}

export interface RankedFeature {
  name: string;
  key: string;
  d: number;
}

export function searchFeatures<T extends RankedFeature>(
  features: readonly T[] | null,
  query: string,
  featured: readonly string[] = FEATURED_NAMES,
): T[] {
  const q = foldName(query.trim());
  if (!features) return [];
  if (!q) {
    const out: T[] = [];
    for (const name of featured) {
      const found = features.find((feature) => feature.name === name);
      if (found) out.push(found);
    }
    return out;
  }
  const ranked: { score: number; feature: T }[] = [];
  for (const feature of features) {
    const key = feature.key;
    let score = -1;
    if (key === q) score = 0;
    else if (key.startsWith(q)) score = 1;
    else if (key.includes(` ${q}`)) score = 2;
    else if (key.includes(q)) score = 3;
    if (score >= 0) ranked.push({ score, feature });
  }
  ranked.sort((a, b) => a.score - b.score || b.feature.d - a.feature.d);
  return ranked.slice(0, 8).map((entry) => entry.feature);
}

/** Inline completion when the top hit extends the text the user has already typed. */
export function ghostCompletion(query: string, suggestionName: string | undefined): string {
  if (!query || !suggestionName) return '';
  if (!foldName(suggestionName).startsWith(foldName(query))) return '';
  return query + suggestionName.slice(query.length);
}

export function isNameRow(value: unknown): value is NameRow {
  return Array.isArray(value)
    && value.length >= 6
    && typeof value[0] === 'string'
    && typeof value[1] === 'string'
    && typeof value[2] === 'number'
    && typeof value[3] === 'number'
    && typeof value[4] === 'number'
    && typeof value[5] === 'number';
}

export function parseCatalog(value: unknown): NameCatalog {
  if (!value || typeof value !== 'object') throw new Error('feature catalogue is not an object');
  const record = value as { types?: unknown; rows?: unknown };
  if (!Array.isArray(record.types) || !record.types.every((t) => typeof t === 'string')) {
    throw new Error('feature catalogue is missing type names');
  }
  if (!Array.isArray(record.rows)) throw new Error('feature catalogue is missing rows');
  const rows: NameRow[] = [];
  for (const row of record.rows) {
    if (!isNameRow(row)) throw new Error('feature catalogue has a malformed row');
    rows.push([row[0], row[1], row[2], row[3], row[4], row[5]]);
  }
  return { types: record.types, rows };
}

export function featuresFromCatalog(catalog: NameCatalog): LunarFeature[] {
  return catalog.rows.map((row) => ({
    name: row[0],
    ascii: row[1],
    key: row[1].toLowerCase(),
    lat: row[2],
    lon: row[3],
    d: row[4],
    type: row[5],
    dir: latLonToDir(row[2], row[3]),
  }));
}
