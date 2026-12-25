import { z } from 'zod';

import type {
  GoogleAttemptBinding,
  GoogleClaimBinding,
  ServiceStore,
  UserSession,
} from '../db/service/types.ts';
import { HttpError } from '../http/errors.ts';
import type { Logger } from '../logger/types.ts';
import type {
  ClaimedGoogleAttemptResult,
  GoogleAttemptService,
} from './google-attempts.ts';
import type { GoogleOidcClient } from './google-oidc.ts';
import {
  deviceLabelForUserAgent,
  digestSessionSecret,
  generateSessionSecret,
  isSessionSecret,
  sessionTimes,
} from './session.ts';
import type { GoogleFlowPurpose } from './validation.ts';

type GoogleCallbackNotice = 'canceled' | 'retry' | 'unavailable';

const RawCallbackQuerySchema = z.looseObject({});

export interface GoogleStartResult {
  authorizationUrl: string;
}

export interface GoogleCallbackResult {
  location: string;
  outcome: 'completed' | GoogleCallbackNotice;
  clearStaleSession?: boolean;
}

export interface GoogleCompleteSignInResult {
  outcome: 'signed_in' | 'signed_up';
  destination: '/';
  sessionSecret: string;
  session: UserSession;
}

export interface GoogleCompleteLinkResult {
  outcome: 'linked';
  destination: '/account';
}

function failureLocation(
  purpose: GoogleFlowPurpose,
  notice: GoogleCallbackNotice,
): string {
  const basePath = purpose === 'link' ? '/account' : '/signin';
  return `${basePath}?google=${notice}`;
}

function successLocation(
  purpose: GoogleFlowPurpose,
  completionId: string,
): string {
  if (purpose === 'link') {
    return `/auth/complete#completionId=${completionId}&purpose=link`;
  }
  return `/auth/complete#completionId=${completionId}`;
}

export interface GoogleFlowDeps {
  attempts: GoogleAttemptService;
  oidc: GoogleOidcClient;
  store: Pick<
    ServiceStore,
    'completeGoogleSignIn' | 'completeGoogleLink' | 'unlinkGoogle'
  >;
  now: () => Date;
  logger: Logger;
}

export class GoogleFlowService {
  private readonly attempts: GoogleAttemptService;
  private readonly oidc: GoogleOidcClient;
  private readonly store: Pick<
    ServiceStore,
    'completeGoogleSignIn' | 'completeGoogleLink' | 'unlinkGoogle'
  >;
  private readonly now: () => Date;
  private readonly logger: Logger;

  constructor(deps: GoogleFlowDeps) {
    this.attempts = deps.attempts;
    this.oidc = deps.oidc;
    this.store = deps.store;
    this.now = deps.now;
    this.logger = deps.logger;
  }

  async start(binding: GoogleAttemptBinding): Promise<GoogleStartResult> {
    const attempt = await this.attempts.startAttempt(binding);
    const authorizationUrl = this.oidc.authorizationUrl({
      state: attempt.state,
      nonce: attempt.nonce,
      codeVerifier: attempt.codeVerifier,
    });
    this.logger.info('auth.google_started', {
      purpose: binding.kind,
      ...(binding.kind === 'link'
        ? { userId: binding.userId, sessionId: binding.sessionId }
        : {}),
    });
    return { authorizationUrl };
  }

  async handleCallback(params: {
    binding: GoogleClaimBinding | null;
    purpose: GoogleFlowPurpose;
    rawQuery: unknown;
  }): Promise<GoogleCallbackResult> {
    const parsedQuery = RawCallbackQuerySchema.safeParse(params.rawQuery);
    const query: { [key: string]: unknown } = parsedQuery.success
      ? parsedQuery.data
      : {};
    const state = typeof query.state === 'string' ? query.state : '';

    if (params.binding === null || !/^[A-Za-z0-9_-]{43}$/.test(state)) {
      this.logger.info('auth.google_callback_rejected', {
        purpose: params.purpose,
        outcome: 'retry',
      });
      return {
        outcome: 'retry',
        location: failureLocation(params.purpose, 'retry'),
      };
    }

    const claimOutcome = await this.claimCallbackAttempt(
      state,
      params.binding,
      params.purpose,
    );
    if ('location' in claimOutcome) {
      return claimOutcome;
    }

    return this.finishCallback(
      params.binding,
      params.purpose,
      claimOutcome,
      query,
    );
  }

  private async claimCallbackAttempt(
    state: string,
    binding: GoogleClaimBinding,
    purpose: GoogleFlowPurpose,
  ): Promise<
    | Extract<ClaimedGoogleAttemptResult, { outcome: 'claimed' }>
    | GoogleCallbackResult
  > {
    let claimed: ClaimedGoogleAttemptResult;
    try {
      claimed = await this.attempts.claimAttempt(state, binding);
    } catch (error) {
      const notice = isServerError(error) ? 'unavailable' : 'retry';
      this.logger.info('auth.google_callback_failed', {
        purpose,
        outcome: notice,
      });
      return {
        outcome: notice,
        location: failureLocation(purpose, notice),
      };
    }

    if (claimed.outcome !== 'claimed') {
      this.logger.info('auth.google_callback_rejected', {
        purpose,
        outcome: 'retry',
      });
      return {
        outcome: 'retry',
        location: failureLocation(purpose, 'retry'),
        ...(claimed.outcome === 'session_invalid'
          ? { clearStaleSession: true }
          : {}),
      };
    }

    return claimed;
  }

  private async finishCallback(
    binding: GoogleClaimBinding,
    purpose: GoogleFlowPurpose,
    claimed: Extract<ClaimedGoogleAttemptResult, { outcome: 'claimed' }>,
    query: { [key: string]: unknown },
  ): Promise<GoogleCallbackResult> {
    const rawError = query.error;
    const rawCode = query.code;
    const hasValidCode =
      typeof rawCode === 'string' &&
      rawCode.length >= 1 &&
      rawCode.length <= 2048;

    if (rawError !== undefined || !hasValidCode) {
      await this.attempts
        .abandonAttempt(claimed.stateDigest)
        .catch(() => undefined);
      const notice: GoogleCallbackNotice =
        rawError === 'access_denied' && rawCode === undefined
          ? 'canceled'
          : 'retry';
      this.logger.info('auth.google_callback_aborted', {
        purpose,
        outcome: notice,
      });
      return {
        outcome: notice,
        location: failureLocation(purpose, notice),
      };
    }

    try {
      const identity = await this.oidc.exchangeAndVerify({
        code: rawCode,
        codeVerifier: claimed.codeVerifier,
        expectedNonce: claimed.nonce,
      });

      const published = await this.attempts.publishCompletion({
        stateDigest: claimed.stateDigest,
        identity,
        observeLink: binding.kind === 'sign_in',
      });
      if (published === null) {
        await this.attempts
          .abandonAttempt(claimed.stateDigest)
          .catch(() => undefined);
        return {
          outcome: 'retry',
          location: failureLocation(purpose, 'retry'),
        };
      }

      this.logger.info('auth.google_callback_completed', {
        purpose,
        ...(binding.kind === 'link'
          ? {
              userId: binding.userId,
              sessionId: binding.sessionId,
            }
          : {}),
      });
      return {
        outcome: 'completed',
        location: successLocation(purpose, published.completionId),
      };
    } catch (error) {
      await this.attempts
        .abandonAttempt(claimed.stateDigest)
        .catch(() => undefined);
      const notice = isServerError(error) ? 'unavailable' : 'retry';
      this.logger.info('auth.google_callback_failed', {
        purpose,
        outcome: notice,
      });
      return {
        outcome: notice,
        location: failureLocation(purpose, notice),
      };
    }
  }

  async completeSignIn(params: {
    completionId: string;
    contextSecret: string;
    userAgent?: string | null;
  }): Promise<GoogleCompleteSignInResult> {
    if (!isSessionSecret(params.completionId)) {
      throw new HttpError(
        400,
        'GOOGLE_FLOW_INVALID',
        'Google sign-in expired or changed.',
      );
    }

    const now = this.now();
    const times = sessionTimes(now);
    const sessionSecret = generateSessionSecret();
    const result = await this.store.completeGoogleSignIn({
      completionDigest: digestSessionSecret(params.completionId),
      contextDigest: digestSessionSecret(params.contextSecret),
      secretDigest: digestSessionSecret(sessionSecret),
      deviceLabel: deviceLabelForUserAgent(params.userAgent),
      now,
      idleExpiresAt: times.idleExpiresAt,
      absoluteExpiresAt: times.absoluteExpiresAt,
    });

    if (result.outcome === 'context_expired') {
      throw new HttpError(403, 'FORBIDDEN', 'Browser context expired');
    }
    if (result.outcome === 'flow_invalid') {
      throw new HttpError(
        400,
        'GOOGLE_FLOW_INVALID',
        'Google sign-in expired or changed.',
      );
    }
    if (result.outcome === 'email_required') {
      throw new HttpError(
        400,
        'GOOGLE_EMAIL_REQUIRED',
        'Google did not provide a verified email. Create an account with a password.',
      );
    }
    if (result.outcome === 'email_in_use') {
      throw new HttpError(
        409,
        'GOOGLE_EMAIL_IN_USE',
        'Sign in with your existing method, then link Google in Account.',
      );
    }

    this.logger.info('auth.google_completed', {
      purpose: 'sign_in',
      outcome: result.outcome,
      userId: result.user.id,
      sessionId: result.session.id,
    });

    return {
      outcome: result.outcome,
      destination: '/',
      sessionSecret,
      session: result.session,
    };
  }

  async completeLink(params: {
    completionId: string;
    userId: string;
    sessionId: string;
    securityVersion: number;
  }): Promise<GoogleCompleteLinkResult> {
    if (!isSessionSecret(params.completionId)) {
      throw new HttpError(
        400,
        'GOOGLE_FLOW_INVALID',
        'Google linking expired or your session changed.',
      );
    }

    const result = await this.store.completeGoogleLink({
      completionDigest: digestSessionSecret(params.completionId),
      sessionId: params.sessionId,
      userId: params.userId,
      securityVersion: params.securityVersion,
      now: this.now(),
    });

    if (result.outcome === 'session_invalid') {
      throw new HttpError(401, 'UNAUTHORIZED', 'Session changed');
    }
    if (result.outcome === 'flow_invalid') {
      throw new HttpError(
        400,
        'GOOGLE_FLOW_INVALID',
        'Google linking expired or your session changed.',
      );
    }
    if (result.outcome === 'link_conflict') {
      throw new HttpError(
        409,
        'GOOGLE_LINK_CONFLICT',
        'This Google account or user is already linked elsewhere.',
      );
    }

    this.logger.info('auth.google_linked', {
      userId: params.userId,
      sessionId: params.sessionId,
    });
    return { outcome: 'linked', destination: '/account' };
  }

  async unlink(params: {
    userId: string;
    sessionId: string;
    securityVersion: number;
  }): Promise<void> {
    let result: Awaited<ReturnType<ServiceStore['unlinkGoogle']>>;
    try {
      result = await this.store.unlinkGoogle({
        userId: params.userId,
        sessionId: params.sessionId,
        securityVersion: params.securityVersion,
        now: this.now(),
      });
    } catch (error) {
      if (error instanceof HttpError && error.statusCode < 500) {
        throw error;
      }
      throw new HttpError(
        503,
        'SERVICE_UNAVAILABLE',
        'Google sign-in is temporarily unavailable.',
      );
    }

    if (result.outcome === 'session_invalid') {
      throw new HttpError(401, 'UNAUTHORIZED', 'Session changed');
    }
    if (result.outcome === 'password_required') {
      throw new HttpError(
        409,
        'PASSWORD_REQUIRED',
        'Add a password before unlinking Google.',
      );
    }

    this.logger.info('auth.google_unlinked', {
      userId: params.userId,
      sessionId: params.sessionId,
    });
  }
}

function isServerError(error: unknown): boolean {
  if (error instanceof HttpError) {
    return error.statusCode >= 500;
  }
  return true;
}
