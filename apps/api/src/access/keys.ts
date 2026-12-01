import { createHash, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

export function decodeKey(value: string | undefined, variable: string): Buffer {
  if (!value || !/^[0-9a-f]{64}$/i.test(value)) throw new Error(`${variable} requires 32 random bytes in hex`);
  return Buffer.from(value, 'hex');
}

export function deriveKey(master: Buffer, purpose: 'email-codes' | 'stored-secrets') {
  return Buffer.from(hkdfSync('sha256', master, 'euroflow', purpose, 32));
}

export function fingerprint(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

export function prove(key: Buffer, ...fields: string[]) {
  return createHmac('sha256', key).update(JSON.stringify(fields)).digest('hex');
}

export function equalProof(left: string, right: string) {
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}
