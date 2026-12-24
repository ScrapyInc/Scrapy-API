import type { PaddleConfig, PaddleEnvConfig } from '../config.ts';
import type { PaddleEnvironment } from '../db/service/types.ts';
import { HttpError } from '../http/errors.ts';

export type PaddlePaidTier = 'paid_starter' | 'paid_pro';

export function assertPaddleEnvironment(
  actual: PaddleEnvironment | null | undefined,
  expected: PaddleEnvironment,
): void {
  if (actual != null && actual !== expected) {
    throw new HttpError(
      409,
      'BILLING_ENVIRONMENT_MISMATCH',
      'Paddle state belongs to a different billing environment',
    );
  }
}

export function requirePaddleEnvironment(
  config: PaddleConfig,
  environment?: PaddleEnvironment,
): PaddleEnvConfig & { environment: PaddleEnvironment } {
  const active = config.checkoutEnvironment;
  if (active) assertPaddleEnvironment(environment, active);
  if (!config.subscriptionsEnabled || !active) {
    throw new HttpError(
      503,
      'BILLING_SUBSCRIPTIONS_DISABLED',
      'Paddle subscriptions are disabled',
    );
  }
  const settings = config[active];
  if (
    !settings ||
    !settings.apiKey.trim() ||
    !settings.clientToken.trim() ||
    !settings.webhookSecret.trim() ||
    !settings.starterPriceId.trim() ||
    !settings.proPriceId.trim() ||
    settings.starterPriceId.trim() === settings.proPriceId.trim()
  ) {
    throw new HttpError(
      503,
      'BILLING_CONFIGURATION_INVALID',
      'Paddle configuration is incomplete or invalid',
    );
  }
  return { ...settings, environment: active };
}

export function paddlePriceForTier(
  config: PaddleConfig,
  environment: PaddleEnvironment,
  tier: PaddlePaidTier,
): string {
  const { starterPriceId, proPriceId } = requirePaddleEnvironment(
    config,
    environment,
  );
  return tier === 'paid_starter' ? starterPriceId : proPriceId;
}

export function tierForPaddlePrice(
  config: PaddleConfig,
  environment: PaddleEnvironment,
  priceId: string | null,
): PaddlePaidTier | null {
  const { starterPriceId, proPriceId } = requirePaddleEnvironment(
    config,
    environment,
  );
  if (priceId === starterPriceId) return 'paid_starter';
  if (priceId === proPriceId) return 'paid_pro';
  return null;
}
