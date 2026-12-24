import { createHash } from 'node:crypto';

import {
  createRemoteJWKSet,
  decodeProtectedHeader,
  type JWTPayload,
  type JWTVerifyGetKey,
  jwtVerify,
} from 'jose';

import type { AuthConfig } from '../config.ts';
import { HttpError } from '../http/errors.ts';

export const GOOGLE_AUTH_ENDPOINT =
  'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
export const GOOGLE_JWKS_URI = 'https://www.googleapis.com/oauth2/v3/certs';
export const GOOGLE_CANONICAL_ISSUER = 'https://accounts.google.com' as const;
export const GOOGLE_ISSUERS = [
  GOOGLE_CANONICAL_ISSUER,
  'accounts.google.com',
] as const;
export const GOOGLE_TOKEN_TIMEOUT_MS = 5_000;

export interface GoogleIdentity {
  issuer: typeof GOOGLE_CANONICAL_ISSUER;
  subject: string;
  email?: string;
  emailVerified: boolean;
  name?: string;
  picture?: string;
}

export interface GoogleAuthorizationParams {
  state: string;
  nonce: string;
  codeVerifier: string;
}

export interface GoogleExchangeParams {
  code: string;
  codeVerifier: string;
}

export interface GoogleOidcClientOptions {
  fetch?: typeof fetch;
  jwks?: JWTVerifyGetKey;
  now?: () => Date;
  tokenTimeoutMs?: number;
}

type GoogleOidcConfig = Pick<
  AuthConfig,
  'appOrigin' | 'googleClientId' | 'googleClientSecret'
>;

let defaultJwks: JWTVerifyGetKey | undefined;

function getDefaultJwks(): JWTVerifyGetKey {
  if (defaultJwks === undefined) {
    defaultJwks = createRemoteJWKSet(new URL(GOOGLE_JWKS_URI));
  }
  return defaultJwks;
}

function invalidGoogleProof(): HttpError {
  return new HttpError(
    400,
    'GOOGLE_PROOF_INVALID',
    'Google verification failed',
  );
}

function googleUnavailable(): HttpError {
  return new HttpError(
    503,
    'SERVICE_UNAVAILABLE',
    'Google sign-in is temporarily unavailable.',
  );
}

function assertConfigured(config: GoogleOidcConfig): void {
  if (
    config.appOrigin.trim() === '' ||
    config.googleClientId.trim() === '' ||
    config.googleClientSecret.trim() === ''
  ) {
    throw new Error('Google OIDC settings must be configured');
  }
}

export function googleRedirectUri(appOrigin: string): string {
  const url = new URL(appOrigin);
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.origin !== appOrigin
  ) {
    throw new Error('APP_ORIGIN must be an exact origin');
  }
  return `${url.origin}/v1/auth/google/callback`;
}

export function pkceChallenge(codeVerifier: string): string {
  return createHash('sha256').update(codeVerifier, 'utf8').digest('base64url');
}

export function buildGoogleAuthorizationUrl(
  config: Pick<AuthConfig, 'appOrigin' | 'googleClientId'>,
  params: GoogleAuthorizationParams,
): string {
  if (config.googleClientId.trim() === '') {
    throw new Error('GOOGLE_CLIENT_ID is required');
  }
  const url = new URL(GOOGLE_AUTH_ENDPOINT);
  url.searchParams.set('client_id', config.googleClientId);
  url.searchParams.set('redirect_uri', googleRedirectUri(config.appOrigin));
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'openid email profile');
  url.searchParams.set('prompt', 'select_account');
  url.searchParams.set('state', params.state);
  url.searchParams.set('nonce', params.nonce);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('code_challenge', pkceChallenge(params.codeVerifier));
  return url.toString();
}

function sanitizeDisplayName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let cleaned = '';
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f || ch === '<' || ch === '>') continue;
    cleaned += ch;
  }
  const normalized = cleaned.trim().slice(0, 120).trim();
  return normalized.length > 0 ? normalized : undefined;
}

function sanitizePictureUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 500) {
    return undefined;
  }
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) return undefined;
  }
  try {
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      url.username !== '' ||
      url.password !== ''
    ) {
      return undefined;
    }
    return value;
  } catch {
    return undefined;
  }
}

function normalizeEmailClaim(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : undefined;
}

function readTokenErrorCode(payload: unknown): string | undefined {
  if (
    payload === null ||
    typeof payload !== 'object' ||
    Array.isArray(payload)
  ) {
    return undefined;
  }
  const error = (payload as Record<string, unknown>).error;
  return typeof error === 'string' ? error : undefined;
}

function readIdToken(payload: unknown): string | undefined {
  if (
    payload === null ||
    typeof payload !== 'object' ||
    Array.isArray(payload)
  ) {
    return undefined;
  }
  const idToken = (payload as Record<string, unknown>).id_token;
  if (typeof idToken !== 'string' || idToken.trim().length === 0) {
    return undefined;
  }
  return idToken;
}

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      fetchFn(url, { ...init, signal: controller.signal }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error('Google token exchange timed out'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class GoogleOidcClient {
  private readonly config: GoogleOidcConfig;
  private readonly fetchFn: typeof fetch;
  private readonly jwks: JWTVerifyGetKey;
  private readonly now: () => Date;
  private readonly tokenTimeoutMs: number;

  constructor(config: GoogleOidcConfig, options: GoogleOidcClientOptions = {}) {
    assertConfigured(config);
    this.config = config;
    this.fetchFn = options.fetch ?? fetch;
    this.jwks = options.jwks ?? getDefaultJwks();
    this.now = options.now ?? (() => new Date());
    this.tokenTimeoutMs = options.tokenTimeoutMs ?? GOOGLE_TOKEN_TIMEOUT_MS;
  }

  authorizationUrl(params: GoogleAuthorizationParams): string {
    return buildGoogleAuthorizationUrl(this.config, params);
  }

  async exchangeCode(params: GoogleExchangeParams): Promise<string> {
    const body = new URLSearchParams({
      code: params.code,
      client_id: this.config.googleClientId,
      client_secret: this.config.googleClientSecret,
      redirect_uri: googleRedirectUri(this.config.appOrigin),
      grant_type: 'authorization_code',
      code_verifier: params.codeVerifier,
    });

    let response: Response;
    try {
      response = await fetchWithTimeout(
        this.fetchFn,
        GOOGLE_TOKEN_ENDPOINT,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body: body.toString(),
          redirect: 'manual',
        },
        this.tokenTimeoutMs,
      );
    } catch {
      throw googleUnavailable();
    }

    if (response.type === 'opaqueredirect') {
      throw googleUnavailable();
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw googleUnavailable();
    }

    if (!response.ok) {
      if (
        response.status === 400 &&
        readTokenErrorCode(payload) === 'invalid_grant'
      ) {
        throw invalidGoogleProof();
      }
      throw googleUnavailable();
    }

    const idToken = readIdToken(payload);
    if (idToken === undefined) {
      throw googleUnavailable();
    }
    return idToken;
  }

  async verifyIdToken(
    idToken: string,
    expectedNonce: string,
  ): Promise<GoogleIdentity> {
    if (
      typeof idToken !== 'string' ||
      idToken.trim().length === 0 ||
      expectedNonce.length === 0
    ) {
      throw invalidGoogleProof();
    }

    let alg: unknown;
    try {
      alg = decodeProtectedHeader(idToken).alg;
    } catch {
      throw invalidGoogleProof();
    }
    if (alg !== 'RS256') {
      throw invalidGoogleProof();
    }

    const currentDate = this.now();
    let payload: JWTPayload;
    try {
      const verified = await jwtVerify(idToken, this.jwks, {
        algorithms: ['RS256'],
        issuer: [...GOOGLE_ISSUERS],
        audience: this.config.googleClientId,
        currentDate,
      });
      payload = verified.payload;
    } catch {
      throw invalidGoogleProof();
    }

    const validAudience =
      payload.aud === this.config.googleClientId ||
      (Array.isArray(payload.aud) &&
        payload.aud.length === 1 &&
        payload.aud[0] === this.config.googleClientId);
    if (!validAudience) {
      throw invalidGoogleProof();
    }

    if (
      payload.azp !== undefined &&
      payload.azp !== this.config.googleClientId
    ) {
      throw invalidGoogleProof();
    }

    if (typeof payload.nonce !== 'string' || payload.nonce !== expectedNonce) {
      throw invalidGoogleProof();
    }

    const nowSeconds = Math.floor(currentDate.getTime() / 1000);
    if (
      typeof payload.exp !== 'number' ||
      !Number.isSafeInteger(payload.exp) ||
      payload.exp <= nowSeconds
    ) {
      throw invalidGoogleProof();
    }

    if (
      typeof payload.sub !== 'string' ||
      payload.sub.length === 0 ||
      payload.sub.length > 255
    ) {
      throw invalidGoogleProof();
    }

    const email = normalizeEmailClaim(payload.email);
    const name = sanitizeDisplayName(payload.name);
    const picture = sanitizePictureUrl(payload.picture);

    return {
      issuer: GOOGLE_CANONICAL_ISSUER,
      subject: payload.sub,
      emailVerified: payload.email_verified === true,
      ...(email !== undefined ? { email } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(picture !== undefined ? { picture } : {}),
    };
  }

  async exchangeAndVerify(params: {
    code: string;
    codeVerifier: string;
    expectedNonce: string;
  }): Promise<GoogleIdentity> {
    const idToken = await this.exchangeCode({
      code: params.code,
      codeVerifier: params.codeVerifier,
    });
    return this.verifyIdToken(idToken, params.expectedNonce);
  }
}
