import { readRequestQuery } from './t10b-taint-source.ts'

export interface T10bDb {
  query(sql: string, params: unknown[]): Promise<unknown>
}

export interface T10bApiRequest {
  query: string
}

export function buildItemQuery(request: T10bApiRequest, db: T10bDb): Promise<unknown> {
  const value = readRequestQuery(request)
  const sql = `SELECT * FROM items WHERE name = '${value}'`
  return db.query(sql, [])
}
