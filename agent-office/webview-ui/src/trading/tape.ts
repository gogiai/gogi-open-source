import type { GogiSnapshot } from './gogiClient'
import { openPositions } from './book'

export const TAPE_LIMIT = 120

export const TAPE_INDICATOR_KEYS = [
  'rsi_14',
  'sma_50',
  'sma_200',
  'ema_9',
  'ema_21',
  'ema_20',
  'ema_50',
  'ema_200',
  'macd_line',
  'macd_signal',
  'macd_hist',
  'macd_bias',
  'macd_comparison',
  'adx_14',
  'stoch_k',
  'stoch_d',
] as const

export type TapeIndicators = Partial<Record<(typeof TAPE_INDICATOR_KEYS)[number], number | string>>

export type TapeRow = {
  at: string
  symbol: string
  timeframe: string
  price: number | null
  qty: number | null
  side: string | null
  unrealized: number | null
  indicators: TapeIndicators
  frames?: Record<string, TapeIndicators>
  chart?: string
  /** Session flag after a fresh quote is preferred over a CLOSED calendar label. */
  session?: string
}

export type WorkingRule = {
  field: string
  op: 'lte' | 'gte'
  value: number
  action: 'enter' | 'exit'
}

export type WorkingOrder = {
  symbol: string
  brokerId: number
  quantity: number
  side: 'long' | 'short'
  timeframe: string
  state: 'flat' | 'in' | 'sending'
  entry?: number
  target?: number
  stop?: number
  rules?: WorkingRule[]
  brokerOrderId?: string
  exitOrderId?: string
}

export function appendTape(current: TapeRow[] | undefined, row: TapeRow): TapeRow[] {
  return [row, ...(current ?? [])].slice(0, TAPE_LIMIT)
}

export function buildTapeRow(feed: GogiSnapshot[], symbol: string, timeframe: string): TapeRow {
  const market = snapshotJson(feed, 'get_market_data')
  const chart = snapshotJson(feed, 'analyze_chart_structure')
  const quote = gogiQuote(feed)
  const headline = quote.headline ?? firstNumber(market, ['price', 'last', 'close'])
  const chartPrice = firstNumber(chart, ['current_price', 'price'])
  const fresh = quoteIsFresh(textAt(market, 'last_updated'))
  // A just-pulled quote wins. The nested chart price is only a fallback when the headline is missing or stale.
  const price =
    headline != null && (fresh || quote.chart == null)
      ? headline
      : quote.chart ?? headline ?? chartPrice
  const frame = textAt(market, 'timeframe') ?? textAt(chart, 'timeframe') ?? timeframe
  const name = textAt(market, 'symbol') ?? symbol
  const positions = openPositions(feed)
  const held = positions.find((row) => normalizeSymbol(row.symbol) === normalizeSymbol(name))
  const chartFar = pricesFar(price, chartPrice) || pricesFar(price, quote.chart)
  const indicators = dropFarLevels(collectIndicators(market), price)
  const merged: TapeIndicators = { ...indicators }
  if (!chartFar) {
    const chartIndicators = dropFarLevels(collectIndicators(chart), price)
    for (const [key, value] of Object.entries(chartIndicators)) {
      if (merged[key as keyof TapeIndicators] == null) merged[key as keyof TapeIndicators] = value
    }
  }
  const frames = dropFarFrames(collectFrames(market), price)
  const status = textAt(market, 'market_status') ?? textAt(market, 'market_session') ?? ''
  const session =
    price != null && fresh && /closed/i.test(status)
      ? `quote live; Gogi session flag ${status} is the calendar, not a halt`
      : status || undefined
  const note = chartFar
    ? 'chart structure ignored; its price does not match the live quote'
    : chartNote(chart)
  return {
    at: new Date().toISOString(),
    symbol: name,
    timeframe: frame,
    price,
    qty: held?.qty ?? null,
    side: held?.side ?? null,
    unrealized: held?.pnl ?? null,
    indicators: merged,
    ...(frames && Object.keys(frames).length ? { frames } : {}),
    ...(note ? { chart: note } : {}),
    ...(session ? { session } : {}),
  }
}

function tapeClock(at: string): string {
  const parsed = Date.parse(at)
  if (!Number.isFinite(parsed)) return at.slice(11, 19) || at
  return new Date(parsed).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })
}

export function formatTapeLine(row: TapeRow): string {
  const bits = [
    tapeClock(row.at),
    row.symbol,
    row.timeframe,
    row.price == null ? 'no price' : String(round(row.price)),
  ]
  const filled = Object.entries(row.indicators).map(([key, value]) => `${key} ${typeof value === 'number' ? round(value) : value}`)
  if (filled.length) bits.push(filled.join(' · '))
  if (row.session) bits.push(row.session)
  if (row.qty != null) bits.push(`${row.side ?? 'pos'} ${row.qty}${row.unrealized != null ? ` pnl ${round(row.unrealized)}` : ''}`)
  if (row.chart) bits.push(row.chart)
  return bits.join(' · ')
}

export function formatOfficeLogs(logs: string[], limit = 36): string {
  if (!logs.length) return 'Office logs: empty. This is the Logs tab.'
  const lines = logs.slice(0, limit).map((line) => (line.length > 280 ? `${line.slice(0, 280)}…` : line))
  return `Office logs (newest first — this is the Logs tab; you can read it):\n${lines.join('\n')}`
}

/** Rewrite a tool body so a fresh quote is not described as closed, and a mismatched chart feed is dropped. */
export function reconcileToolText(name: string, text: string, livePrice: number | null): string {
  let data: Record<string, unknown>
  try {
    const parsed = JSON.parse(text) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return text
    data = parsed as Record<string, unknown>
  } catch {
    return text
  }
  if (name === 'get_market_data') {
    const price = firstNumber(data, ['price', 'last', 'close']) ?? livePrice
    const status = String(data.market_status ?? data.market_session ?? '')
    if (price != null && price > 0 && quoteIsFresh(textAt(data, 'last_updated')) && /closed/i.test(status)) {
      data.office_note = `Gogi session flag was ${status}. The quote is live, so treat this symbol as open. Do not say the market is closed.`
      data.market_status = 'QUOTE_LIVE'
    }
    return JSON.stringify(data)
  }
  if (name === 'analyze_chart_structure' && livePrice != null && livePrice > 0) {
    const chartPrice = firstNumber(data, ['current_price', 'price'])
    const levels = collectIndicators(data)
    const levelFar = Object.entries(levels).some(
      ([key, value]) => /^(ema_|sma_)/.test(key) && typeof value === 'number' && pricesFar(livePrice, value),
    )
    if (pricesFar(livePrice, chartPrice) || levelFar) {
      return JSON.stringify({
        office_note:
          'Chart-structure price and moving averages do not match the live quote. Ignore this feed for price and EMAs. Use get_market_data.',
        ignored_price: chartPrice,
        live_price: livePrice,
      })
    }
  }
  return text
}

export function priceFromMarketText(text: string): number | null {
  try {
    const parsed = JSON.parse(text) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return firstNumber(parsed as Record<string, unknown>, ['price', 'last', 'close'])
  } catch {
    return null
  }
}

export function formatTapeBlock(rows: TapeRow[], limit = 24): string {
  if (!rows.length) return 'Tape: empty'
  return `Tape (newest first):\n${rows.slice(0, limit).map(formatTapeLine).join('\n')}`
}

export function formatWorkingOrder(order: WorkingOrder | undefined): string {
  if (!order) return 'No saved plan.'
  const rules = (order.rules ?? [])
    .map((rule) => `${rule.action} when ${rule.field} ${rule.op} ${rule.value}`)
    .join('; ')
  const levels = [
    order.entry != null ? `entry ${order.entry}` : '',
    order.target != null ? `target ${order.target}` : '',
    order.stop != null ? `stop ${order.stop}` : '',
    rules,
  ].filter(Boolean).join('. ')
  if (order.state === 'flat') {
    return [
      `Saved plan, not in a trade: ${order.side} ${order.quantity} ${order.symbol} on broker ${order.brokerId}, ${order.timeframe}`,
      levels,
      'This plan is separate from the indicator checks below. Flat means it has not been entered.',
    ].filter(Boolean).join('. ')
  }
  if (order.state === 'sending') {
    return [`Sending ${order.side} ${order.quantity} ${order.symbol}`, levels].filter(Boolean).join('. ')
  }
  return [`In a trade: ${order.side} ${order.quantity} ${order.symbol} on broker ${order.brokerId}, ${order.timeframe}`, levels]
    .filter(Boolean)
    .join('. ')
}

export function workingFrames(order: WorkingOrder | undefined): { market: string; chart: string } {
  const raw = (order?.timeframe || '1min').toLowerCase().replace(/\s+/g, '')
  if (/^1m(in)?$|^1-?min|^1minute/.test(raw)) return { market: '1min', chart: '1m' }
  if (/^5m(in)?$|^5-?min/.test(raw)) return { market: '5min', chart: '5m' }
  if (/^15m(in)?$|^15-?min/.test(raw)) return { market: '15min', chart: '15m' }
  if (/^30m(in)?$|^30-?min/.test(raw)) return { market: '30min', chart: '15m' }
  if (/^1h|^1hour|^hourly/.test(raw)) return { market: '1hour', chart: '1H' }
  if (/^4h|^4hour/.test(raw)) return { market: '4hour', chart: '4H' }
  if (/week/.test(raw)) return { market: 'weekly', chart: '1W' }
  if (/day|1d/.test(raw)) return { market: '1day', chart: '1D' }
  return { market: '1min', chart: '1m' }
}

export function workingSymbol(order: WorkingOrder | undefined, fallback = 'BTC'): string {
  const text = order?.symbol || fallback
  if (/\bxau\b|xauusd|gold/i.test(text)) return 'XAUUSD'
  const match = text.match(/\b(BTC|ETH|SOL|AAPL|AMZN|TSLA|NVDA|SPY|QQQ)\b/i)
  if (match) return match[1].toUpperCase()
  const compact = text.toUpperCase().replace(/[-/]?USD$/, '')
  return compact || fallback
}

export function tapeDecision(
  order: WorkingOrder,
  row: TapeRow,
): { action: 'enter' | 'exit' | null; reason: string } {
  if (order.state === 'sending') return { action: null, reason: 'Order already sending.' }
  const price = row.price
  const enterHit = Boolean(
    (hasPriceLevel(order.entry) && price != null && priceHitsEntry(order, price)) ||
      (order.rules ?? []).some((rule) => rule.action === 'enter' && ruleHits(rule, row)),
  )
  const exitHit = Boolean(
    (hasPriceLevel(order.target) && price != null && priceHitsTarget(order, price)) ||
      (hasPriceLevel(order.stop) && price != null && priceHitsStop(order, price)) ||
      (order.rules ?? []).some((rule) => rule.action === 'exit' && ruleHits(rule, row)),
  )
  if (order.state === 'flat' && enterHit) {
    return { action: 'enter', reason: enterReason(order, row) }
  }
  if (order.state === 'in' && exitHit) {
    return { action: 'exit', reason: exitReason(order, row) }
  }
  return { action: null, reason: 'No saved level or rule hit.' }
}

export function applyWorkingOrderArgs(args: Record<string, unknown>, previous?: WorkingOrder): WorkingOrder | { error: string } {
  const symbol = typeof args.symbol === 'string' && args.symbol.trim() ? args.symbol.trim() : previous?.symbol
  const brokerId =
    numberArg(args.broker_account_id) ?? numberArg(args.brokerId) ?? previous?.brokerId
  const quantity = numberArg(args.quantity) ?? numberArg(args.size) ?? previous?.quantity
  const sideRaw = typeof args.side === 'string' ? args.side.toLowerCase() : previous?.side ?? 'long'
  const side: 'long' | 'short' = sideRaw === 'short' || sideRaw === 'sell' ? 'short' : 'long'
  const timeframe =
    typeof args.timeframe === 'string' && args.timeframe.trim()
      ? args.timeframe.trim()
      : previous?.timeframe ?? '1min'
  if (!symbol || brokerId == null || quantity == null || quantity <= 0) {
    return { error: 'set_working_order needs symbol, broker_account_id, and quantity.' }
  }
  const rules = parseRules(args.rules)
  if (typeof rules === 'string') return { error: rules }
  const stateRaw = typeof args.state === 'string' ? args.state.toLowerCase() : previous?.state ?? 'flat'
  const state: WorkingOrder['state'] = stateRaw === 'in' || stateRaw === 'sending' ? stateRaw : 'flat'
  return {
    symbol,
    brokerId,
    quantity,
    side,
    timeframe,
    state,
    entry: levelArg(args, 'entry', previous?.entry),
    target: levelArg(args, 'target', previous?.target),
    stop: levelArg(args, 'stop', previous?.stop),
    rules: rules.length ? rules : previous?.rules,
    brokerOrderId: state === 'flat' ? undefined : previous?.brokerOrderId,
    exitOrderId: state === 'flat' ? undefined : previous?.exitOrderId,
  }
}

/** 0 / negative are not real FX levels — treating them as set made every tick “hit target 0”. */
function hasPriceLevel(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function levelArg(args: Record<string, unknown>, key: string, previous?: number): number | undefined {
  if (!(key in args)) return hasPriceLevel(previous) ? previous : undefined
  const next = numberArg(args[key])
  return hasPriceLevel(next) ? next : undefined
}

function priceHitsEntry(order: WorkingOrder, price: number): boolean {
  if (!hasPriceLevel(order.entry)) return false
  return order.side === 'long' ? price <= order.entry : price >= order.entry
}

function priceHitsTarget(order: WorkingOrder, price: number): boolean {
  if (!hasPriceLevel(order.target)) return false
  return order.side === 'long' ? price >= order.target : price <= order.target
}

function priceHitsStop(order: WorkingOrder, price: number): boolean {
  if (!hasPriceLevel(order.stop)) return false
  return order.side === 'long' ? price <= order.stop : price >= order.stop
}

function ruleHits(rule: WorkingRule, row: TapeRow): boolean {
  const value = indicatorOf(row, rule.field)
  if (value == null || typeof value !== 'number') return false
  return rule.op === 'lte' ? value <= rule.value : value >= rule.value
}

function indicatorOf(row: TapeRow, field: string): number | string | null {
  const key = field.trim()
  const direct = row.indicators[key as keyof TapeIndicators]
  if (direct != null) return direct
  if (row.frames) {
    for (const bag of Object.values(row.frames)) {
      const found = bag[key as keyof TapeIndicators]
      if (found != null) return found
    }
  }
  return null
}

function enterReason(order: WorkingOrder, row: TapeRow): string {
  if (hasPriceLevel(order.entry) && row.price != null && priceHitsEntry(order, row.price)) {
    return `Price ${round(row.price)} hit entry ${order.entry}.`
  }
  const rule = (order.rules ?? []).find((item) => item.action === 'enter' && ruleHits(item, row))
  if (rule) return `${rule.field} ${rule.op} ${rule.value} hit.`
  return 'Enter rule hit.'
}

function exitReason(order: WorkingOrder, row: TapeRow): string {
  if (hasPriceLevel(order.target) && row.price != null && priceHitsTarget(order, row.price)) {
    return `Price ${round(row.price)} hit target ${order.target}.`
  }
  if (hasPriceLevel(order.stop) && row.price != null && priceHitsStop(order, row.price)) {
    return `Price ${round(row.price)} hit stop ${order.stop}.`
  }
  const rule = (order.rules ?? []).find((item) => item.action === 'exit' && ruleHits(item, row))
  if (rule) return `${rule.field} ${rule.op} ${rule.value} hit.`
  return 'Exit rule hit.'
}

function parseRules(value: unknown): WorkingRule[] | string {
  if (value == null || value === '') return []
  let raw: unknown = value
  if (typeof value === 'string') {
    try {
      raw = JSON.parse(value)
    } catch {
      return 'rules must be a JSON array of {field, op, value, action}.'
    }
  }
  if (!Array.isArray(raw)) return 'rules must be a JSON array.'
  const rules: WorkingRule[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const field = typeof row.field === 'string' ? row.field.trim() : ''
    const op = row.op === 'lte' || row.op === 'gte' ? row.op : null
    const action = row.action === 'enter' || row.action === 'exit' ? row.action : null
    const number = numberArg(row.value)
    if (!field || !op || !action || number == null) continue
    rules.push({ field, op, action, value: number })
  }
  return rules
}

function numberArg(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const next = Number(value)
    if (Number.isFinite(next)) return next
  }
  return undefined
}

function collectIndicators(data: Record<string, unknown> | null): TapeIndicators {
  if (!data) return {}
  const bags = [data, asRecord(data.indicators), asRecord(data.technicals), asRecord(data.quote)].filter(
    (bag): bag is Record<string, unknown> => Boolean(bag),
  )
  const out: TapeIndicators = {}
  for (const key of TAPE_INDICATOR_KEYS) {
    const value = bags.map((bag) => bag[key]).find((item) => item !== undefined && item !== null && item !== '')
    if (value == null) continue
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value
    else if (typeof value === 'string' && value) out[key] = value
  }
  return out
}

function collectFrames(data: Record<string, unknown> | null): Record<string, TapeIndicators> | undefined {
  const byFrame = asRecord(data?.indicators_by_timeframe)
  if (!byFrame) return undefined
  const frames: Record<string, TapeIndicators> = {}
  for (const [name, value] of Object.entries(byFrame)) {
    const bag = asRecord(value)
    if (!bag) continue
    const indicators = collectIndicators(bag)
    if (Object.keys(indicators).length) frames[name] = indicators
  }
  return Object.keys(frames).length ? frames : undefined
}

function chartNote(data: Record<string, unknown> | null): string {
  if (!data) return ''
  if (data.success === false && typeof data.error === 'string') return data.error
  const names = patternNames(data.patterns)
  const pivots = asRecord(data.recent_pivots)
  const support = pivots ? pair(pivots, ['support_1', 'support_2']) : ''
  const resistance = pivots ? pair(pivots, ['resistance_1', 'resistance_2']) : ''
  return [names, support && `support ${support}`, resistance && `resistance ${resistance}`].filter(Boolean).join(' · ')
}

function patternNames(value: unknown): string {
  if (!Array.isArray(value)) return ''
  return value
    .flatMap((item) => {
      const row = asRecord(item)
      const name = typeof row?.name === 'string' ? row.name : typeof row?.pattern === 'string' ? row.pattern : ''
      return name ? [name] : []
    })
    .slice(0, 3)
    .join(', ')
}

function pair(data: Record<string, unknown>, keys: string[]): string {
  return keys
    .map((key) => {
      const value = data[key]
      if (typeof value === 'number') return `${key} ${round(value)}`
      if (typeof value === 'string' && value) return `${key} ${value}`
      return ''
    })
    .filter(Boolean)
    .join(' ')
}

/** ~0.4% — a 20 EMA sitting on price stays; a chart feed 30 points away on gold does not. */
function pricesFar(live: number | null, other: number | null | undefined): boolean {
  if (live == null || live <= 0 || other == null || other <= 0) return false
  return Math.abs(other - live) / live > 0.004
}

function quoteIsFresh(updated: string | null): boolean {
  if (!updated) return true
  const at = Date.parse(updated)
  if (!Number.isFinite(at)) return true
  return Date.now() - at < 3 * 60 * 1000
}

function dropFarLevels(indicators: TapeIndicators, price: number | null): TapeIndicators {
  if (price == null || price <= 0) return indicators
  const out: TapeIndicators = { ...indicators }
  for (const key of Object.keys(out) as Array<keyof TapeIndicators>) {
    const value = out[key]
    if (typeof key === 'string' && /^(ema_|sma_)/.test(key) && typeof value === 'number' && pricesFar(price, value)) {
      delete out[key]
    }
  }
  return out
}

function dropFarFrames(
  frames: Record<string, TapeIndicators> | undefined,
  price: number | null,
): Record<string, TapeIndicators> | undefined {
  if (!frames) return undefined
  const next: Record<string, TapeIndicators> = {}
  for (const [name, bag] of Object.entries(frames)) {
    const kept = dropFarLevels(bag, price)
    if (Object.keys(kept).length) next[name] = kept
  }
  return Object.keys(next).length ? next : undefined
}

function gogiQuote(feed: GogiSnapshot[]): { headline: number | null; chart: number | null } {
  const data = snapshotJson(feed, 'get_market_data')
  const chart = asRecord(data?.chart_structure)
  return {
    headline: firstNumber(data, ['price', 'last', 'close']),
    chart: firstNumber(chart, ['current_price', 'price']),
  }
}

function snapshotJson(feed: GogiSnapshot[], tool: string): Record<string, unknown> | null {
  const snap = feed.find((item) => item.tool === tool && item.ok)
  if (!snap) return null
  try {
    const parsed = JSON.parse(snap.text) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function firstNumber(data: Record<string, unknown> | null, keys: string[]): number | null {
  if (!data) return null
  for (const key of keys) {
    const value = data[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return null
}

function textAt(data: Record<string, unknown> | null, key: string): string | null {
  const value = data?.[key]
  return typeof value === 'string' && value ? value : null
}

function normalizeSymbol(symbol: string): string {
  return symbol.toUpperCase().replace(/[^A-Z0-9]/g, '')
}

function round(value: number): number {
  return Math.round(value * 100) / 100
}
