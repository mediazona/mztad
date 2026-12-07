import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import 'ag-grid-community/styles/ag-grid.css'
import 'ag-grid-community/styles/ag-theme-quartz.css'
import type { FindMatchesResult, Filter, JoinKey, MemLoadState, OpenFileOptions, OpenFileResult, RetypedColumn, Sort, TableStats } from '@shared/types'
import { formatPageSql, quoteIdent } from '@shared/sqlBuilder'
import { FilterChips } from './FilterChips.js'
import { FilterPopover } from './FilterPopover.js'
import { Table } from './Table.js'
import { SearchBar } from './SearchBar.js'
import { ColumnsMenu } from './ColumnsMenu.js'
import { JoinDialog } from './JoinDialog.js'
import { SqlEditor } from './SqlEditor.js'
import { DetailPanel, type FocusedCell } from './DetailPanel.js'
import { K } from './keys.js'
import { useTheme } from './theme.js'

function retypeTooltip(r: RetypedColumn): string {
  const n = r.badCount.toLocaleString()
  return [
    `"${r.col}" looked like ${r.from} in the first rows, but ${n} value${r.badCount === 1 ? ' is' : 's are'} not a whole number further down` +
      (r.examples.length ? ` (e.g. ${r.examples.join(', ')})` : '') + '.',
    'Read as a number, such values would be silently rounded — possibly into another row\'s ID — so the column is shown as text, exactly as written in the file.',
    'Sorting on it is alphabetical. Click to show those rows.',
  ].join('\n\n')
}

export default function App() {
  const [baseInfo, setBaseInfo] = useState<OpenFileResult | null>(null)
  const [activeInfo, setActiveInfo] = useState<OpenFileResult | null>(null)
  const [filters, setFilters] = useState<Filter[]>([])
  const [sorts, setSorts] = useState<Sort[]>([])
  // Background in-memory load of the base file (see DuckDBService.loadIntoMemory).
  const [memLoad, setMemLoad] = useState<MemLoadState | undefined>(undefined)
  // Bumped when the data source changes under the same tableId in a way that
  // can reorder rows (in-memory load adds a rowid tiebreak to sorts), so the
  // grid refetches and search indexes are recomputed.
  const [dataVersion, setDataVersion] = useState(0)
  const sortsRef = useRef<Sort[]>([])
  sortsRef.current = sorts
  const baseTableIdRef = useRef<string | null>(null)
  const [rawSearch, setRawSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchFocusTrigger, setSearchFocusTrigger] = useState(0)
  const [matches, setMatches] = useState<FindMatchesResult>({ indexes: [], truncated: false })
  const [matchPos, setMatchPos] = useState(0)
  const [searchLoading, setSearchLoading] = useState(false)
  const [hiddenCols, setHiddenCols] = useState<Set<string>>(new Set())
  const [totalMatched, setTotalMatched] = useState<number | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<{ title: string; subtitle?: string } | null>(null)
  const [columnsMenuAnchor, setColumnsMenuAnchor] = useState<DOMRect | null>(null)
  const [sqlEditorOpen, setSqlEditorOpen] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [focusedCell, setFocusedCell] = useState<FocusedCell | null>(null)
  const dragDepth = useRef(0)
  const columnsBtnRef = useRef<HTMLButtonElement>(null)
  const { theme, resolved: resolvedTheme, cycle: cycleTheme } = useTheme()
  const [recents, setRecents] = useState<string[]>([])
  const [fileStale, setFileStale] = useState(false)
  const [editingFilter, setEditingFilter] = useState<{ index: number; anchor: DOMRect } | null>(null)
  const [permissivePrompt, setPermissivePrompt] = useState<{ path: string; message: string } | null>(null)
  const [joinOpen, setJoinOpen] = useState(false)
  // Background column stats per tableId (DuckDBService.getStats).
  const [statsById, setStatsById] = useState<Record<string, TableStats>>({})
  const statsRequested = useRef(new Set<string>())

  // Fetch recents while there's no file open (i.e., while the empty state is showing).
  useEffect(() => {
    if (activeInfo) return
    let cancelled = false
    window.api.getRecents().then((list) => { if (!cancelled) setRecents(list) }).catch(() => {})
    return () => { cancelled = true }
  }, [activeInfo])

  const clearRecents = useCallback(async () => {
    await window.api.clearRecents()
    setRecents([])
  }, [])

  const isCustom = !!(baseInfo && activeInfo && baseInfo.tableId !== activeInfo.tableId)

  // Debounce Cmd+F search (200ms) — avoids hammering DuckDB on every keystroke
  useEffect(() => {
    const handle = setTimeout(() => setDebouncedSearch(rawSearch), 200)
    return () => clearTimeout(handle)
  }, [rawSearch])

  // Fetch match indexes whenever the search, filters, sort, or table changes
  useEffect(() => {
    if (!activeInfo) return
    if (!debouncedSearch.trim()) {
      setMatches({ indexes: [], truncated: false })
      setMatchPos(0)
      setSearchLoading(false)
      return
    }
    let cancelled = false
    setSearchLoading(true)
    window.api
      .findMatches({
        tableId: activeInfo.tableId,
        filters,
        sorts,
        searchText: debouncedSearch,
      })
      .then((res) => {
        if (cancelled) return
        setMatches(res)
        setMatchPos(0)
        setSearchLoading(false)
        setError(null)
      })
      .catch((e) => {
        if (cancelled) return
        setSearchLoading(false)
        setMatches({ indexes: [], truncated: false })
        const msg = e instanceof Error ? e.message : String(e)
        setError(`Search failed: ${msg}`)
        console.error('findMatches failed', e)
      })
    return () => { cancelled = true }
  }, [activeInfo?.tableId, filters, sorts, debouncedSearch, dataVersion])

  const goNext = useCallback(() => {
    setMatchPos((p) => {
      const n = matches.indexes.length
      if (n === 0) return 0
      return (p + 1) % n
    })
  }, [matches.indexes.length])
  const goPrev = useCallback(() => {
    setMatchPos((p) => {
      const n = matches.indexes.length
      if (n === 0) return 0
      return (p - 1 + n) % n
    })
  }, [matches.indexes.length])

  const openPath = useCallback(async (
    filePath: string,
    opts: OpenFileOptions & { preserveState?: boolean } = {},
  ) => {
    const { preserveState = false, ...openOpts } = opts
    setError(null)
    setFileStale(false)
    setPermissivePrompt(null)
    const basename = filePath.split('/').pop() ?? filePath
    setBusy({
      title: `${preserveState ? 'Reloading' : 'Opening'} ${basename}`,
      subtitle: openOpts.permissive
        ? 'permissive mode — null padding & skip broken rows'
        : preserveState
          ? 'preserving filters & sorts…'
          : 'scanning schema & row count…',
    })
    // Snapshot view-state before kicking off the open so we can restore it
    // (filtered to whatever still exists on the new schema) on reload.
    const preserved = preserveState
      ? { filters, sorts, hiddenCols, rawSearch }
      : null
    const oldIds = new Set<string>()
    if (baseInfo) oldIds.add(baseInfo.tableId)
    if (activeInfo) oldIds.add(activeInfo.tableId)
    try {
      const info = await window.api.openFile(filePath, openOpts)
      setBaseInfo(info)
      baseTableIdRef.current = info.tableId
      setMemLoad(info.memLoad)
      setActiveInfo(info)
      if (preserved) {
        const cols = new Set(info.schema.map((c) => c.name))
        setFilters(preserved.filters.filter((f) => cols.has(f.col)))
        setSorts(preserved.sorts.filter((s) => cols.has(s.col)))
        setHiddenCols(new Set([...preserved.hiddenCols].filter((c) => cols.has(c))))
        setRawSearch(preserved.rawSearch)
        setDebouncedSearch(preserved.rawSearch)
      } else {
        setFilters([])
        setSorts([])
        setRawSearch('')
        setDebouncedSearch('')
        setSearchOpen(false)
        setHiddenCols(new Set())
      }
      setTotalMatched(info.rowCount)
      setEditingFilter(null)
      oldIds.delete(info.tableId)
      for (const id of oldIds) void window.api.closeTable(id)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      // For CSV/TSV, both the parallel and the deterministic-serial reads have
      // already been tried in the main process. If we still failed and we
      // weren't already in permissive mode, offer the user the more forgiving
      // open path rather than just dumping the error.
      const ext = filePath.split('.').pop()?.toLowerCase()
      const isCsvLike = ext === 'csv' || ext === 'tsv'
      if (!openOpts.permissive && isCsvLike) {
        setPermissivePrompt({ path: filePath, message: msg })
      } else {
        setError(msg)
      }
    } finally {
      setBusy(null)
    }
  }, [baseInfo, activeInfo, filters, sorts, hiddenCols, rawSearch])

  useEffect(() => {
    const off = window.api.onOpenFile((p) => void openPath(p))
    return off
  }, [openPath])

  useEffect(() => {
    const off = window.api.onFileChanged(() => setFileStale(true))
    return off
  }, [])

  // Fetch background stats for the open file and the active custom view.
  // When they arrive they carry exact column widths and, if the integer check
  // found values the type sniffer missed, a corrected schema.
  useEffect(() => {
    const ids = [baseInfo?.tableId, activeInfo?.tableId].filter((x): x is string => !!x)
    for (const id of ids) {
      if (statsRequested.current.has(id)) continue
      statsRequested.current.add(id)
      window.api.getStats(id).then((st) => {
        setStatsById((prev) => {
          const keep = new Set([baseTableIdRef.current, st.tableId])
          const next: Record<string, TableStats> = {}
          for (const [k, v] of Object.entries(prev)) if (keep.has(k)) next[k] = v
          next[st.tableId] = st
          return next
        })
        const patch = (info: OpenFileResult | null): OpenFileResult | null =>
          info && info.tableId === st.tableId
            ? { ...info, colWidths: st.colWidths, ...(st.schema ? { schema: st.schema } : {}) }
            : info
        setBaseInfo(patch)
        setActiveInfo(patch)
        // Column types changed: refetch rows and re-run search.
        if (st.schema) setDataVersion((v) => v + 1)
      }).catch(() => { /* table closed, or stats failed: the UI works without them */ })
    }
  }, [baseInfo?.tableId, activeInfo?.tableId])

  useEffect(() => {
    return window.api.onMemLoad((tableId, state) => {
      if (tableId !== baseTableIdRef.current) return
      setMemLoad(state)
      // Unsorted row order is identical before and after the load; only
      // sorted views (ties) can shift, so only then refetch and re-search.
      if (state.state === 'loaded' && sortsRef.current.length > 0) {
        setDataVersion((v) => v + 1)
      }
    })
  }, [])

  useEffect(() => {
    const onDragEnter = (e: DragEvent) => {
      e.preventDefault()
      dragDepth.current++
      if (dragDepth.current === 1) setDragOver(true)
    }
    const onDragLeave = (e: DragEvent) => {
      e.preventDefault()
      dragDepth.current = Math.max(0, dragDepth.current - 1)
      if (dragDepth.current === 0) setDragOver(false)
    }
    const onDragOver = (e: DragEvent) => { e.preventDefault() }
    const onDrop = (e: DragEvent) => {
      e.preventDefault()
      dragDepth.current = 0
      setDragOver(false)
      const f = e.dataTransfer?.files?.[0]
      if (!f) return
      const p = window.api.pathForFile(f)
      if (p) void openPath(p)
    }
    window.addEventListener('dragenter', onDragEnter)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('drop', onDrop)
    return () => {
      window.removeEventListener('dragenter', onDragEnter)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('drop', onDrop)
    }
  }, [openPath])

  // Cmd/Ctrl+F opens (or re-focuses) the search bar and selects its current text
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
        if (!activeInfo) return
        e.preventDefault()
        setSearchOpen(true)
        setSearchFocusTrigger((n) => n + 1)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [activeInfo])

  const addFilter = useCallback((f: Filter) => {
    setFilters((prev) => [...prev, f])
  }, [])
  const replaceFilter = useCallback((index: number, f: Filter) => {
    setFilters((prev) => prev.map((existing, i) => (i === index ? f : existing)))
  }, [])
  const toggleSort = useCallback((col: string, multi: boolean) => {
    setSorts((prev) => {
      const existing = prev.find((s) => s.col === col)
      const nextDir: 'asc' | 'desc' | null =
        !existing ? 'asc' :
        existing.dir === 'asc' ? 'desc' :
        null
      if (multi) {
        const others = prev.filter((s) => s.col !== col)
        return nextDir ? [...others, { col, dir: nextDir }] : others
      }
      return nextDir ? [{ col, dir: nextDir }] : []
    })
  }, [])
  const removeFilter = useCallback((i: number) => {
    setFilters((prev) => prev.filter((_, idx) => idx !== i))
    setEditingFilter(null)
  }, [])
  const clearFilters = useCallback(() => {
    setFilters([])
    setEditingFilter(null)
  }, [])

  const hideColumn = useCallback((col: string) => {
    setHiddenCols((prev) => {
      const next = new Set(prev)
      next.add(col)
      return next
    })
  }, [])
  const toggleColumn = useCallback((col: string) => {
    setHiddenCols((prev) => {
      const next = new Set(prev)
      if (next.has(col)) next.delete(col)
      else next.add(col)
      return next
    })
  }, [])
  const showAllColumns = useCallback(() => setHiddenCols(new Set()), [])

  const closeSearch = useCallback(() => {
    // Only hide the bar — preserve rawSearch/debouncedSearch so Cmd+F reopens
    // with the previous query pre-selected and matches still navigable.
    setSearchOpen(false)
  }, [])

  const onFocusCell = useCallback((col: string, value: unknown, rowIndex: number) => {
    setFocusedCell({ col, value, rowIndex })
  }, [])
  const openDetails = useCallback(() => setDetailsOpen(true), [])
  const closeDetails = useCallback(() => setDetailsOpen(false), [])

  const onColumnsClick = () => {
    if (!columnsBtnRef.current) return
    if (columnsMenuAnchor) setColumnsMenuAnchor(null)
    else setColumnsMenuAnchor(columnsBtnRef.current.getBoundingClientRect())
  }

  const currentSqlPreview = useMemo(() => {
    if (!activeInfo) return ''
    return formatPageSql(
      quoteIdent(activeInfo.tableId),
      filters,
      sorts,
      activeInfo.schema,
    )
  }, [activeInfo, filters, sorts])

  const matchSet = useMemo(() => new Set(matches.indexes), [matches.indexes])
  const currentMatchRowIndex =
    matches.indexes.length > 0 ? matches.indexes[matchPos] ?? null : null

  const runCustomSql = useCallback(async (sql: string): Promise<string | null> => {
    if (!baseInfo) return 'No file open'
    setBusy({ title: 'Running SQL', subtitle: 'building view & counting rows…' })
    const priorCustomId =
      activeInfo && activeInfo.tableId !== baseInfo.tableId ? activeInfo.tableId : null
    try {
      const info = await window.api.runSqlAsView(baseInfo.tableId, sql)
      setActiveInfo(info)
      setFilters([])
      setSorts([])
      setRawSearch('')
      setDebouncedSearch('')
      setHiddenCols(new Set())
      setTotalMatched(info.rowCount)
      setEditingFilter(null)
      if (priorCustomId && priorCustomId !== info.tableId) {
        void window.api.closeTable(priorCustomId)
      }
      return null
    } catch (e) {
      return e instanceof Error ? e.message : String(e)
    } finally {
      setBusy(null)
    }
  }, [baseInfo, activeInfo])

  const runJoin = useCallback(async (
    rightInfo: OpenFileResult,
    keys: JoinKey[],
    rightFilters: Filter[],
  ): Promise<string | null> => {
    if (!baseInfo) return 'No file open'
    if (keys.length === 0) return 'Pick at least one key column'
    const subtitle = keys.map((k) => `${k.left} = t2.${k.right}`).join(' AND ')
    setBusy({ title: 'Joining files', subtitle })
    // Always join against the original base file — never chain joins onto a
    // previous custom view. Any prior custom view is closed via the existing
    // priorCustomId path; its dependent right-side view goes with it.
    const priorCustomId =
      activeInfo && activeInfo.tableId !== baseInfo.tableId ? activeInfo.tableId : null
    try {
      const info = await window.api.joinFiles({
        baseId: baseInfo.tableId,
        rightId: rightInfo.tableId,
        keys,
        rightFilters: rightFilters.length > 0 ? rightFilters : undefined,
      })
      setActiveInfo(info)
      setFilters([])
      setSorts([])
      setRawSearch('')
      setDebouncedSearch('')
      setHiddenCols(new Set())
      setTotalMatched(info.rowCount)
      setEditingFilter(null)
      if (priorCustomId && priorCustomId !== info.tableId) {
        void window.api.closeTable(priorCustomId)
      }
      return null
    } catch (e) {
      return e instanceof Error ? e.message : String(e)
    } finally {
      setBusy(null)
    }
  }, [baseInfo, activeInfo])

  const resetToBase = useCallback(async () => {
    if (!baseInfo) return
    const priorCustomId =
      activeInfo && activeInfo.tableId !== baseInfo.tableId ? activeInfo.tableId : null
    try {
      const info = await window.api.resetToBase(baseInfo.tableId)
      setActiveInfo(info)
      setFilters([])
      setSorts([])
      setRawSearch('')
      setDebouncedSearch('')
      setHiddenCols(new Set())
      setTotalMatched(info.rowCount)
      setSqlEditorOpen(false)
      setEditingFilter(null)
      if (priorCustomId) void window.api.closeTable(priorCustomId)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [baseInfo, activeInfo])

  const permissivePromptEl = permissivePrompt && (
    <div className="modal-backdrop" onClick={() => setPermissivePrompt(null)}>
      <div
        className="permissive-modal"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <div className="permissive-modal-title">Couldn't open this file</div>
        <pre className="permissive-modal-error">{permissivePrompt.message}</pre>
        <div className="permissive-modal-explain">
          Try a permissive read? Missing values become NULL and unparseable rows are skipped.
        </div>
        <div className="permissive-modal-actions">
          <button onClick={() => setPermissivePrompt(null)}>Cancel</button>
          <button
            className="permissive-modal-confirm"
            onClick={() => {
              const path = permissivePrompt.path
              setPermissivePrompt(null)
              void openPath(path, { permissive: true })
            }}
          >
            Open with permissive read
          </button>
        </div>
      </div>
    </div>
  )

  if (!activeInfo || !baseInfo) {
    return (
      <div className="app">
        <div className={`empty-state ${dragOver ? 'drag-over' : ''}`}>
          <div style={{ fontSize: 18, fontWeight: 600 }}>mzTad</div>
          <div>Drop a Parquet, CSV, TSV, or JSON file here</div>
          <div style={{ fontSize: 11 }}>— or use File → Open… ({K.combo(K.mod, 'O')}) —</div>
          {error && <div style={{ color: '#ff6b6b', marginTop: 8 }}>{error}</div>}
          {recents.length > 0 && (
            <div className="recents">
              <div className="recents-header">
                <span>Recent</span>
                <button className="recents-clear" onClick={() => void clearRecents()}>Clear</button>
              </div>
              <ul className="recents-list">
                {recents.slice(0, 10).map((p) => {
                  const sep = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
                  const name = sep >= 0 ? p.slice(sep + 1) : p
                  const dir = sep >= 0 ? p.slice(0, sep) : ''
                  return (
                    <li key={p}>
                      <button
                        className="recents-item"
                        onClick={() => void openPath(p)}
                        title={p}
                      >
                        <span className="recents-name">{name}</span>
                        <span className="recents-dir">{dir}</span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            </div>
          )}
        </div>
        {busy && (
          <div className="loading-overlay">
            <div className="spinner" />
            <div className="loading-text">{busy.title}</div>
            {busy.subtitle && <div className="loading-sub">{busy.subtitle}</div>}
          </div>
        )}
        {permissivePromptEl}
      </div>
    )
  }

  const shownCount = totalMatched ?? activeInfo.rowCount
  const baseStats = statsById[baseInfo.tableId]
  const activeStats = statsById[activeInfo.tableId]
  const retyped = !isCustom ? baseStats?.retyped ?? [] : []
  // Rows of a re-typed column whose text isn't a whole number.
  const showRetypedRows = (col: string) => {
    const pattern = '^\\s*[-+]?[0-9]+(\\.0*)?\\s*$'
    setFilters((prev) => [
      ...prev,
      { col, op: 'notNull' },
      { col, op: 'notRegex', value: pattern, caseSensitive: true },
    ])
  }
  const visibleCols = activeInfo.schema.length - hiddenCols.size

  return (
    <div className="app">
      <div className="toolbar">
        <div className="file" title={baseInfo.path}>
          {baseInfo.path.split('/').pop()}
          {isCustom && <span className="custom-badge">custom SQL</span>}
        </div>
        <div className="stats">
          {shownCount.toLocaleString()}
          {filters.length > 0 && ` / ${activeInfo.rowCount.toLocaleString()}`} rows
          {' · '}
          {visibleCols}{hiddenCols.size > 0 && `/${activeInfo.schema.length}`} cols
          {' · '}
          {activeInfo.kind}
          {memLoad?.state === 'loading' && (
            <span
              className="mem-badge mem-badge-loading"
              title="Loading the file into memory in the background. Search will be faster once it finishes."
            >
              {' · '}loading into memory…
            </span>
          )}
          {(memLoad?.state === 'skipped' || memLoad?.state === 'failed') && (
            <span
              className="mem-badge"
              title={`Reading from disk (search is slower on big files). ${memLoad.reason ?? ''}`}
            >
              {' · '}on disk
            </span>
          )}
          {retyped.map((r) => (
            <span
              key={r.col}
              className="retype-badge"
              title={retypeTooltip(r)}
              onClick={() => showRetypedRows(r.col)}
            >
              {' · '}⚠ {r.col} shown as text
            </span>
          ))}
        </div>
        <div className="spacer" />
        {fileStale && (
          <button
            className="tb-btn tb-btn-stale"
            onClick={() => void openPath(baseInfo.path, { preserveState: true })}
            title="The file on disk has changed since it was opened — filters, sorts, and hidden columns will be kept"
          >
            File changed — Reload
          </button>
        )}
        {isCustom && (
          <button className="tb-btn" onClick={() => void resetToBase()}>Reset to file</button>
        )}
        <button ref={columnsBtnRef} className="tb-btn" onClick={onColumnsClick}>
          Columns{hiddenCols.size > 0 && ` (${hiddenCols.size} hidden)`}
        </button>
        <button
          className={`tb-btn${detailsOpen ? ' tb-btn-active' : ''}`}
          onClick={() => setDetailsOpen((v) => !v)}
        >
          Details
        </button>
        <button className="tb-btn" onClick={() => setJoinOpen(true)}>Join…</button>
        <button className="tb-btn" onClick={() => setSqlEditorOpen(true)}>SQL</button>
        <button
          className="tb-btn"
          onClick={cycleTheme}
          title={`Theme: ${theme} (click to cycle)`}
          aria-label="Toggle theme"
        >
          {theme === 'dark' ? '🌙' : theme === 'light' ? '☀' : '◐'}
        </button>
        {error && <div className="tb-error">{error}</div>}
      </div>
      {searchOpen && (
        <SearchBar
          value={rawSearch}
          onChange={setRawSearch}
          onClose={closeSearch}
          onNext={goNext}
          onPrev={goPrev}
          matchCount={matches.indexes.length}
          matchPos={matchPos}
          truncated={matches.truncated}
          loading={searchLoading}
          focusTrigger={searchFocusTrigger}
        />
      )}
      <FilterChips
        filters={filters}
        onRemove={removeFilter}
        onClear={clearFilters}
        onEdit={(index, anchor) => setEditingFilter({ index, anchor })}
      />
      <div className="grid-host">
        <Table
          tableId={activeInfo.tableId}
          schema={activeInfo.schema}
          colWidths={activeInfo.colWidths}
          colStats={activeStats?.columns}
          rowCount={activeInfo.rowCount}
          filters={filters}
          sorts={sorts}
          dataVersion={dataVersion}
          hiddenCols={hiddenCols}
          matchIndexes={matchSet}
          currentMatchIndex={currentMatchRowIndex}
          searchText={debouncedSearch}
          theme={resolvedTheme}
          onAddFilter={addFilter}
          onToggleSort={toggleSort}
          onTotalMatched={setTotalMatched}
          onHideColumn={hideColumn}
          onFocusCell={onFocusCell}
          onOpenDetails={openDetails}
        />
        {filters.length > 0 && totalMatched === 0 && (
          <div className="filter-empty">
            <div className="filter-empty-title">No rows match the current filters</div>
            <button className="tb-btn" onClick={clearFilters}>Clear filters</button>
          </div>
        )}
      </div>
      {detailsOpen && (
        <DetailPanel
          focusedCell={focusedCell}
          schema={activeInfo.schema}
          onClose={closeDetails}
        />
      )}
      <div className="hint">
        Click cell · Drag to select · {K.combo(K.shift, 'click')} range · {K.combo(K.mod, 'click')} toggle cell · # column for row · {K.combo(K.mod, 'C')} copy · {K.combo(K.mod, K.alt, 'C')} copy + headers · {K.combo(K.alt, 'click')} filter · {K.combo(K.mod, 'F')} find · Dbl-click details
      </div>
      {columnsMenuAnchor && (
        <ColumnsMenu
          anchor={columnsMenuAnchor}
          schema={activeInfo.schema}
          hiddenCols={hiddenCols}
          onToggle={toggleColumn}
          onShowAll={showAllColumns}
          onClose={() => setColumnsMenuAnchor(null)}
        />
      )}
      {editingFilter && (() => {
        const f = filters[editingFilter.index]
        if (!f) return null
        const schema = activeInfo.schema.find((c) => c.name === f.col)
        if (!schema) return null
        return (
          <FilterPopover
            key={editingFilter.index}
            anchor={editingFilter.anchor}
            colSchema={schema}
            stats={activeStats?.columns[f.col]}
            initial={f}
            onApply={(updated) => {
              replaceFilter(editingFilter.index, updated)
              setEditingFilter(null)
            }}
            onHide={() => {
              hideColumn(f.col)
              setEditingFilter(null)
            }}
            onClose={() => setEditingFilter(null)}
          />
        )
      })()}
      {sqlEditorOpen && (
        <SqlEditor
          initialSql={currentSqlPreview}
          isCustom={isCustom}
          onRun={runCustomSql}
          onReset={() => void resetToBase()}
          onClose={() => setSqlEditorOpen(false)}
        />
      )}
      {joinOpen && (
        <JoinDialog
          baseInfo={baseInfo}
          onClose={() => setJoinOpen(false)}
          onJoin={runJoin}
        />
      )}
      {busy && (
        <div className="loading-overlay">
          <div className="spinner" />
          <div className="loading-text">{busy.title}</div>
          {busy.subtitle && <div className="loading-sub">{busy.subtitle}</div>}
        </div>
      )}
      {permissivePromptEl}
    </div>
  )
}
