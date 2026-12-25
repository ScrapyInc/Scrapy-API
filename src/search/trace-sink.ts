import { queryPool } from '../db/pool.ts';
import type { SqlPool } from '../db/rows.ts';
import type { Logger } from '../logger/types.ts';
import type { SearchTraceRecord, SearchTraceSink } from './trace-types.ts';

const DEFAULT_MAX_PENDING_WRITES = 64;
const DEFAULT_DRAIN_TIMEOUT_MS = 2_000;
const DEFAULT_BACKPRESSURE_LOG_INTERVAL_MS = 5_000;

export interface SearchTracePool extends Pick<SqlPool, 'connect'> {
  on?(event: 'error', listener: (error: unknown) => void): unknown;
}

export interface PgSearchTraceSinkOptions {
  maxPending?: number;
  backpressureLogIntervalMs?: number;
  now?: () => number;
}

const INSERT_SEARCH_TRACE_SQL = `
INSERT INTO public.search_traces (
  request_id,
  created_at,
  source,
  country,
  query_type,
  q,
  alternative_query,
  search_mode,
  status,
  error_stage,
  error_code,
  config_snapshot,
  timings_ms,
  stage_outputs,
  candidates_scored,
  shortlist_count,
  result_count
) VALUES (
  $1,
  $2,
  $3,
  $4,
  $5,
  $6,
  $7,
  $8,
  $9,
  $10,
  $11,
  $12::jsonb,
  $13::jsonb,
  $14::jsonb,
  $15,
  $16,
  $17
)
ON CONFLICT (request_id) DO NOTHING
`;

export function createPgSearchTraceSink(
  pool: SearchTracePool,
  logger: Logger,
  options: PgSearchTraceSinkOptions = {},
): SearchTraceSink {
  const maxPending = options.maxPending ?? DEFAULT_MAX_PENDING_WRITES;
  const backpressureLogIntervalMs =
    options.backpressureLogIntervalMs ?? DEFAULT_BACKPRESSURE_LOG_INTERVAL_MS;
  const now = options.now ?? (() => Date.now());
  const inflight = new Set<Promise<void>>();
  let lastDropLogAt = -Infinity;
  let droppedSinceLog = 0;

  if (typeof pool.on === 'function') {
    pool.on('error', (error: unknown) => {
      logger.warn('search trace pool error', { code: readPgCode(error) });
    });
  }

  return {
    record(trace: SearchTraceRecord): void {
      if (inflight.size >= maxPending) {
        droppedSinceLog += 1;
        const currentTime = now();
        if (currentTime - lastDropLogAt >= backpressureLogIntervalMs) {
          logger.warn('search trace dropped', {
            reason: 'backpressure',
            requestId: trace.requestId,
            droppedCount: droppedSinceLog,
          });
          droppedSinceLog = 0;
          lastDropLogAt = currentTime;
        }
        return;
      }

      const task = Promise.resolve()
        .then(() => insertTrace(pool, trace))
        .catch((error: unknown) => {
          logger.warn('search trace write failed', {
            requestId: trace.requestId,
            code: readPgCode(error),
          });
        })
        .finally(() => {
          inflight.delete(task);
        });
      inflight.add(task);
    },

    async drain(timeoutMs = DEFAULT_DRAIN_TIMEOUT_MS): Promise<void> {
      if (inflight.size === 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref();
        });
        await Promise.race([Promise.allSettled([...inflight]), timeout]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    },
  };
}

async function insertTrace(
  pool: SearchTracePool,
  trace: SearchTraceRecord,
): Promise<void> {
  const values = [
    trace.requestId,
    trace.createdAt,
    trace.source,
    trace.country,
    trace.queryType,
    trace.q,
    trace.alternativeQuery,
    trace.searchMode,
    trace.status,
    trace.errorStage,
    trace.errorCode,
    JSON.stringify(trace.configSnapshot),
    JSON.stringify(trace.timingsMs),
    JSON.stringify(trace.stageOutputs),
    trace.candidatesScored,
    trace.shortlistCount,
    trace.resultCount,
  ];
  await queryPool(pool, INSERT_SEARCH_TRACE_SQL, values);
}

function readPgCode(error: unknown): string {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return 'UNKNOWN';
  }
  const code = error.code;
  if (typeof code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(code)) {
    return code;
  }
  return 'UNKNOWN';
}
