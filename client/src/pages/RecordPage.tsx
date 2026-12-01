import { type ReactNode, useEffect, useState } from 'react'
import { useApi } from '../api'
import { PAGE_SIZE, PageHeader, Pager, PanelMessage } from '../components/ui'
import { countLabel } from '../format'
import type { ListResponse } from '../types'

type Column<T> = {
  header: string
  cell: (row: T) => ReactNode
  width?: string
  text?: (row: T) => string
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
  searchPlaceholder,
  searchText,
}: {
  title: string
  description: string
  path: string
  singular: string
  plural: string
  empty: string
  columns: Column<T>[]
  banner?: (reload: () => void) => ReactNode
  searchPlaceholder?: string
  searchText?: (row: T) => (string | null | undefined)[]
}) {
  const [draft, setDraft] = useState('')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  const result = useApi<ListResponse<T>>(path)
  const all = result.data?.items ?? []
  const needle = query.trim().toLowerCase()
  const filtered =
    searchText && needle
      ? all.filter((row) =>
          searchText(row).some((value) => value != null && String(value).toLowerCase().includes(needle)),
        )
      : all
  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const current = Math.min(page, pageCount)
  const items = filtered.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE)
  const fixed = columns.some((column) => column.width)

  useEffect(() => {
    setPage(1)
  }, [path, query])

  function runSearch(event?: { preventDefault(): void }) {
    event?.preventDefault()
    setQuery(draft)
  }

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader title={title} description={description} />
      {banner?.(result.reload)}
      {searchText && (
        <form onSubmit={runSearch} className="mb-3 flex gap-2">
          <input
            type="search"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder={searchPlaceholder ?? `Search ${plural}…`}
            aria-label={`Search ${plural}`}
            className="min-w-0 flex-1 rounded-lg border border-line bg-card px-3 py-2.5 text-sm text-ink shadow-sm"
          />
          <button
            type="submit"
            className="shrink-0 rounded-lg bg-teal px-4 py-2.5 text-sm font-medium text-white"
          >
            Search
          </button>
        </form>
      )}
      <p className="mb-3 text-sm text-muted">
        {result.loading
          ? 'Loading…'
          : filtered.length === 0
            ? countLabel(0, singular, plural)
            : `${countLabel(filtered.length, singular, plural)}${
                needle && filtered.length !== all.length
                  ? ` of ${new Intl.NumberFormat().format(all.length)}`
                  : ''
              } · showing ${(current - 1) * PAGE_SIZE + 1}–${Math.min(current * PAGE_SIZE, filtered.length)}`}
      </p>
      {result.error && (
        <PanelMessage title="These records could not be loaded." body={result.error} onRetry={result.reload} />
      )}
      {!result.error && (
        <>
          <div className="overflow-hidden rounded-xl border border-line bg-card">
            <div className={fixed ? '' : 'overflow-x-auto'}>
              <table className={`w-full text-left text-sm ${fixed ? 'table-fixed' : 'min-w-[640px]'}`}>
                <caption className="sr-only">{title}</caption>
                <thead className="bg-paper/70 text-muted">
                  <tr>
                    {columns.map((column) => (
                      <th key={column.header} scope="col" className={`px-4 py-3 font-medium ${column.width ?? ''}`}>
                        {column.header}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {!result.loading && all.length === 0 && (
                    <tr>
                      <td colSpan={columns.length} className="px-4 py-10 text-sm leading-relaxed text-muted">
                        {empty}
                      </td>
                    </tr>
                  )}
                  {!result.loading && all.length > 0 && filtered.length === 0 && (
                    <tr>
                      <td colSpan={columns.length} className="px-4 py-10 text-sm leading-relaxed text-muted">
                        No {plural} match “{needle}”.
                      </td>
                    </tr>
                  )}
                  {items.map((row) => (
                    <tr key={row.id} className="border-t border-line">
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
          <Pager page={current} pageCount={pageCount} onChange={setPage} />
        </>
      )}
    </div>
  )
}
