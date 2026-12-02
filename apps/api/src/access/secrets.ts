import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Prisma } from '../generated/prisma/client.js';
import { deriveKey } from './keys.js';
import { record } from './repository.js';

export function secretStore(master: Buffer) {
  const key = deriveKey(master, 'stored-secrets');
  const binding = (name: string) => Buffer.from(JSON.stringify(['euroflow-secret-v1', name]));

  return {
    async read(db: Prisma.TransactionClient, name: string) {
      const row = await db.householdSecret.findUnique({ where: { name } });
      if (!row) return null;
      const [version, iv, tag, body, ...extra] = row.envelope.split('.');
      if (version !== 'v1' || !iv || !tag || body === undefined || extra.length
        || Buffer.from(iv, 'base64url').length !== 12 || Buffer.from(tag, 'base64url').length !== 16) {
        throw new Error('Invalid stored secret');
      }
      const cipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
      cipher.setAAD(binding(name));
      cipher.setAuthTag(Buffer.from(tag, 'base64url'));
      return Buffer.concat([cipher.update(Buffer.from(body, 'base64url')), cipher.final()]).toString('utf8');
    },
    // The caller supplies an authorized transaction. Values have no HTTP read or write surface.
    async set(db: Prisma.TransactionClient, name: string, value: string, actorId: string, requestId: string) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(binding(name));
      const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      const envelope = 'v1.' + [iv, cipher.getAuthTag(), body].map(bytes => bytes.toString('base64url')).join('.');
      await db.householdSecret.upsert({ where: { name }, create: { name, envelope }, update: { envelope } });
      await record(db, requestId, actorId, 'secret.set', name);
    },
    async remove(db: Prisma.TransactionClient, name: string, actorId: string, requestId: string) {
      const { count } = await db.householdSecret.deleteMany({ where: { name } });
      if (count) await record(db, requestId, actorId, 'secret.deleted', name);
    },
  };
}

export type SecretStore = ReturnType<typeof secretStore>;
