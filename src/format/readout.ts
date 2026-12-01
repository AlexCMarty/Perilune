import type { Vec3 } from '../geo/constants';
import { dirToLatLon } from '../geo/cube';

export function formatDistance(metres: number): string {
  if (metres < 1) return metres < 0.005 ? '0 m' : `${Math.round(metres * 100)} cm`;
  if (metres < 1000) return `${metres < 10 ? metres.toFixed(1) : Math.round(metres)} m`;
  const km = metres / 1000;
  if (km < 10) return `${km.toFixed(2)} km`;
  if (km < 1000) return `${km.toFixed(1)} km`;
  return `${Math.round(km).toLocaleString('en-US')} km`;
}

export function formatPosition(direction: Vec3): string {
  const { lat, lon } = dirToLatLon(direction);
  return `${Math.abs(lat).toFixed(2)}° ${lat >= 0 ? 'N' : 'S'}  ${Math.abs(lon).toFixed(2)}° ${lon >= 0 ? 'E' : 'W'}`;
}
