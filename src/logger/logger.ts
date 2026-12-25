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
  const write = (
    level: LogLevel,
    first: string | Error | LogMeta,
    second?: string | LogMeta,
  ): void => {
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

function normalizeArgs(
  first: string | Error | LogMeta,
  second?: string | LogMeta,
): NormalizedArgs {
  if (first instanceof Error) {
    return {
      message: first.message,
      meta: { ...(typeof second === 'object' ? second : {}), err: first },
    };
  }
  if (typeof first === 'string') {
    return {
      message: first,
      meta: typeof second === 'object' ? second : {},
    };
  }
  return {
    ...(typeof second === 'string' ? { message: second } : {}),
    meta: first,
  };
}
