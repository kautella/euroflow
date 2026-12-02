import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import { PrismaPg } from '@prisma/adapter-pg';
import { buildApp } from './app.js';
import { decodeKey, deriveKey } from './access/keys.js';
import { secretStore } from './access/secrets.js';
import { configureMail } from './access/mail.js';
import { pruneAccessData } from './access/repository.js';
import { PrismaClient } from './generated/prisma/client.js';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required');

const origin = new URL(process.env.EUROFLOW_ORIGIN || 'http://127.0.0.1:3000');
const local = ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname);
if (origin.href !== origin.origin + '/' || !(origin.protocol === 'https:' || (local && origin.protocol === 'http:'))) {
  throw new Error('EUROFLOW_ORIGIN must be an HTTPS origin or an HTTP loopback origin');
}
const master = decodeKey(process.env.EUROFLOW_KEY, 'EUROFLOW_KEY');
const setup = process.env.EUROFLOW_BOOTSTRAP_TOKEN;
const bootstrapToken = setup ? decodeKey(setup, 'EUROFLOW_BOOTSTRAP_TOKEN').toString('hex') : undefined;

const adapter = new PrismaPg({
  connectionString,
  connectionTimeoutMillis: 1500,
  query_timeout: 3000,
  statement_timeout: 3000,
});
const prisma = new PrismaClient({ adapter });
const app = buildApp(async () => {
  await prisma.$queryRaw`SELECT 1`;
}, {
  db: prisma,
  origin: origin.origin,
  codeKey: deriveKey(master, 'email-codes'),
  secrets: secretStore(master),
  bootstrapToken,
  mail: configureMail(process.env),
  mailFailure: requestId => console.error(`Euroflow SMTP delivery failed (${requestId})`),
});

app.addHook('onSend', async (_request, reply, payload) => {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
  return payload;
});

await app.register(fastifyStatic, {
  root: fileURLToPath(new URL('../../web/dist/', import.meta.url)),
});
const cleanup = setInterval(() => {
  void pruneAccessData(prisma).catch(() => console.error('Euroflow could not purge expired access records'));
}, 60 * 60_000).unref();
app.addHook('onClose', async () => {
  clearInterval(cleanup);
  await prisma.$disconnect();
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => { void app.close(); });
}

const address = await app.listen({
  host: process.env.HOST ?? '127.0.0.1',
  port: Number(process.env.PORT ?? 3000),
});
console.info(`Euroflow listening at ${address}`);
