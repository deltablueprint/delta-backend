import { beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { expectContract, resetDb } from './helpers.js';

beforeEach(resetDb);

describe('rate limiting', () => {
  it('blokkeert na 10 loginpogingen per minuut van hetzelfde IP-adres', async () => {
    const app = await buildApp({ logger: false, rateLimit: true });
    const attempt = (ip: string) =>
      app.inject({ method: 'POST', url: '/v1/auth/login', remoteAddress: ip, payload: { email: 'x@example.com', password: 'fout' } });

    for (let i = 0; i < 10; i++) expect((await attempt('203.0.113.7')).statusCode).toBe(401);
    const blocked = await attempt('203.0.113.7');
    const body = expectContract(blocked, 'login', 429);
    expect(body.title).toBe('Te veel pogingen.');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);

    // Een ander IP-adres heeft er geen last van.
    expect((await attempt('198.51.100.1')).statusCode).toBe(401);
  });

  it('beperkt wachtwoord-resetaanvragen', async () => {
    const app = await buildApp({ logger: false, rateLimit: true });
    const reset = () => app.inject({ method: 'POST', url: '/v1/auth/password-reset', payload: { email: 'x@example.com' } });
    for (let i = 0; i < 5; i++) expect((await reset()).statusCode).toBe(202);
    expectContract(await reset(), 'requestPasswordReset', 429);
  });

  it('beperkt gewone endpoints niet', async () => {
    const app = await buildApp({ logger: false, rateLimit: true });
    for (let i = 0; i < 30; i++) expect((await app.inject({ method: 'GET', url: '/v1/health' })).statusCode).toBe(200);
  });
});
