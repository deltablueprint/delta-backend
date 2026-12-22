import { execFileSync } from 'node:child_process';
import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import { createUser, resetDb } from './helpers.js';

beforeEach(resetDb);

const run = (...args: string[]) =>
  execFileSync('npx', ['tsx', 'src/cli/create-admin.ts', ...args], { env: process.env, encoding: 'utf8' });

const rolesOf = async (email: string) =>
  (await prisma.user.findUniqueOrThrow({ where: { email }, include: { roles: { include: { role: true } } } })).roles.map(
    (r) => r.role.name,
  );

describe('npm run admin:create', () => {
  it('maakt een nieuwe admin aan met een link om een wachtwoord te kiezen', async () => {
    const out = run('--email', 'Simon@Example.com', '--first-name', 'Simon', '--last-name', 'Test');
    expect(out).toContain('aangemaakt');
    expect(out).toMatch(/wachtwoord-instellen\?token=pi_/);
    expect(await rolesOf('simon@example.com')).toEqual(['admin']);
  });

  it('geeft een bestaande gebruiker de rol admin, zonder link als die al een wachtwoord heeft', async () => {
    await createUser({ email: 'lotte@example.com' });
    const out = run('--email', 'lotte@example.com');
    expect(out).not.toContain('token=');
    expect((await rolesOf('lotte@example.com')).sort()).toEqual(['admin', 'learner']);
    run('--email', 'lotte@example.com'); // nog eens: geen fout
  });
});
