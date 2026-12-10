import type { FastifyInstance } from 'fastify';
import { defaultAsyncJobManager, type AsyncJobManager } from '../core/async-jobs.js';

export function registerJobRoutes(
  app: FastifyInstance,
  manager: AsyncJobManager = defaultAsyncJobManager,
): void {
  app.get('/api/jobs/:jobId', async (req, reply) => {
    const { jobId } = req.params as { jobId: string };
    const job = manager.get(jobId);
    if (!job) {
      return reply.code(404).send({
        error: '后台任务不存在或已过期，请刷新页面查看最新状态',
        code: 'JOB_NOT_FOUND',
      });
    }
    reply.header('Cache-Control', 'no-store');
    return job;
  });
}
