import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { contract } from './contract.js';
import { problem } from './problem.js';

// De request bodies worden gevalideerd met de schema's uit openapi.yaml zelf,
// zodat backend en contract niet uit elkaar kunnen lopen.
const addFormats = ((addFormatsModule as unknown as { default?: unknown }).default ?? addFormatsModule) as (
  ajv: Ajv2020,
) => void;
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema({ ...(contract as object), $id: 'contract' });

const pointer = (...parts: string[]) => parts.map((p) => p.replace(/~/g, '~0').replace(/\//g, '~1')).join('/');

function findOperation(operationId: string): { path: string; method: string } {
  for (const [path, item] of Object.entries(contract.paths)) {
    for (const [method, op] of Object.entries(item)) {
      if (op && typeof op === 'object' && op.operationId === operationId) return { path, method };
    }
  }
  throw new Error(`Onbekende operationId: ${operationId}`);
}

const cache = new Map<string, ValidateFunction>();
function compile(ref: string): ValidateFunction {
  let fn = cache.get(ref);
  if (!fn) {
    fn = ajv.compile({ $ref: ref });
    cache.set(ref, fn);
  }
  return fn;
}

/** Validator voor de request body van een operatie, zoals in het contract. */
export function bodyValidator(operationId: string): ValidateFunction {
  const { path, method } = findOperation(operationId);
  return compile(`contract#/${pointer('paths', path, method, 'requestBody', 'content', 'application/json', 'schema')}`);
}

/** Validator voor een antwoord van een operatie (gebruikt in de tests). */
export function responseValidator(operationId: string, status: number | string): ValidateFunction {
  const { path, method } = findOperation(operationId);
  const responses = (contract.paths[path] as Record<string, any>)[method].responses;
  const res = responses[String(status)];
  if (!res) throw new Error(`${operationId} heeft geen antwoord ${status} in het contract`);
  if (res.$ref) {
    const name = String(res.$ref).split('/').pop()!;
    return compile(`contract#/${pointer('components', 'responses', name, 'content', 'application/problem+json', 'schema')}`);
  }
  return compile(`contract#/${pointer('paths', path, method, 'responses', String(status), 'content', 'application/json', 'schema')}`);
}

export type FieldError = { field: string; message: string };

const MESSAGES: Record<string, (e: ErrorObject) => string> = {
  required: () => 'Dit veld is verplicht.',
  format: (e) => (e.params.format === 'email' ? 'Geen geldig e-mailadres.' : `Ongeldig formaat (${e.params.format}).`),
  minLength: (e) => `Minstens ${e.params.limit} tekens.`,
  maxLength: (e) => `Hoogstens ${e.params.limit} tekens.`,
  enum: (e) => `Kies uit: ${(e.params.allowedValues as unknown[]).filter((v) => v !== null).join(', ')}.`,
  type: (e) => `Verwacht type ${e.params.type}.`,
};

export function toFieldErrors(errors: ErrorObject[] | null | undefined): FieldError[] {
  const out: FieldError[] = [];
  const seen = new Set<string>();
  for (const e of errors ?? []) {
    if (e.keyword === 'oneOf' || e.keyword === 'anyOf' || e.keyword === 'if') continue;
    let field = e.instancePath.replace(/^\//, '').replace(/\//g, '.');
    if (e.keyword === 'required') field = [field, e.params.missingProperty].filter(Boolean).join('.');
    if (seen.has(field)) continue;
    seen.add(field);
    out.push({ field: field || 'body', message: MESSAGES[e.keyword]?.(e) ?? e.message ?? 'Ongeldig.' });
  }
  return out;
}

export function validationProblem(reply: FastifyReply, errors: FieldError[]) {
  return problem(reply, 422, 'Een of meer velden zijn ongeldig.', {
    type: 'https://api.deltablueprint.nl/problems/validation',
    errors,
  });
}

/** preHandler die de body tegen het contract valideert en anders 422 geeft. */
export function validateBody(operationId: string) {
  const validate = bodyValidator(operationId);
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const body = request.body ?? {};
    if (!validate(body)) return validationProblem(reply, toFieldErrors(validate.errors));
    request.body = body;
  };
}

/** Lege of enkel-spaties namen weigeren; het contract laat ze toe als string, maar ze zijn nooit bedoeld. */
export function blankFields(body: Record<string, unknown>, fields: string[]): FieldError[] {
  return fields
    .filter((f) => typeof body[f] === 'string' && (body[f] as string).trim() === '')
    .map((field) => ({ field, message: 'Mag niet leeg zijn.' }));
}
