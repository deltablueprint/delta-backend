import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

export const contractPath = fileURLToPath(new URL('../../openapi.yaml', import.meta.url));
export const contractYaml = readFileSync(contractPath, 'utf8');
export const contract = parse(contractYaml) as {
  info: { version: string };
  paths: Record<string, Record<string, { operationId?: string }>>;
};

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

export type Operation = { method: (typeof METHODS)[number]; path: string; operationId: string };

/** Alle operaties uit openapi.yaml, met paden in Fastify-notatie (/lessons/:lesson_id). */
export function contractOperations(): Operation[] {
  const ops: Operation[] = [];
  for (const [path, item] of Object.entries(contract.paths)) {
    for (const method of METHODS) {
      const op = item[method];
      if (!op) continue;
      ops.push({ method, path: path.replace(/\{(\w+)\}/g, ':$1'), operationId: op.operationId ?? `${method} ${path}` });
    }
  }
  return ops;
}
