import type { FastifyInstance } from 'fastify';
import { syncEventBus } from '../core/events.js';

export function registerEventRoutes(app: FastifyInstance): void {
  app.get('/api/sse', async (req, reply) => {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const send = (payload: unknown) => {
      reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    send({ type: 'heartbeat', message: 'connected', timestamp: Date.now() });

    const unsubscribe = syncEventBus.subscribe((event) => {
      send(event);
    });

    const timer = setInterval(() => {
      send({ type: 'heartbeat', timestamp: Date.now() });
    }, 20_000);

    req.raw.on('close', () => {
      clearInterval(timer);
      unsubscribe();
    });

    return reply;
  });
}
