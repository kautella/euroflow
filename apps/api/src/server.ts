import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import { PrismaPg } from '@prisma/adapter-pg';
import { buildApp } from './app.js';
import { PrismaClient } from './generated/prisma/client.js';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required');

const adapter = new PrismaPg({
  connectionString,
  connectionTimeoutMillis: 1500,
  query_timeout: 3000,
  statement_timeout: 3000,
});
const prisma = new PrismaClient({ adapter });
const app = buildApp(async () => {
  await prisma.$queryRaw`SELECT 1`;
});

await app.register(fastifyStatic, {
  root: fileURLToPath(new URL('../../web/dist/', import.meta.url)),
});
app.addHook('onClose', () => prisma.$disconnect());
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => { void app.close(); });
}

const address = await app.listen({
  host: process.env.HOST ?? '127.0.0.1',
  port: Number(process.env.PORT ?? 3000),
});
console.info(`Euroflow listening at ${address}`);
