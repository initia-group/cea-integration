/** The result of a query: the rows and how many rows the statement affected. */
export interface PostgresQueryResult<Row> {
  readonly rows: Row[];
  readonly rowCount: number | null;
}

/** A connection checked out of the pool; `release(error)` with an error discards it. */
export interface PostgresClient {
  query<Row = Record<string, unknown>>(text: string, values?: unknown[]): Promise<PostgresQueryResult<Row>>;
  release(error?: Error | boolean): void;
}

/**
 * The part of a `pg` pool (`new pg.Pool(...)`) the PostgreSQL storage uses.
 * The application creates and ends the pool; the library never imports `pg`.
 */
export interface PostgresPool {
  query<Row = Record<string, unknown>>(text: string, values?: unknown[]): Promise<PostgresQueryResult<Row>>;
  connect(): Promise<PostgresClient>;
}
