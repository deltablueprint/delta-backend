import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { contract, contractOperations } from '../src/lib/contract.js';

describe('app', async () => {
  const app = await buildApp({ logger: false });

  it('geeft health terug', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok' });
  });

  it('kent elke operatie uit openapi.yaml', () => {
    for (const op of contractOperations()) {
      const url = `/v1${op.path}`;
      expect(app.hasRoute({ method: op.method.toUpperCase() as 'GET', url }), `${op.method} ${url}`).toBe(true);
    }
  });

  it('geeft 501 als problem+json voor wat nog niet gebouwd is', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/me/saved-calculations', headers: {} });
    expect(res.statusCode).toBe(501);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json()).toMatchObject({ status: 501, operation_id: 'listSavedCalculations' });
  });

  it('vraagt login voor elk gebouwd endpoint dat in het contract login vraagt', async () => {
    const publicOps = new Set(
      Object.values(contract.paths).flatMap((item) =>
        Object.values(item)
          // Publiek: security leeg, of met een lege variant ({}), zoals de catalogus (met en zonder login).
          .filter((op: any) => Array.isArray(op?.security) && (op.security.length === 0 || op.security.some((s: object) => Object.keys(s).length === 0)))
          .map((op) => op.operationId),
      ),
    );
    let checked = 0;
    for (const op of contractOperations()) {
      if (publicOps.has(op.operationId)) continue;
      const url = `/v1${op.path.replace(/:\w+/g, '00000000-0000-4000-8000-000000000000')}`;
      const res = await app.inject({ method: op.method.toUpperCase() as 'GET', url, payload: op.method === 'get' || op.method === 'delete' ? undefined : {} });
      if (res.statusCode === 501) continue;
      checked++;
      expect(res.statusCode, `${op.method} ${url}`).toBe(401);
    }
    expect(checked).toBeGreaterThan(10);
  });

  it('laat de frontend via CORS elke methode uit het contract gebruiken', async () => {
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await app.inject({
        method: 'OPTIONS',
        url: '/v1/me',
        headers: {
          origin: 'http://localhost:5173',
          'access-control-request-method': method,
          'access-control-request-headers': 'content-type,authorization',
        },
      });
      expect(res.statusCode, method).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5173');
      expect(String(res.headers['access-control-allow-methods']).split(/,\s*/), method).toContain(method);
    }
    const res = await app.inject({ method: 'GET', url: '/v1/health', headers: { origin: 'http://localhost:5173' } });
    expect(String(res.headers['access-control-expose-headers'])).toContain('Retry-After');
  });

  it('geeft 404 als problem+json voor onbekende paden', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/bestaat-niet' });
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toContain('application/problem+json');
  });

  it('serveert het contract', async () => {
    const res = await app.inject({ method: 'GET', url: '/openapi.yaml' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('openapi: 3.1.0');
  });
});
