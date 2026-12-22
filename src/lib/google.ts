import { OAuth2Client } from 'google-auth-library';

export type GoogleIdentity = {
  /** Vast id van het Google-account; verandert nooit, ook niet als het e-mailadres wijzigt. */
  sub: string;
  email: string;
  email_verified: boolean;
  given_name?: string;
  family_name?: string;
  name?: string;
};

/** Geeft de identiteit uit een ID-token van Google, of null als het token ongeldig of verlopen is. */
export type GoogleVerifier = (idToken: string) => Promise<GoogleIdentity | null>;

/** Controleert handtekening, uitgever, vervaldatum en of het token voor onze client-ID bestemd is. */
export function googleVerifier(clientId: string, client = new OAuth2Client()): GoogleVerifier {
  return async (idToken) => {
    // Eerst apart de publieke sleutels ophalen (de client bewaart ze in cache): is Google
    // onbereikbaar, dan is dat een serverfout en geen ongeldig token.
    await client.getFederatedSignonCertsAsync();
    let payload;
    try {
      payload = (await client.verifyIdToken({ idToken, audience: clientId })).getPayload();
    } catch {
      // De fout zelf niet loggen: de tekst kan het volledige token bevatten.
      return null;
    }
    if (!payload?.sub || !payload.email) return null;
    return {
      sub: payload.sub,
      email: payload.email,
      email_verified: payload.email_verified === true,
      given_name: payload.given_name,
      family_name: payload.family_name,
      name: payload.name,
    };
  };
}
