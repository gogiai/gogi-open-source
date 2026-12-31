import type { GogiSnapshot } from './gogiClient'

export type BookStats = {
  equity: string
  dayPnl: string
  unrealized: string
  positions: string
  orders: string
  buyingPower: string
  broker: string
  connected: boolean
}

const EMPTY: BookStats = {
  equity: '—',
  dayPnl: '—',
  unrealized: '—',
  positions: '—',
  orders: '—',
  buyingPower: '—',
  broker: 'Gogi MCP',
  connected: false,
}

export type BrokerChoice = {
  id: string
  label: string
  paper: boolean
  allowed: boolean
}

export function orderCap(feed: GogiSnapshot[]): number | null {
  return numberOf(payload(feed, 'get_policy')?.max_order_size)
}

export function parseBrokers(feed: GogiSnapshot[]): BrokerChoice[] {
  const data = payload(feed, 'list_brokers')
  return asArray(data?.brokers).flatMap((row) => {
    const item = asRecord(row)
    const id = idOf(item?.use_as_broker_account_id) ?? idOf(item?.id)
    if (id == null || !item) return []
    const label = typeof item.display_label === 'string' ? item.display_label : `${item.broker ?? 'Broker'} ${id}`
    const paper = item.is_paper === true || item.environment === 'paper/demo'
    return [{ id, label, paper, allowed: item.allowed_by_policy === true }]
  })
}

export type OpenPosition = {
  /** Stable key when TradeLocker returns multiple tickets on the same symbol/side. */
  id: string
  symbol: string
  side: string
  qty: number
  price: number | null
  entry: number | null
  value: number | null
  pnl: number | null
  dayPnl: number | null
  brokerId: string
  label: string
}

export function maskBroker(label: string): string {
  return label.replace(/\s*\([^)]*\d[^)]*\)\s*$/g, '').trim()
}

export function policyBrokers(feed: GogiSnapshot[]): BrokerChoice[] {
  return parseBrokers(feed).filter((account) => account.allowed).map((account) => ({ ...account, label: maskBroker(account.label) }))
}

export function openPositions(feed: GogiSnapshot[]): OpenPosition[] {
  const labels = new Map(policyBrokers(feed).map((account) => [account.id, account.label]))
  const seen = new Set<string>()
  const rows: OpenPosition[] = []
  let index = 0
  for (const row of asArray(payload(feed, 'get_positions')?.positions)) {
    const item = asRecord(row)
    const brokerId = idOf(item?.broker_account_id)
    if (!item || brokerId == null) continue
    const qty = numberOf(item.qty)
    if (qty == null || qty === 0) continue
    const symbol = String(item.symbol ?? '').trim()
    if (!symbol) continue
    const side = normalizeSide(item.side, qty)
    const price = positiveNumber(item.current_price) ?? positiveNumber(item.price) ?? positiveNumber(item.last_price)
    const entry =
      positiveNumber(item.avg_entry_price) ??
      positiveNumber(item.average_entry_price) ??
      positiveNumber(item.entry_price) ??
      positiveNumber(item.avg_price) ??
      positiveNumber(item.average_price) ??
      positiveNumber(item.open_price)
    const value = numberOf(item.market_value) ?? numberOf(item.notional) ?? numberOf(item.position_value)
    const pnl = numberOf(item.unrealized_pl) ?? numberOf(item.unrealized_pnl) ?? numberOf(item.pnl)
    const dayPnl =
      numberOf(item.unrealized_intraday_pl) ?? numberOf(item.unrealized_day_pl) ?? numberOf(item.day_pnl)
    const ticketId =
      textId(item.position_id) ||
      textId(item.id) ||
      textId(item.ticket_id) ||
      textId(item.trade_id) ||
      `${brokerId}:${symbol}:${side}:${Math.abs(qty)}:${entry ?? ''}:${pnl ?? ''}:${index}`
    // Skip only byte-identical clones; keep every TradeLocker ticket on the same symbol/side.
    if (seen.has(ticketId)) continue
    seen.add(ticketId)
    index += 1
    rows.push({
      id: ticketId,
      symbol,
      side,
      qty: Math.abs(qty),
      price,
      entry,
      value: value != null && value !== 0 ? value : null,
      pnl,
      // TradeLocker often omits intraday; fall back to total unrealized for Day.
      dayPnl: dayPnl ?? pnl,
      brokerId,
      label: labels.get(brokerId) ?? `broker ${brokerId}`,
    })
  }
  return rows
}

function normalizeSide(raw: unknown, qty: number): string {
  const text = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (/short|sell/.test(text)) return 'short'
  if (/long|buy/.test(text)) return 'long'
  if (qty < 0) return 'short'
  return 'long'
}

function positiveNumber(value: unknown): number | null {
  const n = numberOf(value)
  return n != null && n > 0 ? n : null
}

function textId(value: unknown): string {
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

export function policyBrokerLabel(feed: GogiSnapshot[]): string {
  const choices = parseBrokers(feed)
  if (!choices.length) return '—'
  const allowed = choices.filter((account) => account.allowed)
  if (!allowed.length) return 'none enabled by policy'
  if (allowed.length === 1) return allowed[0].label
  return `${allowed.length} allowed`
}

/** Whether Gogi fills MCP trades without an in-app confirm click. null if policy not loaded. */
export function mcpAutoExecute(feed: GogiSnapshot[]): boolean | null {
  const policy = payload(feed, 'get_policy')
  if (!policy) return null
  return policy.mcp_require_confirm === false
}

export function policyLines(feed: GogiSnapshot[]): Array<{ label: string; value: string }> | null {
  const policy = payload(feed, 'get_policy')
  if (!policy) return null
  const pro = asRecord(policy.pro_tools)
  const algo = asRecord(pro?.algo_creation)
  const backtest = asRecord(pro?.run_backtest)
  const auto = mcpAutoExecute(feed)
  return [
    { label: 'Active', value: yesNo(policy.is_active) },
    {
      label: 'MCP / Agent API mode',
      value: auto === true ? 'Allow MCP auto-execute' : auto === false ? 'Require in-app confirm' : '—',
    },
    { label: 'Max order', value: money(numberOf(policy.max_order_size), false) },
    { label: 'Max daily loss', value: money(numberOf(policy.max_daily_loss), false) },
    { label: 'Max capital', value: money(numberOf(policy.max_total_capital), false) },
    { label: 'AI trading power', value: money(numberOf(policy.total_ai_trading_power_usd), false) },
    { label: 'Side', value: textOf(policy.allowed_side) },
    { label: 'Days', value: listOf(policy.allowed_days) },
    { label: 'Hours', value: `${textOf(policy.trading_hours_start)}–${textOf(policy.trading_hours_end)} ${textOf(policy.timezone)}` },
    { label: 'Symbols', value: listOf(policy.allowed_symbols) },
    { label: 'Asset classes', value: listOf(policy.allowed_asset_classes) },
    { label: 'Accounts', value: listOf(policy.allowed_accounts) },
    ...brokerLimitLines(feed),
    ...assetClassLimitLines(policy),
    { label: 'Tools', value: listOf(policy.enabled_tools) },
    { label: 'Algo creation', value: proState(algo) },
    { label: 'Backtests', value: proState(backtest) },
    { label: 'Updated', value: textOf(policy.updated_at) },
  ]
}

/** Per-broker caps from get_policy.broker_limits (masked labels only). */
export function brokerLimitLines(feed: GogiSnapshot[]): Array<{ label: string; value: string }> {
  const policy = payload(feed, 'get_policy')
  const limits = asRecord(policy?.broker_limits)
  if (!limits) return []
  const labels = new Map(parseBrokers(feed).map((account) => [String(account.id), maskBroker(account.label)]))
  return Object.entries(limits).flatMap(([id, raw]) => {
    const row = asRecord(raw)
    if (!row) return []
    const name = labels.get(id) ?? `Broker •••••${id.slice(-4)}`
    const bits = [
      row.enabled === false ? 'disabled' : 'enabled',
      numberOf(row.max_order_size_usd) != null ? `max order ${money(numberOf(row.max_order_size_usd), false)}` : '',
      numberOf(row.max_capital_usd) != null ? `max capital ${money(numberOf(row.max_capital_usd), false)}` : '',
      numberOf(row.max_pct_equity) != null ? `max ${numberOf(row.max_pct_equity)}% equity` : '',
      typeof row.limit_mode === 'string' ? row.limit_mode : '',
    ].filter(Boolean)
    return [{ label: `Broker · ${name}`, value: bits.join(' · ') || '—' }]
  })
}

function assetClassLimitLines(policy: Record<string, unknown>): Array<{ label: string; value: string }> {
  const limits = asRecord(policy.asset_class_limits)
  if (!limits) return []
  return Object.entries(limits).flatMap(([name, raw]) => {
    const row = asRecord(raw)
    if (!row) return []
    const bits = [
      row.enabled === false ? 'disabled' : row.enabled === true ? 'enabled' : '',
      numberOf(row.max_order_size_usd) != null ? `max order ${money(numberOf(row.max_order_size_usd), false)}` : '',
      numberOf(row.max_capital_usd) != null ? `max capital ${money(numberOf(row.max_capital_usd), false)}` : '',
      numberOf(row.max_pct_equity) != null ? `max ${numberOf(row.max_pct_equity)}% equity` : '',
    ].filter(Boolean)
    if (!bits.length) return []
    return [{ label: `Class · ${name}`, value: bits.join(' · ') }]
  })
}

export function pendingTrades(feed: GogiSnapshot[]): Array<{
  id: string
  summary: string
  status: string
}> {
  const data = payload(feed, 'list_pending_trades')
  return asArray(data?.pending_trades).flatMap((row) => {
    const item = asRecord(row)
    if (!item) return []
    const id = textOf(item.pending_trade_id || item.id)
    if (id === '—') return []
    const side = textOf(item.side)
    const qty = textOf(item.quantity ?? item.qty)
    const symbol = textOf(item.symbol)
    const status = textOf(item.status)
    return [{ id, status, summary: `${side} ${qty} ${symbol}`.replace(/\s+/g, ' ').trim() }]
  })
}

export function marketView(text: string): { rows: Array<{ label: string; value: string }>; missing: string[] } | null {
  const data = asRecord(parseToolJson(text))
  const indicators = asRecord(data?.indicators)
  if (!data || !indicators) return null
  const rows = [
    ['Price', data.price],
    ['Change', data.change_percent ?? data.change],
    ['Volume', data.volume],
    ['Session', data.market_status ?? data.market_session],
    ['Timeframe', data.timeframe],
  ].flatMap(([label, value]) => (value == null || value === '' ? [] : [{ label: String(label), value: String(value) }]))
  const missing: string[] = []
  for (const [key, value] of Object.entries(indicators)) {
    if (value == null) {
      if (key.startsWith('ema_') || key.startsWith('stoch_') || key.startsWith('post_market')) missing.push(key)
      continue
    }
    if (typeof value === 'object') continue
    rows.push({ label: key, value: typeof value === 'number' ? String(Math.round(value * 100) / 100) : String(value) })
  }
  return { rows, missing }
}

export function portfolioHasAccountIds(feed: GogiSnapshot[]): boolean {
  const portfolio = payload(feed, 'get_portfolio')
  const accounts = asArray(portfolio?.broker_accounts)
  return accounts.some((account) => idOf(asRecord(account)?.broker_account_id) != null)
}

export function bookStats(feed: GogiSnapshot[], brokerIds: Array<number | string> = []): BookStats {
  const portfolio = payload(feed, 'get_portfolio')
  const positions = payload(feed, 'get_positions')
  const pending = payload(feed, 'list_pending_trades')
  if (!portfolio && !positions) return EMPTY

  const accounts = asArray(portfolio?.broker_accounts).filter((account) => {
    if (!brokerIds.length) return true
    const id = idOf(asRecord(account)?.broker_account_id)
    return id != null && brokerIds.map(String).includes(id)
  })
  const first = asRecord(accounts[0])
  const info = asRecord(first?.info)
  const equityValue: number | null = brokerIds.length
    ? accounts.reduce<number>((sum, account) => sum + (numberOf(asRecord(asRecord(account)?.info)?.equity) ?? 0), 0)
    : numberOf(portfolio?.total_portfolio_value_usd)
  let day = 0
  let haveDay = false
  for (const account of accounts) {
    const row = asRecord(asRecord(account)?.info)
    const equity = numberOf(row?.equity)
    const last = numberOf(row?.last_equity)
    if (equity != null && last != null) {
      day += equity - last
      haveDay = true
    }
  }
  const held = asArray(positions?.positions).filter((position) => {
    if (!brokerIds.length) return true
    const id = idOf(asRecord(position)?.broker_account_id)
    return id != null && brokerIds.map(String).includes(id)
  })
  const unrealized = held.reduce<number>((sum, row) => sum + (numberOf(asRecord(row)?.unrealized_pl) ?? 0), 0)
  const symbols = held
    .map((row) => asRecord(row)?.symbol)
    .filter((symbol): symbol is string => typeof symbol === 'string')
  const orders = asArray(pending?.pending_trades)
  const brokerName = typeof first?.broker === 'string' ? first.broker : 'Gogi'
  const environment = typeof first?.environment === 'string' ? first.environment : ''

  return {
    equity: money(equityValue, false),
    dayPnl: haveDay ? money(day, true) : '—',
    unrealized: held.length ? money(unrealized, true) : '—',
    positions: held.length ? `${held.length} · ${symbols.slice(0, 3).join(', ')}` : 'none',
    orders: pending ? String(orders.length) : '—',
    buyingPower: money(
      brokerIds.length
        ? accounts.reduce<number>((sum, account) => sum + (numberOf(asRecord(asRecord(account)?.info)?.buying_power) ?? 0), 0)
        : numberOf(info?.buying_power),
      false,
    ),
    broker: environment ? `${brokerName} ${environment}` : brokerName,
    connected: true,
  }
}

function payload(feed: GogiSnapshot[], tool: string): Record<string, unknown> | null {
  const snap = feed.find((item) => item.tool === tool && item.ok)
  if (!snap) return null
  const parsed = parseToolJson(snap.text)
  return asRecord(parsed)
}

function parseToolJson(text: string): unknown {
  try {
    const outer = JSON.parse(text) as { content?: Array<{ text?: string }> }
    const inner = outer.content?.[0]?.text
    if (typeof inner === 'string') {
      try {
        return JSON.parse(inner) as unknown
      } catch {
        return inner
      }
    }
    return outer
  } catch {
    return null
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function idOf(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'string' && value.trim()) return value.trim()
  return null
}

function numberOf(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value)
  return null
}

function yesNo(value: unknown): string {
  if (value === true) return 'yes'
  if (value === false) return 'no'
  return '—'
}

function textOf(value: unknown): string {
  if (typeof value === 'string' && value) return value
  if (typeof value === 'number') return String(value)
  return '—'
}

function listOf(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return 'none listed'
  return value.map((item) => String(item)).join(', ')
}

function proState(value: Record<string, unknown> | null): string {
  if (!value) return '—'
  if (value.ready === true) return 'ready'
  if (value.subscribed === true && value.enabled === false) return 'subscribed, not enabled'
  if (value.enabled === true) return 'enabled'
  return 'off'
}

function money(value: number | null, signed: boolean): string {
  if (value == null) return '—'
  const abs = Math.abs(value).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  if (!signed) return `$${abs}`
  if (value > 0) return `+$${abs}`
  if (value < 0) return `-$${abs}`
  return `$${abs}`
}
