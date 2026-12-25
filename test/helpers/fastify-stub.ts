import Fastify, {
  type FastifyReply,
  type FastifyRequest,
  type InjectOptions,
  type LightMyRequestResponse,
} from 'fastify';

export async function runWithFastify<T>(
  options: InjectOptions,
  handler: (request: FastifyRequest, reply: FastifyReply) => T | Promise<T>,
  routePath = '/__test__',
): Promise<{
  result: T | undefined;
  error: unknown;
  response: LightMyRequestResponse;
}> {
  const app = Fastify({ logger: false });
  app.decorateRequest('auth', null);
  const outcome: { result: T | undefined; error: unknown; threw: boolean } = {
    result: undefined,
    error: undefined,
    threw: false,
  };

  app.all(routePath, async (request, reply) => {
    try {
      outcome.result = await handler(request, reply);
      if (!reply.sent) {
        return { ok: true };
      }
      return undefined;
    } catch (caught) {
      outcome.threw = true;
      outcome.error = caught;
      return reply.code(500).send({ error: 'caught' });
    }
  });

  const response = await app.inject({
    method: 'GET',
    url: routePath,
    ...options,
  });
  await app.close();
  return {
    result: outcome.result,
    error: outcome.threw ? outcome.error : undefined,
    response,
  };
}
