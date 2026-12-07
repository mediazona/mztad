export type ColumnType =
  | 'BOOLEAN'
  | 'TINYINT' | 'SMALLINT' | 'INTEGER' | 'BIGINT' | 'HUGEINT' | 'BIGNUM'
  | 'UTINYINT' | 'USMALLINT' | 'UINTEGER' | 'UBIGINT'
  | 'FLOAT' | 'DOUBLE' | 'DECIMAL'
  | 'VARCHAR' | 'BLOB'
  | 'DATE' | 'TIME' | 'TIMESTAMP' | 'TIMESTAMP WITH TIME ZONE' | 'INTERVAL'
  | 'UUID' | 'JSON'
  | string

export interface ColumnSchema {
  name: string
  type: ColumnType
  nullable: boolean
}

export interface OpenFileResult {
  tableId: string
  path: string
  kind: 'parquet' | 'csv' | 'tsv' | 'json'
  schema: ColumnSchema[]
  rowCount: number
  // Estimated initial column widths in px, derived from a sample of the data.
  colWidths: Record<string, number>
  // Background in-memory load of a file. Absent for custom-SQL/join views.
  memLoad?: MemLoadState
}

// 'loading' -> 'loaded' | 'failed' | 'skipped'. Until loaded, queries read the
// file from disk (slower search); afterwards they read DuckDB memory.
export interface MemLoadState {
  state: 'loading' | 'loaded' | 'skipped' | 'failed'
  reason?: string
}

// Background per-column statistics (DuckDBService.getStats). Computed after
// the file is open (and loaded into memory, if it is being loaded).
export interface ColumnStats {
  nonNull: number
  nulls: number
  // Approximate (HyperLogLog, ~2% error). Absent for nested types.
  distinct?: number
  distinctExact?: boolean
  // Display text; only for numeric and date/time columns.
  min?: string
  max?: string
  // Longest value as text, in characters. Absent for nested types.
  maxLen?: number
  // Every value with its count, most frequent first, when the column has few
  // distinct values (see STATS_TOP_VALUES). Nulls are not included.
  topValues?: Array<{ value: string | number | boolean; count: number }>
}

// An integer column that turned out to hold non-integer values further into
// the file than DuckDB's type sniffer looked; it is switched to text.
export interface RetypedColumn {
  col: string
  from: string
  badCount: number
  examples: string[]
}

export interface TableStats {
  tableId: string
  rowCount: number
  columns: Record<string, ColumnStats>
  // Column widths from the real longest value of every column.
  colWidths: Record<string, number>
  // Present when the integer check changed column types; the schema then
  // differs from what openFile returned.
  retyped?: RetypedColumn[]
  schema?: ColumnSchema[]
}

export type Filter =
  | { col: string; op: 'eq' | 'neq'; value: string | number | boolean | null }
  | { col: string; op: 'in' | 'notIn'; values: (string | number | boolean | null)[] }
  | { col: string; op: 'gt' | 'gte' | 'lt' | 'lte'; value: string | number }
  | { col: string; op: 'range'; min?: number | string; max?: number | string }
  | { col: string; op: 'contains' | 'notContains' | 'startsWith' | 'endsWith'; value: string; caseSensitive?: boolean }
  | { col: string; op: 'regex' | 'notRegex'; value: string; caseSensitive?: boolean }
  | { col: string; op: 'isNull' | 'notNull' }

export interface Sort {
  col: string
  dir: 'asc' | 'desc'
}

export interface PageRequest {
  tableId: string
  offset: number
  limit: number
  sorts: Sort[]
  filters: Filter[]
  queryId: string
}

export interface PageResult {
  rows: Record<string, unknown>[]
  totalMatched: number
  queryId: string
}

export interface FindMatchesRequest {
  tableId: string
  filters: Filter[]
  sorts: Sort[]
  searchText: string
}

export interface FindMatchesResult {
  indexes: number[]
  truncated: boolean
}

export interface DuplicateInfo {
  total: number
  distinct: number
  nullCount: number
  // For multi-column composite keys, each example carries one value per key
  // column in the same order as the request's `cols`.
  examples: Array<{ keys: unknown[]; count: number }>
}

export interface JoinKey {
  left: string
  right: string
}

export interface JoinFilesRequest {
  baseId: string
  rightId: string
  keys: JoinKey[]
  // Filters applied to the right table before dedup + join, so users can
  // narrow the lookup table to just the rows they care about.
  rightFilters?: Filter[]
}

export interface GetDuplicatesRequest {
  tableId: string
  // Composite-key duplicate check: distinctness is over the tuple of these
  // columns. A row contributes to nullCount if ANY listed column is null.
  cols: string[]
  filters?: Filter[]
}

export interface OpenFileOptions {
  // Permissive mode: skip the parallel→serial fallback, read with
  // null_padding=true + ignore_errors=true so ragged or partially-broken
  // CSV/TSV files load (with NULLs and skipped rows) instead of erroring.
  permissive?: boolean
}

export interface IpcApi {
  openFile(path: string, opts?: OpenFileOptions): Promise<OpenFileResult>
  getPage(req: PageRequest): Promise<PageResult>
  cancel(queryId: string): Promise<void>
  runSql(sql: string): Promise<{ columns: ColumnSchema[]; rows: Record<string, unknown>[] }>
  runSqlAsView(baseTableId: string, sql: string): Promise<OpenFileResult>
  resetToBase(baseTableId: string): Promise<OpenFileResult>
  closeTable(tableId: string): Promise<void>
  findMatches(req: FindMatchesRequest): Promise<FindMatchesResult>
  getDuplicates(req: GetDuplicatesRequest): Promise<DuplicateInfo>
  joinFiles(req: JoinFilesRequest): Promise<OpenFileResult>
  // Resolves once background checks and stats for the table are done.
  getStats(tableId: string): Promise<TableStats>
  pickDataFile(): Promise<string | null>
  getRecents(): Promise<string[]>
  clearRecents(): Promise<void>
  onOpenFile(cb: (path: string) => void): () => void
  onFileChanged(cb: () => void): () => void
  onMemLoad(cb: (tableId: string, state: MemLoadState) => void): () => void
  pathForFile(file: File): string | undefined
}

declare global {
  interface Window {
    api: IpcApi
  }
}
