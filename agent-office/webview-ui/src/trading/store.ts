import type { FloorAgent } from './floor'
import { dataToolNames, defaultGogiTools, GOGI_ENDPOINT } from './gogiCatalog'
import type { GogiSnapshot } from './gogiClient'
import type { TapeRow, WorkingOrder } from './tape'
import { summarizeToolResponse } from './toolResponse'

export type LlmProvider = 'anthropic' | 'openai' | 'google' | 'openai-compatible'

export type McpConnection = {
  id: string
  name: string
  endpoint: string
  tools: string[]
}

export type StrategyPlan = {
  id: string
  title: string
  thesis: string
  actions: string[]
  status: 'pending' | 'approved' | 'running' | 'rejected'
  at: string
  brokerId?: number
  spend?: number
  lotSize?: number
  coinSize?: number
  entryAt?: string
  entrySide?: 'long' | 'short'
  exitAt?: string
  brokerOrderId?: string
  exitOrderId?: string
}

export type DataDoc = {
  id: string
  title: string
  body: string
  source: 'upload' | 'agent'
  at: string
}

export type ChatMessage = {
  role: 'user' | 'assistant'
  text: string
  proposal?: string
  planId?: string
}

function formatBrokerAccounts(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const response = value as Record<string, unknown>
  const rawData = response.data
  if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) return null
  const data = rawData as Record<string, unknown>
  const accounts = data.brokers
  if (!Array.isArray(accounts) || accounts.length === 0) return null

  const rows = accounts.filter((account): account is { display_label: string; is_enabled: boolean } => {
    if (!account || typeof account !== 'object' || Array.isArray(account)) return false
    const row = account as Record<string, unknown>
    return typeof row.display_label === 'string' && typeof row.is_enabled === 'boolean'
  })
  if (rows.length !== accounts.length) return null

  const brokerCount = new Set(rows.map((account) => account.display_label.split(' · ')[0])).size
  const total = typeof data.total_accounts === 'number' ? data.total_accounts : rows.length
  return [
    '**Connected broker accounts**',
    `${total} ${total === 1 ? 'account' : 'accounts'} across ${brokerCount} ${brokerCount === 1 ? 'broker' : 'brokers'}`,
    '',
    ...rows.map((account, index) =>
      `${index + 1}. **${account.display_label}** — ${account.is_enabled ? 'Enabled' : 'Disabled in Connections'}`,
    ),
  ].join('\n')
}

function humanizeDataKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase())
    .replace(/\bId\b/g, 'ID')
}

function formatDataValue(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (Array.isArray(value)) return value.map(formatDataValue).filter(Boolean).join(', ')
  if (typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>)
      .map(([key, item]) => `${humanizeDataKey(key)}: ${formatDataValue(item)}`)
      .join('; ')
  }
  return String(value)
}

function formatMessageAndData(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const response = value as Record<string, unknown>
  if (typeof response.message !== 'string' || !response.message.trim()) return null

  const details = response.data && typeof response.data === 'object' && !Array.isArray(response.data)
    ? Object.entries(response.data as Record<string, unknown>)
      .map(([key, item]) => `${humanizeDataKey(key)}: ${formatDataValue(item)}`)
      .filter((line) => !line.endsWith(': '))
      .join(' · ')
    : formatDataValue(response.data)

  return `**"${response.message.trim()}"**${details ? `\n${details}` : ''}`
}

export function normalizeChatText(value: unknown): string {
  if (typeof value === 'string') {
    const toolResponse = summarizeToolResponse(value)
    if (toolResponse) return toolResponse.text
    let parsed: unknown
    try {
      parsed = JSON.parse(value)
    } catch {
      return value
    }
    return formatBrokerAccounts(parsed) ?? formatMessageAndData(parsed) ?? formatDecision(parsed) ?? value
  }
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') {
    return formatBrokerAccounts(value) ?? formatMessageAndData(value) ?? formatDecision(value) ?? JSON.stringify(value) ?? ''
  }
  return String(value)
}

function formatDecision(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const response = value as Record<string, unknown>
  if (typeof response.decision !== 'string' || typeof response.reason !== 'string') return null
  const decision = response.decision.trim().toUpperCase()
  if (!/^(BUY|SELL|WAIT)$/.test(decision)) return null
  const reason = response.reason.trim()
  return `**${decision} decision**${reason ? `\n${reason}` : ''}`
}

function normalizeChatMessages(messages: unknown): ChatMessage[] {
  if (!Array.isArray(messages)) return []
  return messages.flatMap((value): ChatMessage[] => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return []
    const message = value as Record<string, unknown>
    if (message.role !== 'user' && message.role !== 'assistant') return []
    return [{
      role: message.role,
      text: normalizeChatText(message.text),
      ...(typeof message.proposal === 'string' ? { proposal: message.proposal } : {}),
      ...(typeof message.planId === 'string' ? { planId: message.planId } : {}),
    }]
  })
}

export type ChatThread = {
  id: string
  title: string
  at: string
  messages: ChatMessage[]
}

export type ResearchTrigger = {
  at: string
  fromAgentId: number
  fromName: string
  symbol: string
  marketType: string
  summary: string
}

export type AgentRecord = {
  id: number
  name: string
  template: FloorAgent['template']
  backendUrl: string
  palette: number
  hueShift: number
  prompt: string
  triggers: string
  limits: string
  mode: 'paper' | 'shadow' | 'live'
  paused: boolean
  activated: boolean
  version: number
  llm: {
    provider: LlmProvider
    model: string
    baseUrl: string
    maxTokens: number
    dailyBudget: number
  }
  mcp: McpConnection[]
  strategies: StrategyPlan[]
  docs: DataDoc[]
  brokerIds: number[]
  feed: GogiSnapshot[]
  tape: TapeRow[]
  workingOrder?: WorkingOrder
  chat: ChatMessage[]
  chatId: string
  chats: ChatThread[]
  logs: string[]
  ledger?: BrokerLedgerEntry[]
  tokensToday: number
  callsThisHour: number
  lastError: string
}

const RECORDS_KEY = 'gogi-office-agents-v4'
const KEYS_KEY = 'gogi-office-keys-v1'
const GOGI_KEYS_KEY = 'gogi-office-gogi-keys-v1'
const DATA_KEYS_KEY = 'gogi-office-data-api-keys-v1'
const TRIGGERS_KEY = 'gogi-office-research-triggers-v1'

const DEFAULT_MODELS: Record<LlmProvider, string> = {
  anthropic: 'claude-sonnet-5-5',
  openai: 'gpt-6.1-sol',
  google: 'gemini-3.8-flash',
  'openai-compatible': 'llama3.3',
}

export const MODEL_OPTIONS: Record<LlmProvider, string[]> = {
  anthropic: [
    'claude-fable-5-1',
    'claude-opus-5-5',
    'claude-sonnet-5-5',
    'claude-haiku-5-5',
    'claude-opus-5',
    'claude-sonnet-5',
    'claude-opus-4-8',
    'claude-sonnet-4-6',
    'claude-haiku-4-5',
  ],
  openai: [
    'gpt-6-astra',
    'gpt-6.1-sol',
    'gpt-6.1-terra',
    'gpt-6-luna',
    'gpt-5.6-sol',
    'gpt-5.6-terra',
    'gpt-5.6-luna',
    'gpt-4.1',
    'gpt-4o',
    'gpt-4o-mini',
  ],
  google: [
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.1-pro-preview',
    'gemini-3.1-flash-lite',
    'gemini-3-flash-preview',
    'gemini-2.5-pro',
    'gemini-2.5-flash',
  ],
  'openai-compatible': ['llama4', 'llama3.3', 'llama3.1', 'qwen3', 'qwen2.5', 'gemma3', 'deepseek-r1', 'mistral'],
}

function prompts(template: FloorAgent['template'], name: string): string {
  if (template === 'research') {
    return `${name} does not trade. Trading agents get market data from Gogi MCP. You use other sources. Find differences between that Gogi MCP data and your research data. You do not place orders.`
  }
  if (template === 'validator') {
    return `${name} checks the differences research finds between Gogi MCP data and external research. You do not place orders. Report matches and mismatches.`
  }
  if (template === 'trading' || template === 'custom') {
    return name
  }
  return `${name} is a system seat. Describe your status. You do not trade.`
}

export function defaultRecord(agent: FloorAgent): AgentRecord {
  const trading = isTradingAgent(agent.template)
  return {
    id: agent.id,
    name: agent.name,
    template: agent.template,
    backendUrl: agent.backendUrl || '',
    palette: agent.palette,
    hueShift: agent.hueShift,
    prompt: agentPrompt(agent),
    triggers: trading ? 'Gogi MCP realtime' : agent.template === 'research' ? 'external sources' : '',
    limits: '',
    mode: 'paper',
    paused: false,
    activated: false,
    version: 1,
    llm: {
      provider: 'anthropic',
      model: DEFAULT_MODELS.anthropic,
      baseUrl: 'http://127.0.0.1:11434/v1',
      maxTokens: 1600,
      dailyBudget: 5,
    },
    mcp: (trading || agent.template === 'validator'
      ? [gogiConnection(Boolean(agent.algoTools), agent.template === 'validator')]
      : agent.mcpEndpoint
      ? [{ id: 'mcp-server', name: 'MCP Server', endpoint: agent.mcpEndpoint, tools: [] }]
      : []
    ).map(conn => ({
      ...conn,
      endpoint: agent.mcpEndpoint || conn.endpoint,
    })),
    strategies: [],
    docs: [],
    brokerIds: [],
    feed: [],
    tape: [],
    workingOrder: undefined,
    chat: [],
    chatId: newChatId(),
    chats: [],
    logs: [],
    tokensToday: 0,
    callsThisHour: 0,
    lastError: '',
  }
}

export function clearAllAgentCache(): void {
  try {
    localStorage.removeItem(RECORDS_KEY)
    localStorage.removeItem(KEYS_KEY)
    localStorage.removeItem(GOGI_KEYS_KEY)
    localStorage.removeItem(DATA_KEYS_KEY)
    localStorage.removeItem(TRIGGERS_KEY)
    localStorage.removeItem('gogi-office-custom-floor-agents-v1')
    localStorage.removeItem('gogi-office-running-agents-v1')
    localStorage.removeItem('gogi-office-agent-creation-logs-v1')
    localStorage.removeItem('gogi-office-agents-registry-log-v1')
  } catch (e) {
    console.error('Failed to clear agent cache', e)
  }
}

function readRecords(): Record<string, AgentRecord> {
  try {
    const raw = localStorage.getItem(RECORDS_KEY)
    return raw ? (JSON.parse(raw) as Record<string, AgentRecord>) : {}
  } catch {
    return {}
  }
}

function writeRecords(records: Record<string, AgentRecord>) {
  localStorage.setItem(RECORDS_KEY, JSON.stringify(records))
}

export function loadRecord(agent: FloorAgent): AgentRecord {
  const all = readRecords()
  const saved = all[String(agent.id)]
  if (!saved) return defaultRecord(agent)
  const base = defaultRecord(agent)
  const record = {
    ...base,
    ...saved,
    backendUrl: saved.backendUrl !== undefined ? saved.backendUrl : (agent.backendUrl || ''),
    llm: { ...base.llm, ...saved.llm },
    mcp: (saved.mcp ?? base.mcp).map(normalizeConnection),
    strategies: (saved.strategies ?? []).filter((plan) => !isTestPlan(plan.title)),
    docs: saved.docs ?? [],
    brokerIds: saved.brokerIds ?? [],
    feed: saved.feed ?? [],
    tape: Array.isArray(saved.tape) ? saved.tape.slice(0, 120) : [],
    workingOrder: saved.workingOrder,
    chat: normalizeChatMessages(saved.chat),
    chatId: saved.chatId || newChatId(),
    chats: Array.isArray(saved.chats)
      ? saved.chats.slice(0, 40).map((thread) => ({ ...thread, messages: normalizeChatMessages(thread.messages) }))
      : [],
    logs: saved.logs ?? [],
    limits: saved.limits === 'max notional, max positions, allowed symbols' ? '' : (saved.limits ?? ''),
    prompt: stalePrompt(saved.prompt) ? base.prompt : saved.prompt || base.prompt,
  }
  const dropped = (saved.strategies ?? []).length !== record.strategies.length
  if (record.prompt !== saved.prompt || dropped) {
    all[String(agent.id)] = record
    writeRecords(all)
  }
  return record
}

function agentPrompt(agent: FloorAgent): string {
  return `${prompts(agent.template, agent.name)}${agent.algoTools ? ' You also have Gogi market-making algo tools.' : ''}`
}

function isTestPlan(title: string): boolean {
  return [
    'BTC 1min RSI Scalp',
    'XAUUSD 5m EMA Pullback',
    'BTC 5m Fast-EMA Scalp',
    'BTC 5m Trend-Pullback',
    'BTC Fast-Scalp (backtest-first)',
  ].includes(title)
}

function stalePrompt(prompt: string | undefined): boolean {
  if (!prompt) return true
  return (
    prompt.includes('does external research so the validator') ||
    prompt.includes('compares two books for discrepancies') ||
    prompt.includes('is a paper trading agent') ||
    prompt.includes('paper-trading planning') ||
    prompt.includes('planning assistant') ||
    prompt.includes('paper trading') ||
    prompt.includes('do not call a PDF profitable') ||
    prompt.includes('Size risk, name the invalidation') ||
    prompt.includes('Do not refuse') ||
    prompt.includes('STRATEGY:') ||
    prompt.includes("operator's instruction")
  )
}

export type BrokerLedgerEntry = {
  at: string
  kind: string
  status: string
  symbol?: string | null
  broker?: string | null
  side?: string | null
  quantity?: number | null
  price?: number | null
  ticket?: string | null
  strategy?: string | null
  source?: string
  summary: string
}

export function saveRecord(record: AgentRecord) {
  const all = readRecords()
  const stored = { ...record }
  delete stored.ledger
  all[String(record.id)] = stored
  writeRecords(all)
}

export function readApiKey(agentId: number): string {
  try {
    const raw = localStorage.getItem(KEYS_KEY)
    const all = raw ? (JSON.parse(raw) as Record<string, string>) : {}
    return all[String(agentId)] ?? ''
  } catch {
    return ''
  }
}

// API/Gogi keys are persisted in Postgres via /api/agents/{id}/settings.
export function writeApiKey(agentId: number, apiKey: string) {
  const raw = localStorage.getItem(KEYS_KEY)
  const all = raw ? (JSON.parse(raw) as Record<string, string>) : {}
  if (apiKey.trim()) all[String(agentId)] = apiKey.trim()
  else delete all[String(agentId)]
  localStorage.setItem(KEYS_KEY, JSON.stringify(all))
}

export function hasApiKey(agentId: number): boolean {
  return readApiKey(agentId).length > 0
}

export function readGogiKey(agentId: number): string {
  try {
    const raw = localStorage.getItem(GOGI_KEYS_KEY)
    const all = raw ? (JSON.parse(raw) as Record<string, string>) : {}
    return all[String(agentId)] ?? ''
  } catch {
    return ''
  }
}

export function writeGogiKey(agentId: number, apiKey: string) {
  const raw = localStorage.getItem(GOGI_KEYS_KEY)
  const all = raw ? (JSON.parse(raw) as Record<string, string>) : {}
  if (apiKey.trim()) all[String(agentId)] = apiKey.trim()
  else delete all[String(agentId)]
  localStorage.setItem(GOGI_KEYS_KEY, JSON.stringify(all))
}

export function hasGogiKey(agentId: number): boolean {
  return readGogiKey(agentId).length > 0
}

export function keyTail(key: string): string {
  const trimmed = key.trim()
  if (trimmed.length < 4) return ''
  return trimmed.slice(-4)
}

export function gogiMarketPrice(symbol: string): { symbol: string; price: number } | null {
  const want = symbol.toUpperCase().replace(/[^A-Z0-9]/g, '')
  for (const record of Object.values(readRecords())) {
    if (record.template !== 'trading' && record.template !== 'custom') continue
    for (const item of record.feed ?? []) {
      if (item.tool !== 'get_market_data' || !item.ok) continue
      let data: { symbol?: string; price?: number }
      try {
        data = JSON.parse(item.text) as { symbol?: string; price?: number }
      } catch {
        continue
      }
      if (typeof data.price !== 'number') continue
      const got = String(data.symbol ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
      if (want && got && got !== want && !got.startsWith(want) && !want.startsWith(got)) continue
      return { symbol: String(data.symbol ?? symbol), price: data.price }
    }
  }
  return null
}

export function latestFeed(): GogiSnapshot[] {
  let best: GogiSnapshot[] = []
  for (const record of Object.values(readRecords())) {
    const portfolio = record.feed?.find((item) => item.tool === 'get_portfolio' && item.ok)
    if (portfolio) best = record.feed
  }
  return best
}

function gogiConnection(algoTools: boolean, validator: boolean): McpConnection {
  return {
    id: 'gogi',
    name: 'Gogi',
    endpoint: GOGI_ENDPOINT,
    tools: validator ? dataToolNames() : defaultGogiTools(algoTools),
  }
}

function normalizeConnection(connection: McpConnection): McpConnection {
  const tools = connection.tools as unknown
  return {
    ...connection,
    tools: Array.isArray(tools) ? tools.filter((tool) => typeof tool === 'string') : [],
  }
}

export function defaultModel(provider: LlmProvider): string {
  return DEFAULT_MODELS[provider]
}

export function isTradingAgent(template: string): boolean {
  return template === 'trading' || template === 'custom'
}

export function loadTriggers(): ResearchTrigger[] {
  try {
    const raw = localStorage.getItem(TRIGGERS_KEY)
    return raw ? (JSON.parse(raw) as ResearchTrigger[]) : []
  } catch {
    return []
  }
}

export function pushTrigger(trigger: ResearchTrigger) {
  const next = [trigger, ...loadTriggers()].slice(0, 20)
  localStorage.setItem(TRIGGERS_KEY, JSON.stringify(next))
}

export function appendLog(record: AgentRecord, line: string): AgentRecord {
  const next = [`${new Date().toLocaleTimeString()} ${line}`, ...record.logs]
  const kept: string[] = []
  let other = 0
  for (const item of next) {
    if (isTradeLog(item)) kept.push(item)
    else if (other < 80) {
      kept.push(item)
      other += 1
    }
  }
  return { ...record, logs: kept.slice(0, 200) }
}

export function isTradeLog(line: string): boolean {
  return /Action \[(order|entry|exit|note)\]|Sent (Buy|Sell)|Broker order (failed|filled)|Filled \d|Decision:\s*(BUY|SELL)\b/i.test(line)
}

export function newChatId(): string {
  return `chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

export function chatTitle(messages: ChatMessage[]): string {
  const first = messages.find((message) => message.role === 'user')?.text
  const firstText = first === undefined ? '' : normalizeChatText(first).replace(/\s+/g, ' ').trim()
  if (firstText) return firstText.slice(0, 48) + (firstText.length > 48 ? '…' : '')
  const any = messages.find((message) => normalizeChatText(message.text).trim())?.text
  const anyText = any === undefined ? '' : normalizeChatText(any).replace(/\s+/g, ' ').trim()
  if (anyText) return anyText.slice(0, 48) + (anyText.length > 48 ? '…' : '')
  return 'Empty chat'
}

/** Park the open thread in history and start a blank one. */
export function startNewChat(record: AgentRecord): AgentRecord {
  const chats = archiveOpenChat(record)
  return { ...record, chat: [], chatId: newChatId(), chats, version: record.version + 1 }
}

/** Open a saved thread. Parks the current one first if it has messages. */
export function openChat(record: AgentRecord, id: string): AgentRecord {
  const target = record.chats.find((thread) => thread.id === id)
  if (!target) return record
  const parked = archiveOpenChat(record).filter((thread) => thread.id !== id)
  return {
    ...record,
    chat: target.messages,
    chatId: target.id,
    chats: [{ ...target, messages: target.messages }, ...parked].slice(0, 40),
    version: record.version + 1,
  }
}

function archiveOpenChat(record: AgentRecord): ChatThread[] {
  if (!record.chat.length) return record.chats ?? []
  const thread: ChatThread = {
    id: record.chatId || newChatId(),
    title: chatTitle(record.chat),
    at: new Date().toISOString(),
    messages: record.chat,
  }
  const rest = (record.chats ?? []).filter((item) => item.id !== thread.id)
  return [thread, ...rest].slice(0, 40)
}

export function readDataApiKeys(): { finnhub: string; tiingo: string } {
  try {
    const raw = localStorage.getItem(DATA_KEYS_KEY)
    return raw ? (JSON.parse(raw) as { finnhub: string; tiingo: string }) : { finnhub: '', tiingo: '' }
  } catch {
    return { finnhub: '', tiingo: '' }
  }
}

export function writeDataApiKeys(keys: { finnhub: string; tiingo: string }) {
  localStorage.setItem(DATA_KEYS_KEY, JSON.stringify(keys))
}

const CREATION_LOGS_KEY = 'gogi-office-agent-creation-logs-v1'

export type AgentCreationMetadata = {
  id: number
  key: string
  name: string
  template: FloorAgent['template']
  backendUrl: string
  mcpEndpoints: string[]
  palette: number
  hueShift: number
  algoTools: boolean
  prompt?: string
  status: string
  createdAt: string
  total_existing_agents: number
  existing_agents_list: Array<{ id: number; name: string; template: string }>
}

export type AgentsRegistryLog = {
  lastUpdated: string
  total_agents: number
  agents: Array<{
    id: number
    key: string
    name: string
    template: string
    backendUrl: string
    mcpEndpoint?: string
    status: string
  }>
}

export function updateAgentsRegistryLog(agents: FloorAgent[]): AgentsRegistryLog {
  const reg: AgentsRegistryLog = {
    lastUpdated: new Date().toISOString(),
    total_agents: agents.length,
    agents: agents.map((a) => ({
      id: a.id,
      key: a.key,
      name: a.name,
      template: a.template,
      backendUrl: a.backendUrl || '',
      mcpEndpoint: a.mcpEndpoint,
      status: a.status,
    })),
  }
  localStorage.setItem('gogi-office-agents-registry-log-v1', JSON.stringify(reg, null, 2))
  return reg
}

export function readAgentsRegistryLog(): AgentsRegistryLog | null {
  try {
    const raw = localStorage.getItem('gogi-office-agents-registry-log-v1')
    return raw ? (JSON.parse(raw) as AgentsRegistryLog) : null
  } catch {
    return null
  }
}

export function logAgentCreation(
  meta: Omit<AgentCreationMetadata, 'total_existing_agents' | 'existing_agents_list'>,
  allAgents: FloorAgent[]
): AgentCreationMetadata {
  const fullMeta: AgentCreationMetadata = {
    ...meta,
    total_existing_agents: allAgents.length,
    existing_agents_list: allAgents.map((a) => ({ id: a.id, name: a.name, template: a.template })),
  }
  try {
    const raw = localStorage.getItem(CREATION_LOGS_KEY)
    const list: AgentCreationMetadata[] = raw ? (JSON.parse(raw) as AgentCreationMetadata[]) : []
    list.unshift(fullMeta)
    localStorage.setItem(CREATION_LOGS_KEY, JSON.stringify(list.slice(0, 100), null, 2))
  } catch (e) {
    console.error('Failed to save agent creation log', e)
  }
  return fullMeta
}

export function readAgentCreationLogs(): AgentCreationMetadata[] {
  try {
    const raw = localStorage.getItem(CREATION_LOGS_KEY)
    return raw ? (JSON.parse(raw) as AgentCreationMetadata[]) : []
  } catch {
    return []
  }
}


