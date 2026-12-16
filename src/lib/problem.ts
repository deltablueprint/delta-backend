import type { FastifyReply } from 'fastify';

/** Fout volgens RFC 9457, zoals het schema Problem in openapi.yaml. */
export function problem(reply: FastifyReply, status: number, title: string, extra: Record<string, unknown> = {}) {
  return reply
    .code(status)
    .type('application/problem+json')
    .send({ type: `https://api.deltablueprint.nl/problems/${status}`, title, status, ...extra });
}
