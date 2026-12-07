import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api'
import type {
  ColumnSchema,
  FindMatchesRequest,
  FindMatchesResult,
  Filter,
  JoinKey,
  MemLoadState,
  OpenFileOptions,
  OpenFileResult,
  PageRequest,
  PageResult,
  RetypedColumn,
  TableStats,
} from '@shared/types'
import { buildOrderBy, buildQuickSearch, buildWhere, buildWhereInline, quoteIdent } from '@shared/sqlBuilder'

const FIND_MATCH_LIMIT = 50000
const COL_WIDTH_SAMPLE_ROWS = 5000
// Grid text is 13px (styles.css --ag-font-size); digits are the widest common
// glyphs there (~7.8px tabular), so size by them — IDs must never be clipped.
const COL_WIDTH_PER_CHAR = 8
// AG Grid quartz cells have ~15px horizontal padding on each side; header cells
// additionally host the copy-name and filter buttons (~60px together).
// Keep a small safety margin so the last
// character doesn't hit the resize-handle hit zone.
const COL_WIDTH_HEADER_PAD = 92
const COL_WIDTH_DATA_PAD = 46
const COL_WIDTH_MIN = 72
const COL_WIDTH_MAX = 400

function colWidthFor(name: string, maxLen: number): number {
  const headerPx = name.length * COL_WIDTH_PER_CHAR + COL_WIDTH_HEADER_PAD
  const dataPx = maxLen * COL_WIDTH_PER_CHAR + COL_WIDTH_DATA_PAD
  return Math.min(COL_WIDTH_MAX, Math.max(COL_WIDTH_MIN, Math.round(Math.max(headerPx, dataPx))))
}

// Columns with at most this many distinct values get a full value list
// (value + count) in their stats, offered as checkboxes in the filter popover.
const STATS_TOP_VALUES = 200

type Kind = OpenFileResult['kind']

interface TableMeta {
  path: string
  kind: Kind
  cols: Set<string>
  schema: ColumnSchema[]
  colWidths: Record<string, number>
  baseId?: string // set on custom-SQL views; points at the file-backed base view
  // Tables this one depends on (e.g. the right-side file of a join). Closed
  // automatically when this table is closed, so a join view's right-side view
  // is dropped when the join view goes away.
  dependentIds?: string[]
  // Set once the file has been copied into an in-memory table (memId) by the
  // background loader. The view named tableId is then repointed at that
  // table, so every query (including custom-SQL/join views built on it) reads
  // memory. getPage/findMatches query memId directly because they need rowid,
  // which a view doesn't expose; rowid lets findMatches avoid an unordered
  // ROW_NUMBER() OVER () window, which DuckDB runs single-threaded.
  materialized?: boolean
  memId?: string
  // In-flight background load, so closeTable can interrupt it.
  loading?: BackgroundJob
  // Reader options the view was created with (file-backed tables only), so
  // the background integer check can re-read the file with changed types.
  readOpts?: CsvOpts
  // Settles when the background load has finished, failed or was skipped.
  loadDone?: Promise<void>
  // Background checks + stats (see getStats); started on open for files,
  // on first request for custom-SQL/join views.
  stats?: Promise<TableStats>
  statsJob?: BackgroundJob
}

interface BackgroundJob {
  conn: DuckDBConnection
  cancelled: boolean
}

class TableClosedError extends Error {
  constructor() { super('Table was closed') }
}

export interface MemLoadOptions {
  // Files larger than this (bytes on disk) are not loaded. 0 = never load.
  maxBytes: number
  onState?: (tableId: string, state: MemLoadState) => void
}

// Rough in-memory size per byte of file, used to skip loads that won't fit in
// RAM. CSV measured at ~1.4x; Parquet is compressed, so it expands a lot.
const MEM_FACTOR: Record<Kind, number> = { csv: 1.5, tsv: 1.5, json: 1.0, parquet: 5 }
// Fraction of system RAM DuckDB may use (DuckDB's own default is 80%).
const MEMORY_LIMIT_FRACTION = 0.8
// Leave this share of the memory limit free for queries (sorts, joins).
const LOAD_HEADROOM = 0.25

function formatBytes(n: number): string {
  if (n >= 2 ** 30) return `${(n / 2 ** 30).toFixed(n >= 10 * 2 ** 30 ? 0 : 1)} GB`
  return `${Math.round(n / 2 ** 20)} MB`
}

function isNumericType(t: string): boolean {
  const up = t.toUpperCase()
  return (
    up.includes('INT') ||
    up === 'FLOAT' || up === 'DOUBLE' || up === 'REAL' ||
    up.startsWith('DECIMAL') || up.startsWith('NUMERIC') ||
    up === 'HUGEINT' ||
    up === 'BIGNUM' // DuckDB 2.0 arbitrary-precision integer
  )
}

const INTEGER_TYPES = new Set([
  'TINYINT', 'SMALLINT', 'INTEGER', 'BIGINT', 'HUGEINT',
  'UTINYINT', 'USMALLINT', 'UINTEGER', 'UBIGINT', 'UHUGEINT', 'BIGNUM',
])

function isDateTimeType(t: string): boolean {
  const up = t.toUpperCase()
  return up === 'DATE' || up.startsWith('TIME') || up === 'INTERVAL'
}

// STRUCT/MAP/LIST/ARRAY/UNION: no meaningful min/max, and casting them to
// text for lengths is expensive.
function isNestedType(t: string): boolean {
  const up = t.toUpperCase()
  return up.endsWith(']') || /^(STRUCT|MAP|UNION)\b/.test(up)
}

function detectKind(filePath: string): Kind {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.parquet' || ext === '.pq') return 'parquet'
  if (ext === '.tsv') return 'tsv'
  if (ext === '.json' || ext === '.ndjson' || ext === '.jsonl') return 'json'
  return 'csv'
}

interface CsvOpts {
  parallel?: boolean
  nullPadding?: boolean
  ignoreErrors?: boolean
  // Column type overrides. CSV/TSV: partial map passed as types={...} (other
  // columns stay auto-detected). JSON: must be the FULL column map, passed as
  // columns={...}, because read_json has no partial override.
  types?: Record<string, string>
  // CSV/TSV only: read every column as VARCHAR (used to inspect raw text).
  allVarchar?: boolean
}

function sqlStr(s: string): string {
  return `'${s.replace(/'/g, "''")}'`
}

function structLit(m: Record<string, string>): string {
  return `{${Object.entries(m).map(([k, v]) => `${sqlStr(k)}: ${sqlStr(v)}`).join(', ')}}`
}

// Sniffer sample size DuckDB uses by default; we inspect the same prefix.
const BIGNUM_SAMPLE_ROWS = 20480
// Doubles represent integers exactly only up to 2^53 (~9.007e15, 16 digits).
const DOUBLE_SAFE_DIGITS = 15
const HUGEINT_MAX_DIGITS = 38

function readerFor(kind: Kind, filePath: string, opts: CsvOpts = {}): string {
  const lit = sqlStr(filePath)
  // DuckDB's CSV reader defaults to parallel. The parallel reader chunks the
  // file across threads and can split a quoted multi-line field at a chunk
  // boundary, producing nondeterministic open failures (Expected N / Found M
  // column-count errors that don't repro on every attempt). parallel=false
  // reads sequentially and is fully deterministic; we only fall back to it
  // after the parallel attempt fails.
  // null_padding + ignore_errors are reserved for opt-in permissive opens
  // (user confirms after the deterministic read also fails).
  const serial = opts.parallel === false ? ', parallel=false' : ''
  const nullPad = opts.nullPadding ? ', null_padding=true' : ''
  const ignoreErr = opts.ignoreErrors ? ', ignore_errors=true' : ''
  const types =
    opts.types && Object.keys(opts.types).length
      ? kind === 'json'
        ? `, columns=${structLit(opts.types)}`
        : `, types=${structLit(opts.types)}`
      : ''
  const allVarchar = opts.allVarchar ? ', all_varchar=true' : ''
  const extra = `${serial}${nullPad}${ignoreErr}${types}${allVarchar}`
  switch (kind) {
    case 'parquet':
      return `read_parquet(${lit})`
    case 'tsv':
      // TSV convention: no quote char — tabs don't appear in data, so " is treated as literal.
      return `read_csv_auto(${lit}, delim='\t', quote='', escape=''${extra})`
    case 'json':
      // ignore_errors=true skips records whose auto-detected types can't be coerced
      // (common on large JSON files where one column has mixed empty strings + dates).
      return `read_json_auto(${lit}, ignore_errors=true${types})`
    case 'csv':
      return `read_csv_auto(${lit}, quote='"', escape='"'${extra})`
  }
}

export class DuckDBService {
  private instance!: DuckDBInstance
  private readConn!: DuckDBConnection
  private metaConn!: DuckDBConnection
  private tables = new Map<string, TableMeta>()
  // Cache COUNT(*) per (tableId, filters) so mid-scroll page fetches don't re-scan the file.
  // Invalidated when the table is closed or replaced.
  private countCache = new Map<string, Map<string, number>>()
  private idCounter = 0
  private memoryLimitBytes = 0
  // Background loads run one at a time so each one's RAM check sees the
  // memory taken by the previous one.
  private loadChain: Promise<unknown> = Promise.resolve()

  private filtersKey(filters: unknown[]): string {
    return filters.length === 0 ? '' : JSON.stringify(filters)
  }

  private getCachedCount(tableId: string, filters: unknown[]): number | undefined {
    return this.countCache.get(tableId)?.get(this.filtersKey(filters))
  }

  private setCachedCount(tableId: string, filters: unknown[], count: number): void {
    let inner = this.countCache.get(tableId)
    if (!inner) {
      inner = new Map()
      this.countCache.set(tableId, inner)
    }
    inner.set(this.filtersKey(filters), count)
  }

  // Estimate initial column widths from a sample so tables open sized for
  // their actual data instead of a one-size-fits-all default. Two queries run
  // in parallel:
  //   1. LIMIT-5000 sample, MAX(LENGTH(...)) per column — catches text/date/bool.
  //   2. MIN/MAX per numeric column over the full table — catches autoincrement
  //      keys whose max-length value sits at the end of the file and never
  //      appears in the sample. Parquet answers from row-group stats; CSV/JSON
  //      pay one linear pass.
  // LIMIT is used instead of USING SAMPLE because LIMIT lets DuckDB stop after
  // N rows, whereas reservoir sampling scans the full file.
  private async computeColWidths(
    tableId: string,
    schema: ColumnSchema[],
  ): Promise<Record<string, number>> {
    const widths: Record<string, number> = {}
    for (const c of schema) widths[c.name] = colWidthFor(c.name, 0)
    if (schema.length === 0) return widths

    const tid = quoteIdent(tableId)
    const sampleSelects = schema
      .map((c, i) => `MAX(LENGTH(TRY_CAST(${quoteIdent(c.name)} AS VARCHAR))) AS c${i}`)
      .join(', ')
    const sampleSql = `SELECT ${sampleSelects} FROM (SELECT * FROM ${tid} LIMIT ${COL_WIDTH_SAMPLE_ROWS})`

    const numericIdx = schema
      .map((c, i) => (isNumericType(c.type) ? i : -1))
      .filter((i) => i >= 0)
    const extremesSql =
      numericIdx.length > 0
        ? `SELECT ${numericIdx
            .map(
              (i) =>
                `LENGTH(TRY_CAST(MAX(${quoteIdent(schema[i]!.name)}) AS VARCHAR)) AS hi${i}, ` +
                `LENGTH(TRY_CAST(MIN(${quoteIdent(schema[i]!.name)}) AS VARCHAR)) AS lo${i}`,
            )
            .join(', ')} FROM ${tid}`
        : null

    const samplePromise = this.metaConn.runAndReadAll(sampleSql).catch(() => null)
    const extremesPromise = extremesSql
      ? this.readConn.runAndReadAll(extremesSql).catch(() => null)
      : Promise.resolve(null)
    const [sampleReader, extremesReader] = await Promise.all([samplePromise, extremesPromise])

    const sampleRow = sampleReader?.getRowObjects()[0] as
      | Record<string, bigint | number | null>
      | undefined
    const extremesRow = extremesReader?.getRowObjects()[0] as
      | Record<string, bigint | number | null>
      | undefined
    if (!sampleRow && !extremesRow) return widths

    const toLen = (v: bigint | number | null | undefined): number =>
      v == null ? 0 : Number(v)

    for (let i = 0; i < schema.length; i++) {
      const c = schema[i]!
      const sampleLen = toLen(sampleRow?.[`c${i}`])
      const hiLen = toLen(extremesRow?.[`hi${i}`])
      const loLen = toLen(extremesRow?.[`lo${i}`])
      widths[c.name] = colWidthFor(c.name, Math.max(sampleLen, hiLen, loLen))
    }
    return widths
  }

  private async countRows(tableId: string): Promise<number> {
    const r = await this.metaConn.runAndReadAll(`SELECT COUNT(*)::BIGINT AS n FROM ${quoteIdent(tableId)}`)
    return Number((r.getRowObjects()[0] as { n: bigint | number }).n)
  }

  // ORDER BY for paging. On materialized tables, rowid breaks ties so the
  // order is deterministic and identical to findMatches' window order.
  private pageOrderBy(meta: TableMeta, sorts: PageRequest['sorts']): string {
    const orderBy = buildOrderBy(sorts, meta.cols)
    return orderBy && meta.materialized ? `${orderBy}, rowid` : orderBy
  }

  async init(): Promise<void> {
    // Loaded files live in an in-memory DB; give DuckDB a writable spill
    // directory so files larger than its memory limit still load (the
    // default '.tmp' is relative to cwd, which is '/' in a packaged app).
    this.memoryLimitBytes = Math.floor(os.totalmem() * MEMORY_LIMIT_FRACTION)
    this.instance = await DuckDBInstance.create(':memory:', {
      memory_limit: `${Math.floor(this.memoryLimitBytes / 2 ** 20)}MiB`,
      temp_directory: path.join(os.tmpdir(), `mztad-duckdb-${process.pid}`),
    })
    this.readConn = await this.instance.connect()
    this.metaConn = await this.instance.connect()
  }

  async openFile(
    filePath: string,
    opts?: OpenFileOptions,
    memOpts?: MemLoadOptions,
  ): Promise<OpenFileResult> {
    const kind = detectKind(filePath)
    const tableId = `t_${++this.idCounter}`

    // CSV/TSV: try the parallel reader first (fast); on any failure, retry
    // once with parallel=false, which reads the file deterministically and
    // honors quoted newlines correctly. We don't try further fallbacks
    // (null_padding etc.) because those can silently mask genuinely malformed
    // files — better to surface DuckDB's error and let the user decide.
    const readWithOpts = async (
      opts: CsvOpts,
    ): Promise<{ schema: ColumnSchema[]; rowCount: number; readOpts: CsvOpts }> => {
      const tid = quoteIdent(tableId)
      const viewSql = `CREATE OR REPLACE VIEW ${tid} AS SELECT * FROM ${readerFor(kind, filePath, opts)}`
      await this.metaConn.run(viewSql)

      const descReader = await this.metaConn.runAndReadAll(`DESCRIBE ${tid}`)
      const descRows = descReader.getRowObjects() as Array<Record<string, unknown>>
      let schema: ColumnSchema[] = descRows.map((r) => ({
        name: String(r.column_name),
        type: String(r.column_type),
        nullable: String(r.null ?? 'YES').toUpperCase() === 'YES',
      }))

      // The CSV/JSON sniffers fall back to DOUBLE for integers wider than
      // BIGINT (e.g. 21-digit IDs), silently rounding them. Detect such
      // columns and re-read them as HUGEINT (or VARCHAR when even that is too
      // narrow). Must run before materializing so the table gets exact values.
      let readOpts = opts
      if (kind !== 'parquet') {
        const fixed = await this.fixWideIntegers(kind, filePath, tableId, schema, opts)
        if (fixed) {
          schema = fixed.schema
          readOpts = { ...opts, types: fixed.types }
        }
      }

      // Full scan of the file: surfaces parse errors here so the caller can
      // retry with parallel=false. Loading into memory happens afterwards, in
      // the background (see loadIntoMemory), so the grid shows rows at once.
      return { schema, rowCount: await this.countRows(tableId), readOpts }
    }

    let schema: ColumnSchema[]
    let rowCount: number
    let readOpts: CsvOpts
    if (opts?.permissive && (kind === 'csv' || kind === 'tsv')) {
      // User has confirmed they want a relaxed read after a strict open failed.
      // Single attempt with the most forgiving CSV options DuckDB exposes.
      ;({ schema, rowCount, readOpts } = await readWithOpts({
        parallel: false,
        nullPadding: true,
        ignoreErrors: true,
      }))
    } else {
      try {
        ;({ schema, rowCount, readOpts } = await readWithOpts({}))
      } catch (e) {
        if (kind !== 'csv' && kind !== 'tsv') throw e
        try { await this.metaConn.run(`DROP VIEW IF EXISTS ${quoteIdent(tableId)}`) } catch { /* ignore */ }
        ;({ schema, rowCount, readOpts } = await readWithOpts({ parallel: false }))
      }
    }

    const colWidths = await this.computeColWidths(tableId, schema)
    this.tables.set(tableId, {
      path: filePath,
      kind,
      cols: new Set(schema.map((c) => c.name)),
      schema,
      colWidths,
      readOpts,
    })
    this.setCachedCount(tableId, [], rowCount)
    const memLoad = await this.scheduleMemoryLoad(tableId, filePath, kind, memOpts)
    // Integer check + column stats, after the load so they read memory.
    void this.getStats(tableId).catch(() => {})
    return { tableId, path: filePath, kind, schema, rowCount, colWidths, memLoad }
  }

  // Decides whether the file should be loaded into memory and, if so, queues
  // the load. Returns the initial state for the UI; later transitions are
  // reported through memOpts.onState.
  private async scheduleMemoryLoad(
    tableId: string,
    filePath: string,
    kind: Kind,
    memOpts?: MemLoadOptions,
  ): Promise<MemLoadState> {
    const maxBytes = memOpts?.maxBytes ?? 0
    if (maxBytes <= 0) return { state: 'skipped', reason: 'Loading into memory is turned off' }
    let size: number
    try {
      size = (await fs.stat(filePath)).size
    } catch {
      return { state: 'skipped', reason: 'Could not read file size' }
    }
    if (size > maxBytes) {
      return {
        state: 'skipped',
        reason: `File is larger than the ${formatBytes(maxBytes)} in-memory limit (File → Load Files Into Memory)`,
      }
    }
    const report = (st: MemLoadState): void => memOpts?.onState?.(tableId, st)
    const done = this.loadChain
      .then(() => this.loadIntoMemory(tableId, kind, size))
      .then((st) => { if (st) report(st) })
      .catch((e) => report({ state: 'failed', reason: e instanceof Error ? e.message : String(e) }))
    this.loadChain = done
    const meta = this.tables.get(tableId)
    if (meta) meta.loadDone = done
    return { state: 'loading' }
  }

  // Copies the file-backed view into an in-memory table, then repoints the
  // view at it. Returns null if the table was closed meanwhile.
  private async loadIntoMemory(tableId: string, kind: Kind, size: number): Promise<MemLoadState | null> {
    const meta = this.tables.get(tableId)
    if (!meta) return null

    const usedReader = await this.metaConn.runAndReadAll(
      'SELECT COALESCE(SUM(memory_usage_bytes), 0)::BIGINT AS n FROM duckdb_memory()',
    )
    const used = Number((usedReader.getRowObjects()[0] as { n: bigint | number }).n)
    const estimate = size * MEM_FACTOR[kind]
    const budget = this.memoryLimitBytes * (1 - LOAD_HEADROOM) - used
    if (estimate > budget) {
      return {
        state: 'skipped',
        reason: `Not enough memory: needs ~${formatBytes(estimate)}, ${formatBytes(Math.max(0, budget))} available`,
      }
    }

    const tid = quoteIdent(tableId)
    const memId = `${tableId}__mem`
    const mid = quoteIdent(memId)
    const conn = await this.instance.connect()
    const loading = { conn, cancelled: false }
    meta.loading = loading
    try {
      await conn.run(`CREATE OR REPLACE TABLE ${mid} AS SELECT * FROM ${tid}`)
      if (loading.cancelled || !this.tables.has(tableId)) {
        await this.metaConn.run(`DROP TABLE IF EXISTS ${mid}`).catch(() => {})
        return null
      }
      // Record memId before repointing so a concurrent closeTable drops it.
      meta.memId = memId
      await conn.run(`CREATE OR REPLACE VIEW ${tid} AS SELECT * FROM ${mid}`)
      if (loading.cancelled || !this.tables.has(tableId)) {
        // Closed while repointing: closeTable may have dropped the view
        // before we recreated it.
        await this.metaConn.run(`DROP VIEW IF EXISTS ${tid}`).catch(() => {})
        await this.metaConn.run(`DROP TABLE IF EXISTS ${mid}`).catch(() => {})
        return null
      }
      meta.materialized = true
      return { state: 'loaded' }
    } catch (e) {
      await this.metaConn.run(`DROP TABLE IF EXISTS ${mid}`).catch(() => {})
      if (loading.cancelled) return null
      // Out of memory, disk full, etc. The view over the file keeps working.
      console.warn(`in-memory load of ${tableId} failed, staying on file`, e)
      return { state: 'failed', reason: e instanceof Error ? e.message : String(e) }
    } finally {
      meta.loading = undefined
      try { conn.closeSync() } catch { /* ignore */ }
    }
  }

  // Name to query for paging/search: the in-memory table when loaded (has
  // rowid), else the view.
  private sourceOf(tableId: string, meta: TableMeta): string {
    return quoteIdent(meta.materialized && meta.memId ? meta.memId : tableId)
  }

  // Returns the updated schema if any DOUBLE column was re-typed, else null.
  // Cheap check first: inspect the raw text of DOUBLE columns in the
  // sniffer-sized prefix. Only if some column looks like wide integers do we
  // pay a full scan (of just those columns) to confirm. All integers that fit
  // in 38 digits -> HUGEINT; wider integers -> BIGNUM (arbitrary precision;
  // VARCHAR for JSON, whose reader can't produce BIGNUM);
  // decimals mixed in later -> VARCHAR, which is lossless. Note a plain cast
  // can't be used to validate: DuckDB casts '1.5' to HUGEINT by rounding
  // instead of failing.
  //
  // DuckDB ≥2.0's CSV sniffer already picks HUGEINT/BIGNUM for wide integers,
  // so this mostly matters for JSON and for files where DOUBLE is still
  // chosen; it's a no-op when there are no DOUBLE columns.
  private async fixWideIntegers(
    kind: Kind,
    filePath: string,
    tableId: string,
    schema: ColumnSchema[],
    baseOpts: CsvOpts,
  ): Promise<{ schema: ColumnSchema[]; types: Record<string, string> } | null> {
    const dbl = schema.filter((c) => c.type.toUpperCase() === 'DOUBLE').map((c) => c.name)
    if (dbl.length === 0) return null

    const rawOpts: CsvOpts =
      kind === 'json'
        ? { types: Object.fromEntries(schema.map((c) => [c.name, dbl.includes(c.name) ? 'VARCHAR' : c.type])) }
        : { ...baseOpts, allVarchar: true }
    const probe = async (
      cols: string[],
      limit?: number,
    ): Promise<Array<{ allInt: boolean; maxDigits: number }>> => {
      const q = (c: string): string => `trim(${quoteIdent(c)})`
      const sql = `SELECT ${cols
        .map(
          (c, i) =>
            `bool_and(regexp_matches(${q(c)}, '^[-+]?[0-9]+$')) AS i${i}, ` +
            `max(length(ltrim(${q(c)}, '+-0'))) AS d${i}`,
        )
        .join(', ')} FROM (SELECT ${cols.map(quoteIdent).join(', ')} FROM ${readerFor(kind, filePath, rawOpts)}${
        limit ? ` LIMIT ${limit}` : ''
      })`
      const row = (await this.metaConn.runAndReadAll(sql)).getRowObjects()[0] ?? {}
      return cols.map((_, i) => ({ allInt: row[`i${i}`] === true, maxDigits: Number(row[`d${i}`] ?? 0) }))
    }

    let overrides: Record<string, string>
    try {
      const sample = await probe(dbl, BIGNUM_SAMPLE_ROWS)
      const candidates = dbl.filter((_, i) => sample[i]!.allInt && sample[i]!.maxDigits > DOUBLE_SAFE_DIGITS)
      if (candidates.length === 0) return null
      const full = await probe(candidates)
      overrides = Object.fromEntries(
        candidates.map((c, i) => [
          c,
          !full[i]!.allInt
            ? 'VARCHAR'
            : full[i]!.maxDigits <= HUGEINT_MAX_DIGITS
              ? 'HUGEINT'
              : kind === 'json'
                ? 'VARCHAR' // read_json can't produce BIGNUM
                : 'BIGNUM',
        ]),
      )
    } catch {
      return null
    }

    const tid = quoteIdent(tableId)
    const types =
      kind === 'json'
        ? Object.fromEntries(schema.map((c) => [c.name, overrides[c.name] ?? c.type]))
        : overrides
    try {
      await this.metaConn.run(
        `CREATE OR REPLACE VIEW ${tid} AS SELECT * FROM ${readerFor(kind, filePath, { ...baseOpts, types })}`,
      )
    } catch {
      // Keep the original sniffed view; rounding beats failing to open.
      await this.metaConn.run(
        `CREATE OR REPLACE VIEW ${tid} AS SELECT * FROM ${readerFor(kind, filePath, baseOpts)}`,
      )
      return null
    }
    return {
      schema: schema.map((c) => (overrides[c.name] ? { ...c, type: overrides[c.name]! } : c)),
      types,
    }
  }

  // Background checks and column stats for a table. For files this starts on
  // open and runs after the in-memory load; for custom-SQL/join views on the
  // first request. Cached per table; rejects if the table is closed first.
  async getStats(tableId: string): Promise<TableStats> {
    const meta = this.tables.get(tableId)
    if (!meta) throw new Error(`Unknown tableId: ${tableId}`)
    meta.stats ??= this.runStats(tableId, meta)
    return meta.stats
  }

  private async runStats(tableId: string, meta: TableMeta): Promise<TableStats> {
    await meta.loadDone
    if (this.tables.get(tableId) !== meta) throw new TableClosedError()
    const conn = await this.instance.connect()
    const job: BackgroundJob = { conn, cancelled: false }
    meta.statsJob = job
    const alive = (): void => {
      if (job.cancelled || this.tables.get(tableId) !== meta) throw new TableClosedError()
    }
    try {
      let retyped: RetypedColumn[] = []
      if (meta.readOpts && meta.kind !== 'parquet' && !meta.baseId) {
        retyped = await this.checkIntegerColumns(tableId, meta, conn, alive)
        alive()
      }
      const { rowCount, columns } = await this.collectStats(tableId, meta, conn)
      alive()
      // Widen (never narrow) the open-time estimate to the real longest value.
      const colWidths = { ...meta.colWidths }
      for (const c of meta.schema) {
        const len = columns[c.name]?.maxLen
        if (len != null) colWidths[c.name] = Math.max(colWidths[c.name] ?? 0, colWidthFor(c.name, len))
      }
      meta.colWidths = colWidths
      return {
        tableId,
        rowCount,
        columns,
        colWidths,
        ...(retyped.length > 0 ? { retyped, schema: meta.schema } : {}),
      }
    } finally {
      if (meta.statsJob === job) meta.statsJob = undefined
      try { conn.closeSync() } catch { /* ignore */ }
    }
  }

  // DuckDB picks column types from the first ~20k rows. A value further down
  // that doesn't fit is coerced: '…006.5' in an integer column silently
  // becomes '…007', which may be another row's ID. Re-read integer columns as
  // raw text over the whole file; any column holding a non-integer value is
  // switched to VARCHAR, which shows every value exactly as written.
  // ('12.0'-style values are accepted: they convert without loss.)
  private async checkIntegerColumns(
    tableId: string,
    meta: TableMeta,
    conn: DuckDBConnection,
    alive: () => void,
  ): Promise<RetypedColumn[]> {
    const ints = meta.schema.filter((c) => INTEGER_TYPES.has(c.type.toUpperCase()))
    if (ints.length === 0 || !meta.readOpts) return []
    const base = meta.readOpts
    const withTypes = (overrides: Set<string>): CsvOpts =>
      meta.kind === 'json'
        ? {
            ...base,
            types: Object.fromEntries(
              meta.schema.map((c) => [c.name, overrides.has(c.name) ? 'VARCHAR' : c.type]),
            ),
          }
        : {
            ...base,
            types: { ...base.types, ...Object.fromEntries([...overrides].map((c) => [c, 'VARCHAR'])) },
          }

    const intNames = new Set(ints.map((c) => c.name))
    const notInt = (q: string): string =>
      `NOT regexp_full_match(${q}, '\\s*[-+]?[0-9]+(\\.0*)?\\s*')`
    const sql = `SELECT ${ints
      .map((c, i) => {
        const q = quoteIdent(c.name)
        return (
          `count_if(${notInt(q)})::BIGINT AS b${i}, ` +
          `min(${q}) FILTER (WHERE ${notInt(q)}) AS x${i}, ` +
          `max(${q}) FILTER (WHERE ${notInt(q)}) AS y${i}`
        )
      })
      .join(', ')} FROM (SELECT ${ints.map((c) => quoteIdent(c.name)).join(', ')} FROM ${readerFor(
      meta.kind,
      meta.path,
      withTypes(intNames),
    )})`
    let row: Record<string, unknown>
    try {
      row = (await conn.runAndReadAll(sql)).getRowObjects()[0] ?? {}
    } catch (e) {
      alive()
      console.warn(`integer check of ${tableId} failed`, e)
      return []
    }
    alive()

    const bad: RetypedColumn[] = []
    ints.forEach((c, i) => {
      const n = Number(row[`b${i}`] ?? 0)
      if (n === 0) return
      const examples = [...new Set([row[`x${i}`], row[`y${i}`]].filter((v) => v != null).map(String))]
      bad.push({ col: c.name, from: c.type, badCount: n, examples })
    })
    if (bad.length === 0) return []

    const newOpts = withTypes(new Set(bad.map((b) => b.col)))
    const reader = readerFor(meta.kind, meta.path, newOpts)
    const tid = quoteIdent(tableId)
    try {
      if (meta.materialized && meta.memId) {
        const mid = quoteIdent(meta.memId)
        await conn.run(`CREATE OR REPLACE TABLE ${mid} AS SELECT * FROM ${reader}`)
        alive()
        await conn.run(`CREATE OR REPLACE VIEW ${tid} AS SELECT * FROM ${mid}`)
      } else {
        await conn.run(`CREATE OR REPLACE VIEW ${tid} AS SELECT * FROM ${reader}`)
      }
      alive()
    } catch (e) {
      let closed = e instanceof TableClosedError
      try { alive() } catch { closed = true }
      if (closed) {
        // Closed meanwhile: closeTable may have dropped these before we
        // recreated them.
        await this.metaConn.run(`DROP VIEW IF EXISTS ${tid}`).catch(() => {})
        if (meta.memId) await this.metaConn.run(`DROP TABLE IF EXISTS ${quoteIdent(meta.memId)}`).catch(() => {})
        throw new TableClosedError()
      }
      console.warn(`re-typing columns of ${tableId} failed`, e)
      return []
    }
    meta.readOpts = newOpts
    const badCols = new Set(bad.map((b) => b.col))
    meta.schema = meta.schema.map((c) => (badCols.has(c.name) ? { ...c, type: 'VARCHAR' } : c))
    // Filters compare differently on text; recount.
    this.countCache.delete(tableId)
    return bad
  }

  private async collectStats(
    tableId: string,
    meta: TableMeta,
    conn: DuckDBConnection,
  ): Promise<{ rowCount: number; columns: TableStats['columns'] }> {
    const src = this.sourceOf(tableId, meta)
    const schema = meta.schema
    const parts = ['count(*)::BIGINT AS n']
    schema.forEach((c, i) => {
      const q = quoteIdent(c.name)
      const t = c.type.toUpperCase()
      parts.push(`count(${q})::BIGINT AS nn${i}`)
      if (isNestedType(t)) return
      parts.push(`approx_count_distinct(${q})::BIGINT AS d${i}`)
      if (isNumericType(t) || isDateTimeType(t)) {
        parts.push(`min(${q})::VARCHAR AS lo${i}`, `max(${q})::VARCHAR AS hi${i}`)
      }
      parts.push(
        t === 'VARCHAR'
          ? `max(length(${q}))::BIGINT AS l${i}`
          : `max(length(${q}::VARCHAR))::BIGINT AS l${i}`,
      )
    })
    const row = (await conn.runAndReadAll(`SELECT ${parts.join(', ')} FROM ${src}`)).getRowObjects()[0] ?? {}
    const num = (v: unknown): number | undefined => (v == null ? undefined : Number(v))
    const rowCount = Number(row.n ?? 0)

    const columns: TableStats['columns'] = {}
    const lowCard: number[] = []
    schema.forEach((c, i) => {
      const nonNull = Number(row[`nn${i}`] ?? 0)
      const distinct = num(row[`d${i}`])
      columns[c.name] = {
        nonNull,
        nulls: rowCount - nonNull,
        distinct,
        min: row[`lo${i}`] == null ? undefined : String(row[`lo${i}`]),
        max: row[`hi${i}`] == null ? undefined : String(row[`hi${i}`]),
        maxLen: num(row[`l${i}`]),
      }
      const t = c.type.toUpperCase()
      if (distinct != null && distinct > 0 && distinct <= STATS_TOP_VALUES && t !== 'BLOB') lowCard.push(i)
    })

    if (lowCard.length > 0) {
      const hSql = `SELECT ${lowCard
        .map((i) => `histogram(${quoteIdent(schema[i]!.name)}) AS h${i}`)
        .join(', ')} FROM ${src}`
      try {
        const hRow = ((await conn.runAndReadAll(hSql)).getRowObjectsJson()[0] ?? {}) as Record<
          string,
          Array<{ key: string | number | boolean; value: string | number }> | null
        >
        for (const i of lowCard) {
          const h = hRow[`h${i}`]
          if (!h) continue
          columns[schema[i]!.name]!.topValues = h
            .map((e) => ({ value: e.key, count: Number(e.value) }))
            .sort((a, b) => b.count - a.count)
            .slice(0, STATS_TOP_VALUES)
          // The full value list makes the distinct count exact.
          const col = columns[schema[i]!.name]!
          col.distinct = col.topValues!.length
          col.distinctExact = true
        }
      } catch (e) {
        console.warn(`value counts for ${tableId} failed`, e)
      }
    }
    return { rowCount, columns }
  }

  async getPage(req: PageRequest): Promise<PageResult> {
    const meta = this.tables.get(req.tableId)
    if (!meta) throw new Error(`Unknown tableId: ${req.tableId}`)
    const { sql: whereSql, params } = buildWhere(req.filters, meta.cols)
    const orderBy = this.pageOrderBy(meta, req.sorts)
    const where = whereSql ? `WHERE ${whereSql}` : ''

    // Snapshot once: a background load may finish mid-request, and the
    // ORDER BY (rowid tiebreak) must match the table it runs against.
    const tid = this.sourceOf(req.tableId, meta)
    const pageSql = `SELECT * FROM ${tid} ${where} ${orderBy} LIMIT ${req.limit} OFFSET ${req.offset}`.trim()
    const boundParams = params.length ? (params as never[]) : undefined

    const cached = this.getCachedCount(req.tableId, req.filters)
    if (cached !== undefined) {
      const pageReader = await this.readConn.runAndReadAll(pageSql, boundParams)
      const rows = pageReader.getRowObjectsJson() as Record<string, unknown>[]
      return { rows, totalMatched: cached, queryId: req.queryId }
    }

    const countSql = `SELECT COUNT(*)::BIGINT AS n FROM ${tid} ${where}`.trim()
    // Count on metaConn, page on readConn — separate connections execute concurrently.
    const [cntReader, pageReader] = await Promise.all([
      this.metaConn.runAndReadAll(countSql, boundParams),
      this.readConn.runAndReadAll(pageSql, boundParams),
    ])
    const cntRow = cntReader.getRowObjects()[0] as { n: bigint | number }
    const totalMatched = typeof cntRow.n === 'bigint' ? Number(cntRow.n) : Number(cntRow.n)
    const rows = pageReader.getRowObjectsJson() as Record<string, unknown>[]
    this.setCachedCount(req.tableId, req.filters, totalMatched)
    return { rows, totalMatched, queryId: req.queryId }
  }

  async findMatches(req: FindMatchesRequest): Promise<FindMatchesResult> {
    const meta = this.tables.get(req.tableId)
    if (!meta) throw new Error(`Unknown tableId: ${req.tableId}`)
    const text = req.searchText.trim()
    if (!text) return { indexes: [], truncated: false }

    const { sql: whereSql, params: whereParams } = buildWhere(req.filters, meta.cols)
    const { sql: qsSql, params: qsParams } = buildQuickSearch(text, meta.schema)
    if (!qsSql) return { indexes: [], truncated: false }
    const materialized = !!meta.materialized
    const orderBy = this.pageOrderBy(meta, req.sorts)
    const where = whereSql ? `WHERE ${whereSql}` : ''
    const tid = this.sourceOf(req.tableId, meta)
    const limit = `LIMIT ${FIND_MATCH_LIMIT + 1}`

    // Indexes must line up with getPage's row positions. An unordered
    // ROW_NUMBER() OVER () forces a single-threaded pass over the data, so on
    // materialized tables we number by rowid instead, which runs in parallel.
    let sql: string
    let params: unknown[]
    if (materialized && !where && !orderBy) {
      // rowid is the row's position in the unfiltered, unsorted table.
      sql = `SELECT rowid AS _mz_idx FROM ${tid} WHERE ${qsSql} ORDER BY rowid ${limit}`
      params = qsParams
    } else {
      const windowClause = orderBy
        ? `OVER (${orderBy})`
        : materialized
          ? 'OVER (ORDER BY rowid)'
          : 'OVER ()'
      // Search predicate is evaluated alongside the row number so the window
      // only carries two narrow columns instead of every column of every row.
      sql = `
        SELECT (_mz_rn - 1) AS _mz_idx FROM (
          SELECT ROW_NUMBER() ${windowClause} AS _mz_rn, ${qsSql} AS _mz_hit
          FROM ${tid}
          ${where}
        ) AS _mz_sub
        WHERE _mz_hit
        ORDER BY _mz_rn
        ${limit}
      `
      params = [...qsParams, ...whereParams]
    }
    const reader = await this.readConn.runAndReadAll(sql, params.length ? (params as never[]) : undefined)
    const rows = reader.getRowObjects() as Array<{ _mz_idx: bigint | number }>
    const indexes = rows
      .slice(0, FIND_MATCH_LIMIT)
      .map((r) => (typeof r._mz_idx === 'bigint' ? Number(r._mz_idx) : Number(r._mz_idx)))
    return { indexes, truncated: rows.length > FIND_MATCH_LIMIT }
  }

  async runSqlAsView(baseTableId: string, sql: string): Promise<OpenFileResult> {
    const base = this.tables.get(baseTableId)
    if (!base) throw new Error(`Unknown baseTableId: ${baseTableId}`)
    const customId = `t_${++this.idCounter}_custom`
    // Wrap in parentheses so any trailing semicolon or whitespace is still a valid subquery.
    const trimmed = sql.trim().replace(/;+\s*$/, '')
    await this.metaConn.run(
      `CREATE OR REPLACE VIEW ${quoteIdent(customId)} AS (${trimmed})`,
    )
    const descReader = await this.metaConn.runAndReadAll(`DESCRIBE ${quoteIdent(customId)}`)
    const descRows = descReader.getRowObjects() as Array<Record<string, unknown>>
    const schema: ColumnSchema[] = descRows.map((r) => ({
      name: String(r.column_name),
      type: String(r.column_type),
      nullable: String(r.null ?? 'YES').toUpperCase() === 'YES',
    }))
    const cntReader = await this.metaConn.runAndReadAll(
      `SELECT COUNT(*)::BIGINT AS n FROM ${quoteIdent(customId)}`,
    )
    const cntRow = cntReader.getRowObjects()[0] as { n: bigint | number }
    const rowCount = Number(cntRow.n)

    const colWidths = await this.computeColWidths(customId, schema)
    this.tables.set(customId, {
      path: base.path,
      kind: base.kind,
      cols: new Set(schema.map((c) => c.name)),
      schema,
      colWidths,
      baseId: baseTableId,
    })
    this.setCachedCount(customId, [], rowCount)
    return { tableId: customId, path: base.path, kind: base.kind, schema, rowCount, colWidths }
  }

  async getDuplicates(req: { tableId: string; cols: string[]; filters?: Filter[] }): Promise<{
    total: number
    distinct: number
    nullCount: number
    examples: Array<{ keys: unknown[]; count: number }>
  }> {
    const meta = this.tables.get(req.tableId)
    if (!meta) throw new Error(`Unknown tableId: ${req.tableId}`)
    if (req.cols.length === 0) throw new Error('getDuplicates: cols is empty')
    for (const c of req.cols) {
      if (!meta.cols.has(c)) throw new Error(`Unknown column: ${c}`)
    }
    const tid = quoteIdent(req.tableId)
    const cs = req.cols.map((c) => quoteIdent(c))
    const cList = cs.join(', ')
    // DISTINCT over a row-constructor is what gives us composite-key uniqueness.
    const distExpr = cs.length === 1 ? cs[0]! : `(${cList})`
    // A row counts toward "null" if ANY of the join-key columns is null —
    // SQL's NULL semantics make such rows non-matching anyway.
    const nullExpr = cs.map((c) => `${c} IS NULL`).join(' OR ')
    const notNullExpr = cs.map((c) => `${c} IS NOT NULL`).join(' AND ')

    const whereSql = req.filters?.length
      ? buildWhereInline(req.filters, meta.cols)
      : ''
    const baseFrom = whereSql ? `${tid} WHERE ${whereSql}` : tid

    const aggSql = `
      SELECT
        COUNT(*)::BIGINT AS total,
        COUNT(DISTINCT ${distExpr})::BIGINT AS dist,
        SUM(CASE WHEN (${nullExpr}) THEN 1 ELSE 0 END)::BIGINT AS nulls
      FROM ${baseFrom}
    `
    // Stable aliases so we can read each key value back out by index.
    const aliases = req.cols.map((_, i) => `k${i}`)
    const selectKeys = cs.map((c, i) => `${c} AS ${aliases[i]}`).join(', ')
    const sampleWhere = whereSql
      ? `WHERE (${whereSql}) AND (${notNullExpr})`
      : `WHERE ${notNullExpr}`
    const sampleSql = `
      SELECT ${selectKeys}, COUNT(*)::BIGINT AS n
      FROM ${tid}
      ${sampleWhere}
      GROUP BY ${cList}
      HAVING COUNT(*) > 1
      ORDER BY n DESC, ${cList}
      LIMIT 5
    `

    const [aggReader, sampleReader] = await Promise.all([
      this.metaConn.runAndReadAll(aggSql),
      this.readConn.runAndReadAll(sampleSql),
    ])
    const agg = aggReader.getRowObjects()[0] as {
      total: bigint | number
      dist: bigint | number
      nulls: bigint | number
    }
    const samples = sampleReader.getRowObjectsJson() as Array<Record<string, unknown> & { n: bigint | number }>
    return {
      total: Number(agg.total),
      distinct: Number(agg.dist),
      nullCount: Number(agg.nulls),
      examples: samples.map((s) => ({
        keys: aliases.map((a) => s[a]),
        count: Number(s.n),
      })),
    }
  }

  async joinFiles(req: {
    baseId: string
    rightId: string
    keys: JoinKey[]
    rightFilters?: Filter[]
  }): Promise<OpenFileResult> {
    const base = this.tables.get(req.baseId)
    const right = this.tables.get(req.rightId)
    if (!base) throw new Error(`Unknown baseId: ${req.baseId}`)
    if (!right) throw new Error(`Unknown rightId: ${req.rightId}`)
    if (req.keys.length === 0) throw new Error('joinFiles: no join keys')
    for (const k of req.keys) {
      if (!base.cols.has(k.left)) throw new Error(`Unknown left column: ${k.left}`)
      if (!right.cols.has(k.right)) throw new Error(`Unknown right column: ${k.right}`)
    }

    const customId = `t_${++this.idCounter}_join`
    const lid = quoteIdent(req.baseId)
    const rid = quoteIdent(req.rightId)
    // Right columns get aliased to "t2.<name>" — quoted, so the dot is purely
    // a label. Includes the right-side join keys for transparency.
    const rightSelects = right.schema
      .map((c) => `b.${quoteIdent(c.name)} AS ${quoteIdent('t2.' + c.name)}`)
      .join(', ')
    // Composite-key dedupe: PARTITION BY all right keys (in pair order) so
    // the QUALIFY picks one row per (k1, k2, ...) tuple. ON joins on the
    // same pairs combined with AND.
    const partitionBy = req.keys.map((k) => quoteIdent(k.right)).join(', ')
    const onClauses = req.keys
      .map((k) => `a.${quoteIdent(k.left)} = b.${quoteIdent(k.right)}`)
      .join(' AND ')
    // Pre-filter the right side, then dedup. Keeps the base table's row
    // count intact — no multiplication when the right has duplicates; users
    // get the "first match" for each composite key. Filter literals are
    // inlined because CREATE VIEW won't preserve `?` parameter bindings.
    const rightWhere = req.rightFilters?.length
      ? buildWhereInline(req.rightFilters, right.cols)
      : ''
    const rightSubquery = rightWhere
      ? `SELECT * FROM ${rid} WHERE ${rightWhere} QUALIFY ROW_NUMBER() OVER (PARTITION BY ${partitionBy}) = 1`
      : `SELECT * FROM ${rid} QUALIFY ROW_NUMBER() OVER (PARTITION BY ${partitionBy}) = 1`
    const joinSql = `
      SELECT a.*, ${rightSelects}
      FROM ${lid} a
      LEFT JOIN (${rightSubquery}) b ON ${onClauses}
    `
    await this.metaConn.run(`CREATE OR REPLACE VIEW ${quoteIdent(customId)} AS (${joinSql})`)

    const descReader = await this.metaConn.runAndReadAll(`DESCRIBE ${quoteIdent(customId)}`)
    const descRows = descReader.getRowObjects() as Array<Record<string, unknown>>
    const schema: ColumnSchema[] = descRows.map((r) => ({
      name: String(r.column_name),
      type: String(r.column_type),
      nullable: String(r.null ?? 'YES').toUpperCase() === 'YES',
    }))
    const cntReader = await this.metaConn.runAndReadAll(
      `SELECT COUNT(*)::BIGINT AS n FROM ${quoteIdent(customId)}`,
    )
    const cntRow = cntReader.getRowObjects()[0] as { n: bigint | number }
    const rowCount = Number(cntRow.n)

    const colWidths = await this.computeColWidths(customId, schema)
    this.tables.set(customId, {
      path: base.path,
      kind: base.kind,
      cols: new Set(schema.map((c) => c.name)),
      schema,
      colWidths,
      baseId: req.baseId,
      // Tie the right-side view to the join view's lifetime — closing the
      // join (e.g. via "Reset to file" or opening another file) drops it too.
      dependentIds: [req.rightId],
    })
    this.setCachedCount(customId, [], rowCount)
    return { tableId: customId, path: base.path, kind: base.kind, schema, rowCount, colWidths }
  }

  async resetToBase(baseTableId: string): Promise<OpenFileResult> {
    const base = this.tables.get(baseTableId)
    if (!base) throw new Error(`Unknown baseTableId: ${baseTableId}`)
    let rowCount = this.getCachedCount(baseTableId, [])
    if (rowCount === undefined) {
      const cntReader = await this.metaConn.runAndReadAll(
        `SELECT COUNT(*)::BIGINT AS n FROM ${quoteIdent(baseTableId)}`,
      )
      const cntRow = cntReader.getRowObjects()[0] as { n: bigint | number }
      rowCount = Number(cntRow.n)
      this.setCachedCount(baseTableId, [], rowCount)
    }
    return {
      tableId: baseTableId,
      path: base.path,
      kind: base.kind,
      schema: base.schema,
      rowCount,
      colWidths: base.colWidths,
    }
  }

  async runSql(sql: string): Promise<{ columns: ColumnSchema[]; rows: Record<string, unknown>[] }> {
    const reader = await this.metaConn.runAndReadAll(sql)
    const rows = reader.getRowObjectsJson() as Record<string, unknown>[]
    const columns: ColumnSchema[] =
      rows.length > 0
        ? Object.keys(rows[0]!).map((name) => ({ name, type: 'VARCHAR', nullable: true }))
        : []
    return { columns, rows }
  }

  async closeTable(tableId: string): Promise<void> {
    const meta = this.tables.get(tableId)
    if (!meta) return
    // Cascade to dependents first so a join view's right-side view doesn't
    // outlive the only thing that referenced it.
    if (meta.dependentIds) {
      for (const dep of meta.dependentIds) {
        await this.closeTable(dep)
      }
    }
    // Evict first so an in-flight load sees the table is gone, then stop it.
    this.tables.delete(tableId)
    for (const job of [meta.loading, meta.statsJob]) {
      if (!job) continue
      job.cancelled = true
      try { job.conn.interrupt() } catch { /* ignore */ }
    }
    try {
      await this.metaConn.run(`DROP VIEW IF EXISTS ${quoteIdent(tableId)}`)
    } catch {
      /* view may already be gone; proceed to evict metadata */
    }
    if (meta.memId) {
      try { await this.metaConn.run(`DROP TABLE IF EXISTS ${quoteIdent(meta.memId)}`) } catch { /* ignore */ }
    }
    this.countCache.delete(tableId)
  }

  async cancel(_queryId: string): Promise<void> {
    const anyConn = this.readConn as unknown as { interrupt?: () => void }
    try {
      anyConn.interrupt?.()
    } catch {
      /* interrupt unsupported or no active query */
    }
  }

  async close(): Promise<void> {
    try { (this.readConn as unknown as { close?: () => void }).close?.() } catch { /* ignore */ }
    try { (this.metaConn as unknown as { close?: () => void }).close?.() } catch { /* ignore */ }
  }
}
