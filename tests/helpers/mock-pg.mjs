import { createInMemorySqlPool } from '../../server/local-dev-pg.mjs'

export function createMockPgPool() {
  return createInMemorySqlPool()
}
