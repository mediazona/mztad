import { useRef, useState } from 'react'
import type { IHeaderParams } from 'ag-grid-community'
import type { ColumnSchema, ColumnStats, Filter, Sort } from '@shared/types'
import { FilterPopover, statsSummary } from './FilterPopover.js'

export interface ColumnHeaderParams extends IHeaderParams {
  colSchema: ColumnSchema
  colStats?: ColumnStats
  onAddFilter: (f: Filter) => void
  onHideColumn: (col: string) => void
  onToggleSort: (col: string, multi: boolean) => void
  sorts: Sort[]
}

function FunnelIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M1.5 2.5h13a.5.5 0 0 1 .4.8l-4.9 6.2v3.8a.5.5 0 0 1-.3.5l-3 1.2a.5.5 0 0 1-.7-.5V9.5L1.1 3.3a.5.5 0 0 1 .4-.8z"
        fill="currentColor"
      />
    </svg>
  )
}

function CopyIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M5 1.5h7a1 1 0 0 1 1 1V11h-1.5V3H5V1.5zm-2 2h7a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1zm.5 1.5v8h6V5h-6z"
        fill="currentColor"
      />
    </svg>
  )
}

export function ColumnHeader(props: ColumnHeaderParams) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null)
  const [copied, setCopied] = useState(false)
  const iconRef = useRef<HTMLButtonElement>(null)
  const colName = props.colSchema.name
  const currentSort = props.sorts.find((s) => s.col === colName)?.dir ?? null

  const onSortClick = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    props.onToggleSort(colName, e.shiftKey)
  }

  const onCopyClick = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    void navigator.clipboard.writeText(colName).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 900)
    }).catch(() => {})
  }

  const onFilterClick = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (!iconRef.current) return
    if (anchor) setAnchor(null)
    else setAnchor(iconRef.current.getBoundingClientRect())
  }

  const sortArrow = currentSort === 'asc' ? '▲' : currentSort === 'desc' ? '▼' : ''

  return (
    <div className="col-header">
      <span
        className="col-header-name"
        onClick={onSortClick}
        title={[
          `${props.colSchema.name} : ${props.colSchema.type}`,
          ...(props.colStats ? statsSummary(props.colStats) : []),
        ].join('\n')}
      >
        {props.displayName}
      </span>
      {sortArrow && (
        <span className="col-header-sort" onClick={onSortClick}>{sortArrow}</span>
      )}
      <button
        className={`col-header-copy${copied ? ' col-header-copy-flash' : ''}`}
        onClick={onCopyClick}
        aria-label="Copy column name"
        title={copied ? 'Copied!' : 'Copy column name'}
      >
        <CopyIcon />
      </button>
      <button
        ref={iconRef}
        className="col-header-filter"
        onClick={onFilterClick}
        aria-label="Column menu"
        title="Column menu"
      >
        <FunnelIcon />
      </button>
      {anchor && (
        <FilterPopover
          anchor={anchor}
          colSchema={props.colSchema}
          stats={props.colStats}
          onApply={(f) => { props.onAddFilter(f); setAnchor(null) }}
          onHide={() => { props.onHideColumn(props.colSchema.name); setAnchor(null) }}
          onClose={() => setAnchor(null)}
        />
      )}
    </div>
  )
}
