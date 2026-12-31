import { useEffect, useState } from 'react'
import type { ChangeEvent } from 'react'
import { loadProviderHealth, type ProviderHealth } from './api'
import { callGogiTools } from './gogiClient'
import { GOGI_DATA_PAGE } from './gogiCatalog'
import { readGogiKey, type AgentRecord, type DataDoc } from './store'

export function ProviderDataPanel({ backendUrl }: { backendUrl?: string } = {}) {
  const [providers, setProviders] = useState<Record<string, ProviderHealth>>({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    let stop = false
    setLoading(true)
    setError('')

    void loadProviderHealth(backendUrl)
      .then((data) => {
        if (stop) return
        setProviders(data)
        setLoading(false)
      })
      .catch((err) => {
        if (stop) return
        setError(err.message || 'Failed to load health')
        setLoading(false)
      })

    return () => {
      stop = true
    }
  }, [backendUrl])

  if (loading) {
    return (
      <div className="desk-card">
        <p className="m-0 text-xs text-text-muted">Checking live provider streams…</p>
      </div>
    )
  }

  if (error) {
    return (
      <div className="desk-card" style={{ borderColor: 'rgba(245, 158, 11, 0.35)' }}>
        <span className="desk-section-title" style={{ color: '#fcd34d' }}>Provider Health</span>
        <p className="m-0 text-xs text-warning">{error}</p>
      </div>
    )
  }

  const keys = Object.keys(providers)

  return (
    <div className="flex flex-col gap-12">
      <div className="flex items-center justify-between">
        <div>
          <div className="desk-section-title">Live Stream Providers</div>
          <p className="m-0 mt-4 text-xs text-text-muted">WebSocket feed health across external sources.</p>
        </div>
        <span className="desk-pill">{keys.length} active</span>
      </div>

      {keys.length === 0 && (
        <div className="desk-card">
          <p className="m-0 text-xs text-text-muted">No providers currently active.</p>
        </div>
      )}

      <div className="flex flex-col gap-10">
        {keys.map((key) => {
          const data = providers[key]
          const isConnected = data.status === 'connected'
          const isZombie = data.status.includes('zombie')
          const pillTone = isConnected ? 'ok' : isZombie ? 'warn' : 'bad'
          const dotColor = isConnected ? '#22c55e' : isZombie ? '#f59e0b' : '#f43f5e'

          return (
            <article key={key} className="plugin-card">
              <header>
                <div className="flex items-center gap-8">
                  <span
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: '50%',
                      backgroundColor: dotColor,
                      flexShrink: 0,
                    }}
                  />
                  <h3 className="capitalize">{key}</h3>
                </div>
                <span className={`desk-pill ${pillTone}`}>
                  {isConnected ? 'Connected' : data.status}
                </span>
              </header>

              <div className="grid grid-cols-2 gap-10 pt-8 border-t border-border text-xs">
                <div className="flex justify-between gap-8">
                  <span className="text-text-muted">Messages</span>
                  <span className="font-mono tabular-nums">{data.messages_received.toLocaleString()}</span>
                </div>
                <div className="flex justify-between gap-8">
                  <span className="text-text-muted">Reconnects</span>
                  <span className="font-mono tabular-nums">{data.reconnects}</span>
                </div>
                <div className="flex justify-between gap-8">
                  <span className="text-text-muted">Last tick</span>
                  <span className="font-mono tabular-nums">
                    {data.seconds_since_last_tick != null ? `${data.seconds_since_last_tick}s ago` : 'Waiting'}
                  </span>
                </div>
                <div className="flex justify-between gap-8">
                  <span className="text-text-muted">Symbols</span>
                  <span className="font-mono truncate">{data.subscribed_symbols.join(', ') || 'None'}</span>
                </div>
              </div>
            </article>
          )
        })}
      </div>
    </div>
  )
}

export function MarketplacePanel({
  record,
  onChange,
}: {
  record: AgentRecord
  onChange: (next: AgentRecord) => void
}) {
  const [feeds, setFeeds] = useState<GogiFeed[]>([])
  const [feedError, setFeedError] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let stop = false
    const key = readGogiKey(record.id).trim()
    if (!key) {
      setFeeds([])
      setFeedError('Save a Gogi key on MCP to load the feeds attached to this agent.')
    } else {
      setFeedError('')
      void callGogiTools(key, [{ name: 'list_data_feeds', arguments: {} }]).then((rows) => {
        if (stop) return
        const row = rows[0]
        const parsed = parseFeeds(row?.text || '')
        if (!row?.ok && parsed.length === 0) setFeedError('Gogi did not return feeds for this agent.')
        else setFeeds(parsed)
      }).catch(() => {
        if (stop) return
        setFeedError('Gogi did not return feeds for this agent.')
      })
    }
    return () => { stop = true }
  }, [record.id, record.version])

  const uploads = record.docs.filter((doc) => doc.source === 'upload')
  const other = record.docs.filter((doc) => doc.source !== 'upload')
  const shownUploads = uploads.map((doc) => ({ id: doc.id, name: doc.title }))

  async function onUpload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setBusy(true)
    setNote('')
    try {
      const text = await file.text()
      if (!text.trim()) {
        setNote('That file is empty.')
        return
      }
      if (text.length > 200_000) {
        setNote('Keep the file under 200,000 characters.')
        return
      }
      const id = `file-${Date.now()}`
      const doc: DataDoc = {
        id,
        title: file.name,
        body: text.slice(0, 12000),
        source: 'upload',
        at: new Date().toISOString(),
      }
      onChange({
        ...record,
        docs: [doc, ...record.docs.filter((item) => item.id !== id && item.title !== file.name)],
        version: record.version + 1,
      })
      setNote(`${file.name} is saved locally. It was not uploaded to the agent engine.`)
    } catch (error) {
      setNote(error instanceof Error ? error.message : 'Upload failed.')
    } finally {
      setBusy(false)
    }
  }

  function onRemove(id: string) {
    setNote('')
    onChange({
      ...record,
      docs: record.docs.filter((doc) => doc.id !== id),
      version: record.version + 1,
    })
  }

  return (
    <div className="desk-card">
      <div className="desk-section-title">Marketplace</div>
      <p className="m-0 text-xs text-text-muted">Gogi feeds and files saved locally for {record.name}. The connected engine does not expose file-upload APIs.</p>

      <div className="flex flex-col gap-8">
        <div className="text-xs font-semibold">Gogi</div>
        {feedError && <p className="m-0 text-xs" style={{ color: '#fcd34d' }}>{feedError}</p>}
        {feeds.length === 0 && !feedError && <p className="m-0 text-xs text-text-muted">No Gogi feeds attached.</p>}
        {feeds.map((feed) => <FeedCard key={feed.id} feed={feed} />)}
      </div>

      <div className="flex flex-col gap-6">
        <div className="text-xs font-semibold">Attached files</div>
        {shownUploads.length === 0 && <p className="m-0 text-xs text-text-muted">No files uploaded for this agent.</p>}
        {shownUploads.map((file) => (
          <div key={file.id} className="flex items-center justify-between gap-8">
            <span className="text-xs truncate">{file.name}</span>
            <button type="button" className="desk-btn" onClick={() => onRemove(file.id)}>Remove</button>
          </div>
        ))}
        <label className="desk-btn desk-btn-primary w-fit cursor-pointer">
          {busy ? 'Uploading…' : 'Upload file'}
          <input className="hidden" type="file" accept=".txt,.md,.csv,.json,.log,text/plain" disabled={busy} onChange={(event) => void onUpload(event)} />
        </label>
        {note && <p className="m-0 text-xs text-text-secondary">{note}</p>}
      </div>

      {other.length > 0 && (
        <div className="flex flex-col gap-4">
          <div className="text-xs font-semibold">Other data</div>
          {other.map((doc) => <p key={doc.id} className="m-0 text-xs text-text-secondary">{doc.title}</p>)}
        </div>
      )}

      <a className="desk-pill-link w-fit" href={GOGI_DATA_PAGE} target="_blank" rel="noreferrer">
        Browse marketplace
      </a>
    </div>
  )
}

type GogiFeed = {
  id: string
  name: string
  type: string
  status: string
  cost: string
  usage: string
}

function parseFeeds(text: string): GogiFeed[] {
  const parsed = parseJsonBlock(text)
  const list = feedList(parsed)
  return list.flatMap((item, index) => {
    if (!item || typeof item !== 'object') return []
    const row = item as Record<string, unknown>
    const name = textOf(row.name)
    if (!name) return []
    return [{
      id: textOf(row.id) || `${name}-${index}`,
      name,
      type: textOf(row.type),
      status: textOf(row.status) || 'unknown',
      cost: textOf(row.cost),
      usage: textOf(row.usage_month),
    }]
  })
}

function feedList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (!value || typeof value !== 'object') return []
  for (const item of Object.values(value as Record<string, unknown>)) {
    if (Array.isArray(item) && item.some((row) => row && typeof row === 'object' && 'name' in (row as object))) return item
  }
  return []
}

function parseJsonBlock(text: string): unknown {
  const source = text.trim()
  if (!source) return null
  try {
    return JSON.parse(source) as unknown
  } catch {
    const start = source.indexOf('[')
    const end = source.lastIndexOf(']')
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(source.slice(start, end + 1)) as unknown
      } catch {
        return null
      }
    }
    return null
  }
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number') return String(value)
  return ''
}

function FeedCard({ feed }: { feed: GogiFeed }) {
  const status = feed.status.toLowerCase()
  const tone = status === 'active' || status === 'connected' ? 'ok' : status === 'inactive' || status === 'error' ? 'bad' : 'warn'
  const usage = feed.usage && feed.usage !== '—' ? feed.usage : ''
  return (
    <article className="plugin-card">
      <header>
        <div>
          <h3>{feed.name}</h3>
          {feed.type && <div className="text-xs text-text-muted">{feed.type}</div>}
        </div>
        <span className={`desk-pill ${tone}`}>{feed.status}</span>
      </header>
      <div className="grid grid-cols-2 gap-10 pt-8 border-t border-border text-xs">
        <div className="flex justify-between gap-8">
          <span className="text-text-muted">Cost</span>
          <span>{feed.cost || '—'}</span>
        </div>
        <div className="flex justify-between gap-8">
          <span className="text-text-muted">This month</span>
          <span className="font-mono tabular-nums">{usage || '—'}</span>
        </div>
      </div>
    </article>
  )
}
