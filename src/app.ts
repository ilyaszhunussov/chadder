import Fastify, { type FastifyInstance } from 'fastify'
import { sql } from 'drizzle-orm'
import type { Db } from './db/client.js'

export interface AppOptions {
  db: Db
  logger?: boolean
  /** Where logs go; stdout by default. Used by tests. */
  logStream?: NodeJS.WritableStream
}

// Privacy (spec: "Data privacy"): request logs carry only the method and path,
// never IP addresses, query strings, headers or bodies.
const loggerOptions = {
  serializers: {
    req: (req: { method: string; url: string }) => ({
      method: req.method,
      path: req.url.split('?')[0],
    }),
  },
}

export function buildApp({ db, logger = false, logStream }: AppOptions): FastifyInstance {
  const app = Fastify({
    logger: logger ? { ...loggerOptions, ...(logStream ? { stream: logStream } : {}) } : false,
  })

  app.get('/health', async (_request, reply) => {
    try {
      await db.execute(sql`select 1`)
      return { status: 'ok' }
    } catch {
      return reply.code(503).send({ status: 'error', database: 'unavailable' })
    }
  })

  return app
}
