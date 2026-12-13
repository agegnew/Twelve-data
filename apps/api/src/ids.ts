import { createHash, randomBytes } from 'node:crypto';

/** Random opaque identifier with a readable type prefix. Never encodes ownership or ordering. */
export function newId(prefix: 'ses' | 'inv' | 'snp' | 'evl' | 'evd' | 'req' | 'conn' | 'pal' | 'prm' | 'pcl'): string {
  return `${prefix}_${randomBytes(10).toString('hex')}`;
}

export function newSecret(): string {
  return randomBytes(32).toString('base64url');
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export function nowIso(): string {
  return new Date().toISOString();
}
