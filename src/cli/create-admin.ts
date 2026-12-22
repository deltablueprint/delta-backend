// Maakt de eerste beheerder aan, of geeft een bestaande gebruiker de rol admin.
//
//   npm run admin:create -- --email jij@deltablueprint.nl --first-name Simon --last-name Janssens
//   (in productie, in de container: node dist/cli/create-admin.js --email ...)
//
// Heeft de gebruiker nog geen wachtwoord, dan toont het script een eenmalige link om er een
// te kiezen (7 dagen geldig). Met Google inloggen kan ook, als het e-mailadres overeenkomt.
import { parseArgs } from 'node:util';
import { config } from '../config.js';
import { prisma } from '../db.js';
import { passwordLink } from '../lib/mailer.js';
import { newOpaqueToken } from '../lib/passwords.js';
import { normalizeEmail, roleConnections } from '../lib/users.js';

const { values } = parseArgs({
  options: {
    email: { type: 'string' },
    'first-name': { type: 'string' },
    'last-name': { type: 'string' },
  },
});

if (!values.email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(values.email)) {
  console.error('Gebruik: npm run admin:create -- --email jij@voorbeeld.nl [--first-name Voornaam --last-name Achternaam]');
  process.exit(1);
}
const email = normalizeEmail(values.email);

const user = await prisma.$transaction(async (tx) => {
  const [admin] = await roleConnections(tx, ['admin']);
  const existing = await tx.user.findUnique({ where: { email } });
  if (existing) {
    await tx.userRole.upsert({
      where: { user_id_role_id: { user_id: existing.id, role_id: admin.role_id } },
      update: {},
      create: { user_id: existing.id, role_id: admin.role_id },
    });
    if (existing.status !== 'active') await tx.user.update({ where: { id: existing.id }, data: { status: 'active' } });
    console.log(`Bestaande gebruiker ${email} heeft nu de rol admin.`);
    return existing;
  }
  if (!values['first-name'] || !values['last-name']) {
    throw new Error('Nieuwe gebruiker: geef ook --first-name en --last-name mee.');
  }
  const created = await tx.user.create({
    data: {
      email,
      first_name: values['first-name'],
      last_name: values['last-name'],
      roles: { create: [admin] },
      profile: { create: {} },
    },
  });
  console.log(`Admin ${email} aangemaakt.`);
  return created;
});

if (!user.password_hash) {
  const { token, hash } = newOpaqueToken('pi_');
  await prisma.passwordToken.create({
    data: { user_id: user.id, token_hash: hash, purpose: 'invite', expires_at: new Date(Date.now() + config.inviteTokenTtl * 1000) },
  });
  console.log(`\nKies een wachtwoord via deze link (eenmalig, ${Math.round(config.inviteTokenTtl / 86400)} dagen geldig):\n${passwordLink(token)}\n`);
}

await prisma.$disconnect();
