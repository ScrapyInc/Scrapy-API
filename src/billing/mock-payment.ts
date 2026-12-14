import type { ServiceStore } from '../db/service/types.ts';
import type { MockPaymentOutcome } from '../db/service/types.ts';
import { HttpError } from '../http/errors.ts';
import { getCreditPack } from './credit-packs.ts';

export const MOCK_DECLINE_PREFIX = 'decline_';
export const MOCK_FAILURE_PREFIX = 'fail_';

export interface MockPaymentInput {
  userId: string;
  packId: string;
  referenceId: string;
}

export interface MockPaymentResponse {
  payment_mode: 'mock';
  reference_id: string;
  pack_id: string;
  credits_added: number;
  previous_balance: number;
  new_balance: number;
}

export interface MockPaymentService {
  pay(input: MockPaymentInput): Promise<MockPaymentResponse>;
}

/** Deterministic fixtures; a reference is never contacted outside this process. */
export function simulateMockOutcome(referenceId: string): MockPaymentOutcome {
  if (referenceId.startsWith(MOCK_DECLINE_PREFIX)) return 'declined';
  if (referenceId.startsWith(MOCK_FAILURE_PREFIX)) return 'failed';
  return 'approved';
}

export function createMockPaymentService(store: ServiceStore): MockPaymentService {
  return {
    async pay(input: MockPaymentInput): Promise<MockPaymentResponse> {
      const pack = getCreditPack(input.packId);
      if (!pack) {
        throw new HttpError(400, 'INVALID_PACK', `Unknown credit pack: ${input.packId}`);
      }
      if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(input.referenceId)) {
        throw new HttpError(
          400,
          'INVALID_REFERENCE_ID',
          'reference_id must be 1-128 characters of letters, digits, _, ., :, or -'
        );
      }

      const outcome = simulateMockOutcome(input.referenceId);
      const result = await store.applyMockPayment({
        userId: input.userId,
        referenceId: input.referenceId,
        packId: pack.id,
        credits: pack.credits,
        amountCents: pack.amountCents,
        outcome,
      });

      if (result.outcome === 'declined') {
        throw new HttpError(402, 'PAYMENT_DECLINED', 'Mock payment was declined');
      }
      if (result.outcome === 'failed') {
        throw new HttpError(503, 'PAYMENT_UNAVAILABLE', 'Mock payment simulator is unavailable');
      }

      return {
        payment_mode: 'mock',
        reference_id: result.referenceId,
        pack_id: result.packId,
        credits_added: result.creditsAdded,
        previous_balance: result.previousBalance,
        new_balance: result.newBalance,
      };
    },
  };
}
