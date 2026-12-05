import { createApp } from './app.js';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { disconnectPrisma, prisma } from './repositories/prisma.js';
import { disconnectRedis } from './repositories/redis.js';

async function bootstrap(): Promise<void> {
  await prisma.$connect();
  logger.info('Connected to PostgreSQL via Prisma');

  const app = createApp();
  const server = app.listen(env.API_PORT, () => {
    logger.info(
      { port: env.API_PORT, environment: env.NODE_ENV },
      `ShipIt API listening on port ${env.API_PORT}`,
    );
  });

  let isShuttingDown = false;

  const shutdown = (signal: string): void => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    logger.info({ signal }, 'Graceful shutdown initiated');

    server.close((closeErr) => {
      if (closeErr) {
        logger.error({ err: closeErr }, 'Error while closing HTTP server');
      }

      void Promise.all([disconnectPrisma(), disconnectRedis()])
        .then(() => {
          logger.info('Disconnected from PostgreSQL and Redis');
          process.exit(closeErr ? 1 : 0);
        })
        .catch((cleanupErr: unknown) => {
          logger.error({ err: cleanupErr }, 'Error during datastore disconnect');
          process.exit(1);
        });
    });
  };

  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });

  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
}

bootstrap().catch((error: unknown) => {
  logger.fatal({ err: error }, 'Failed to start ShipIt API');
  process.exit(1);
});
