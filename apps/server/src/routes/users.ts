import type { FastifyInstance } from 'fastify';
import { CreateUserSchema, UpdateUserSchema } from '@tunesync/shared';
import type { AuthManager } from '../core/auth.js';

export function registerUserRoutes(app: FastifyInstance, authManager: AuthManager): void {
  app.get('/api/users', async () => {
    return {
      multiUserEnabled: authManager.isMultiUserEnabled(),
      users: authManager.listUsers(),
    };
  });

  app.post('/api/users', async (req, reply) => {
    const parsed = CreateUserSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: parsed.error.issues[0]?.message || '成员参数无效', details: parsed.error.flatten() });
    }
    try {
      const user = authManager.createUser(parsed.data);
      return reply.code(201).send(user);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.patch('/api/users/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = UpdateUserSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: parsed.error.issues[0]?.message || '成员更新参数无效' });
    }
    try {
      return authManager.updateUser(id, parsed.data);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete('/api/users/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      authManager.deleteUser(id);
      return { ok: true };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}
