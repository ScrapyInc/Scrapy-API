import { sanitizeMeta } from './redact.ts';
import type {
  LogContext,
  LogFn,
  Logger,
  LogLevel,
  LogMeta,
  Transport,
} from './types.ts';

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  fatal: 50,
};

interface LevelState {
  min: LogLevel;
}

interface Stamp {
  environment: string;
  version: string;
}

export function createLogger(
  transports: readonly Transport[],
  context: LogContext,
  state: LevelState,
  stamp: Stamp,
): Logger {
  const write = (level: LogLevel, first?: unknown, second?: unknown): void => {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[state.min]) return;
    const normalized = normalizeArgs(first, second);
    const meta = {
      ...sanitizeMeta({ ...context, ...normalized.meta }),
      service: 'api',
      environment: stamp.environment,
      version: stamp.version,
    };
    for (const transport of transports) {
      transport.write(level, normalized.message, meta);
    }
  };

  const makeLogFn = (level: LogLevel): LogFn => {
    return (
      first: string | Error | LogMeta,
      second?: string | LogMeta,
    ): void => {
      write(level, first, second);
    };
  };

  const logger: Logger = {
    debug: makeLogFn('debug'),
    info: makeLogFn('info'),
    warn: makeLogFn('warn'),
    error: makeLogFn('error'),
    fatal: makeLogFn('fatal'),
    child(next: LogContext): Logger {
      return createLogger(transports, { ...context, ...next }, state, stamp);
    },
  };
  return logger;
}

interface NormalizedArgs {
  message?: string;
  meta: LogMeta;
}

function normalizeArgs(first: unknown, second: unknown): NormalizedArgs {
  if (first instanceof Error) {
    return {
      message: first.message,
      meta: { ...(isMeta(second) ? second : {}), err: first },
    };
  }
  let message: string | undefined;
  if (typeof first === 'string') {
    message = first;
  } else if (typeof second === 'string') {
    message = second;
  }
  let meta: LogMeta = {};
  if (isMeta(first)) {
    meta = first;
  } else if (isMeta(second)) {
    meta = second;
  }
  return { message, meta };
}

function isMeta(value: unknown): value is LogMeta {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Error)
  );
}
