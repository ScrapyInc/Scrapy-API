import { z } from 'zod';

export interface UnknownPgRow {
  [column: string]: unknown;
}

interface SqlQueryResult {
  rows: readonly UnknownPgRow[];
  rowCount: number | null;
}

interface SqlQueryable {
  query(text: string, values?: readonly unknown[]): Promise<SqlQueryResult>;
}

export interface SqlClient extends SqlQueryable {
  release(err?: Error | boolean): void;
}

export interface SqlPool extends SqlQueryable {
  connect(): Promise<SqlClient>;
  readonly totalCount?: number;
  readonly idleCount?: number;
  readonly waitingCount?: number;
}

export const PgTimestampSchema = z
  .union([z.date(), z.string().transform((value) => new Date(value))])
  .refine((date) => !Number.isNaN(date.getTime()));

export const PgNullableTimestampSchema = PgTimestampSchema.nullable()
  .optional()
  .transform((value) => value ?? null);

export const PgIntSchema = z.union([
  z.number(),
  z
    .string()
    .regex(/^-?\d+$/)
    .transform(Number)
    .pipe(z.number()),
]);

export const PgNullableIntSchema = PgIntSchema.nullable()
  .optional()
  .transform((value) => value ?? null);

export function toCamelCase(column: string): string {
  const parts = column.split('_').filter((part) => part.length > 0);
  const [first, ...rest] = parts;
  if (first === undefined) return column;
  return (
    first +
    rest.map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join('')
  );
}

export function camelizeRow(
  row: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [column, value] of Object.entries(row)) {
    result[toCamelCase(column)] = value;
  }
  return result;
}
