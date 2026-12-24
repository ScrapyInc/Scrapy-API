import { isUtf8 } from 'node:buffer';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

import type { AppConfig } from '../../config.ts';
import type {
  NewPaddleEvent,
  PaddleStore,
} from '../../db/service/paddle-store.ts';
import type { PaddleEnvironment } from '../../db/service/types.ts';
import { HttpError } from '../../http/errors.ts';

const REPLAY_WINDOW_SECONDS = 5;
const EVENT_ID = /^evt_[a-z0-9]{26}$/;
const EVENT_TYPE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
const OCCURRED_AT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function verifyPaddleSignature(
  body: Buffer,
  header: string | undefined,
  secret: string,
  now: Date,
): boolean {
  if (!header) return false;
  const parts = header.split(';').map((part) => part.trim());
  const timestamps = parts.filter((part) => part.startsWith('ts='));
  const signatures = parts.filter((part) => /^h1=[a-f0-9]{64}$/i.test(part));
  const timestamp = timestamps[0]?.slice(3);
  if (
    timestamps.length !== 1 ||
    !timestamp ||
    !/^\d{1,12}$/.test(timestamp) ||
    signatures.length === 0 ||
    signatures.length !== parts.length - 1
  ) {
    return false;
  }
  const nowSeconds = Math.floor(now.getTime() / 1_000);
  if (Math.abs(nowSeconds - Number(timestamp)) > REPLAY_WINDOW_SECONDS)
    return false;

  const expected = createHmac('sha256', secret)
    .update(`${timestamp}:`)
    .update(body)
    .digest();
  return signatures.some((part) =>
    timingSafeEqual(expected, Buffer.from(part.slice(3), 'hex')),
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseEvent(
  raw: Buffer,
  environment: PaddleEnvironment,
): NewPaddleEvent {
  const invalidEvent = new HttpError(
    400,
    'VALIDATION_ERROR',
    'Invalid Paddle event',
  );
  let envelope: unknown;
  try {
    envelope = JSON.parse(raw.toString('utf8'));
  } catch {
    throw invalidEvent;
  }
  if (!isObject(envelope)) throw invalidEvent;
  const {
    event_id: eventId,
    event_type: eventType,
    occurred_at: occurred,
    data: payload,
  } = envelope;
  if (
    typeof eventId !== 'string' ||
    !EVENT_ID.test(eventId) ||
    typeof eventType !== 'string' ||
    eventType.length > 120 ||
    !EVENT_TYPE.test(eventType) ||
    typeof occurred !== 'string' ||
    !OCCURRED_AT.test(occurred) ||
    !isObject(payload)
  ) {
    throw invalidEvent;
  }
  const occurredAt = new Date(occurred);
  if (!Number.isFinite(occurredAt.getTime())) throw invalidEvent;
  const calendarDay = occurred.slice(0, 10);
  if (new Date(calendarDay).toISOString().slice(0, 10) !== calendarDay)
    throw invalidEvent;
  return { environment, eventId, eventType, occurredAt, payload };
}

function unsupportedMedia(): HttpError {
  return new HttpError(
    415,
    'UNSUPPORTED_MEDIA_TYPE',
    'Expected uncompressed UTF-8 JSON',
  );
}

export function registerPaddleWebhook(
  app: FastifyInstance,
  {
    config,
    store,
    now = () => new Date(),
  }: {
    config: AppConfig['paddle'];
    store: Pick<PaddleStore, 'enqueuePaddleEvent'>;
    now?: () => Date;
  },
): void {
  app.register(async (webhook) => {
    webhook.removeAllContentTypeParsers();
    webhook.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer' },
      (_request, body, done) => {
        done(null, body);
      },
    );

    webhook.post<{ Params: { environment: string }; Body: Buffer }>(
      '/v1/billing/webhooks/paddle/:environment',
      {
        onRequest: async (request) => {
          const mediaType = request.headers['content-type']
            ?.split(';')[0]
            ?.trim()
            .toLowerCase();
          const encoding =
            request.headers['content-encoding']?.toLowerCase() ?? 'identity';
          if (mediaType !== 'application/json' || encoding !== 'identity')
            throw unsupportedMedia();
        },
      },
      async (request) => {
        const { environment } = request.params;
        if (environment !== 'sandbox' && environment !== 'live') {
          throw new HttpError(404, 'NOT_FOUND', 'Not found');
        }
        const secret = config[environment]?.webhookSecret;
        if (!secret?.trim()) throw new HttpError(404, 'NOT_FOUND', 'Not found');

        const raw = request.body;
        if (!Buffer.isBuffer(raw) || !isUtf8(raw)) throw unsupportedMedia();
        const signature = request.headers['paddle-signature'];
        if (
          typeof signature !== 'string' ||
          !verifyPaddleSignature(raw, signature, secret, now())
        ) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Invalid Paddle signature');
        }

        const event = parseEvent(raw, environment);
        try {
          await store.enqueuePaddleEvent(event);
        } catch {
          throw new HttpError(
            503,
            'BILLING_INBOX_UNAVAILABLE',
            'Paddle event could not be saved',
          );
        }
        return { received: true };
      },
    );
  });
}
