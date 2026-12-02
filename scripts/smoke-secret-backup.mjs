import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { log } from 'node:console';
import process from 'node:process';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '/app/apps/api/dist/generated/prisma/client.js';
import { decodeKey } from '/app/apps/api/dist/access/keys.js';
import { secretStore } from '/app/apps/api/dist/access/secrets.js';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
const store = secretStore(decodeKey(process.env.EUROFLOW_KEY, 'EUROFLOW_KEY'));
const name = 'm6.backup.restore.synthetic';
const value = 'synthetic-credential-for-backup-check';
try {
  if (process.env.SMOKE_SECRET_MODE === 'write') {
    const admin = await db.member.findFirstOrThrow({ where: { role: 'ADMIN' } });
    assert.ok(await db.transaction.count() > 0, 'backup fixture must contain representative ledger entries');
    await db.$transaction(tx => store.set(tx, name, value, admin.id, randomUUID()));
    assert.equal((await db.householdSecret.findUniqueOrThrow({ where: { name } })).envelope.includes(value), false);
    log('Synthetic credential stored encrypted.');
  } else if (process.env.SMOKE_SECRET_MODE === 'verify') {
    assert.ok(await db.transaction.count() > 0, 'restored ledger entries are missing');
    assert.equal(await store.read(db, name), value);
    log('Recovered synthetic credential decrypted successfully.');
  } else {
    throw new Error('SMOKE_SECRET_MODE must be write or verify');
  }
} finally {
  await db.$disconnect();
}
