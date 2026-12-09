import type { FastifyReply } from 'fastify';

/**
 * `reply.header()` replaces a header. Cookie responses often need several
 * `Set-Cookie` values, so append to whatever is already present.
 */
export function appendSetCookie(reply: FastifyReply, cookie: string): void {
  const existing = reply.getHeader('set-cookie');
  const values = Array.isArray(existing)
    ? [...existing]
    : existing === undefined
      ? []
      : [String(existing)];
  values.push(cookie);
  reply.header('set-cookie', values);
}
