import type { ReactNode } from 'react'
import { useApi } from '../api'
import { PageHeader, PanelMessage } from '../components/ui'
import { countLabel } from '../format'
import type { ListResponse } from '../types'

type Column<T> = {
  header: string
  cell: (row: T) => ReactNode
  width?: string
  text?: (row: T) => string
}

type RowSelection<T extends { id: string }> = {
  selectedIds: ReadonlySet<string>
  selectedRows: T[]
  onChange: (rows: T[]) => void
}

export function RecordPage<T extends { id: string }>({
  title,
  description,
  path,
  singular,
  plural,
  empty,
  columns,
  banner,
  selection,
}: {
  title: string
  description: string
  path: string
  singular: string
  plural: string
  empty: string
  columns: Column<T>[]
  banner?: (reload: () => void) => ReactNode
  selection?: RowSelection<T>
}) {
  const query = useApi<ListResponse<T>>(path)
  const items = query.data?.items ?? []
  const fixed = columns.some((column) => column.width)
  const allSelected = items.length > 0 && items.every((row) => selection?.selectedIds.has(row.id))

  function updateSelection(nextIds: Set<string>) {
    if (!selection) return
    selection.onChange(items.filter((row) => nextIds.has(row.id)))
  }

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader title={title} description={description} />
      {banner?.(query.reload)}
      <p className="mb-3 text-sm text-muted">
        {query.loading ? 'Loading…' : countLabel(items.length, singular, plural)}
      </p>
      {query.error && (
        <PanelMessage title="These records could not be loaded." body={query.error} onRetry={query.reload} />
      )}
      {!query.error && (
        <div className="overflow-hidden rounded-xl border border-line bg-card">
          <div className={fixed ? '' : 'overflow-x-auto'}>
            <table className={`w-full text-left text-sm ${fixed ? 'table-fixed' : 'min-w-[640px]'}`}>
              <caption className="sr-only">{title}</caption>
              <thead className="bg-paper/70 text-muted">
                <tr>
                  {selection && (
                    <th scope="col" className="w-10 px-3 py-3">
                      <input
                        type="checkbox"
                        aria-label="Select all records"
                        checked={allSelected}
                        onChange={(event) => {
                          const next = new Set(selection.selectedIds)
                          for (const row of items) {
                            if (event.target.checked) next.add(row.id)
                            else next.delete(row.id)
                          }
                          updateSelection(next)
                        }}
                      />
                    </th>
                  )}
                  {columns.map((column) => (
                    <th key={column.header} scope="col" className={`px-4 py-3 font-medium ${column.width ?? ''}`}>
                      {column.header}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {!query.loading && items.length === 0 && (
                  <tr>
                    <td colSpan={columns.length + (selection ? 1 : 0)} className="px-4 py-10 text-sm leading-relaxed text-muted">
                      {empty}
                    </td>
                  </tr>
                )}
                {items.map((row) => (
                  <tr key={row.id} className="border-t border-line">
                    {selection && (
                      <td className="px-3 py-3 align-middle">
                        <input
                          type="checkbox"
                          aria-label={`Select ${row.id}`}
                          checked={selection.selectedIds.has(row.id)}
                          onChange={(event) => {
                            const next = new Set(selection.selectedIds)
                            if (event.target.checked) next.add(row.id)
                            else next.delete(row.id)
                            updateSelection(next)
                          }}
                        />
                      </td>
                    )}
                    {columns.map((column) => (
                      <td
                        key={column.header}
                        title={column.text?.(row)}
                        className={`px-4 py-3 align-middle text-ink ${fixed ? 'truncate' : ''}`}
                      >
                        {column.cell(row)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  )
}
