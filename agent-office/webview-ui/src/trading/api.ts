export type HealthStatus = 'ok' | 'error' | 'unavailable'

export type ServiceHealth = {
  status: HealthStatus
  detail: string
  reachable?: boolean
}

async function fetchJson(url: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(url, init)
  const text = await response.text()
  let body: unknown = text
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    // keep text
  }
  if (!response.ok) {
    throw new Error(`${response.status} ${text || response.statusText}`)
  }
  return body
}

export function routeBackendUrl(url: string): string {
  const clean = url.replace(/\/$/, '')
  if (import.meta.env.VITE_DISABLE_PROXY === 'true') return clean
  return `/agent-proxy?url=${encodeURIComponent(clean)}`
}

function backendEndpoint(backendUrl: string | undefined, endpoint: string): string {
  const target = backendUrl?.trim().replace(/\/+$/, '')
  if (!target) throw new Error('No agent server URL configured. Enter the backend URL and connect.')
  return routeBackendUrl(`${target}${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`)
}

export async function checkHealth(path: string): Promise<ServiceHealth> {
  try {
    const url = path.startsWith('http://') || path.startsWith('https://')
      ? routeBackendUrl(path)
      : path
    const response = await fetchJson(url)
    const body = (typeof response === 'object' && response !== null ? response : {}) as {
      status?: string
      database_connected?: boolean
      pool_started?: boolean
    }
    const reportedStatus = typeof body.status === 'string' ? body.status.trim().toLowerCase() : undefined
    const issues: string[] = []
    if (reportedStatus && reportedStatus !== 'ok' && reportedStatus !== 'healthy') {
      issues.push(reportedStatus)
    }
    if (body.database_connected === false) issues.push('database disconnected')
    if (body.pool_started === false) issues.push('market-data pool not started')
    return {
      status: issues.length ? 'error' : 'ok',
      detail: issues.join(' · ') || reportedStatus || 'ok',
      reachable: true,
    }
  } catch (error) {
    return {
      status: 'error',
      detail: error instanceof Error ? error.message : 'unreachable',
      reachable: false,
    }
  }
}

export type ProviderLive = {
  id?: string
  status: 'ok' | 'limited' | 'down'
  detail: string
  latency_ms: number | null
  limit: number | null
  window?: 'minute' | 'hour'
  used: number | null
  remaining: number | null
  usage_source?: 'provider' | 'desk'
}

export function loadProviderUsage(fresh = false, backendUrl?: string) {
  const query = fresh ? '?fresh=1' : ''
  const url = backendEndpoint(backendUrl, `/api/providers/health${query}`)
  return fetchJson(url) as Promise<{ providers: ProviderLive[] }>
}

export function probeProvider(url: string, apiKey: string, header: string, backendUrl?: string) {
  return fetchJson(backendEndpoint(backendUrl, '/api/providers/probe'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, api_key: apiKey, header }),
  }) as Promise<ProviderLive>
}

/** Values the live price pool actually subscribes to. */
export type AssetType = 'crypto' | 'stocks' | 'forex' | 'commodity'

export type LivePrice = {
  symbol: string
  type: string
  price?: number
  prices?: Record<string, number>
  status?: string
  error?: string
}

export type PriceComparison = {
  status: string
  external_price: number | null
  gogi_price: number | null
  gogi_chart_price: number | null
  sources?: Record<string, { price: number | null; gap: number | null; match: boolean }>
  gap_vs_headline?: number | null
  gap_vs_chart?: number | null
  gogi_headline_and_chart_differ?: boolean
}

export type ValidationResult = {
  validation_id?: string
  timestamp?: string
  intent?: Record<string, unknown>
  research?: LivePrice | Record<string, unknown>
  policy?: Record<string, unknown>
  comparison?: PriceComparison
  status?: string
  error?: string
}

/** Map office market labels onto the pool's asset_type strings. */
export function toAssetType(market: string): AssetType {
  const value = market.trim().toLowerCase()
  if (value === 'crypto') return 'crypto'
  if (value === 'forex') return 'forex'
  if (value === 'commodity' || value === 'commodities') return 'commodity'
  return 'stocks'
}

export async function aggregateResearch(symbol: string, marketType: string, backendUrl?: string): Promise<LivePrice> {
  const body = (await fetchJson(backendEndpoint(backendUrl, '/api/price'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      symbol: symbol.trim().toUpperCase(),
      asset_type: toAssetType(marketType),
    }),
  })) as (Partial<LivePrice> & { prices?: Record<string, number> }) | null
  return {
    symbol: typeof body?.symbol === 'string' ? body.symbol : symbol.trim().toUpperCase(),
    type: typeof body?.type === 'string' ? body.type : toAssetType(marketType),
    price: typeof body?.price === 'number' ? body.price : undefined,
    prices: body?.prices && typeof body.prices === 'object' ? body.prices : undefined,
    status: typeof body?.status === 'string' ? body.status : undefined,
    error: typeof body?.error === 'string' ? body.error : undefined,
  }
}

export function validateIntent(payload: {
  agent_id: string
  action: string
  symbol: string
  market_type: string
  price?: number
  gogi_price?: number
  gogi_chart_price?: number
  trend?: string
  backendUrl?: string
}): Promise<ValidationResult> {
  return fetchJson(backendEndpoint(payload.backendUrl, '/api/validate'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      agent_id: payload.agent_id,
      action: payload.action,
      symbol: payload.symbol.trim().toUpperCase(),
      market_type: toAssetType(payload.market_type),
      price: payload.price,
      gogi_price: payload.gogi_price,
      gogi_chart_price: payload.gogi_chart_price,
      trend: payload.trend,
    }),
  }) as Promise<ValidationResult>
}

export type ProviderHealth = {
  status: string
  reconnects: number
  messages_received: number
  seconds_since_last_tick: number | null
  subscribed_symbols: string[]
}

export async function loadProviderHealth(backendUrl?: string): Promise<Record<string, ProviderHealth>> {
  const body = (await fetchJson(backendEndpoint(backendUrl, '/api/providers/health'))) as { providers?: Record<string, ProviderHealth> }
  return body.providers ?? {}
}

export async function checkKeysConfigured(backendUrl?: string): Promise<boolean> {
  try {
    const body = (await fetchJson(backendEndpoint(backendUrl, '/health'))) as { pool_started?: boolean }
    return body.pool_started === true
  } catch {
    return false
  }
}

export async function saveApiKeys(finnhub_key: string, tiingo_key: string, backendUrl?: string): Promise<{ status: string; message: string }> {
  return fetchJson(backendEndpoint(backendUrl, '/api/setup-keys'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ finnhub_key, tiingo_key }),
  }) as Promise<{ status: string; message: string }>
}

export function buildAgentApiUrl(endpoint: string, _agentName?: string, backendUrl?: string): string | null {
  const targetBackend = backendUrl?.trim()
  if (!targetBackend) return null

  const trimmed = targetBackend.replace(/\/+$/, '')
  const cleanEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`
  return routeBackendUrl(`${trimmed}${cleanEndpoint}`)
}

export async function fetchAgentState(
  agentId: number | string,
  agentName?: string,
  backendUrl?: string,
  agentType?: string
): Promise<{ 
  tape: any[], 
  logs: string[], 
  activityLabel: string 
}> {
  const target = backendUrl?.trim().replace(/\/$/, '')
  if (!target) {
    return { tape: [], logs: [], activityLabel: 'No Server URL' }
  }

  if (agentType === 'research') {
    return { tape: [], logs: [], activityLabel: 'Research data is available in the Data tab' }
  }

  if (agentType === 'validator') {
    const validations = await getValidatorLogs(target)
    const logs = validations.map((validation) => {
      const timestamp = typeof validation.timestamp === 'string' ? validation.timestamp : ''
      const symbol = typeof validation.intent?.symbol === 'string' ? ` ${validation.intent.symbol}` : ''
      const status = validation.status ?? validation.comparison?.status ?? 'checked'
      const prefix = timestamp ? `[${timestamp}] ` : ''
      return `${prefix}[VALIDATOR]${symbol} ${status} | ${JSON.stringify(validation)}`
    })
    return {
      tape: [],
      logs,
      activityLabel: validations.length > 0 ? `Validating (${validations.length})` : 'Active',
    }
  }

  const lookupKey = agentName || String(agentId)
  return (await fetchJson(backendEndpoint(target, `/api/agent/state/${encodeURIComponent(lookupKey)}`))) as {
    tape: any[]
    logs: string[]
    activityLabel: string
  }
}

export type AgentApiAction = {
  id: number
  agent_id: string
  strategy_id: number
  strategy_name: string
  decision: string
  reason: string
  symbol: string
  timeframe: string
  position_state: string
  created_at: string
}

export type AgentActionsPage = {
  actions: AgentApiAction[]
  pagination: {
    page: number
    page_size: number
    total_items: number
    total_pages: number
    has_previous: boolean
    has_next: boolean
  }
}

export async function fetchAgentActions(
  agentId: number | string,
  backendUrl?: string,
  page = 1,
  strategyId?: number,
): Promise<AgentActionsPage> {
  const params = new URLSearchParams({ page: String(page) })
  if (strategyId != null) params.set('strategy_id', String(strategyId))
  const body = await fetchJson(backendEndpoint(backendUrl, `/api/actions/${encodeURIComponent(String(agentId))}?${params}`)) as Partial<AgentActionsPage>
  const pagination = body.pagination
  if (
    !Array.isArray(body.actions)
    || !pagination
    || typeof pagination !== 'object'
    || !Number.isInteger(pagination.page)
    || !Number.isInteger(pagination.page_size)
    || !Number.isInteger(pagination.total_items)
    || !Number.isInteger(pagination.total_pages)
    || typeof pagination.has_previous !== 'boolean'
    || typeof pagination.has_next !== 'boolean'
  ) {
    throw new Error('Agent actions response is invalid.')
  }
  return body as AgentActionsPage
}

export async function fetchAgentPolicy(
  agentId: number | string,
  agentName?: string,
  backendUrl?: string
): Promise<any> {
  const lookupKey = agentName || String(agentId)
  const url = buildAgentApiUrl(`/api/agent/policy/${encodeURIComponent(lookupKey)}`, agentName, backendUrl)
  if (!url) return null
  try {
    return await fetchJson(url)
  } catch {
    try {
      const altUrl = buildAgentApiUrl('/api/policy', agentName, backendUrl)
      if (!altUrl) return null
      return await fetchJson(altUrl)
    } catch {
      return null
    }
  }
}

export async function sendEngineChat(payload: {
  agent_id: string
  session_id: string
  message: string
  backendUrl?: string
  agentName?: string
}) {
  const url = buildAgentApiUrl('/api/chat', payload.agentName, payload.backendUrl)
  if (!url) {
    throw new Error('No agent server URL configured. Enter the agent backend URL above and click Connect.')
  }
  const { backendUrl, agentName, ...bodyPayload } = payload
  return fetchJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(bodyPayload)
  }) as Promise<{ status: string, reply: string }>
}

export type ApiEndpointDoc = {
  agentType: 'trading' | 'research' | 'validator'
  method: 'GET' | 'POST' | 'DELETE'
  path: string
  description: string
  requestParams?: Record<string, string>
  requestBody?: Record<string, string>
  responseBody: Record<string, unknown>
}

export const AGENT_API_SPECS: ApiEndpointDoc[] = [
  {
    agentType: 'trading',
    method: 'GET',
    path: '/health',
    description: 'Check the trading engine HTTP service.',
    responseBody: { status: '"ok"', scheduler_running: 'boolean' }
  },
  {
    agentType: 'trading',
    method: 'GET',
    path: '/api/agents/:agent_id/status',
    description: 'Check whether the agent room and required settings are ready.',
    requestParams: { agent_id: 'string - Agent ID' },
    responseBody: { ready: 'boolean', missing: 'string[]' }
  },
  {
    agentType: 'trading',
    method: 'GET',
    path: '/api/agents/:agent_id/settings',
    description: 'Load saved agent settings; API keys and database URL are masked.',
    requestParams: { agent_id: 'string - Agent ID' },
    responseBody: {
      agent_id: 'string',
      name: 'string',
      model: 'string',
      llm_api_key: 'string - masked',
      gogi_api_key: 'string - masked',
      gogi_mcp_url: 'string',
      tokens: 'number',
      db_url_masked: 'string',
      updated_at: 'ISO 8601 string'
    }
  },
  {
    agentType: 'trading',
    method: 'POST',
    path: '/api/agents/:agent_id/settings',
    description: 'Save the agent room, model, and provider settings.',
    requestParams: { agent_id: 'string - Agent ID' },
    requestBody: {
      agent_id: 'string',
      name: 'string',
      db_url: 'Postgres DSN - required on first save; blank reuses the registered agent database',
      model: 'string',
      llm_api_key: 'string',
      gogi_api_key: 'string',
      gogi_mcp_url: 'string',
      tokens: 'number - optional, defaults to 1024'
    },
    responseBody: { status: '"success"', configured: 'boolean', db_url_masked: 'string' }
  },
  {
    agentType: 'trading',
    method: 'GET',
    path: '/api/agent/state/:agent_id',
    description: 'Fetch the agent tape, logs, and activity label.',
    requestParams: { agent_id: 'Agent ID or configured agent name' },
    responseBody: {
      tape: 'TapeRow[] - Recent indicator & price ticks',
      logs: 'string[] - Recent execution and decision logs',
      activityLabel: 'string - Current status (e.g. Watching, Idle, Active)'
    }
  },
  {
    agentType: 'trading',
    method: 'GET',
    path: '/api/actions/:agent_id',
    description: 'Fetch paginated strategy decisions for a trading agent.',
    requestParams: {
      agent_id: 'numeric or string ID of the agent',
      page: 'Page number, defaults to 1',
      strategy_id: 'Optional strategy ID filter'
    },
    responseBody: {
      actions: 'AgentAction[] - Strategy decisions',
      pagination: 'Page metadata including total_items and has_next'
    }
  },
  {
    agentType: 'trading',
    method: 'POST',
    path: '/api/chat',
    description: 'Send chat message to Agent Brain with LLM parameters, tool permissions, and MCP endpoint.',
    requestBody: {
      agent_id: 'string - ID of the agent',
      session_id: 'string - Active chat session thread ID',
      message: 'string - User message prompt'
    },
    responseBody: {
      status: '"success" | "error"',
      reply: 'string - Assistant response or execution result'
    }
  },
  {
    agentType: 'trading',
    method: 'GET',
    path: '/api/logs/:agent_id',
    description: 'Get recent background execution and decision logs for the agent.',
    requestParams: { agent_id: 'numeric or string ID of the agent' },
    responseBody: {
      logs: 'string[] - Last 50 execution logs in reverse chronological order'
    }
  },
  {
    agentType: 'trading',
    method: 'GET',
    path: '/api/chat/:session_id',
    description: 'Retrieve conversation thread message history for a session.',
    requestParams: {
      session_id: 'Unique chat session ID',
      agent_id: 'string - optional agent ID or name'
    },
    responseBody: {
      messages: 'ChatMessage[] - History of role/content message objects'
    }
  },
  {
    agentType: 'trading',
    method: 'GET',
    path: '/api/policy (or /api/agent/policy/:agent_id)',
    description: 'Get active risk rules, broker limits, and trading parameters.',
    responseBody: {
      is_active: 'boolean',
      mcp_require_confirm: 'boolean',
      max_order_size: 'number',
      max_daily_loss: 'number',
      max_total_capital: 'number',
      total_ai_trading_power_usd: 'number',
      allowed_side: 'string',
      allowed_symbols: 'string[]',
      allowed_days: 'string[]',
      trading_hours_start: 'string',
      trading_hours_end: 'string',
      timezone: 'string',
      updated_at: 'ISO 8601 string'
    }
  },
  {
    agentType: 'research',
    method: 'GET',
    path: '/api/agents/:agent_id/settings',
    description: 'Load the research agent settings and masked database DSN.',
    requestParams: { agent_id: 'string - Agent ID' },
    responseBody: {
      agent_id: 'string',
      name: 'string',
      server_url: 'string',
      db_url_masked: 'string',
      model: 'string',
      llm_api_key: 'string - masked or empty',
      gogi_api_key: 'string - masked or empty',
      gogi_mcp_url: 'string',
      tokens: 'number'
    }
  },
  {
    agentType: 'research',
    method: 'POST',
    path: '/api/agents/:agent_id/settings',
    description: 'Save the research agent database settings after connecting to its user-provided backend URL.',
    requestParams: { agent_id: 'string - Agent ID' },
    requestBody: {
      agent_id: 'string',
      name: 'string',
      server_url: 'string - user-entered backend URL',
      db_url: 'Postgres DSN'
    },
    responseBody: { status: '"success"', configured: 'boolean', db_url_masked: 'string' }
  },
  {
    agentType: 'research',
    method: 'POST',
    path: '/api/setup-keys',
    description: 'Configure Finnhub and Tiingo credentials and start the market-data pool.',
    requestBody: { finnhub_key: 'string', tiingo_key: 'string' },
    responseBody: { status: '"success"', message: 'string' }
  },
  {
    agentType: 'research',
    method: 'POST',
    path: '/api/price',
    description: 'Request the latest aggregated market price for a symbol.',
    requestBody: { symbol: 'string', asset_type: '"crypto" | "stocks" | "forex" | "commodity"' },
    responseBody: {
      symbol: 'string',
      type: 'string',
      prices: 'Record<string, number>',
      status: '"live"',
      error: 'string (optional; may be returned when no price is available)'
    }
  },
  {
    agentType: 'research',
    method: 'GET',
    path: '/api/providers/health',
    description: 'Get live status and usage information for configured market-data providers.',
    responseBody: {
      providers: 'Record<string, { status, reconnects, messages_received, seconds_since_last_tick, subscribed_symbols }>'
    }
  },
  {
    agentType: 'research',
    method: 'GET',
    path: '/health',
    description: 'Check the research server and whether the provider pool has started.',
    responseBody: { status: '"healthy"', pool_started: 'boolean', database_connected: 'boolean' }
  },
  {
    agentType: 'validator',
    method: 'GET',
    path: '/api/agents/:agent_id/settings',
    description: 'Load the validator agent settings and masked database DSN.',
    requestParams: { agent_id: 'string - Agent ID' },
    responseBody: {
      agent_id: 'string',
      name: 'string',
      server_url: 'string',
      db_url_masked: 'string',
      model: 'string',
      llm_api_key: 'string - masked or empty',
      gogi_api_key: 'string - masked or empty',
      gogi_mcp_url: 'string',
      tokens: 'number'
    }
  },
  {
    agentType: 'validator',
    method: 'POST',
    path: '/api/agents/:agent_id/settings',
    description: 'Save the validator agent database settings after connecting to its user-provided backend URL.',
    requestParams: { agent_id: 'string - Agent ID' },
    requestBody: {
      agent_id: 'string',
      name: 'string',
      server_url: 'string - user-entered backend URL',
      db_url: 'Postgres DSN'
    },
    responseBody: { status: '"success"', configured: 'boolean', db_url_masked: 'string' }
  },
  {
    agentType: 'validator',
    method: 'POST',
    path: '/api/validate',
    description: 'Compare an agent intent and Gogi price against the research worker.',
    requestBody: {
      agent_id: 'string',
      action: 'string',
      symbol: 'string',
      market_type: '"crypto" | "stocks" | "forex" | "commodity"',
      price: 'number (optional)',
      gogi_price: 'number (optional)',
      gogi_chart_price: 'number (optional)',
      trend: 'string (optional)'
    },
    responseBody: {
      validation_id: 'string',
      timestamp: 'ISO 8601 string',
      intent: 'the submitted request',
      research: '{ prices: Record<string, number> } or { error: string }',
      policy: 'object',
      comparison: '{ gogi_price: number | null, sources: Record<string, { price, gap, match }>, status: string }',
      status: 'string'
    }
  },
  {
    agentType: 'validator',
    method: 'GET',
    path: '/api/validations',
    description: 'Get the validation records currently held by the validator server.',
    responseBody: { format: 'ValidationResult[] (bare JSON array)' }
  },
  {
    agentType: 'validator',
    method: 'GET',
    path: '/health',
    description: 'Check that the validator server is reachable.',
    responseBody: { status: '"ok" | "degraded"', database_connected: 'boolean' }
  }
]

export async function getEngineHistory(session_id: string, agent_id?: string, backendUrl?: string) {
  const query = agent_id ? `?agent_id=${encodeURIComponent(agent_id)}` : ''
  return fetchJson(backendEndpoint(backendUrl, `/api/chat/${encodeURIComponent(session_id)}${query}`)) as Promise<{ messages: any[] }>
}

export type AgentSettingsPayload = {
  agentType?: 'trading' | 'research' | 'validator'
  agent_id: string
  name: string
  db_url: string
  model?: string
  llm_api_key?: string
  gogi_api_key?: string
  gogi_mcp_url?: string
  tokens?: number
  backendUrl?: string   // used for routing and sent as server_url
  research_worker_url?: string
}

export async function saveAgentSettings(payload: AgentSettingsPayload) {
  const url = buildAgentApiUrl(`/api/agents/${encodeURIComponent(payload.agent_id)}/settings`, payload.name, payload.backendUrl)
  if (!url) throw new Error('No agent server URL configured. Enter the backend URL and connect.')
  const { agentType = 'trading', backendUrl, ...settings } = payload
  const bodyWithServerUrl = agentType === 'trading'
    ? { ...settings, server_url: backendUrl?.trim().replace(/\/+$/, '') || '' }
    : {
        agent_id: settings.agent_id,
        name: settings.name,
        db_url: settings.db_url,
        server_url: backendUrl?.trim().replace(/\/+$/, '') || '',
        ...(agentType === 'validator' && payload.research_worker_url
          ? { research_worker_url: payload.research_worker_url }
          : {}),
      }
  return fetchJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(bodyWithServerUrl),
  }) as Promise<{ status: string; configured: boolean; db_url_masked: string }>
}

export async function loadAgentSettings(agent_id: string, agentName?: string, backendUrl?: string) {
  const url = buildAgentApiUrl(`/api/agents/${encodeURIComponent(agent_id)}/settings`, agentName, backendUrl)
  if (!url) return null
  return (await fetchJson(url)) as {
    agent_id: string
    name: string
    server_url?: string
    model: string
    llm_api_key: string   // masked by backend
    gogi_api_key: string  // masked by backend
    gogi_mcp_url: string
    tokens: number
    db_url_masked: string
    updated_at?: string
  }
}

export async function getAgentStatus(agent_id: string, agentName?: string, backendUrl?: string) {
  const url = buildAgentApiUrl(`/api/agents/${encodeURIComponent(agent_id)}/status`, agentName, backendUrl)
  if (!url) return { ready: false, missing: ['db_url'] }
  return (await fetchJson(url)) as { ready: boolean; missing: string[] }
}

export async function getEngineLogs(agent_id: string, backendUrl?: string) {
  return fetchJson(backendEndpoint(backendUrl, `/api/logs/${agent_id}`)) as Promise<{ logs: string[] }>
}

export async function getValidatorLogs(backendUrl?: string): Promise<ValidationResult[]> {
  return (await fetchJson(backendEndpoint(backendUrl, '/api/validations'))) as ValidationResult[]
}