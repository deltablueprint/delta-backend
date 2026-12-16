import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { contractOperations } from '../src/lib/contract.js';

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
    const res = await app.inject({ method: 'GET', url: '/v1/me' });
    expect(res.statusCode).toBe(501);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json()).toMatchObject({ status: 501, operation_id: 'getMe' });
  });

  it('serveert het contract', async () => {
    const res = await app.inject({ method: 'GET', url: '/openapi.yaml' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('openapi: 3.1.0');
  });
});
