import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // De tests gebruiken een echte PostgreSQL. Lokaal: `docker compose up -d db`,
    // en maak eenmalig de testdatabase aan: `docker compose exec db createdb -U delta delta_test`.
    env: {
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgresql://delta:delta@localhost:5432/delta_test?schema=public',
      JWT_SECRET: 'test-secret',
      NODE_ENV: 'test',
      // Uit voor de gewone tests (die loggen vaak in); de rate-limittest zet hem zelf aan.
      RATE_LIMIT_ENABLED: 'false',
      GOOGLE_CLIENT_ID: '',
    },
    globalSetup: ['test/global-setup.ts'],
    // Eén database voor alle testbestanden: na elkaar draaien.
    fileParallelism: false,
  },
});
