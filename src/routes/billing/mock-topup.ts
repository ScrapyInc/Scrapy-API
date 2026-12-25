import type { FastifyInstance } from 'fastify';

import { createBillingService } from '../../billing/service.ts';
import type { ServiceStore } from '../../db/service/types.ts';
import { setNoStore } from '../../http/credential-request.ts';
import type { CsrfGuard } from '../../http/csrf-middleware.ts';
import { HttpError } from '../../http/errors.ts';
import {
  requireRequestAuth,
  type SessionGuard,
} from '../../http/session-middleware.ts';

const REFERENCE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

interface MockTopUpBody {
  pack_id?: unknown;
  reference_id?: unknown;
}

export interface MockTopUpRouteDeps {
  store: ServiceStore;
  guard: SessionGuard;
  csrf: CsrfGuard;
  mockTopUpEnabled: boolean;
}

export function registerMockTopUp(
  app: FastifyInstance,
  deps: MockTopUpRouteDeps,
): void {
  const billing = createBillingService(deps.store);

  app.post<{ Body: MockTopUpBody | undefined }>(
    '/v1/billing/credits/mock-topup',
    {
      onRequest: (_request, reply, done) => {
        setNoStore(reply);
        done();
      },
      preHandler: [
        deps.guard.required,
        (request) =>
          Promise.resolve().then(() => {
            deps.csrf.sessionMutation(request);
          }),
      ],
    },
    async (request) => {
      const { user } = requireRequestAuth(request);

      if (!deps.mockTopUpEnabled) {
        throw new HttpError(
          403,
          'MOCK_TOPUP_DISABLED',
          'Mock credit top-up is disabled',
        );
      }

      const body = request.body ?? {};
      if (typeof body.pack_id !== 'string' || body.pack_id.length === 0) {
        throw new HttpError(400, 'INVALID_PACK', 'pack_id is required');
      }

      const referenceId = readOptionalReferenceId(body.reference_id);
      return billing.mockTopUpCredits({
        userId: user.id,
        packId: body.pack_id,
        ...(referenceId !== undefined ? { referenceId } : {}),
      });
    },
  );
}

function readOptionalReferenceId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !REFERENCE_ID_PATTERN.test(value)) {
    throw new HttpError(
      400,
      'INVALID_REFERENCE_ID',
      'reference_id must be 1 to 128 characters of [A-Za-z0-9_.:-]',
    );
  }
  return value;
}
