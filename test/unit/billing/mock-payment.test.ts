import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createMockPaymentService,
  type MockPaymentResponse,
  simulateMockOutcome,
} from '../../../src/billing/mock-payment.ts';
import type {
  MockPaymentRequest,
  MockPaymentResult,
  ServiceStore,
} from '../../../src/db/service/types.ts';
import { HttpError } from '../../../src/http/errors.ts';

function createStore(result?: Partial<MockPaymentResult>) {
  const calls: MockPaymentRequest[] = [];
  const store = {
    async applyMockPayment(
      request: MockPaymentRequest,
    ): Promise<MockPaymentResult> {
      calls.push(request);
      return {
        outcome: request.outcome,
        referenceId: request.referenceId,
        packId: request.packId,
        creditsAdded: request.credits,
        previousBalance: 0,
        newBalance: request.credits,
        ...result,
      };
    },
  } as unknown as ServiceStore;
  return { store, calls };
}

function expectHttpError(statusCode: number, code: string) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof HttpError);
    assert.equal(error.statusCode, statusCode);
    assert.equal(error.code, code);
    return true;
  };
}

test('simulateMockOutcome uses deterministic reference prefixes', () => {
  assert.equal(simulateMockOutcome('decline_ref-1'), 'declined');
  assert.equal(simulateMockOutcome('fail_ref-1'), 'failed');
  assert.equal(simulateMockOutcome('topup-ref-1'), 'approved');
});

test('mock payment grants the catalog pack credits and labels the response as mock', async () => {
  const { store, calls } = createStore();
  const response = await createMockPaymentService(store).pay({
    userId: 'user-1',
    packId: 'pack_10usd',
    referenceId: 'topup-ref-1',
  });

  assert.deepEqual(calls, [
    {
      userId: 'user-1',
      referenceId: 'topup-ref-1',
      packId: 'pack_10usd',
      credits: 10000,
      amountCents: 1000,
      outcome: 'approved',
    },
  ]);
  assert.deepEqual(response, {
    payment_mode: 'mock',
    reference_id: 'topup-ref-1',
    pack_id: 'pack_10usd',
    credits_added: 10000,
    previous_balance: 0,
    new_balance: 10000,
  } satisfies MockPaymentResponse);
});

test('mock payment rejects unknown packs and malformed references before writing', async () => {
  const { store, calls } = createStore();
  const service = createMockPaymentService(store);

  await assert.rejects(
    () =>
      service.pay({
        userId: 'user-1',
        packId: 'unknown',
        referenceId: 'ref-1',
      }),
    expectHttpError(400, 'INVALID_PACK'),
  );
  await assert.rejects(
    () =>
      service.pay({
        userId: 'user-1',
        packId: 'pack_10usd',
        referenceId: 'bad ref',
      }),
    expectHttpError(400, 'INVALID_REFERENCE_ID'),
  );
  assert.equal(calls.length, 0);
});

test('mock payment maps declined and failed fixtures to distinct errors', async () => {
  const { store, calls } = createStore();
  const service = createMockPaymentService(store);

  await assert.rejects(
    () =>
      service.pay({
        userId: 'user-1',
        packId: 'pack_10usd',
        referenceId: 'decline_ref-1',
      }),
    expectHttpError(402, 'PAYMENT_DECLINED'),
  );
  await assert.rejects(
    () =>
      service.pay({
        userId: 'user-1',
        packId: 'pack_10usd',
        referenceId: 'fail_ref-1',
      }),
    expectHttpError(503, 'PAYMENT_UNAVAILABLE'),
  );
  assert.deepEqual(
    calls.map((call) => call.outcome),
    ['declined', 'failed'],
  );
});

test('mock payment returns the stored prior result on replay and propagates conflicts', async () => {
  const prior: MockPaymentResult = {
    outcome: 'approved',
    referenceId: 'ref-1',
    packId: 'pack_50usd',
    creditsAdded: 55000,
    previousBalance: 100,
    newBalance: 55100,
  };
  const replay = createMockPaymentService(createStore(prior).store).pay({
    userId: 'user-1',
    packId: 'pack_50usd',
    referenceId: 'ref-1',
  });

  assert.deepEqual(await replay, {
    payment_mode: 'mock',
    reference_id: 'ref-1',
    pack_id: 'pack_50usd',
    credits_added: 55000,
    previous_balance: 100,
    new_balance: 55100,
  });

  const conflictStore = {
    async applyMockPayment(): Promise<MockPaymentResult> {
      throw new HttpError(409, 'PAYMENT_REFERENCE_CONFLICT', 'conflict');
    },
  } as unknown as ServiceStore;
  await assert.rejects(
    () =>
      createMockPaymentService(conflictStore).pay({
        userId: 'user-1',
        packId: 'pack_10usd',
        referenceId: 'ref-1',
      }),
    expectHttpError(409, 'PAYMENT_REFERENCE_CONFLICT'),
  );
});
