import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type JWTPayload,
  type JWTVerifyGetKey,
  SignJWT,
} from 'jose';

export type GoogleSigningKey = Awaited<
  ReturnType<typeof generateKeyPair>
>['privateKey'];

export interface GoogleTestAuthority {
  jwks: JWTVerifyGetKey;
  signIdToken: (
    claims: JWTPayload,
    options?: { alg?: string; kid?: string; privateKey?: GoogleSigningKey },
  ) => Promise<string>;
  signWrongKeyIdToken: (claims: JWTPayload) => Promise<string>;
}

export async function createGoogleTestAuthority(): Promise<GoogleTestAuthority> {
  const mainPair = await generateKeyPair('RS256');
  const otherPair = await generateKeyPair('RS256');
  const publicJwk = await exportJWK(mainPair.publicKey);
  const kid = 'test-google-key-1';
  publicJwk.kid = kid;
  publicJwk.use = 'sig';
  publicJwk.alg = 'RS256';

  const localJwks = createLocalJWKSet({ keys: [publicJwk] });

  async function signIdToken(
    claims: JWTPayload,
    options: { alg?: string; kid?: string; privateKey?: GoogleSigningKey } = {},
  ): Promise<string> {
    const alg = options.alg ?? 'RS256';
    const header: { alg: string; typ: string; kid?: string } = {
      alg,
      typ: 'JWT',
      ...(options.kid !== undefined ? { kid: options.kid } : { kid }),
    };
    return new SignJWT(claims)
      .setProtectedHeader(header)
      .sign(options.privateKey ?? mainPair.privateKey);
  }

  async function signWrongKeyIdToken(claims: JWTPayload): Promise<string> {
    return signIdToken(claims, {
      privateKey: otherPair.privateKey,
      kid: 'other-key',
    });
  }

  return {
    jwks: localJwks,
    signIdToken,
    signWrongKeyIdToken,
  };
}

export function createJsonFetchResponse(
  status: number,
  body: unknown,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
