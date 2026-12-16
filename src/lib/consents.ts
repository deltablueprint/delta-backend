import type { ConsentType } from '@prisma/client';

/**
 * Huidige versie van elk document. Verhoog de versie wanneer de tekst wijzigt:
 * cursisten krijgen dan needs_consent = true tot ze de nieuwe versie aanvaarden
 * (als het document verplicht is).
 */
export const CONSENT_DOCUMENTS: Record<ConsentType, { version: string; required: boolean; url: string }> = {
  terms: { version: 'v1', required: true, url: 'https://deltablueprint.nl/voorwaarden' },
  privacy: { version: 'v1', required: true, url: 'https://deltablueprint.nl/privacy' },
  // Tekst: docs/juridisch/risicodisclaimer-v1.md. Verplicht: zonder aanvaarding geeft /me needs_consent = true.
  risk_disclaimer: { version: 'v1', required: true, url: 'https://deltablueprint.nl/risico' },
  marketing: { version: 'v1', required: false, url: 'https://deltablueprint.nl/privacy#marketing' },
};

export const CONSENT_TYPES = Object.keys(CONSENT_DOCUMENTS) as ConsentType[];

type ConsentRow = { type: ConsentType; version: string; accepted_at: Date };

/** Laatst aanvaarde versie per type. */
export function latestConsents(rows: ConsentRow[]): Map<ConsentType, ConsentRow> {
  const latest = new Map<ConsentType, ConsentRow>();
  for (const row of rows) {
    const cur = latest.get(row.type);
    if (!cur || row.accepted_at > cur.accepted_at) latest.set(row.type, row);
  }
  return latest;
}

export function needsConsent(rows: ConsentRow[]): boolean {
  return CONSENT_TYPES.some(
    (t) => CONSENT_DOCUMENTS[t].required && !rows.some((r) => r.type === t && r.version === CONSENT_DOCUMENTS[t].version),
  );
}
