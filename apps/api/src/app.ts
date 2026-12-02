import { randomUUID } from 'node:crypto';
import cookie from '@fastify/cookie';
import swagger from '@fastify/swagger';
import Fastify from 'fastify';
import { reject } from './access/http.js';
import type { AccessSettings } from './access/http.js';
import { memberRoutes } from './access/members.js';
import { signInRoutes } from './access/sign-in.js';
import { ledgerRoutes } from './ledger/index.js';

export function buildApp(checkDatabase: () => Promise<void>, access?: AccessSettings) {
  const app = Fastify({
    genReqId: () => randomUUID(), requestIdHeader: false, bodyLimit: 16_384,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  });

  app.get('/api/health', async () => ({ status: 'ok' }));

  app.get('/api/ready', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      await checkDatabase();
      return { status: 'ready' };
    } catch {
      return reply.code(503).send({ status: 'unavailable' });
    }
  });

  if (access) {
    void app.register(async api => {
      await api.register(cookie);
      await api.register(swagger, {
        openapi: { openapi: '3.1.0', info: { title: 'Euroflow', version: '1' } },
      });
      api.addHook('onRequest', async (request, reply) => {
        reply.header('Cache-Control', 'no-store').header('X-Request-Id', request.id);
        if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return;
        if (request.headers.origin !== access.origin) return reject(reply, 403, 'wrong_origin');
        const contentLength = Number(request.headers['content-length'] ?? 0);
        const bodylessDelete = request.method === 'DELETE' && contentLength === 0
          && request.headers['transfer-encoding'] === undefined;
        if (!bodylessDelete && request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          return reject(reply, 415, 'json_required');
        }
      });
      api.setErrorHandler((problem, request, reply) => {
        if (problem && typeof problem === 'object' && 'statusCode' in problem &&
          typeof problem.statusCode === 'number' && problem.statusCode < 500) {
          return reject(reply, problem.statusCode, 'invalid_input');
        }
        console.error(`Euroflow API request failed (${request.id})`);
        return reject(reply, 503, 'unavailable');
      });
      signInRoutes(api, access);
      memberRoutes(api, access);
      ledgerRoutes(api, { ...access, secrets: access.secrets });
      api.get('/openapi.json', { schema: { hide: true } }, () => api.swagger());
    }, { prefix: '/api' });
  }

  return app;
}
