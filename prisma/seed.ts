// Basisdata die elke omgeving nodig heeft: rollen en de drie beleggersprofielen.
// Draai met: npm run db:seed
import { PrismaClient, RoleName } from '@prisma/client';

const prisma = new PrismaClient();

const roles: { name: RoleName; description: string }[] = [
  { name: 'learner', description: 'Volgt cursussen.' },
  { name: 'instructor', description: 'Maakt en beheert content.' },
  { name: 'admin', description: 'Volledige toegang tot het beheer.' },
  { name: 'support', description: 'Helpt cursisten, beperkt beheer.' },
];

const profiles = [
  { code: 'capital_builder', name: 'Kapitaal opbouwen', description: 'Je wil op lange termijn vermogen laten groeien.' },
  { code: 'capital_preservation', name: 'Kapitaalbehoud', description: 'Je wil je vermogen beschermen tegen inflatie en grote dalingen.' },
  { code: 'income', name: 'Inkomen', description: 'Je wil een regelmatig inkomen uit je beleggingen.' },
];

for (const role of roles) {
  await prisma.role.upsert({ where: { name: role.name }, update: role, create: role });
}
for (const p of profiles) {
  await prisma.investorProfile.upsert({ where: { code: p.code }, update: p, create: p });
}

console.log(`Seed klaar: ${roles.length} rollen, ${profiles.length} profielen.`);
await prisma.$disconnect();
