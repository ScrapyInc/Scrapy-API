import { HttpError } from '../http/errors.ts';
import { attachDatabaseErrorMeta } from './pool.ts';

interface GateOptions {
  maxConcurrency: number;
  maxQueue: number;
  queueTimeoutMs: number;
  retryAfterMs: number;
}

interface Waiter {
  admit(): void;
}

function busyError(
  errorKind: 'concurrency_limit' | 'queue_timeout',
  admissionWaitMs: number,
  retryAfterSeconds: number,
): HttpError {
  const error = new HttpError(
    503,
    'UNAVAILABLE',
    'Database busy',
    undefined,
    retryAfterSeconds,
  );
  attachDatabaseErrorMeta(error, {
    phase: 'admission',
    errorKind,
    databaseCode: 'UNKNOWN',
    admissionWaitMs,
    connectMs: 0,
    queryMs: 0,
  });
  return error;
}

export function createConcurrencyGate({
  maxConcurrency,
  maxQueue,
  queueTimeoutMs,
  retryAfterMs,
}: GateOptions) {
  const retryAfterSeconds = Math.ceil(retryAfterMs / 1_000);
  let inFlight = 0;
  const admissions: Waiter[] = [];
  const continuations: Waiter[] = [];

  function acquire(
    priority: 'normal' | 'continuation',
  ): number | Promise<number> {
    if (inFlight < maxConcurrency) {
      inFlight++;
      return 0;
    }
    if (priority === 'normal' && admissions.length >= maxQueue) {
      throw busyError('concurrency_limit', 0, retryAfterSeconds);
    }

    const queue = priority === 'continuation' ? continuations : admissions;
    const started = performance.now();
    return new Promise<number>((resolve, reject) => {
      const waiter: Waiter = {
        admit() {
          clearTimeout(timeout);
          resolve(performance.now() - started);
        },
      };
      const timeout = setTimeout(() => {
        queue.splice(queue.indexOf(waiter), 1);
        reject(
          busyError(
            'queue_timeout',
            performance.now() - started,
            retryAfterSeconds,
          ),
        );
      }, queueTimeoutMs);
      queue.push(waiter);
    });
  }

  return {
    async run<T>(
      task: (admissionWaitMs: number) => Promise<T>,
      { priority = 'normal' }: { priority?: 'normal' | 'continuation' } = {},
    ): Promise<T> {
      const waitMs = await acquire(priority);
      try {
        return await task(waitMs);
      } finally {
        const next = continuations.shift() ?? admissions.shift();
        if (next) {
          next.admit();
        } else {
          inFlight--;
        }
      }
    },
  };
}
