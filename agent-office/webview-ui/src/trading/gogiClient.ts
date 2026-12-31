import { GOGI_TOOLS, type GogiTool } from './gogiCatalog'

export type GogiSnapshot = {
  tool: string
  at: string
  ok: boolean
  text: string
}

type RpcResult = { sessionId: string; body: unknown }

export type GogiReadOptions = {
  marketTimeframe?: string
  chartTimeframe?: string
}

export async function readGogiBook(
  key: string,
  enabled: string[],
  symbol: string,
  options?: GogiReadOptions,
): Promise<GogiSnapshot[]> {
  const selected = new Set(enabled)
  const calls = GOGI_TOOLS.filter((tool) => selected.has(tool.name) && canPull(tool, symbol))
  if (calls.length === 0) {
    return [
      {
        tool: 'gogi',
        at: stamp(),
        ok: false,
        text: 'No readable Gogi tools are turned on. Add market data, portfolio, or policy on the MCP tab.',
      },
    ]
  }
  const session = await openSession(key)
  const snapshots: GogiSnapshot[] = []
  for (const tool of calls) {
    const args = callArgs(tool, symbol, options)
    try {
      const body = await rpc(key, session, 'tools/call', { name: tool.name, arguments: args })
      snapshots.push({ tool: tool.name, at: stamp(), ok: !isToolError(body), text: present(tool.name, body) })
    } catch (error) {
      snapshots.push({
        tool: tool.name,
        at: stamp(),
        ok: false,
        text: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return snapshots
}

export async function executeGogiTrade(
  key: string,
  order: { side: 'buy' | 'sell'; symbol: string; quantity: number; brokerAccountId: number },
): Promise<string> {
  const session = await openSession(key)
  const body = await rpc(key, session, 'tools/call', {
    name: 'execute_trade',
    arguments: {
      side: order.side,
      symbol: order.symbol,
      quantity: order.quantity,
      broker_account_id: order.brokerAccountId,
    },
  })
  return present('execute_trade', body)
}

export async function callGogiTools(
  key: string,
  calls: Array<{ name: string; arguments?: Record<string, unknown> }>,
): Promise<Array<{ name: string; ok: boolean; text: string }>> {
  const session = await openSession(key)
  const results: Array<{ name: string; ok: boolean; text: string }> = []
  for (const call of calls) {
    try {
      const body = await rpc(key, session, 'tools/call', {
        name: call.name,
        arguments: cleanArgs(call.name, call.arguments ?? {}),
      })
      results.push({ name: call.name, ok: !isToolError(body), text: scrub(present(call.name, body)) })
    } catch (error) {
      results.push({
        name: call.name,
        ok: false,
        text: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return results
}

export async function closeGogiPosition(
  key: string,
  order: { side: 'long' | 'short'; symbol: string; quantity?: number; brokerAccountId: number },
): Promise<string> {
  const session = await openSession(key)
  const args: Record<string, unknown> = {
    side: order.side,
    symbol: order.symbol,
    broker_account_id: order.brokerAccountId,
  }
  if (order.quantity) args.quantity = order.quantity
  const body = await rpc(key, session, 'tools/call', { name: 'close_positions', arguments: args })
  return present('close_positions', body)
}

function callArgs(tool: GogiTool, symbol: string, options?: GogiReadOptions): Record<string, unknown> {
  if (!tool.needsSymbol) return {}
  const args: Record<string, unknown> = { symbol: mcpSymbol(symbol) }
  if (tool.name === 'get_market_data' && options?.marketTimeframe) args.timeframe = options.marketTimeframe
  if (tool.name === 'analyze_chart_structure') {
    args.overlays = 'patterns'
    if (options?.chartTimeframe) args.timeframe = options.chartTimeframe
  }
  return args
}

function mcpSymbol(symbol: string): string {
  const upper = symbol.trim().toUpperCase()
  const compact = upper.replace(/[/-]/g, '')
  if (compact === 'BTC' || compact === 'BTCUSD') return 'BTC-USD'
  if (compact === 'ETH' || compact === 'ETHUSD') return 'ETH-USD'
  if (compact === 'SOL' || compact === 'SOLUSD') return 'SOL-USD'
  return upper
}

function cleanArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name === 'get_market_data' || name === 'analyze_chart_structure') {
    const next: Record<string, unknown> = {}
    if (typeof args.symbol === 'string' && args.symbol.trim()) next.symbol = mcpSymbol(args.symbol)
    if (typeof args.timeframe === 'string' && args.timeframe.trim()) next.timeframe = args.timeframe.trim()
    if (name === 'analyze_chart_structure') next.overlays = 'patterns'
    return next
  }
  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === 'string' && value.trim()) next[key] = value.trim()
    else if (typeof value === 'number' || typeof value === 'boolean') next[key] = value
  }
  if (name === 'execute_trade' || name === 'close_positions') {
    if (typeof next.quantity === 'string') {
      const size = Number(next.quantity)
      if (Number.isFinite(size)) next.quantity = size
    }
    if (typeof next.broker_account_id === 'string' && /^\d+$/.test(next.broker_account_id)) {
      next.broker_account_id = Number(next.broker_account_id)
    }
  }
  if (name === 'log_event') {
    const message = String(next.message ?? next.note ?? next.text ?? next.details ?? '').trim()
    if (message) next.message = message
    if (typeof next.event_type !== 'string' || !next.event_type.trim()) next.event_type = 'note'
  }
  return next
}

function scrub(text: string): string {
  return text.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, 'id')
}

function canPull(tool: GogiTool, symbol: string): boolean {
  if (tool.needsSymbol) return symbol.trim().length > 0
  return Boolean(tool.pull)
}

async function openSession(key: string): Promise<string> {
  const init = await post(key, '', 'initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'agent-office', version: '1.0.0' },
  }, false)
  await post(key, init.sessionId, 'notifications/initialized', undefined, true)
  return init.sessionId
}

async function rpc(
  key: string,
  sessionId: string,
  method: string,
  params: unknown,
  notification = false,
): Promise<unknown> {
  const result = await post(key, sessionId, method, params, notification)
  return result.body
}

async function post(
  key: string,
  sessionId: string,
  method: string,
  params: unknown,
  notification: boolean,
): Promise<RpcResult> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: authorizationHeader(key),
  }
  if (sessionId) headers['mcp-session-id'] = sessionId
  const payload: Record<string, unknown> = { jsonrpc: '2.0', method }
  if (!notification) payload.id = Date.now()
  if (params !== undefined) payload.params = params
  const response = await fetch('/gogi/api/mcp/stream', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  })
  const nextSession = response.headers.get('mcp-session-id') ?? sessionId
  const text = await response.text()
  if (notification && (response.status === 202 || response.status === 204 || text.trim() === '')) {
    return { sessionId: nextSession, body: {} }
  }
  const body = parseRpc(text)
  if (!response.ok) throw new Error(rpcError(body, response.status))
  if (body && typeof body === 'object' && 'error' in body && body.error) {
    throw new Error(rpcError(body, response.status))
  }
  return { sessionId: nextSession, body }
}

function authorizationHeader(key: string): string {
  const trimmed = key.trim()
  if (/^authorization:/i.test(trimmed)) return trimmed.replace(/^authorization:\s*/i, '')
  if (/^bearer\s+/i.test(trimmed)) return trimmed
  return `Bearer ${trimmed}`
}

function parseRpc(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed) return {}
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed) as unknown
    } catch {
      return { error: trimmed }
    }
  }
  const data = trimmed
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter((line) => line && line !== '[DONE]')
  const last = data[data.length - 1]
  if (!last) return { error: trimmed.slice(0, 300) }
  try {
    return JSON.parse(last) as unknown
  } catch {
    return { error: last }
  }
}

function rpcError(body: unknown, status: number): string {
  if (status === 401 || status === 403) return 'Gogi rejected the key.'
  if (body && typeof body === 'object') {
    const record = body as { error?: { message?: string } | string; message?: string }
    if (typeof record.error === 'string') return record.error
    if (record.error && typeof record.error === 'object' && record.error.message) return record.error.message
    if (record.message) return record.message
  }
  return `Gogi request failed (${status})`
}

function isToolError(body: unknown): boolean {
  if (body && typeof body === 'object' && (body as { result?: { isError?: boolean } }).result?.isError) return true
  const data = toolData(body)
  return Boolean(data && typeof data === 'object' && (data as { success?: boolean }).success === false)
}

function present(tool: string, body: unknown): string {
  const data = compact(tool, toolData(body))
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2)
  return text.length > 12000 ? `${text.slice(0, 12000)}…` : text
}

function toolData(body: unknown): unknown {
  if (!body || typeof body !== 'object') return body
  const result = (body as { result?: { content?: Array<{ text?: string }> } }).result
  const text = result?.content?.[0]?.text
  if (typeof text !== 'string') return result ?? body
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

function compact(tool: string, data: unknown): unknown {
  if (!data || typeof data !== 'object') return data
  const row = data as Record<string, unknown>
  if (tool === 'get_portfolio') {
    const accounts = Array.isArray(row.broker_accounts) ? row.broker_accounts : []
    return {
      total_portfolio_value_usd: row.total_portfolio_value_usd,
      total_broker_equity_usd: row.total_broker_equity_usd,
      broker_accounts: accounts.map((account) => {
        const item = account as Record<string, unknown>
        const info = (item.info ?? {}) as Record<string, unknown>
        return {
          broker: item.broker,
          environment: item.environment,
          broker_account_id: item.broker_account_id,
          info: {
            equity: info.equity,
            last_equity: info.last_equity,
            buying_power: info.buying_power,
            cash: info.cash,
          },
        }
      }),
    }
  }
  if (tool === 'get_positions') {
    const positions = Array.isArray(row.positions) ? row.positions : []
    return {
      positions: positions.map((position) => {
        const item = position as Record<string, unknown>
        // TradeLocker often uses entry_price / average_price and leaves avg_entry_price null.
        const entry =
          item.avg_entry_price ??
          item.average_entry_price ??
          item.entry_price ??
          item.avg_price ??
          item.average_price ??
          item.open_price ??
          item.cost_basis
        const last =
          item.current_price ?? item.price ?? item.last_price ?? item.mark_price ?? item.market_price
        return {
          id: item.id ?? item.position_id ?? item.ticket_id ?? item.trade_id,
          position_id: item.position_id ?? item.id ?? item.ticket_id,
          symbol: item.symbol,
          broker_account_id: item.broker_account_id,
          qty: item.qty,
          side: item.side,
          market_value: item.market_value ?? item.notional ?? item.position_value,
          unrealized_pl: item.unrealized_pl ?? item.unrealized_pnl ?? item.pnl,
          unrealized_intraday_pl: item.unrealized_intraday_pl ?? item.unrealized_day_pl ?? item.day_pnl,
          avg_entry_price: entry,
          current_price: last,
        }
      }),
    }
  }
  if (tool === 'list_brokers') {
    const brokers = Array.isArray(row.brokers) ? row.brokers : []
    const wallets = Array.isArray(row.wallets) ? row.wallets : []
    return {
      count: row.count,
      paper_demo_count: row.paper_demo_count,
      live_count: row.live_count,
      brokers: brokers.map((account) => {
        const item = account as Record<string, unknown>
        return {
          id: item.id,
          broker: item.broker,
          environment: item.environment,
          is_paper: item.is_paper,
          is_live: item.is_live,
          display_label: item.display_label,
          use_as_broker_account_id: item.use_as_broker_account_id,
          allowed_by_policy: item.allowed_by_policy,
        }
      }),
      wallets: wallets.map((wallet) => {
        const item = wallet as Record<string, unknown>
        return { id: item.id, display_label: item.display_label, chain: item.chain }
      }),
    }
  }
  return data
}

function stamp(): string {
  return new Date().toLocaleTimeString()
}
