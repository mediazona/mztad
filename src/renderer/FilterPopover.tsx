import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ColumnSchema, ColumnStats, Filter } from '@shared/types'

type Op =
  | 'in' | 'notIn'
  | 'eq' | 'neq'
  | 'contains' | 'notContains' | 'startsWith' | 'endsWith'
  | 'regex' | 'notRegex'
  | 'gt' | 'gte' | 'lt' | 'lte' | 'between'
  | 'isNull' | 'notNull'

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

function isDateType(t: string): boolean {
  const up = t.toUpperCase()
  return up === 'DATE' || up.includes('TIME')
}

function opsForType(type: string, hasValueList: boolean): Op[] {
  const up = type.toUpperCase()
  const list: Op[] = hasValueList ? ['in', 'notIn'] : []
  if (up === 'BOOLEAN') return [...list, 'eq', 'neq', 'isNull', 'notNull']
  if (isNumericType(type) || isDateType(type)) {
    return [...list, 'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'between', 'isNull', 'notNull']
  }
  return [...list, 'eq', 'neq', 'contains', 'notContains', 'startsWith', 'endsWith', 'regex', 'notRegex', 'isNull', 'notNull']
}

type ListValue = string | number | boolean | null
// Stable identity for a value across the stats list and saved filters.
const valueKey = (v: ListValue): string => JSON.stringify(v)

function formatCount(n: number): string {
  return n.toLocaleString()
}

// One-line summary shown in the popover and the header tooltip.
export function statsSummary(stats: ColumnStats): string[] {
  const lines: string[] = []
  const total = stats.nonNull + stats.nulls
  const parts: string[] = []
  if (stats.distinct != null) parts.push(`${stats.distinctExact ? '' : '≈'}${formatCount(stats.distinct)} distinct`)
  if (stats.nulls > 0) {
    const pct = total > 0 ? (stats.nulls / total) * 100 : 0
    parts.push(`${formatCount(stats.nulls)} null (${pct < 0.1 ? '<0.1' : pct.toFixed(pct < 10 ? 1 : 0)}%)`)
  } else {
    parts.push('no nulls')
  }
  lines.push(parts.join(' · '))
  if (stats.min != null && stats.max != null) lines.push(`${stats.min} … ${stats.max}`)
  return lines
}

const OP_LABEL: Record<Op, string> = {
  in: 'is one of',
  notIn: 'is not one of',
  eq: 'is',
  neq: 'is not',
  contains: 'contains',
  notContains: "doesn't contain",
  startsWith: 'starts with',
  endsWith: 'ends with',
  regex: 'matches regex',
  notRegex: "doesn't match regex",
  gt: '>',
  gte: '≥',
  lt: '<',
  lte: '≤',
  between: 'between',
  isNull: 'is null',
  notNull: 'is not null',
}

function coerce(value: string, numeric: boolean): string | number {
  if (!numeric) return value
  const trimmed = value.trim()
  if (trimmed === '') return value
  const n = Number(trimmed)
  return Number.isFinite(n) ? n : value
}

interface Props {
  anchor: DOMRect
  colSchema: ColumnSchema
  // Background column stats; absent until computed.
  stats?: ColumnStats
  initial?: Filter
  onApply: (f: Filter) => void
  onHide: () => void
  onClose: () => void
}

type InitialState = {
  op: Op
  value: string
  value2: string
  caseSensitive: boolean
  picked: ListValue[]
}

// Reverse of the apply() switch: map an existing Filter back into popover
// state so clicking a chip reopens it with the same values prefilled.
function stateFromFilter(f: Filter, fallback: Op): InitialState {
  const s: InitialState = { op: fallback, value: '', value2: '', caseSensitive: false, picked: [] }
  switch (f.op) {
    case 'eq':
    case 'neq':
      s.op = f.op
      s.value = f.value == null ? '' : String(f.value)
      break
    case 'contains':
    case 'notContains':
    case 'startsWith':
    case 'endsWith':
    case 'regex':
    case 'notRegex':
      s.op = f.op
      s.value = f.value
      s.caseSensitive = !!f.caseSensitive
      break
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      s.op = f.op
      s.value = String(f.value)
      break
    case 'range':
      s.op = 'between'
      s.value = f.min == null ? '' : String(f.min)
      s.value2 = f.max == null ? '' : String(f.max)
      break
    case 'isNull':
    case 'notNull':
      s.op = f.op
      break
    case 'in':
    case 'notIn':
      s.op = f.op
      s.picked = f.values
      break
  }
  return s
}

export function FilterPopover({ anchor, colSchema, stats, initial, onApply, onHide, onClose }: Props) {
  const editingList = initial?.op === 'in' || initial?.op === 'notIn'
  const ops = opsForType(colSchema.type, !!stats?.topValues || editingList)
  const seed = initial ? stateFromFilter(initial, ops[0]!) : null
  const [op, setOp] = useState<Op>(seed?.op ?? ops[0]!)
  const [picked, setPicked] = useState<Set<string>>(
    () => new Set((seed?.picked ?? []).map(valueKey)),
  )
  const [listQuery, setListQuery] = useState('')
  const [value, setValue] = useState(seed?.value ?? '')
  const [value2, setValue2] = useState(seed?.value2 ?? '')
  const [caseSensitive, setCaseSensitive] = useState(seed?.caseSensitive ?? false)
  const popRef = useRef<HTMLDivElement>(null)
  const numeric = isNumericType(colSchema.type)
  const isEditing = initial != null

  useEffect(() => {
    const onDocMouseDown = (e: MouseEvent) => {
      if (popRef.current && !popRef.current.contains(e.target as Node)) onClose()
    }
    const onEsc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('mousedown', onDocMouseDown)
    document.addEventListener('keydown', onEsc)
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown)
      document.removeEventListener('keydown', onEsc)
    }
  }, [onClose])

  const isList = op === 'in' || op === 'notIn'
  const needsValue = op !== 'isNull' && op !== 'notNull' && !isList

  // Value list: every distinct value with its count (stats), plus null, plus
  // any value of the filter being edited that the stats don't list.
  const listItems = useMemo(() => {
    const items: Array<{ value: ListValue; count?: number }> = (stats?.topValues ?? []).map((t) => ({
      value: t.value,
      count: t.count,
    }))
    if (stats && stats.nulls > 0) items.push({ value: null, count: stats.nulls })
    const known = new Set(items.map((i) => valueKey(i.value)))
    for (const v of seed?.picked ?? []) {
      if (!known.has(valueKey(v))) items.push({ value: v })
    }
    return items
    // seed comes from the initial filter, fixed for the popover's lifetime.
  }, [stats])
  const shownItems = listQuery.trim()
    ? listItems.filter((i) =>
        (i.value === null ? 'null' : String(i.value)).toLowerCase().includes(listQuery.trim().toLowerCase()),
      )
    : listItems
  const togglePicked = (v: ListValue) => {
    setPicked((prev) => {
      const next = new Set(prev)
      const k = valueKey(v)
      if (next.has(k)) next.delete(k)
      else next.add(k)
      return next
    })
  }
  const setAllShown = (on: boolean) => {
    setPicked((prev) => {
      const next = new Set(prev)
      for (const i of shownItems) {
        if (on) next.add(valueKey(i.value))
        else next.delete(valueKey(i.value))
      }
      return next
    })
  }
  const needsTwoValues = op === 'between'
  const isRegex = op === 'regex' || op === 'notRegex'
  const isStringLike =
    op === 'contains' || op === 'notContains' || op === 'startsWith' || op === 'endsWith' || isRegex

  const apply = () => {
    const col = colSchema.name
    let filter: Filter | null = null
    switch (op) {
      case 'in':
      case 'notIn': {
        const values = listItems.filter((i) => picked.has(valueKey(i.value))).map((i) => i.value)
        if (values.length === 0) return
        filter = { col, op, values }
        break
      }
      case 'eq':
      case 'neq': {
        const v: string | number | boolean | null =
          value === '' ? null : coerce(value, numeric)
        filter = { col, op, value: v }
        break
      }
      case 'contains':
      case 'notContains':
      case 'startsWith':
      case 'endsWith':
      case 'regex':
      case 'notRegex':
        if (value === '') return
        filter = { col, op, value, caseSensitive }
        break
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte':
        if (value === '') return
        filter = { col, op, value: coerce(value, numeric) }
        break
      case 'between':
        filter = {
          col,
          op: 'range',
          min: value === '' ? undefined : coerce(value, numeric),
          max: value2 === '' ? undefined : coerce(value2, numeric),
        }
        break
      case 'isNull':
      case 'notNull':
        filter = { col, op }
        break
    }
    if (filter) onApply(filter)
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') { e.preventDefault(); apply() }
  }

  const POP_W = isList ? 320 : 260
  const statLines = stats ? statsSummary(stats) : null
  const rangeHint = stats?.min != null && stats.max != null ? stats : null
  const top = anchor.bottom + 4
  const left = Math.max(4, Math.min(anchor.left, window.innerWidth - POP_W - 4))

  return createPortal(
    <div
      ref={popRef}
      className="filter-popover"
      style={{ top, left, width: POP_W }}
      onKeyDown={onKeyDown}
    >
      <div className="fp-header">
        <div className="fp-col" title={colSchema.name}>{colSchema.name}</div>
        <div className="fp-type">{colSchema.type}</div>
      </div>
      {statLines ? (
        <div className="fp-stats">
          {statLines.map((l, i) => <div key={i} title={l}>{l}</div>)}
        </div>
      ) : (
        <div className="fp-stats fp-stats-pending">computing column stats…</div>
      )}
      <select className="fp-op" value={op} onChange={(e) => setOp(e.target.value as Op)}>
        {ops.map((o) => <option key={o} value={o}>{OP_LABEL[o]}</option>)}
      </select>
      {needsValue && (
        <input
          autoFocus
          className="fp-value"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={
            needsTwoValues
              ? rangeHint ? `min (${rangeHint.min})` : 'min'
              : isRegex
                ? 'pattern (e.g. ^foo.*bar$)'
                : rangeHint && (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte' || op === 'eq' || op === 'neq')
                  ? `value (${rangeHint.min} … ${rangeHint.max})`
                  : 'value'
          }
          spellCheck={isRegex ? false : undefined}
        />
      )}
      {needsTwoValues && (
        <input
          className="fp-value"
          value={value2}
          onChange={(e) => setValue2(e.target.value)}
          placeholder={rangeHint ? `max (${rangeHint.max})` : 'max'}
        />
      )}
      {isList && (
        <div className="fp-list-wrap">
          {listItems.length > 8 && (
            <input
              autoFocus
              className="fp-value"
              value={listQuery}
              onChange={(e) => setListQuery(e.target.value)}
              placeholder={`search ${listItems.length} values`}
            />
          )}
          <div className="fp-list-tools">
            <button onClick={() => setAllShown(true)}>All</button>
            <button onClick={() => setAllShown(false)}>None</button>
            <span className="fp-list-count">{picked.size} selected</span>
          </div>
          <div className="fp-list">
            {shownItems.map((i) => {
              const k = valueKey(i.value)
              return (
                <label key={k} className="fp-list-item" title={i.value === null ? 'null' : String(i.value)}>
                  <input type="checkbox" checked={picked.has(k)} onChange={() => togglePicked(i.value)} />
                  <span className={`fp-list-value${i.value === null ? ' fp-list-null' : ''}`}>
                    {i.value === null ? 'null' : i.value === '' ? '(empty)' : String(i.value)}
                  </span>
                  {i.count != null && <span className="fp-list-n">{formatCount(i.count)}</span>}
                </label>
              )
            })}
            {shownItems.length === 0 && <div className="fp-list-empty">no values</div>}
          </div>
        </div>
      )}
      {isStringLike && (
        <label className="fp-case">
          <input
            type="checkbox"
            checked={caseSensitive}
            onChange={(e) => setCaseSensitive(e.target.checked)}
          />
          case-sensitive
        </label>
      )}
      <div className="fp-actions">
        <button onClick={onHide} className="fp-hide">Hide column</button>
        <div className="fp-actions-spacer" />
        <button onClick={onClose}>Cancel</button>
        <button className="fp-apply" onClick={apply}>{isEditing ? 'Update' : 'Apply'}</button>
      </div>
    </div>,
    document.body,
  )
}
