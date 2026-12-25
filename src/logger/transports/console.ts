import type { LogLevel, LogMeta, Transport } from '../types.ts';

export function createConsoleTransport(): Transport {
  return {
    write(level: LogLevel, message: string | undefined, meta: LogMeta): void {
      const line = JSON.stringify({
        level,
        message,
        time: new Date().toISOString(),
        ...meta,
      });
      if (level === 'error' || level === 'fatal') {
        console.error(line);
        return;
      }
      if (level === 'warn') {
        console.warn(line);
        return;
      }
      process.stdout.write(`${line}\n`);
    },
    flush(): void {
      return;
    },
  };
}
