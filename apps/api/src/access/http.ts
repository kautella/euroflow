import { Type } from '@sinclair/typebox';
import type { FastifyReply } from 'fastify';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { MailCode } from './mail.js';
import type { SecretStore } from './secrets.js';
import type { AiClient } from '../ai/provider.js';

export type AccessSettings = {
  db: PrismaClient;
  origin: string;
  codeKey: Buffer;
  bootstrapToken?: string;
  mail?: MailCode;
  mailFailure: (requestId: string) => void;
  secrets?: SecretStore;
  ai?: AiClient;
};

export const strict = { additionalProperties: false };
export const uuid = Type.String({ format: 'uuid' });
export const address = Type.String({
  maxLength: 254,
  pattern: "^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$",
});
export const role = Type.Union([Type.Literal('ADMIN'), Type.Literal('MEMBER')]);
export const date = Type.String({ format: 'date-time' });
export const empty = Type.Null({ description: 'Completed' });

export function reject(reply: FastifyReply, status: number, error: string) {
  return reply.code(status).send({ error });
}
