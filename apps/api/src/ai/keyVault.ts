import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

/**
 * Seals provider API keys at rest with AES-256-GCM. The data key is derived (HKDF-SHA256) from TRACE_SESSION_SECRET,
 * so a copied database alone cannot reveal keys. Without a configured secret (local development only) a random
 * per-process key is used: stored keys then stop decrypting after a restart and the person re-enters them.
 */
export class KeyVault {
  private readonly key: Buffer;
  readonly ephemeral: boolean;

  constructor(secret: string) {
    this.ephemeral = secret.length < 32;
    const ikm = this.ephemeral ? randomBytes(32) : Buffer.from(secret, 'utf8');
    this.key = Buffer.from(hkdfSync('sha256', ikm, Buffer.from('trace-ai-keyvault'), Buffer.from('provider-api-key-v1'), 32));
  }

  seal(plaintext: string, aad: string): { ciphertext: Buffer; iv: Buffer; tag: Buffer } {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return { ciphertext, iv, tag: cipher.getAuthTag() };
  }

  /** Returns null when the record cannot be authenticated (wrong secret, tampering, or a different owner/provider). */
  open(sealed: { ciphertext: Buffer; iv: Buffer; tag: Buffer }, aad: string): string | null {
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.key, sealed.iv);
      decipher.setAAD(Buffer.from(aad, 'utf8'));
      decipher.setAuthTag(sealed.tag);
      return Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]).toString('utf8');
    } catch {
      return null;
    }
  }
}

/** "…abcd": enough to recognise a key, never enough to use it. */
export function keyHint(key: string): string {
  return key.length >= 12 ? `…${key.slice(-4)}` : '…';
}
