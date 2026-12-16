import type { FastifyPluginAsync } from 'fastify';
import type { components } from '../generated/api.js';
import { prisma } from '../db.js';

type InvestorProfile = components['schemas']['InvestorProfile'];

// Eerste echte endpoint, als voorbeeld van hoe een route het contract volgt:
// het antwoordtype komt uit src/generated/api.d.ts (npm run gen:types).
export const catalogRoutes: FastifyPluginAsync = async (app) => {
  app.get('/investor-profiles', async (): Promise<{ data: InvestorProfile[] }> => {
    const rows = await prisma.investorProfile.findMany({ orderBy: { created_at: 'asc' } });
    return { data: rows.map(({ id, code, name, description }) => ({ id, code, name, description })) };
  });
};
