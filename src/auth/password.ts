import argon2 from 'argon2';

/** Argon2id parameters from the auth spec. */
export const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19_456,
  timeCost: 3,
  parallelism: 1,
} as const;

/**
 * Fixed valid hash used when an account is unknown or has no password. The
 * result is always discarded; the work keeps timing comparable to a real
 * verification.
 */
export const DUMMY_PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=3,p=1$zvJHpoYQ0qUfdKCgDgcRYQ$uh3eRoGe052Eo/6+9mjhBZELoxB72Wa6BS/BYJ6C2IU';

const MAX_CONCURRENT_OPERATIONS = 2;

let activeOperations = 0;
const waiters: Array<() => void> = [];

async function acquireSlot(): Promise<void> {
  if (activeOperations < MAX_CONCURRENT_OPERATIONS) {
    activeOperations += 1;
    return;
  }
  // The releasing operation transfers its slot to this waiter, so the
  // active count stays at the limit while the waiter is queued.
  await new Promise<void>((resolve) => waiters.push(resolve));
}

function releaseSlot(): void {
  const next = waiters.shift();
  if (next) {
    next();
    return;
  }
  activeOperations -= 1;
}

async function withSlot<T>(operation: () => Promise<T>): Promise<T> {
  await acquireSlot();
  try {
    return await operation();
  } finally {
    releaseSlot();
  }
}

export async function hashPassword(password: string): Promise<string> {
  return withSlot(() => argon2.hash(password, ARGON2_OPTIONS));
}

/**
 * Verifies a password against an encoded hash. A null/undefined hash uses the
 * dummy hash and always returns false, so unknown accounts cost the same work
 * as known accounts.
 */
export async function verifyPassword(
  password: string,
  hash: string | null | undefined,
): Promise<boolean> {
  const encoded = hash ?? DUMMY_PASSWORD_HASH;
  if (!encoded) return false;
  try {
    const matches = await withSlot(() => argon2.verify(encoded, password));
    return hash ? matches : false;
  } catch {
    return false;
  }
}

/** Test-only visibility into the concurrency gate. */
export function activePasswordOperations(): number {
  return activeOperations;
}
