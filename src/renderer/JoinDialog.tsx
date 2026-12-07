import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ColumnSchema, DuplicateInfo, Filter, JoinKey, OpenFileResult } from '@shared/types'
import { FilterChips } from './FilterChips.js'
import { FilterPopover } from './FilterPopover.js'

interface Props {
  baseInfo: OpenFileResult
  onClose: () => void
  onJoin: (
    rightInfo: OpenFileResult,
    keys: JoinKey[],
    rightFilters: Filter[],
  ) => Promise<string | null>
}

interface RightFilterEdit {
  col: ColumnSchema
  anchor: DOMRect
  editIndex?: number
  initial?: Filter
}

function basenameOf(path: string): string {
  const sep = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return sep >= 0 ? path.slice(sep + 1) : path
}

function formatExampleValue(v: unknown): string {
  if (v === null || v === undefined) return '∅'
  if (typeof v === 'object') {
    try { return JSON.stringify(v) } catch { return String(v) }
  }
  return String(v)
}

function formatExampleKeys(keys: unknown[]): string {
  if (keys.length === 1) return formatExampleValue(keys[0])
  return `(${keys.map(formatExampleValue).join(', ')})`
}

function DupeSummary({ info, side }: { info: DuplicateInfo; side: 'left' | 'right' }) {
  const dupMessage =
    side === 'right'
      ? 'Duplicate keys — only the first match per key will be used.'
      : 'Duplicate keys — base rows are kept as-is.'
  return (
    <div className="join-dup-summary">
      <div className="join-dup-line">
        <span>{info.total.toLocaleString()} rows</span>
        <span> · </span>
        <span>{info.distinct.toLocaleString()} distinct</span>
        {info.nullCount > 0 && <><span> · </span><span>{info.nullCount.toLocaleString()} null</span></>}
      </div>
      {info.examples.length > 0 ? (
        <div className="join-dup-examples">
          <div className="join-dup-info">{dupMessage}</div>
          <ul>
            {info.examples.map((e, i) => (
              <li key={i}>
                <code>{formatExampleKeys(e.keys)}</code>
                <span className="join-dup-count"> × {e.count}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <div className="join-dup-ok">No duplicate keys.</div>
      )}
    </div>
  )
}

export function JoinDialog({ baseInfo, onClose, onJoin }: Props) {
  const [rightInfo, setRightInfo] = useState<OpenFileResult | null>(null)
  const [opening, setOpening] = useState(false)
  const [openErr, setOpenErr] = useState<string | null>(null)
  // Composite key support: each row pairs a left column to a right column.
  // Start with one empty pair seeded with the first base column.
  const [keys, setKeys] = useState<JoinKey[]>([
    { left: baseInfo.schema[0]?.name ?? '', right: '' },
  ])
  const [rightFilters, setRightFilters] = useState<Filter[]>([])
  const [editingRight, setEditingRight] = useState<RightFilterEdit | null>(null)
  const addBtnRef = useRef<HTMLSelectElement>(null)
  const [leftDup, setLeftDup] = useState<DuplicateInfo | null>(null)
  const [rightDup, setRightDup] = useState<DuplicateInfo | null>(null)
  const [checking, setChecking] = useState(false)
  const [joining, setJoining] = useState(false)
  const [joinErr, setJoinErr] = useState<string | null>(null)
  const joined = useRef(false)

  const validKeys = keys.filter((k) => k.left && k.right)
  // Stable signature so the dup-check effect doesn't re-fire on every render
  // when validKeys is recomputed in-place.
  const validKeysSig = JSON.stringify(validKeys)

  // Ensure we close the right table view if the user cancels the dialog.
  useEffect(() => {
    return () => {
      if (rightInfo && !joined.current) {
        void window.api.closeTable(rightInfo.tableId)
      }
    }
  }, [rightInfo])

  const acceptOpenedRight = useCallback((info: OpenFileResult) => {
    setRightInfo(info)
    // Seed the first empty pair's right column so the user has a working
    // default; otherwise leave the row alone (e.g. user has already typed
    // something and is reopening another file).
    setKeys((prev) => {
      const first = info.schema[0]?.name ?? ''
      return prev.map((k, i) => (i === 0 && !k.right ? { ...k, right: first } : k))
    })
    setLeftDup(null)
    setRightDup(null)
  }, [])

  const pickFile = useCallback(async () => {
    setOpenErr(null)
    const path = await window.api.pickDataFile()
    if (!path) return
    setOpening(true)
    try {
      const info = await window.api.openFile(path)
      acceptOpenedRight(info)
    } catch (e) {
      setOpenErr(e instanceof Error ? e.message : String(e))
    } finally {
      setOpening(false)
    }
  }, [acceptOpenedRight])

  const onDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault()
    const f = e.dataTransfer?.files?.[0]
    if (!f) return
    const path = window.api.pathForFile(f)
    if (!path) return
    setOpenErr(null)
    setOpening(true)
    try {
      const info = await window.api.openFile(path)
      acceptOpenedRight(info)
    } catch (err) {
      setOpenErr(err instanceof Error ? err.message : String(err))
    } finally {
      setOpening(false)
    }
  }, [acceptOpenedRight])

  // Recheck duplicates whenever the key set or right-side filters change.
  // Distinctness is over the composite tuple of all paired columns so the
  // counts reflect what will actually drive the join. The right side's
  // check uses the post-filter view so example duplicates match what'll be
  // joined.
  useEffect(() => {
    if (!rightInfo) return
    if (validKeys.length === 0) {
      setLeftDup(null)
      setRightDup(null)
      return
    }
    let cancelled = false
    setChecking(true)
    Promise.all([
      window.api.getDuplicates({
        tableId: baseInfo.tableId,
        cols: validKeys.map((k) => k.left),
      }),
      window.api.getDuplicates({
        tableId: rightInfo.tableId,
        cols: validKeys.map((k) => k.right),
        filters: rightFilters.length > 0 ? rightFilters : undefined,
      }),
    ])
      .then(([l, r]) => {
        if (cancelled) return
        setLeftDup(l)
        setRightDup(r)
      })
      .catch((err) => {
        if (cancelled) return
        setJoinErr(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (!cancelled) setChecking(false)
      })
    return () => { cancelled = true }
    // validKeysSig captures the structure of validKeys without re-firing the
    // effect on every parent re-render that recreates the array reference.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseInfo.tableId, rightInfo, validKeysSig, rightFilters])

  const runJoin = async () => {
    if (!rightInfo || validKeys.length === 0) return
    setJoinErr(null)
    setJoining(true)
    try {
      const err = await onJoin(rightInfo, validKeys, rightFilters)
      if (err) {
        setJoinErr(err)
      } else {
        joined.current = true
        onClose()
      }
    } finally {
      setJoining(false)
    }
  }

  const updateKey = (i: number, side: 'left' | 'right', value: string) => {
    setKeys((prev) => prev.map((k, idx) => (idx === i ? { ...k, [side]: value } : k)))
  }
  const addKey = () => {
    setKeys((prev) => [...prev, { left: '', right: '' }])
  }
  const removeKey = (i: number) => {
    setKeys((prev) => prev.filter((_, idx) => idx !== i))
  }

  const baseName = basenameOf(baseInfo.path)
  const rightName = rightInfo ? basenameOf(rightInfo.path) : null
  const canJoin = !!rightInfo && validKeys.length > 0 && !joining && !checking

  const onPickColumnToFilter = (e: React.ChangeEvent<HTMLSelectElement>) => {
    if (!rightInfo) return
    const colName = e.target.value
    if (!colName) return
    const col = rightInfo.schema.find((c) => c.name === colName)
    e.target.value = '' // reset so picking the same column again still triggers
    if (!col) return
    const anchor = (e.target as HTMLElement).getBoundingClientRect()
    setEditingRight({ col, anchor })
  }
  const onEditFilterChip = (index: number, anchor: DOMRect) => {
    if (!rightInfo) return
    const f = rightFilters[index]
    if (!f) return
    const col = rightInfo.schema.find((c) => c.name === f.col)
    if (!col) return
    setEditingRight({ col, anchor, editIndex: index, initial: f })
  }
  const onRemoveFilter = (index: number) => {
    setRightFilters((prev) => prev.filter((_, i) => i !== index))
    setEditingRight(null)
  }
  const onClearFilters = () => {
    setRightFilters([])
    setEditingRight(null)
  }

  return createPortal(
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="join-modal"
        onClick={(e) => e.stopPropagation()}
        onDragOver={(e) => e.preventDefault()}
        onDrop={onDrop}
      >
        <div className="join-modal-header">
          <div className="join-modal-title">Join file</div>
          <button className="sql-modal-close" onClick={onClose} aria-label="Close">×</button>
        </div>
        <div className="join-modal-body">
          <div className="join-files">
            <div className="join-side">
              <div className="join-side-label">Left (base)</div>
              <div className="join-side-name" title={baseInfo.path}>{baseName}</div>
            </div>
            <div className="join-side">
              <div className="join-side-label">Right (t2)</div>
              {rightInfo ? (
                <>
                  <div className="join-side-name" title={rightInfo.path}>{rightName}</div>
                  <div className="join-filters">
                    <div className="join-filters-label">
                      Pre-filter t2
                      {rightFilters.length > 0 && (
                        <span className="join-filters-count"> · {rightFilters.length}</span>
                      )}
                    </div>
                    <FilterChips
                      filters={rightFilters}
                      onRemove={onRemoveFilter}
                      onClear={onClearFilters}
                      onEdit={onEditFilterChip}
                    />
                    <select
                      ref={addBtnRef}
                      className="join-add-filter"
                      value=""
                      onChange={onPickColumnToFilter}
                    >
                      <option value="" disabled>+ Add filter on column…</option>
                      {rightInfo.schema.map((c) => (
                        <option key={c.name} value={c.name}>{c.name}</option>
                      ))}
                    </select>
                  </div>
                </>
              ) : (
                <div className="join-pick">
                  <button onClick={() => void pickFile()} disabled={opening} className="tb-btn">
                    {opening ? 'Opening…' : 'Pick file…'}
                  </button>
                  <div className="join-pick-hint">or drop a file here</div>
                  {openErr && <div className="join-error">{openErr}</div>}
                </div>
              )}
            </div>
          </div>

          {rightInfo && (
            <div className="join-keys">
              <div className="join-keys-label">Join on</div>
              {keys.map((k, i) => (
                <div key={i} className="join-key-row">
                  <select
                    className="join-key-select"
                    value={k.left}
                    onChange={(e) => updateKey(i, 'left', e.target.value)}
                  >
                    <option value="" disabled>left column…</option>
                    {baseInfo.schema.map((c) => (
                      <option key={c.name} value={c.name}>{c.name}</option>
                    ))}
                  </select>
                  <span className="join-key-eq">=</span>
                  <select
                    className="join-key-select"
                    value={k.right}
                    onChange={(e) => updateKey(i, 'right', e.target.value)}
                  >
                    <option value="" disabled>right column…</option>
                    {rightInfo.schema.map((c) => (
                      <option key={c.name} value={c.name}>{c.name}</option>
                    ))}
                  </select>
                  <button
                    className="join-key-remove"
                    onClick={() => removeKey(i)}
                    disabled={keys.length === 1}
                    title={keys.length === 1 ? 'At least one key is required' : 'Remove this key'}
                    aria-label="Remove key"
                  >×</button>
                </div>
              ))}
              <button className="join-add-key" onClick={addKey}>+ Add key</button>
            </div>
          )}

          {rightInfo && validKeys.length > 0 && (leftDup || rightDup) && (
            <div className="join-dups-row">
              <div className="join-dups-cell">
                <div className="join-side-label">Left dups</div>
                {leftDup && <DupeSummary info={leftDup} side="left" />}
              </div>
              <div className="join-dups-cell">
                <div className="join-side-label">Right dups</div>
                {rightDup && <DupeSummary info={rightDup} side="right" />}
              </div>
            </div>
          )}
        </div>
        {joinErr && <div className="join-error">{joinErr}</div>}
        <div className="join-modal-footer">
          <span className="join-hint">
            New columns named <code>t2.&lt;name&gt;</code>. Base row count preserved — duplicates on the right take first match.
          </span>
          <div className="sql-modal-spacer" />
          <button onClick={onClose}>Cancel</button>
          <button className="fp-apply" onClick={() => void runJoin()} disabled={!canJoin}>
            {joining ? 'Joining…' : 'Join'}
          </button>
        </div>
      </div>
      {editingRight && (
        <FilterPopover
          key={editingRight.editIndex ?? `new-${editingRight.col.name}`}
          anchor={editingRight.anchor}
          colSchema={editingRight.col}
          initial={editingRight.initial}
          onApply={(f) => {
            if (editingRight.editIndex != null) {
              const idx = editingRight.editIndex
              setRightFilters((prev) => prev.map((x, i) => (i === idx ? f : x)))
            } else {
              setRightFilters((prev) => [...prev, f])
            }
            setEditingRight(null)
          }}
          onHide={() => setEditingRight(null)}
          onClose={() => setEditingRight(null)}
        />
      )}
    </div>,
    document.body,
  )
}
