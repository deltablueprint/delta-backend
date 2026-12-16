import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';

export type GoogleIdentity = {
  sub: string;
  email: string;
  email_verified: boolean;
  given_name?: string;
  family_name?: string;
  name?: string;
};

/** Controleert een ID-token van Google en geeft de identiteit terug; gooit een fout als hij ongeldig is. */
export type GoogleVerifier = (idToken: string) => Promise<GoogleIdentity>;

const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const GOOGLE_CERTS = new URL('https://www.googleapis.com/oauth2/v3/certs');

/**
 * Verifieert de handtekening met de publieke sleutels van Google (gecachet door jose),
 * en controleert uitgever, vervaldatum en dat de token voor onze client-id bestemd is.
 */
export function googleVerifier(clientIds: string[], keys: JWTVerifyGetKey = createRemoteJWKSet(GOOGLE_CERTS)): GoogleVerifier {
  return async (idToken) => {
    const { payload } = await jwtVerify(idToken, keys, {
      issuer: GOOGLE_ISSUERS,
      audience: clientIds,
      algorithms: ['RS256'],
    });
    if (typeof payload.sub !== 'string' || typeof payload.email !== 'string') {
      throw new Error('Google-token zonder sub of e-mail');
    }
    return {
      sub: payload.sub,
      email: payload.email,
      email_verified: payload.email_verified === true || payload.email_verified === 'true',
      given_name: typeof payload.given_name === 'string' ? payload.given_name : undefined,
      family_name: typeof payload.family_name === 'string' ? payload.family_name : undefined,
      name: typeof payload.name === 'string' ? payload.name : undefined,
    };
  };
}
