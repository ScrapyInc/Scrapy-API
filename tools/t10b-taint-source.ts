export interface T10bRequest {
  query: string
}

export function readRequestQuery(request: T10bRequest): string {
  return request.query
}
