import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import { CHAIN_IDS, type ChainId } from '../contracts/chains.ts';
import {
  PgNullableTimestampSchema,
  PgTimestampSchema,
  type SqlClient,
  type SqlPool,
} from '../db/rows.ts';
import { HttpError } from '../http/errors.ts';
import { scrubText } from '../logger/redact.ts';
import type { DispatchOutcome } from './dispatch.ts';

const ConflictRowSchema = z.object({
  chain_id: z.string(),
  run_id: z.string(),
});

const RefreshRunRowSchema = z.object({
  id: z.string(),
  origin: z.string(),
  status: z.string(),
  dispatch_state: z.string(),
  created_at: PgTimestampSchema,
  started_at: PgNullableTimestampSchema,
  finished_at: PgNullableTimestampSchema,
  github_run_id: z.string().nullable(),
  requested_chains: z.array(z.string()),
});

const RefreshRunChainRowSchema = z.object({
  chain_id: z.string(),
  status: z.string(),
  attempt_count: z.number(),
  successful_branch_count: z.number(),
  product_count: z.number(),
  error_code: z.string().nullable(),
  error_message: z.string().nullable(),
});

const ChainStatusDbRowSchema = z.object({
  id: z.enum(CHAIN_IDS),
  display_name: z.string(),
  product_count: z.number(),
  catalog_updated_at: PgNullableTimestampSchema,
  source_updated_at: PgNullableTimestampSchema,
  active_run_id: z.string().nullable(),
  latest_status: z.string().nullable(),
});

const ExpiredLeaseRowSchema = z.object({
  run_id: z.string(),
  chain_id: z.string(),
});

function decodeRows<T>(rows: readonly unknown[], schema: z.ZodType<T>): T[] {
  const decoded: T[] = [];
  for (const row of rows) {
    const parsed = schema.safeParse(row);
    if (!parsed.success) {
      throw new HttpError(
        503,
        'UNAVAILABLE',
        'Database unavailable',
        undefined,
        5,
      );
    }
    decoded.push(parsed.data);
  }
  return decoded;
}

export interface ActiveConflict {
  chainId: string;
  runId: string;
}

export interface AdmittedRun {
  runId: string;
}

export interface ChainStatusRow {
  id: ChainId;
  displayName: string;
  productCount: number;
  catalogUpdatedAt: string | null;
  sourceUpdatedAt: string | null;
  isStale: boolean;
  latestStatus: string | null;
  activeRunId: string | null;
}

export interface RunStatus {
  runId: string;
  origin: string;
  status: string;
  dispatchState: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  githubRunId: string | null;
  requestedChains: string[];
  chains: Array<{
    chainId: string;
    status: string;
    attemptCount: number;
    successfulBranchCount: number;
    productCount: number;
    errorCode: string | null;
    errorMessage: string | null;
  }>;
}

export interface RefreshStore {
  admit(
    chains: readonly ChainId[],
  ): Promise<AdmittedRun | { conflicts: ActiveConflict[] }>;
  recordDispatch(runId: string, outcome: DispatchOutcome): Promise<void>;
  getRun(runId: string): Promise<RunStatus | null>;
  listChains(now: Date, staleAfterHours: number): Promise<ChainStatusRow[]>;
}

export class PgRefreshStore implements RefreshStore {
  private readonly pool: SqlPool;

  constructor(pool: SqlPool) {
    this.pool = pool;
  }

  async admit(
    chains: readonly ChainId[],
  ): Promise<AdmittedRun | { conflicts: ActiveConflict[] }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this.reconcile(client);
      await client.query(
        'SELECT id FROM public.chains WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE',
        [chains],
      );
      const conflictsResult = await client.query(
        `SELECT chain_id, run_id FROM public.chain_leases
         WHERE chain_id = ANY($1::text[]) AND expires_at > clock_timestamp()`,
        [chains],
      );
      const conflictRows = decodeRows(conflictsResult.rows, ConflictRowSchema);
      if (conflictRows.length > 0) {
        await client.query('ROLLBACK');
        return {
          conflicts: conflictRows.map((row) => ({
            chainId: row.chain_id,
            runId: row.run_id,
          })),
        };
      }
      const runId = randomUUID();
      const owner = randomUUID();
      await client.query(
        `INSERT INTO public.refresh_runs(id, origin, status, requested_chains, dispatch_state)
         VALUES ($1, 'MANUAL', 'PENDING', $2::text[], 'PENDING')`,
        [runId, chains],
      );
      for (const chainId of chains) {
        await client.query(
          `INSERT INTO public.refresh_run_chains(run_id, chain_id) VALUES ($1, $2)`,
          [runId, chainId],
        );
      }
      for (const chainId of chains) {
        await client.query(
          `INSERT INTO public.chain_leases(chain_id, run_id, owner_token, expires_at, heartbeat_at)
           VALUES ($1, $2, $3, clock_timestamp() + interval '30 minutes', clock_timestamp())`,
          [chainId, runId, owner],
        );
        await client.query(
          'UPDATE public.chains SET current_run_id = $1 WHERE id = $2',
          [runId, chainId],
        );
      }
      await client.query('COMMIT');
      return { runId };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (error instanceof HttpError) throw error;
      throw new HttpError(
        503,
        'UNAVAILABLE',
        'Database unavailable',
        undefined,
        5,
      );
    } finally {
      client.release();
    }
  }

  async recordDispatch(runId: string, outcome: DispatchOutcome): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (outcome === 'acknowledged') {
        await client.query(
          `UPDATE public.refresh_runs SET dispatch_state = 'ACKNOWLEDGED'
           WHERE id = $1 AND status = 'PENDING'`,
          [runId],
        );
      } else if (outcome === 'uncertain') {
        await client.query(
          `UPDATE public.refresh_runs SET dispatch_state = 'UNCERTAIN'
           WHERE id = $1 AND status = 'PENDING'`,
          [runId],
        );
      } else {
        await client.query(
          `UPDATE public.refresh_runs
           SET status = 'FAILED', finished_at = clock_timestamp(), dispatch_state = 'REJECTED',
               error_code = 'DISPATCH_REJECTED'
           WHERE id = $1 AND status = 'PENDING'`,
          [runId],
        );
        await client.query(
          `UPDATE public.refresh_run_chains
           SET status = 'FAILED', finished_at = clock_timestamp(), error_code = 'DISPATCH_REJECTED'
           WHERE run_id = $1 AND status = 'PENDING'`,
          [runId],
        );
        await client.query(
          'UPDATE public.chains SET current_run_id = NULL WHERE current_run_id = $1',
          [runId],
        );
        await client.query(
          'DELETE FROM public.chain_leases WHERE run_id = $1',
          [runId],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (error instanceof HttpError) throw error;
      throw new HttpError(
        503,
        'UNAVAILABLE',
        'Database unavailable',
        undefined,
        5,
      );
    } finally {
      client.release();
    }
  }

  async getRun(runId: string): Promise<RunStatus | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this.reconcile(client);
      const runResult = await client.query(
        'SELECT * FROM public.refresh_runs WHERE id = $1',
        [runId],
      );
      const row = decodeRows(runResult.rows, RefreshRunRowSchema)[0];
      if (!row) {
        await client.query('COMMIT');
        return null;
      }
      const chainsResult = await client.query(
        `SELECT chain_id, status, attempt_count, successful_branch_count, product_count, error_code, error_message
         FROM public.refresh_run_chains WHERE run_id = $1 ORDER BY chain_id`,
        [runId],
      );
      const chainRows = decodeRows(chainsResult.rows, RefreshRunChainRowSchema);
      await client.query('COMMIT');
      return {
        runId: row.id,
        origin: row.origin,
        status: row.status,
        dispatchState: row.dispatch_state,
        createdAt: row.created_at.toISOString(),
        startedAt: row.started_at?.toISOString() ?? null,
        finishedAt: row.finished_at?.toISOString() ?? null,
        githubRunId: row.github_run_id,
        requestedChains: row.requested_chains,
        chains: chainRows.map((chain) => ({
          chainId: chain.chain_id,
          status: chain.status,
          attemptCount: chain.attempt_count,
          successfulBranchCount: chain.successful_branch_count,
          productCount: chain.product_count,
          errorCode: chain.error_code,
          errorMessage: sanitize(chain.error_message),
        })),
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (error instanceof HttpError) throw error;
      throw new HttpError(
        503,
        'UNAVAILABLE',
        'Database unavailable',
        undefined,
        5,
      );
    } finally {
      client.release();
    }
  }

  async listChains(
    now: Date,
    staleAfterHours: number,
  ): Promise<ChainStatusRow[]> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this.reconcile(client);
      const result = await client.query(
        `SELECT c.id, c.display_name, c.product_count, c.catalog_updated_at, c.source_updated_at,
                l.run_id AS active_run_id, rc.status AS latest_status
         FROM public.chains c
         LEFT JOIN public.chain_leases l
           ON l.chain_id = c.id AND l.expires_at > clock_timestamp()
         LEFT JOIN LATERAL (
           SELECT status FROM public.refresh_run_chains
           WHERE chain_id = c.id
           ORDER BY coalesce(started_at, finished_at) DESC NULLS LAST
           LIMIT 1
         ) rc ON true
         ORDER BY c.id`,
      );
      const rows = decodeRows(result.rows, ChainStatusDbRowSchema);
      await client.query('COMMIT');
      return rows.map((row) => ({
        id: row.id,
        displayName: row.display_name,
        productCount: row.product_count,
        catalogUpdatedAt: row.catalog_updated_at?.toISOString() ?? null,
        sourceUpdatedAt: row.source_updated_at?.toISOString() ?? null,
        isStale:
          row.source_updated_at !== null &&
          now.getTime() - row.source_updated_at.getTime() >
            staleAfterHours * 60 * 60 * 1000,
        latestStatus: row.latest_status,
        activeRunId: row.active_run_id,
      }));
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (error instanceof HttpError) throw error;
      throw new HttpError(
        503,
        'UNAVAILABLE',
        'Database unavailable',
        undefined,
        5,
      );
    } finally {
      client.release();
    }
  }

  private async reconcile(client: SqlClient): Promise<void> {
    const expiredResult = await client.query(
      `DELETE FROM public.chain_leases
       WHERE expires_at <= clock_timestamp()
       RETURNING run_id, chain_id`,
    );
    const expiredRows = decodeRows(expiredResult.rows, ExpiredLeaseRowSchema);
    if (expiredRows.length === 0) return;
    await client.query(
      `UPDATE public.chains c SET current_run_id = NULL
       WHERE (c.current_run_id, c.id) IN (SELECT * FROM unnest($1::uuid[], $2::text[]))`,
      [
        expiredRows.map((row) => row.run_id),
        expiredRows.map((row) => row.chain_id),
      ],
    );
    const runIds = [...new Set(expiredRows.map((row) => row.run_id))];
    await client.query(
      `UPDATE public.refresh_run_chains
       SET status = 'FAILED', finished_at = clock_timestamp(), error_code = 'LEASE_EXPIRED'
       WHERE run_id = ANY($1::uuid[]) AND status IN ('PENDING', 'RUNNING')
         AND NOT EXISTS (
           SELECT 1 FROM public.chain_leases lease WHERE lease.run_id = refresh_run_chains.run_id
         )`,
      [runIds],
    );
    await client.query(
      `UPDATE public.refresh_runs
       SET status = 'FAILED', finished_at = clock_timestamp(), error_code = 'LEASE_EXPIRED'
       WHERE id = ANY($1::uuid[]) AND status IN ('PENDING', 'RUNNING')
         AND NOT EXISTS (SELECT 1 FROM public.chain_leases lease WHERE lease.run_id = refresh_runs.id)`,
      [runIds],
    );
  }
}

function sanitize(value: string | null): string | null {
  if (value === null) return null;
  return scrubText(value).replace(/bearer\s+\S+/gi, 'bearer [redacted]');
}
