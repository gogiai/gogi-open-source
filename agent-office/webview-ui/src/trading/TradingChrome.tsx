import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'

import { AGENT_API_SPECS, checkHealth, fetchAgentActions, fetchAgentPolicy, fetchAgentState, getAgentStatus, loadAgentSettings, saveAgentSettings, saveApiKeys, sendEngineChat, type AgentActionsPage, type ServiceHealth, type ValidationResult } from './api'
import { MarketplacePanel } from './dataProviders'
import { bookStats, openPositions, orderCap, parseBrokers, pendingTrades, policyBrokerLabel, policyLines, type OpenPosition } from './book'
import { showFloorActivity, spawnFloorAgent } from './dispatch'
import { allocateLocalId, countRunningAgents, getAllFloorAgents, rememberAgent, setAgentRunning, type FloorAgent } from './floor'
import { defaultGogiTools, GOGI_ENDPOINT, GOGI_GROUPS, GOGI_TOOLS, toolByName } from './gogiCatalog'
import { readGogiBook, type GogiSnapshot } from './gogiClient'
import { probeBackendUrl } from './localBackends'
import { formatWorkingOrder, type WorkingOrder } from './tape'
import { buildAgentActions, mapApiActionsNewestFirst, type ActionCategory, type AgentActionItem } from './actions'
import { backendConnectionTone, BACKEND_CONNECTION_LABELS, type BackendConnectionStatus } from './backendConnection'
import { formatChatMarkdown } from './chatFormatting'
import { MCP_PLUGINS, RESEARCH_TOOLS } from './mcpMarketplace'
import {
  appendLog, chatTitle, clearAllAgentCache, defaultModel, hasApiKey, hasGogiKey, isTradeLog, isTradingAgent, keyTail,
  latestFeed, loadRecord, loadTriggers, logAgentCreation, MODEL_OPTIONS, normalizeChatText, openChat, readApiKey, readAgentCreationLogs, readAgentsRegistryLog, readDataApiKeys, readGogiKey, saveRecord, startNewChat, updateAgentsRegistryLog, writeApiKey, writeDataApiKeys, writeGogiKey,
  type AgentCreationMetadata, type AgentRecord, type ChatMessage, type LlmProvider, type McpConnection, type ResearchTrigger, type StrategyPlan,
} from './store'

const TABS = ['Overview', 'Actions', 'Positions', 'Trades', 'Logs', 'Chat', 'Settings', 'LLM', 'MCP', 'Policy', 'Data'] as const
type Tab = (typeof TABS)[number]

const TEMPLATES = ['trading', 'validator', 'research'] as const
const PROVIDERS: LlmProvider[] = ['anthropic', 'openai', 'google', 'openai-compatible']

export function TradingChrome({ focusedAgentId, onSelectAgent }: { focusedAgentId: number | null, onSelectAgent: (id: number) => void }) {
  const [floorAgentsList, setFloorAgentsList] = useState<FloorAgent[]>(getAllFloorAgents())
  const [runningAgentCount, setRunningAgentCount] = useState(() => countRunningAgents(getAllFloorAgents().map((agent) => agent.id)))
  const [pickedId, setPickedId] = useState<number | null>(focusedAgentId)
  const [overview, setOverview] = useState(true)
  const seat = floorAgentsList.find((agent) => agent.id === pickedId) ?? null
  const [open, setOpen] = useState(true)
  const [tab, setTab] = useState<Tab>('Actions')
  const [serverOpen, setServerOpen] = useState(false)
  const [killed, setKilled] = useState(false)
  const [wizard, setWizard] = useState(false)
  const [record, setRecord] = useState<AgentRecord | null>(null)
  const [draftKey, setDraftKey] = useState('')
  const [savedNote, setSavedNote] = useState('')
  const [chatInput, setChatInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [chatSendSuccess, setChatSendSuccess] = useState(false)
  const [mcpManage, setMcpManage] = useState<string | null>(null)
  const [triggers, setTriggers] = useState<ResearchTrigger[]>([])
  const [floorWatch, setFloorWatch] = useState<Record<number, string>>({})
  const [floorDetail] = useState<Record<number, string>>({})
  const [actionsPage, setActionsPage] = useState(1)
  const [actionsResult, setActionsResult] = useState<AgentActionsPage | null>(null)
  const [actionsLoading, setActionsLoading] = useState(false)
  const [actionsError, setActionsError] = useState('')
  const [researchHealth, setResearchHealth] = useState<ServiceHealth>({ status: 'unavailable', detail: 'checking' })
  const [validatorHealth, setValidatorHealth] = useState<ServiceHealth>({ status: 'unavailable', detail: 'checking' })
  const [showApiSpecModal, setShowApiSpecModal] = useState(false)
  const [showCreationLogsModal, setShowCreationLogsModal] = useState(false)
  const [serverUrlDraft, setServerUrlDraft] = useState('')
  const [backendStates, setBackendStates] = useState<Record<number, {
    status: BackendConnectionStatus
    health: ServiceHealth | null
    agentStatus: { ready: boolean; missing: string[] } | null
    error: string
  }>>({})
  const stickyTop = useRef<TopStats | null>(null)

  const updateRunningAgent = useCallback((agentId: number, running: boolean) => {
    setAgentRunning(agentId, running)
    setRunningAgentCount(countRunningAgents(floorAgentsList.map((agent) => agent.id)))
  }, [floorAgentsList])

  useEffect(() => {
    setRunningAgentCount(countRunningAgents(floorAgentsList.map((agent) => agent.id)))
  }, [floorAgentsList])

  useEffect(() => {
    if (!chatSendSuccess) return
    const timer = window.setTimeout(() => setChatSendSuccess(false), 1200)
    return () => window.clearTimeout(timer)
  }, [chatSendSuccess])

  function handleResetCache() {
    if (window.confirm('Reset all agent cache and clear local storage? This will clear all stale cached agent states, logs, and custom agents.')) {
      clearAllAgentCache()
      window.location.reload()
    }
  }

  useEffect(() => {
    if (!seat) {
      setRecord(null)
      setServerUrlDraft('')
      return
    }
    const loaded = loadRecord(seat)
    // If agent has no backend URL configured yet, do not load stale mock logs/tape
    if (!loaded.backendUrl) {
      loaded.tape = []
      loaded.logs = []
    }
    setRecord(loaded)
    setServerUrlDraft(loaded.backendUrl)
    setDraftKey('')
    setTab(isTradingAgent(seat.template) || seat.template === 'validator' ? 'Actions' : 'Overview')
    setServerOpen(!loaded.backendUrl)
    setOpen(true)
    setMcpManage(null)
    setTriggers(loadTriggers())
    setSavedNote('')
  }, [seat])

  useEffect(() => {
    let stop = false
    let inFlight = false
    const tick = async () => {
      if (inFlight) return
      inFlight = true
      try {
        const results = await Promise.all(floorAgentsList.map(async (agent) => {
          const target = loadRecord(agent).backendUrl.trim().replace(/\/+$/, '') || agent.backendUrl?.trim().replace(/\/+$/, '') || ''
          if (!target) {
            if (!stop) updateRunningAgent(agent.id, false)
            return { agent, health: { status: 'unavailable', detail: 'No backend URL' } as ServiceHealth }
          }
          const health = await checkHealth(`${target}/health`)
          if (stop) return { agent, health }
          let running = health.status === 'ok'
          if (running && isTradingAgent(agent.template)) {
            try {
              const status = await getAgentStatus(String(agent.id), agent.name, target)
              running = status.ready
            } catch {
              running = false
            }
          }
          updateRunningAgent(agent.id, running)
          return { agent, health }
        }))
        if (stop) return
        const research = results.find((result) => result.agent.template === 'research')
        const validator = results.find((result) => result.agent.template === 'validator')
        setResearchHealth(research?.health ?? { status: 'unavailable', detail: 'No research agent' })
        setValidatorHealth(validator?.health ?? { status: 'unavailable', detail: 'No validator agent' })
      } finally {
        inFlight = false
      }
    }
    void tick()
    const timer = window.setInterval(() => void tick(), 15000)
    return () => { stop = true; window.clearInterval(timer) }
  }, [floorAgentsList, updateRunningAgent])

  const currentBackendUrl = record && seat && String(record.id) === String(seat.id)
    ? record.backendUrl
    : seat?.backendUrl || ''
  const selectedBackendState = seat ? backendStates[seat.id] : undefined
  const connectionStatus = selectedBackendState?.status ?? (currentBackendUrl.trim() ? 'connecting' : 'offline')
  const backendConnected = connectionStatus === 'connected'
    ? true
    : connectionStatus === 'offline' || connectionStatus === 'disconnected'
      ? false
      : null
  const agentStatus = selectedBackendState?.agentStatus ?? null
  const agentStatusError = selectedBackendState?.error ?? ''

  // Poll every configured agent in the background so connection state and logs
  // stay current even when another agent or tab is selected.
  useEffect(() => {
    let stop = false
    let inFlight = false
    const syncAll = async () => {
      if (inFlight) return
      inFlight = true
      try {
        await Promise.all(floorAgentsList.map(async (agent) => {
          const loaded = loadRecord(agent)
          const backendUrl = loaded.backendUrl.trim().replace(/\/+$/, '')
          if (!backendUrl) {
            updateRunningAgent(agent.id, false)
            setBackendStates(current => ({
              ...current,
              [agent.id]: { status: 'offline', health: null, agentStatus: null, error: '' },
            }))
            return
          }

          setBackendStates(current => current[agent.id]
            ? current
            : {
                ...current,
                [agent.id]: {
                  status: 'connecting',
                  health: null,
                  agentStatus: null,
                  error: '',
                },
              })

          const health = await checkHealth(`${backendUrl}/health`)
          if (stop) return
          if (health.status !== 'ok') {
            updateRunningAgent(agent.id, false)
            setBackendStates(current => ({
              ...current,
              [agent.id]: { status: 'disconnected', health, agentStatus: null, error: health.detail },
            }))
            showFloorActivity(agent.id, 'Disconnected')
            setFloorWatch(prev => ({ ...prev, [agent.id]: 'Disconnected' }))
            return
          }

          try {
            const [agentStatus, backendState] = await Promise.all([
              getAgentStatus(String(agent.id), agent.name, backendUrl),
              fetchAgentState(agent.id, agent.name, backendUrl, agent.template),
            ])
            if (stop) return
            updateRunningAgent(agent.id, agentStatus.ready)
            const tape = Array.isArray(backendState.tape) ? backendState.tape : []
            const logs = Array.isArray(backendState.logs) ? backendState.logs : []
            const latest = loadRecord(agent)
            const updated = { ...latest, tape, logs }
            saveRecord(updated)
            setRecord(current => current?.id === agent.id ? { ...current, tape, logs } : current)
            setBackendStates(current => ({
              ...current,
              [agent.id]: { status: 'connected', health, agentStatus, error: '' },
            }))
            const activity = backendState.activityLabel || 'Watching'
            showFloorActivity(agent.id, activity)
            setFloorWatch(prev => ({ ...prev, [agent.id]: activity }))
          } catch (error) {
            if (stop) return
            const message = error instanceof Error ? error.message : String(error)
            updateRunningAgent(agent.id, false)
            setBackendStates(current => ({
              ...current,
              [agent.id]: { status: 'disconnected', health, agentStatus: null, error: message },
            }))
            showFloorActivity(agent.id, 'State unavailable')
            setFloorWatch(prev => ({ ...prev, [agent.id]: 'State unavailable' }))
          }
        }))
      } catch (error) {
        if (stop) return
        const message = error instanceof Error ? error.message : String(error)
        console.error('Failed to refresh agent backends', message)
      } finally {
        inFlight = false
      }
    }
    void syncAll()
    const timer = window.setInterval(() => void syncAll(), 5000)
    return () => { stop = true; window.clearInterval(timer) }
  }, [floorAgentsList, updateRunningAgent])

  // LOAD POLICY ON FRONTEND OPEN / AGENT SELECTION (Trading agents only)
  useEffect(() => {
    if (!seat || !currentBackendUrl.trim() || seat.template === 'research' || seat.template === 'validator') return
    let stop = false
    const loadPolicy = async () => {
      try {
        const policyData = await fetchAgentPolicy(seat.id, seat.name, currentBackendUrl)
        if (stop || !policyData) return
        setRecord(current => {
          if (!current) return current
          const filteredFeed = (current.feed || []).filter(item => item.tool !== 'get_policy')
          const policySnapshot = {
            tool: 'get_policy',
            at: new Date().toISOString(),
            ok: true,
            text: typeof policyData === 'string' ? policyData : JSON.stringify(policyData),
          }
          const updated = {
            ...current,
            feed: [policySnapshot, ...filteredFeed],
          }
          saveRecord(updated)
          return updated
        })
      } catch {
        // Backend doesn't support get_policy or is offline
      }
    }
    void loadPolicy()
    return () => { stop = true }
  }, [seat?.id, seat?.name, currentBackendUrl])

  useEffect(() => {
    if (!seat || !isTradingAgent(seat.template)) return
    const agentId = seat.id
    let stop = false
    let inFlight = false
    let retryDelay = 5000
    let timer = 0
    const pull = async () => {
      if (stop || inFlight) return
      inFlight = true
      try {
        const current = loadRecord(seat)
        const key = readGogiKey(agentId).trim()
        const symbol = current.workingOrder?.symbol || 'XAUUSD'
        const enabled = current.mcp.find((item) => item.id === 'gogi')?.tools ?? []
        const accountTools = ['get_positions', 'get_portfolio', 'list_brokers', 'list_pending_trades']
        const tools = accountTools.filter((name) => enabled.length === 0 || enabled.includes(name))
        let snapshots
        if (!key) {
          snapshots = [{ tool: 'get_positions', at: new Date().toISOString(), ok: false, text: 'This agent has no Gogi key saved. Add it in Settings.' }]
        } else {
          try {
            snapshots = await readGogiBook(key, tools.length ? tools : accountTools, symbol)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            snapshots = [{ tool: 'get_positions', at: new Date().toISOString(), ok: false, text: message }]
          }
        }
        if (stop) return
        retryDelay = snapshots.length > 0 && snapshots.every((snapshot) => snapshot.ok)
          ? 5000
          : Math.min(retryDelay * 2, 60000)
        setRecord((prev) => {
          if (!prev || prev.id !== agentId) return prev
          const updated = { ...prev, feed: mergeBookFeed(prev.feed, snapshots) }
          saveRecord(updated)
          return updated
        })
      } finally {
        inFlight = false
        if (!stop) timer = window.setTimeout(() => void pull(), retryDelay)
      }
    }
    void pull()
    return () => { stop = true; window.clearTimeout(timer) }
  }, [seat?.id, seat?.template])

  function commit(next: AgentRecord) { saveRecord(next); setRecord(next) }

  function connectAgent(url: string) {
    if (!record) return
    const backendUrl = url.trim().replace(/\/+$/, '')
    const changedBackend = backendUrl !== record.backendUrl
    if (changedBackend) updateRunningAgent(record.id, false)
    commit({
      ...record,
      backendUrl,
      ...(changedBackend ? { tape: [], logs: [], ledger: [] } : {}),
      version: record.version + 1,
    })
    setBackendStates(current => ({
      ...current,
      [record.id]: {
        status: backendUrl ? 'connecting' : 'offline',
        health: null,
        agentStatus: null,
        error: '',
      },
    }))
    setSavedNote(backendUrl ? `Connecting to ${backendUrl}...` : 'Server URL cleared.')
  }

  async function sendChat(text: string) {
    if (!record || !seat) return
    setChatSendSuccess(false)
    if (killed) {
      commit(appendLog(record, 'Kill switch blocked a chat send'))
      return
    }
    if (!isTradingAgent(record.template)) {
      setSavedNote('Chat is available through the trading engine for trading agents.')
      return
    }
    if (!record.backendUrl.trim() || backendConnected !== true) {
      setSavedNote('Connect to the trading engine before sending a chat message.')
      return
    }
    if (!agentStatus) {
      setSavedNote('Checking agent settings. Try again when the status check finishes.')
      return
    }
    const missingChatSettings = agentStatus.missing.filter((item) =>
      ['db_url', 'model', 'llm_api_key'].includes(item)
    )
    if (missingChatSettings.length) {
      setSavedNote(`Save the required settings before chatting: ${missingChatSettings.join(', ')}.`)
      return
    }
    
    setChatInput('')
    setBusy(true)
    
    // 1. Optimistically add user message
    let next = appendLog(record, `chat: ${text}`)
    next = { ...next, chat: [...next.chat, { role: 'user' as const, text }] }
    commit(next)

    try {
      // 2. Send only chat data; the engine resolves model, keys, MCP, and limits from DB.
      const response = await sendEngineChat({
        agent_id: String(record.id),
        session_id: record.chatId,
        message: text,
        backendUrl: record.backendUrl,
        agentName: record.name,
      })
      
      // 4. Add AI reply to UI
      let updated = loadRecord(seat)
      const reply = normalizeChatText(response.reply)
      updated = appendLog(updated, `reply: ${reply}`)
      updated = { 
        ...updated, 
        chat: [...updated.chat, { role: 'assistant' as const, text: reply }]
      }
      commit(updated)
      setChatSendSuccess(true)
      
    } catch (error) {
      setChatSendSuccess(false)
      const message = error instanceof Error ? error.message : String(error)
      commit({
        ...next,
        lastError: message,
        chat: [...next.chat, { role: 'assistant', text: `Error: ${message}` }],
      })
    } finally {
      setBusy(false)
    }
  }

  async function activateLlm() {
    if (!record) return
    const newKey = draftKey.trim()
    if (isTradingAgent(record.template) && record.backendUrl) {
      try {
        const response = await saveAgentSettings({
          agent_id: String(record.id),
          name: record.name,
          db_url: '',
          model: record.llm.model,
          llm_api_key: newKey,
          gogi_api_key: '',
          gogi_mcp_url: record.mcp.find((item) => item.id === 'gogi')?.endpoint || GOGI_ENDPOINT,
          tokens: record.llm.maxTokens || 1024,
          backendUrl: record.backendUrl,
        })
        setSavedNote(`Engine saved LLM settings${response.db_url_masked ? ` · database ${response.db_url_masked}` : ''}.`)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        setSavedNote(`Engine did not save the LLM key: ${message}. Configure the Postgres DSN in Settings first.`)
        return
      }
    }

    if (newKey) writeApiKey(record.id, newKey)
    const ready = hasApiKey(record.id) || Boolean(newKey)
    commit(appendLog({
      ...record,
      activated: ready,
      lastError: ready ? '' : 'API key required to activate.',
      version: record.version + 1,
    }, ready ? `activated ${record.llm.provider} ${record.llm.model}` : 'activation blocked, no LLM key'))
    setDraftKey('')
    if (!isTradingAgent(record.template)) {
      setSavedNote('Saved locally; this agent uses its own backend API, not the trading-engine settings API.')
    } else if (!record.backendUrl) {
      setSavedNote('Saved locally; connect and configure a trading engine before using engine chat.')
    }
  }

  async function saveMcpKey(key: string) {
    if (!record) return
    const cleanKey = key.trim()
    if (isTradingAgent(record.template) && record.backendUrl) {
      try {
        const response = await saveAgentSettings({
          agent_id: String(record.id),
          name: record.name,
          db_url: '',
          model: record.llm.model,
          llm_api_key: '',
          gogi_api_key: cleanKey,
          gogi_mcp_url: record.mcp.find((item) => item.id === 'gogi')?.endpoint || GOGI_ENDPOINT,
          tokens: record.llm.maxTokens || 1024,
          backendUrl: record.backendUrl,
        })
        setSavedNote(`Engine saved Gogi settings${response.db_url_masked ? ` · database ${response.db_url_masked}` : ''}.`)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        setSavedNote(`Engine did not save the Gogi key: ${message}. Configure the Postgres DSN in Settings first.`)
        return
      }
    }

    writeGogiKey(record.id, cleanKey)
    commit(appendLog({ ...record, lastError: '' }, 'gogi key saved'))
    if (!isTradingAgent(record.template) || !record.backendUrl) {
      setSavedNote('Gogi key saved locally; no trading-engine settings API was called.')
    }
  }

  function updatePlan(id: string, patch: Partial<StrategyPlan>) {
    if (!record) return
    const current = record.strategies.find((plan) => plan.id === id)
    const updated = current ? { ...current, ...patch } : undefined
    const brokers = parseBrokers(record.feed)
    const choice = updated ? planChoice(updated, brokers) : ''
    let chat = record.chat
    let line = `strategy ${patch.status ?? 'updated'}${updated ? `: ${updated.title}. ${choice}` : ''}`
    if (updated && patch.status === 'approved') line = `strategy approved: ${updated.title}. ${choice}. ${updated.thesis}`
    if (updated && patch.status === 'running') {
      const notice = tradeNotice(updated, brokers)
      line = notice.replace(/\n/g, ' ')
      chat = [...chat, { role: 'assistant' as const, text: notice }]
      showFloorActivity(record.id, `Trade recorded · ${updated.title}`)
      setFloorWatch((prev) => ({ ...prev, [record.id]: `Trade recorded · ${updated.title}` }))
    }
    if (updated && patch.status === 'rejected') line = `strategy rejected: ${updated.title}`
    commit(appendLog({ ...record, chat, strategies: record.strategies.map((plan) => (plan.id === id ? { ...plan, ...patch } : plan)), version: record.version + 1 }, line))
  }

  const trading = record ? isTradingAgent(record.template) : false
  const canAddMcp = trading || record?.template === 'validator'
  const floorFeed = record?.feed?.length ? record.feed : latestFeed()
  const book = bookStats(floorFeed)
  const tabs = TABS.filter((name) => {
    if (record?.template === 'research') {
      return ['Overview', 'Actions', 'Settings', 'Data'].includes(name)
    }
    if (record?.template === 'validator') {
      return ['Overview', 'Actions', 'Settings', 'Logs'].includes(name)
    }
    if (!trading) {
      if (['Policy', 'Positions', 'Trades'].includes(name)) return false
    }
    return true
  })

  useEffect(() => { if (record && !tabs.includes(tab)) setTab('Overview') }, [record?.template, tab])

  useEffect(() => {
    setActionsPage(1)
    setActionsResult(null)
    setActionsError('')
  }, [record?.id, record?.backendUrl])

  useEffect(() => {
    if (!record || !trading || tab !== 'Actions' || !record.backendUrl.trim()) {
      setActionsLoading(false)
      return
    }
    let stop = false
    let inFlight = false
    const refreshActions = async () => {
      if (inFlight) return
      inFlight = true
      setActionsLoading(true)
      setActionsError('')
      try {
        const result = await fetchAgentActions(record.id, record.backendUrl, actionsPage)
        if (!stop) setActionsResult(result)
      } catch (error) {
        if (!stop) setActionsError(error instanceof Error ? error.message : String(error))
      } finally {
        inFlight = false
        if (!stop) setActionsLoading(false)
      }
    }
    void refreshActions()
    const timer = window.setInterval(() => void refreshActions(), 30000)
    return () => {
      stop = true
      window.clearInterval(timer)
    }
  }, [record?.id, record?.backendUrl, actionsPage, tab, trading])

  const activity = trading
    ? mapApiActionsNewestFirst(actionsResult?.actions ?? [])
    : record ? buildAgentActions(record, triggers) : []
  const tradeActionCount = activity.filter((item) => item.category === 'entry' || item.category === 'exit').length
  const accountLabel = record ? policyBrokerLabel(record.feed || []) : '—'
  const missingChatSettings = agentStatus?.missing.filter((item) =>
    ['db_url', 'model', 'llm_api_key'].includes(item)
  ) ?? []
  const chatUnavailableReason = !trading
    ? 'Chat is available through the trading engine for trading agents.'
    : connectionStatus === 'offline'
      ? 'The trading engine is offline. Configure a backend URL to chat.'
      : connectionStatus === 'connecting'
        ? 'Connecting to the trading engine…'
        : connectionStatus === 'disconnected'
          ? `The trading engine is disconnected${agentStatusError ? `: ${agentStatusError}` : '. Check the server URL and try again.'}`
          : agentStatusError
            ? `Could not check agent settings: ${agentStatusError}`
          : !agentStatus
            ? 'Checking agent settings…'
            : missingChatSettings.length
              ? `Save the required settings to chat: ${missingChatSettings.join(', ')}.`
              : null
  const topStats = holdTopStats(stickyTop.current, overview ? 'floor' : String(record?.id ?? 'floor'), {
    equity: book.equity,
    dayPnl: book.dayPnl,
    open: book.positions,
    orders: ordersStat(record, book.orders),
    account: compactAccount(accountLabel),
    accountTitle: accountLabel,
  })
  stickyTop.current = topStats
  const connectTone = backendConnectionTone(connectionStatus)
  const connectLabel = BACKEND_CONNECTION_LABELS[connectionStatus]
  const researchSeat = floorAgentsList.find((agent) => agent.template === 'research')
  const researchWorkerUrl = researchSeat
    ? (loadRecord(researchSeat).backendUrl.trim() || researchSeat.backendUrl?.trim() || '')
    : ''

  return (
    <div className="contents">
      <header className="desk-topbar">
        <div className="desk-stats-bar">
          <div className="desk-brand">
            <div>
              <div className="text-xs font-semibold text-text leading-none">Agent Office</div>
              <div className="text-2xs text-text-muted mt-2">{killed ? 'Entries halted' : 'Paper floor'}</div>
            </div>
          </div>
          <Stat label="Equity" value={topStats.equity} />
          <Stat label="Day P&L" value={topStats.dayPnl} tone={pnlTone(topStats.dayPnl)} />
          <Stat label="Open" value={topStats.open} />
          <Stat label="Orders" value={topStats.orders} />
          <div className="desk-divider-v" />
          <Stat label="Account" value={topStats.account} title={topStats.accountTitle} />
          <button type="button" className={killed ? 'desk-btn desk-btn-danger-solid' : 'desk-btn desk-btn-danger'} onClick={() => setKilled((value) => !value)}>{killed ? 'Resume' : 'Stop trading'}</button>
        </div>
        <div className="pointer-events-auto">
          <button type="button" className="desk-btn desk-btn-primary" style={{ height: 36, padding: '0 14px' }} onClick={() => setWizard(true)}>+ Agent</button>
        </div>
      </header>

      {open && (
        <aside className="desk-panel">
          <div className="desk-panel-header">
            <div className="min-w-0">
              <div className="text-sm font-semibold text-text truncate">{overview ? 'Floor' : record?.name ?? 'Office'}</div>
              <div className="text-2xs text-text-muted mt-2 truncate">{overview ? `${floorAgentsList.length} seats` : record ? `${record.template}${seat?.locked ? ' · locked' : ''}` : 'Select a seat'}</div>
            </div>
            <div className="flex items-center gap-8 shrink-0">
              {!overview && record && (
                <button type="button" className={`desk-pill ${connectTone}`} onClick={() => setServerOpen((value) => !value)}>{connectLabel}</button>
              )}
              <button type="button" className="desk-btn desk-btn-sm desk-btn-ghost" onClick={() => setOpen(false)}>Close</button>
            </div>
          </div>
          <div className="desk-agent-strip">
            <button type="button" className={`desk-chip ${overview ? 'active' : ''}`} onClick={() => setOverview(true)}>Floor</button>
            {floorAgentsList.map((agent) => (
              <button key={agent.id} type="button" className={`desk-chip ${!overview && agent.id === pickedId ? 'active' : ''}`} onClick={() => { setOverview(false); setPickedId(agent.id); onSelectAgent(agent.id) }}>{agent.name}</button>
            ))}
          </div>
          {!overview && record && serverOpen && (
            <div className="desk-server-drawer">
              <div className="flex items-center gap-8">
                <input
                  className="desk-input font-mono text-xs"
                  style={{ height: 32 }}
                  placeholder="Enter this agent's backend URL"
                  value={serverUrlDraft}
                  onChange={(e) => setServerUrlDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      connectAgent(serverUrlDraft)
                    }
                  }}
                />
                <button
                  type="button"
                  className="desk-btn desk-btn-sm desk-btn-primary"
                  disabled={connectionStatus === 'connecting'}
                  onClick={() => connectAgent(serverUrlDraft)}
                >
                  {connectionStatus === 'connecting'
                    ? 'Connecting'
                    : connectionStatus === 'connected'
                      ? 'Update'
                      : 'Connect'}
                </button>
                {record.backendUrl && (
                  <button
                    type="button"
                    className="desk-btn desk-btn-sm"
                    onClick={() => {
                      const next = { ...record, backendUrl: '', tape: [], logs: [], ledger: [], version: record.version + 1 }
                      commit(next)
                      setServerUrlDraft('')
                      updateRunningAgent(record.id, false)
                      setBackendStates(current => ({
                        ...current,
                        [record.id]: { status: 'offline', health: null, agentStatus: null, error: '' },
                      }))
                      setSavedNote('Disconnected from agent server.')
                    }}
                  >
                    Disconnect
                  </button>
                )}
              </div>
            </div>
          )}
          {!overview && (
          <div className="desk-tab-bar">
            {tabs.map((name) => (
              <button key={name} type="button" className={`desk-tab ${tab === name ? 'active' : ''}`} onClick={() => setTab(name)}>
                {name}
                {name === 'Actions' && tradeActionCount > 0 && <span className="desk-tab-badge">{tradeActionCount}</span>}
              </button>
            ))}
          </div>
          )}
          <div className={`desk-body text-text ${!overview && tab === 'Chat' ? 'is-chat' : ''}`}>
            {savedNote && <p role="status" aria-live="polite" className="m-0 mb-12 text-xs" style={{ color: /failed|did not save|error|not ready|needs setup|disconnected|unreachable/i.test(savedNote) ? '#f87171' : '#4ade80' }}>{savedNote}</p>}
            {overview && (
              <FloorOverview
                agents={floorAgentsList}
                researchHealth={researchHealth}
                validatorHealth={validatorHealth}
                onOpenApiSpecs={() => setShowApiSpecModal(true)}
                onOpenCreationLogs={() => setShowCreationLogsModal(true)}
                runningAgentCount={runningAgentCount}
              />
            )}
            {!overview && !record && <p className="m-0 text-text-muted">Click a trading character to inspect it.</p>}
            {!overview && record && tab === 'Overview' && (
              <Overview record={record} seat={seat} killed={killed} researchHealth={researchHealth} validatorHealth={validatorHealth} triggers={triggers} activity={floorWatch[record.id] ?? ''} detail={floorDetail[record.id] ?? ''} connectionStatus={connectionStatus} backendConnected={backendConnected} agentStatus={agentStatus} onGoToSettings={() => setTab('Settings')} onPause={() => { const paused = !record.paused; commit({ ...record, paused, version: record.version + 1 }); setSavedNote(paused ? 'Saved. Agent is paused.' : 'Saved. Agent is active.') }} />
            )}
            {!overview && record && tab === 'Settings' && <SettingsForm key={record.id} record={record} locked={seat?.locked ?? false} researchHealth={researchHealth} researchWorkerUrl={researchWorkerUrl} onSave={(next) => {
              const backendChanged = next.backendUrl !== record.backendUrl
              commit({ ...next, version: record.version + 1 })
              if (backendChanged) {
                setBackendStates(current => ({
                  ...current,
                  [record.id]: {
                    status: next.backendUrl ? 'connecting' : 'offline',
                    health: null,
                    agentStatus: null,
                    error: '',
                  },
                }))
                setSavedNote(next.backendUrl ? `Connecting to ${next.backendUrl}...` : 'Server URL cleared.')
              } else {
                setSavedNote(next.backendUrl ? 'Settings saved to the agent server.' : 'Saved locally. No agent backend settings API was called.')
              }
            }} />}
            {!overview && record && tab === 'LLM' && (
              <LlmForm record={record} draftKey={draftKey} savedNote={savedNote} locked={seat?.locked ?? false} onDraftKey={setDraftKey} onChange={(next) => setRecord(next)} onActivate={() => void activateLlm()} />
            )}
            {!overview && record && tab === 'MCP' && (
              <McpPanel record={record} canAdd={canAddMcp && !(seat?.locked ?? false)} algoTools={Boolean(seat?.algoTools)} manage={mcpManage} onManage={setMcpManage} brokers={parseBrokers(record.feed)} onInstall={(id) => { if (id === 'gogi') { const connection: McpConnection = { id: 'gogi', name: 'Gogi', endpoint: GOGI_ENDPOINT, tools: defaultGogiTools(Boolean(seat?.algoTools)) }; commit({ ...record, lastError: '', mcp: [connection, ...record.mcp.filter((item) => item.id !== 'gogi')], version: record.version + 1 }); return } const plugin = MCP_PLUGINS.find((item) => item.id === id); if (!plugin) return; commit({ ...record, mcp: [...record.mcp, { id: plugin.id, name: plugin.name, endpoint: plugin.endpoint, tools: RESEARCH_TOOLS }], version: record.version + 1 }) }} onTools={(id, tools) => commit({ ...record, mcp: record.mcp.map((item) => (item.id === id ? { ...item, tools } : item)), version: record.version + 1 })} onSaveKey={(key) => void saveMcpKey(key)} onRemove={(id) => commit({ ...record, mcp: record.mcp.filter((item) => item.id !== id), version: record.version + 1 })} />
            )}
            {!overview && record && tab === 'Policy' && <PolicyPanel record={record} busy={busy} onRefresh={() => console.log("Manual refresh disabled")} />}
            {!overview && record && tab === 'Positions' && <PositionsPanel record={record} />}
            {!overview && record && tab === 'Trades' && <TradesPanel record={record} />}
            {!overview && record && tab === 'Data' && <DataPanel record={record} backendUrl={record.backendUrl} onChange={(next) => commit(next)} />}
            {!overview && record && tab === 'Logs' && <LogsPanel record={record} backendConnected={backendConnected} />}
            {!overview && record && tab === 'Actions' && (
              <ActionsPanel
                items={activity}
                loading={trading && actionsLoading}
                error={trading ? actionsError : ''}
                pagination={trading ? actionsResult?.pagination : undefined}
                onPage={setActionsPage}
              />
            )}
            {!overview && record && tab === 'Chat' && (
              <ChatPanel record={record} input={chatInput} busy={busy} sendSuccess={chatSendSuccess} killed={killed} unavailableReason={chatUnavailableReason} brokers={parseBrokers(record.feed)} cap={orderCap(record.feed)} onInput={(value) => {
                setChatInput(value)
                setChatSendSuccess(false)
              }} onSend={(event) => { event.preventDefault(); if (chatInput.trim()) void sendChat(chatInput.trim()) }} onApprove={(id, choice) => updatePlan(id, { status: 'approved', ...choice })} onReject={(id) => updatePlan(id, { status: 'rejected' })} onStart={(id) => updatePlan(id, { status: 'running' })} onNewChat={() => { setChatInput(''); setChatSendSuccess(false); commit(startNewChat(record)) }} onOpenChat={(id) => { setChatInput(''); setChatSendSuccess(false); commit(openChat(record, id)) }} />
            )}
          </div>
        </aside>
      )}

      {!open && <button type="button" className="desk-btn desk-btn-primary absolute top-74 right-12 z-30" onClick={() => setOpen(true)}>Open desk</button>}
      <button
        type="button"
        className="desk-btn desk-btn-sm fixed bottom-4 left-4 z-50"
        onClick={handleResetCache}
      >
        Reset cache
      </button>
      {wizard && (
        <AddAgentWizard
          onClose={() => setWizard(false)}
          onCreate={(agent, metaDraft) => {
            rememberAgent(agent)
            spawnFloorAgent(agent)
            const all = getAllFloorAgents()
            const fullMeta = logAgentCreation(metaDraft, all)
            updateAgentsRegistryLog(all)
            setFloorAgentsList(all)

            const rec = loadRecord(agent)
            const createdMsg = `[${new Date().toLocaleTimeString()}] Agent Created: ${fullMeta.name} | Type: ${fullMeta.template} | Backend: ${fullMeta.backendUrl} | MCP: ${fullMeta.mcpEndpoints[0] ?? 'none'} | Total Agents: ${fullMeta.total_existing_agents}`
            rec.logs = [createdMsg, ...rec.logs]
            saveRecord(rec)
            setPickedId(agent.id)
            onSelectAgent(agent.id)
            setOverview(false)
            setWizard(false)
          }}
        />
      )}
      {showApiSpecModal && <AgentApiSpecModal onClose={() => setShowApiSpecModal(false)} />}
      {showCreationLogsModal && <AgentCreationLogsModal onClose={() => setShowCreationLogsModal(false)} />}
    </div>
  )
}

function heartbeat(record: AgentRecord, researchHealth: ServiceHealth, validatorHealth: ServiceHealth): string {
  if (record.template === 'research') return record.backendUrl ? researchHealth.detail : 'no server URL'
  if (record.template === 'validator') return record.backendUrl ? validatorHealth.detail : 'no server URL'
  if (isTradingAgent(record.template)) {
    if (bookStats(record.feed).connected) return 'gogi connected'
    if (hasGogiKey(record.id)) return 'key saved'
    return 'no gogi key'
  }
  return validatorHealth.detail
}

type TopStats = {
  id: string
  equity: string
  dayPnl: string
  open: string
  orders: string
  account: string
  accountTitle: string
}

function holdTopStats(previous: TopStats | null, id: string, next: Omit<TopStats, 'id'>): TopStats {
  const same = previous?.id === id ? previous : null
  return {
    id,
    equity: keepStat(next.equity, same?.equity),
    dayPnl: keepStat(next.dayPnl, same?.dayPnl),
    open: keepStat(next.open, same?.open),
    orders: keepStat(next.orders, same?.orders),
    account: keepStat(next.account, same?.account),
    accountTitle: keepStat(next.accountTitle, same?.accountTitle),
  }
}

function keepStat(next: string, previous?: string): string {
  if (previous && (next === '—' || !next.trim())) return previous
  return next
}

function mergeBookFeed(previous: GogiSnapshot[], incoming: GogiSnapshot[]): GogiSnapshot[] {
  const feed = [...previous]
  for (const snap of incoming) {
    const index = feed.findIndex((item) => item.tool === snap.tool)
    if (index < 0) {
      feed.unshift(snap)
      continue
    }
    if (snap.ok || !feed[index].ok) feed[index] = snap
  }
  return feed
}

function Stat({ label, value, tone, title }: { label: string; value: string; tone?: string; title?: string }) {
  return (
    <div className="desk-stat" title={title}>
      <div className="desk-stat-label">{label}</div>
      <div className="desk-stat-value" style={tone ? { color: tone } : undefined}>{value}</div>
    </div>
  )
}
function Row({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className="desk-kv-row">
      <span className="text-text-muted shrink-0">{label}</span>
      <span className="text-right" style={tone ? { color: tone } : undefined}>{value}</span>
    </div>
  )
}
function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="flex flex-col gap-6 text-2xs font-medium text-text-muted">{label}{children}</label>
}
const fieldClass = 'desk-input'

function pnlTone(value: string): string | undefined {
  if (value.startsWith('+')) return '#4ade80'
  if (value.startsWith('-') || value.startsWith('−')) return '#fb7185'
  return undefined
}

function compactAccount(label: string): string {
  const main = label.split('·')[0]?.trim() || label
  return main.length > 18 ? `${main.slice(0, 16)}…` : main
}

function ordersStat(record: AgentRecord | null, pendingCount: string): string {
  const pending = pendingCount === '—' ? 0 : Number(pendingCount) || 0
  const armed = record?.workingOrder && record.workingOrder.state !== 'sending' ? 1 : 0
  if (!armed && pendingCount === '—') return '—'
  if (armed && pending) return `${pending} pending · 1 armed`
  if (armed) return '1 armed'
  return String(pending)
}

const ACTION_FILTERS: Array<{ id: 'all' | ActionCategory; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'entry', label: 'Entries' },
  { id: 'exit', label: 'Exits' },
  { id: 'blocked', label: 'Blocked' },
  { id: 'check', label: 'Checks' },
  { id: 'rule', label: 'Rules' },
  { id: 'alert', label: 'Alerts' },
]

function ActionsPanel({
  items,
  loading,
  error,
  pagination,
  onPage,
}: {
  items: AgentActionItem[]
  loading: boolean
  error: string
  pagination?: AgentActionsPage['pagination']
  onPage: (page: number) => void
}) {
  const [filter, setFilter] = useState<'all' | ActionCategory>('all')
  const counts = new Map<string, number>()
  for (const item of items) counts.set(item.category, (counts.get(item.category) ?? 0) + 1)
  const visible = filter === 'all' ? items : items.filter((item) => item.category === filter)
  const totalItems = pagination?.total_items ?? items.length
  const currentPage = pagination?.page ?? 1
  const totalPages = pagination?.total_pages ?? 1
  return (
    <div className="flex flex-col gap-12">
      <div className="flex items-center justify-between gap-10">
        <div>
          <div className="desk-section-title">Activity</div>
          <p className="m-0 mt-4 text-xs text-text-muted">What this agent did, and why.</p>
        </div>
        <span className="desk-pill">{totalItems} total actions</span>
      </div>
      {loading && <p role="status" className="m-0 text-xs text-text-muted">Loading actions…</p>}
      {error && <p role="alert" className="m-0 text-xs text-red-500 font-bold">Could not load actions: {error}</p>}
      <div className="desk-segment" style={{ overflowX: 'auto' }}>
        {ACTION_FILTERS.map((option) => {
          const count = option.id === 'all' ? items.length : counts.get(option.id) ?? 0
          if (option.id !== 'all' && count === 0) return null
          return (
            <button key={option.id} type="button" className={`desk-segment-btn ${filter === option.id ? 'active' : ''}`} onClick={() => setFilter(option.id)}>
              {option.label}
              <span className="text-2xs text-text-muted">{count}</span>
            </button>
          )
        })}
      </div>
      {visible.length === 0 && (
        <div className="desk-card">
          <p className="m-0 text-xs text-text-muted">No activity yet. Entries, exits, blocked orders, and checks show up here as the agent runs.</p>
        </div>
      )}
      {visible.map((item) => <ActionCard key={item.id} item={item} />)}
      {pagination && (
        <div className="flex items-center justify-between gap-8">
          <button type="button" className="desk-btn desk-btn-sm" disabled={!pagination.has_previous || loading} onClick={() => onPage(currentPage - 1)}>
            Previous
          </button>
          <span className="text-2xs text-text-muted">Page {currentPage} of {totalPages} · {totalItems} total actions</span>
          <button type="button" className="desk-btn desk-btn-sm" disabled={!pagination.has_next || loading} onClick={() => onPage(currentPage + 1)}>
            Next
          </button>
        </div>
      )}
    </div>
  )
}

function ActionCard({ item }: { item: AgentActionItem }) {
  const pill = item.category === 'entry' ? 'ok' : item.category === 'exit' ? 'bad' : item.category === 'blocked' || item.category === 'alert' ? 'warn' : item.category === 'rule' ? 'info' : ''
  return (
    <article className={`action-card cat-${item.category}`}>
      <div className="flex items-start justify-between gap-10">
        <div className="min-w-0">
          <div className="flex items-center gap-8 flex-wrap">
            <span className={`desk-pill ${pill}`}>{item.badge}</span>
            {item.time && <span className="text-2xs font-mono text-text-muted">{item.time}</span>}
          </div>
          <div className="mt-8 text-sm font-semibold text-text">{item.headline}</div>
        </div>
        {item.price != null && (
          <div className="text-sm font-semibold tabular-nums shrink-0">${item.price.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
        )}
      </div>
      {item.reason && <div className="action-reason-box">{formatChatMarkdown(item.reason)}</div>}
      <div className="action-meta-row">
        {item.outcome && <span className="action-meta-chip">{item.outcome}</span>}
        {item.symbol && <span className="action-meta-chip">{item.symbol}</span>}
        {item.timeframe && <span className="action-meta-chip">{item.timeframe}</span>}
        {item.strategy && <span className="action-meta-chip">{item.strategy}</span>}
        {item.positionState && <span className="action-meta-chip">pos {item.positionState}</span>}
        {item.broker && <span className="action-meta-chip">{item.broker}</span>}
      </div>
    </article>
  )
}

function ledgerTone(status: string): string {
  if (status === 'sent' || status === 'open') return 'ok'
  if (status === 'failed' || status === 'unavailable' || status === 'unmatched') return 'bad'
  if (status === 'blocked') return 'warn'
  return ''
}

function ledgerTime(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleTimeString()
}

function TradesPanel({ record }: { record: AgentRecord }) {
  const pending = pendingTrades(record.feed)
  const order = record.workingOrder
  const brokers = parseBrokers(record.feed)
  const broker = order ? brokers.find((item) => item.id === String(order.brokerId)) : null
  const symbols = agentSymbols(record)
  const agentPending = pending.filter((item) => pendingBelongsToAgent(item.summary, symbols, order))
  const gogiPull = record.feed.find((item) => item.tool === 'get_positions')
  const ledger = record.ledger ?? []
  return (
    <div className="flex flex-col gap-12">
      {gogiPull && !gogiPull.ok && <p className="m-0 text-xs" style={{ color: '#fcd34d' }}>{gogiPull.text}</p>}
      <div className="desk-card">
        <div className="desk-section-title">Broker ledger</div>
        <p className="m-0 text-xs text-text-muted">Kept on this agent. Match these tickets and broker replies against the TradeLocker terminal.</p>
        {ledger.length === 0 && <p className="m-0 text-xs text-text-muted">No broker events yet. The next position check, order, or close is written here.</p>}
        {ledger.slice(0, 40).map((entry, index) => (
          <div key={`${entry.at}-${entry.kind}-${index}`} className="flex flex-col gap-4 border-t border-border pt-8">
            <div className="flex items-center justify-between gap-8">
              <span className="text-2xs text-text-muted font-mono">{ledgerTime(entry.at)} · {entry.kind} · {entry.source || 'scheduler'}</span>
              <span className={`desk-pill ${ledgerTone(entry.status)}`}>{entry.status}</span>
            </div>
            <p className="m-0 text-xs text-text-secondary">{entry.summary}</p>
          </div>
        ))}
      </div>
      <div className="desk-card">
        <div className="desk-section-title">Armed plan</div>
        {!order && <p className="m-0 text-xs text-text-muted">No working order. The agent saves one with set_working_order.</p>}
        {order && (
          <>
            <div className="flex items-center justify-between gap-8">
              <div className="text-sm font-semibold">{order.side} {order.quantity} {order.symbol}</div>
              <span className={`desk-pill ${order.state === 'in' ? 'ok' : order.state === 'sending' ? 'warn' : ''}`}>{order.state}</span>
            </div>
            <div className="text-xs text-text-muted">{order.timeframe} · {broker?.label ?? `broker ${order.brokerId}`}</div>
            <p className="m-0 text-xs text-text-secondary">{formatWorkingOrder(order)}</p>
          </>
        )}
      </div>
      <div className="desk-card">
        <div className="desk-section-title">Pending confirms</div>
        {agentPending.length === 0 && <p className="m-0 text-xs text-text-muted">Nothing waiting on a Gogi confirm.</p>}
        {agentPending.map((item) => (
          <div key={item.id} className="desk-kv-row">
            <span className="text-text-muted">{item.status}</span>
            <span>{item.summary}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

function PositionsPanel({ record }: { record: AgentRecord }) {
  const symbols = agentSymbols(record)
  const order = record.workingOrder
  const rows = openPositions(record.feed).filter((row) => Math.abs(row.qty) > 0 && (heldByAgent(row, symbols) || matchesWorkingOrder(row, order)))
  const pnl = rows.reduce((sum, row) => sum + (row.pnl ?? 0), 0)
  const pullError = record.feed.find((item) => item.tool === 'get_positions' && !item.ok)
  return (
    <div className="flex flex-col gap-12">
      <div className="desk-kpi-grid">
        <div className="desk-kpi-tile">
          <div className="desk-stat-label">Unrealized</div>
          <div className="text-lg font-semibold tabular-nums" style={{ color: pnl < 0 ? '#fb7185' : '#4ade80' }}>{moneyText(pnl, true)}</div>
        </div>
        <div className="desk-kpi-tile">
          <div className="desk-stat-label">Tickets</div>
          <div className="text-lg font-semibold tabular-nums">{rows.length}</div>
        </div>
      </div>
      {pullError && <p className="m-0 text-xs" style={{ color: '#fcd34d' }}>{pullError.text}</p>}
      {rows.length === 0 && <div className="desk-card"><p className="m-0 text-xs text-text-muted">No open position on this agent’s symbols.</p></div>}
      {rows.map((row) => <PositionRow key={row.id} row={row} />)}
    </div>
  )
}

function PositionRow({ row }: { row: OpenPosition }) {
  const down = (row.pnl ?? 0) < 0; const side = /short/i.test(row.side) ? 'short' : 'long'
  return (
    <article className="position-card">
      <header><div><h3>{row.symbol}<span className="side-pill">{side}</span></h3><div style={{ color: 'var(--color-text-muted)', marginTop: 4 }}>{isLotSymbol(row.symbol) ? `${row.qty} lot${Math.abs(row.qty) === 1 ? '' : 's'}` : row.qty} · {row.label}</div></div><div className="position-pnl" style={{ color: down ? '#ffb15a' : '#89d185' }}>{row.pnl == null ? '—' : moneyText(row.pnl, true)}</div></header>
      <dl className="position-facts"><div><dt>Last</dt><dd>{row.price == null ? '—' : moneyText(row.price, false)}</dd></div><div><dt>Value</dt><dd>{row.value == null ? '—' : moneyText(row.value, false)}</dd></div><div><dt>Entry</dt><dd>{row.entry == null ? '—' : moneyText(row.entry, false)}</dd></div><div><dt>Day</dt><dd style={{ color: (row.dayPnl ?? 0) < 0 ? '#ffb15a' : '#89d185' }}>{row.dayPnl == null ? '—' : moneyText(row.dayPnl, true)}</dd></div></dl>
    </article>
  )
}

function isLotSymbol(symbol: string): boolean { const compact = symbol.replace(/[^A-Za-z]/g, '').toUpperCase(); return /^(XAU|XAG)/.test(compact) || /(EUR|GBP|JPY|AUD|NZD|CAD|CHF)/.test(compact) }
function compactSymbol(symbol: string): string { return symbol.toUpperCase().replace(/[^A-Z0-9]/g, '') }
function symbolsMatch(a: string, b: string): boolean { return a === b || a.startsWith(b) || b.startsWith(a) }
function moneyText(value: number, signed: boolean): string { const amount = Math.round(value * 100) / 100; const text = Math.abs(amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); if (!signed) return `$${text}`; if (amount > 0) return `+$${text}`; if (amount < 0) return `-$${text}`; return '$0.00' }

function agentSymbols(record: AgentRecord): Set<string> {
  const found = new Set<string>()
  const add = (value: string) => { const compact = compactSymbol(value); if (!compact) return; found.add(compact); const base = compact.replace(/USD$/, ''); if (base) found.add(base) }
  if (record.workingOrder?.symbol) add(record.workingOrder.symbol)
  for (const row of record.tape ?? []) add(row.symbol)
  const text = [...record.strategies.map((plan) => `${plan.title} ${plan.thesis}`), ...record.logs.filter((line) => isTradeLog(line) || /Sent (Buy|Sell)|set_working_order/i.test(line))].join(' ')
  for (const match of text.matchAll(/\b(BTC|ETH|SOL|AAPL|AMZN|TSLA|NVDA|SPY|QQQ|MSFT|XAU|XAG|XAUUSD|XAGUSD|BTCUSD|ETHUSD)(?:\/USD|-USD|USD)?\b/gi)) { add(match[1]) }
  for (const match of text.matchAll(/\b([A-Z]{2,6}USD|[A-Z]{1,5}\/[A-Z]{3})\b/g)) { add(match[1]) }
  return found
}

function heldByAgent(row: OpenPosition, symbols: Set<string>): boolean { if (symbols.size === 0) return false; const base = compactSymbol(row.symbol); for (const symbol of symbols) { if (symbolsMatch(base, symbol)) return true } return false }
function pendingBelongsToAgent(summary: string, symbols: Set<string>, order: WorkingOrder | undefined): boolean { if (order?.symbol && symbolsMatch(compactSymbol(summary), compactSymbol(order.symbol))) return true; if (symbols.size === 0) return false; const compact = compactSymbol(summary); for (const symbol of symbols) { if (compact.includes(symbol) || symbolsMatch(compact, symbol)) return true } return false }
function matchesWorkingOrder(row: OpenPosition, order: WorkingOrder | undefined): boolean { if (!order) return false; if (order.brokerId && row.brokerId !== String(order.brokerId)) return false; return symbolsMatch(compactSymbol(row.symbol), compactSymbol(order.symbol)) }

type ParsedDecision = {
  time: string
  reason: string
}

function parseDecisionLog(line: string): ParsedDecision | null {
  const m = line.match(/^(?:\[?(\d{1,2}:\d{2}:\d{2}\s*[AP]M)\]?)?\s*(?:\[([^\]]+)\])?\s*Decision:\s*([A-Za-z]+)\s*\|\s*Reason:\s*(.*)$/i)
  if (!m) return null
  return {
    time: m[1] || '',
    reason: m[4].trim(),
  }
}

function formatLogLine(line: string): string {
  const timeMatch = line.match(/^\[?(\d{1,2}:\d{2}:\d{2}\s*[AP]M)\]?\s*(.*)$/i)
  const timestamp = timeMatch?.[1] ?? ''
  const rest = timeMatch ? timeMatch[2] : line
  const prefix = timestamp ? `${timestamp} — ` : ''
  const decisionMatch = rest.match(/^(?:\[([^\]]+)\]\s*)?Decision:\s*[A-Za-z]+\s*\|\s*Reason:\s*(.*)$/i)
  if (decisionMatch) {
    return `${prefix}${decisionMatch[2].replace(/\s*\|\s*(?:Symbol|TF|Pos):\s*[^|]*/gi, '').trim()}`
  }

  const orderMatch = rest.match(/^Action \[order\]:\s*Called\s+(?:execute_trade|close_positions)\s+on broker\s+([^|]+)\|\s*Symbol:\s*([^|]+)/i)
  if (orderMatch) {
    return `${prefix}Broker order submitted for ${orderMatch[2].trim()} on account ${orderMatch[1].trim()}.`
  }

  const statement = rest.replace(/^\[[^\]]+\]\s*/, '').replace(/\s*\|\s*(?:Symbol|TF|Pos):\s*[^|]*/gi, '').trim()
  return statement ? `${prefix}${statement}` : ''
}

export type ExecutionCardData = {
  timestamp: string
  symbol: string
  reason: string
}

function buildExecutionCards(record: AgentRecord): ExecutionCardData[] {
  const tape = record.tape ?? []
  const logs = record.logs ?? []
  const decisions: ParsedDecision[] = []
  for (const line of logs) {
    const dec = parseDecisionLog(line)
    if (dec) decisions.push(dec)
  }

  const cards: ExecutionCardData[] = []
  const usedDecisions = new Set<number>()

  tape.slice(0, 40).forEach((row, tapeIdx) => {
    const rawTime = row.at
      ? row.at.includes('T')
        ? new Date(row.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
        : row.at
      : ''

    let decIdx = -1
    if (rawTime) {
      decIdx = decisions.findIndex((d, idx) => !usedDecisions.has(idx) && (d.time === rawTime || d.time.slice(0, 5) === rawTime.slice(0, 5)))
    }
    if (decIdx === -1 && tapeIdx < decisions.length && !usedDecisions.has(tapeIdx)) {
      decIdx = tapeIdx
    }

    const dec = decIdx !== -1 ? decisions[decIdx] : null
    if (decIdx !== -1) usedDecisions.add(decIdx)

    cards.push({
      timestamp: dec?.time || rawTime || 'Recent',
      symbol: row.symbol,
      reason: dec?.reason || '',
    })
  })

  // Also include any leftover decisions that had no matching tape row
  decisions.forEach((dec, idx) => {
    if (usedDecisions.has(idx)) return

    const symbols = Array.from(agentSymbols(record))
    cards.push({
      timestamp: dec.time || 'Recent',
      symbol: symbols[0] || 'BTCUSD',
      reason: dec.reason,
    })
  })

  return cards
}

function ExecutionCard({ item }: { item: ExecutionCardData }) {
  const statement = formatLogLine(item.reason)
  if (!statement) return null
  const timestamp = item.timestamp && item.timestamp !== 'Recent' ? `${item.timestamp} — ` : ''
  return <p className="m-0 text-xs text-text" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{timestamp}{statement}</p>
}

function FloorOverview({
  agents,
  researchHealth,
  validatorHealth,
  onOpenApiSpecs,
  onOpenCreationLogs,
  runningAgentCount,
}: {
  agents: FloorAgent[]
  researchHealth: ServiceHealth
  validatorHealth: ServiceHealth
  onOpenApiSpecs: () => void
  onOpenCreationLogs: () => void
  runningAgentCount: number
}) {
  return (
    <div className="flex flex-col gap-12">
      <div className="desk-card">
        <div className="desk-section-title">Floor</div>
        <p className="m-0 text-xs text-text-muted">Pick a seat to see what that agent is doing. Activity is the record of entries, exits, and why.</p>
        <Row label="Running agents" value={String(runningAgentCount)} />
        <div className="flex gap-8">
          <button type="button" className="desk-btn desk-btn-sm desk-btn-primary" onClick={onOpenApiSpecs}>API specs</button>
          <button type="button" className="desk-btn desk-btn-sm" onClick={onOpenCreationLogs}>Registry</button>
        </div>
      </div>
      {agents.map((agent) => (
        <div key={agent.id} className="desk-card">
          <div className="flex items-center justify-between gap-8">
            <span className="text-sm font-semibold">{agent.name}</span>
            <span className="desk-pill">{agent.template}</span>
          </div>
          <p className="m-0 text-xs text-text-muted">{agent.note}</p>
          <div className="text-2xs font-mono text-text-muted">
            {agent.backendUrl || 'No backend URL'}
          </div>
        </div>
      ))}
      <div className="desk-card">
        <Row label="Research" value={researchHealth.detail} />
        <Row label="Validator" value={validatorHealth.detail} />
      </div>
    </div>
  )
}

function AgentServerGuideCard({
  backendUrl,
  backendConnected,
}: {
  backendUrl: string
  backendConnected: boolean | null
}) {
  const notConfigured = !backendUrl.trim()
  const isRefused = backendConnected === false
  return (
    <div className={`p-8 rounded-lg border-2 grid gap-6 ${notConfigured ? 'border-yellow-500/60 bg-yellow-950/20' : 'border-red-500/60 bg-red-950/20'}`}>
      <div className="flex items-center gap-3">
        <span className="text-base">{notConfigured ? 'ℹ️' : '⚠️'}</span>
        <div>
          <strong className="text-xs text-text block">
            {notConfigured ? 'No Agent Server URL Set' : isRefused ? `Agent backend is not ready: ${backendUrl}` : `Cannot Connect to Agent Server (${backendUrl})`}
          </strong>
          <span className="text-2xs text-text-muted">
            {notConfigured
              ? 'Enter this agent’s backend URL in the Server bar above and connect.'
              : isRefused
              ? 'The server responded, but its health check or required API is not ready. Check the backend database/settings, then retry.'
              : 'The server did not respond. Check if your agent backend is running.'}
          </span>
        </div>
      </div>

      <div className="grid gap-4 text-2xs bg-bg p-6 rounded border border-border">
        <strong className="text-xs text-text">Connect this agent:</strong>
        <p className="m-0 text-text-muted">After the backend connects, open Settings to provide its Postgres DSN.</p>

        <div className="text-2xs text-text-muted">
          * Connection status requires a healthy backend and a working agent API. If the server responds but its database or pool is not ready, configure it in Settings.
        </div>
      </div>
    </div>
  )
}

function Overview({
  record,
  seat,
  killed,
  researchHealth,
  validatorHealth,
  triggers,
  activity,
  detail,
  connectionStatus,
  backendConnected,
  agentStatus,
  onGoToSettings,
  onPause,
}: {
  record: AgentRecord
  seat: FloorAgent | null
  killed: boolean
  researchHealth: ServiceHealth
  validatorHealth: ServiceHealth
  triggers: ResearchTrigger[]
  activity: string
  detail: string
  connectionStatus: BackendConnectionStatus
  backendConnected: boolean | null
  agentStatus?: { ready: boolean; missing: string[] } | null
  onGoToSettings?: () => void
  onPause: () => void
}) {
  const book = bookStats(record.feed)
  const running = record.strategies.find((plan) => plan.status === 'running')
  const isConnected = connectionStatus === 'connected'

  const status = record.paused
    ? 'Paused'
    : BACKEND_CONNECTION_LABELS[connectionStatus]

  const latestAction = buildAgentActions(record, triggers)[0]

  return (
    <div className="flex flex-col gap-12">
      {!isConnected && (
        <AgentServerGuideCard
          backendUrl={record.backendUrl}
          backendConnected={backendConnected}
        />
      )}
      {isConnected && agentStatus && !agentStatus.ready && (
        <div className="p-8 bg-amber-950/30 border border-amber-500/50 rounded flex items-center justify-between gap-8 text-xs text-amber-100">
          <div className="grid gap-2">
            <div>
              <span className="font-bold text-amber-300">
                {agentStatus.missing.includes('db_url')
                  ? 'Room DB not registered on the engine yet'
                  : 'Server connected — finish Settings:'}
              </span>
              {!agentStatus.missing.includes('db_url') && <> missing {agentStatus.missing.join(', ')}</>}
            </div>
            <p className="m-0 text-2xs text-text-muted">
              {agentStatus.missing.includes('db_url') ? (
                <>
                  This agent's database is ready. Enter this agent's LLM key and Gogi key, then Save. Those keys are not shared with other agents.
                </>
              ) : (
                <>
                  The database for this agent is already created. Enter this agent's own LLM key and Gogi key, then Save.
                </>
              )}
            </p>
          </div>
          {onGoToSettings && (
            <button
              type="button"
              className="text-2xs bg-accent text-white px-8 py-4 rounded cursor-pointer whitespace-nowrap"
              onClick={onGoToSettings}
            >
              Settings
            </button>
          )}
        </div>
      )}
      <div className="desk-card">
        <div className="flex items-center justify-between gap-8">
          <div className="desk-section-title">Status</div>
          <span className={`desk-pill ${backendConnectionTone(connectionStatus)}`}>{BACKEND_CONNECTION_LABELS[connectionStatus]}</span>
        </div>
        <Row label="State" value={status} />
        <Row label="Role" value={record.template} />
        <Row label="Now" value={record.paused ? 'paused' : activity || seat?.toolStatus || 'idle'} />
        <Row label="Heartbeat" value={heartbeat(record, researchHealth, validatorHealth)} />
        {record.lastError && <Row label="Last error" value={record.lastError} />}
        {seat?.note && <p className="m-0 text-xs text-text-muted">{seat.note}</p>}
      </div>

      {isTradingAgent(record.template) && (
        <>
          <div className="desk-kpi-grid">
            <div className="desk-kpi-tile"><div className="desk-stat-label">Equity</div><div className="text-base font-semibold tabular-nums">{book.equity}</div></div>
            <div className="desk-kpi-tile"><div className="desk-stat-label">Day P&L</div><div className="text-base font-semibold tabular-nums" style={{ color: pnlTone(book.dayPnl) }}>{book.dayPnl}</div></div>
            <div className="desk-kpi-tile"><div className="desk-stat-label">Unrealized</div><div className="text-base font-semibold tabular-nums" style={{ color: pnlTone(book.unrealized) }}>{book.unrealized}</div></div>
            <div className="desk-kpi-tile"><div className="desk-stat-label">Buying power</div><div className="text-base font-semibold tabular-nums">{book.buyingPower}</div></div>
          </div>
          {(running || killed) && (
            <div className="desk-card">
              <Row label="Mode" value={killed ? 'halted' : record.mode} />
              {running && <Row label="Plan" value={running.title} />}
            </div>
          )}
          {detail && <p className="m-0 text-xs whitespace-pre-wrap text-text-secondary">{detail}</p>}
          {!seat?.locked && (
            <button type="button" className="desk-btn" onClick={onPause}>{record.paused ? 'Resume' : 'Pause'}</button>
          )}
        </>
      )}

      {record.template === 'validator' && (
        <div className="desk-card">
          <div className="desk-section-title">Validator</div>
          <p className="m-0 text-xs text-text-muted">Compares Gogi MCP against external research. It does not trade. Recent checks are in Activity.</p>
          <Row label="Checks logged" value={String(record.logs.length)} />
        </div>
      )}

      {record.template === 'research' && (
        <div className="desk-card">
          <div className="desk-section-title">Research</div>
          <p className="m-0 text-xs text-text-muted">External prices and streams. It does not trade. Provider keys live on the Data tab.</p>
          <Row label="Streams" value={isConnected ? 'Online' : 'Standing by'} />
        </div>
      )}

      {latestAction && (
        <div className="flex flex-col gap-8">
          <div className="desk-section-title">Latest action</div>
          <ActionCard item={latestAction} />
        </div>
      )}
    </div>
  )
}

function SettingsForm({
  record,
  locked,
  researchHealth,
  researchWorkerUrl,
  onSave,
}: {
  record: AgentRecord
  locked: boolean
  researchHealth: ServiceHealth
  researchWorkerUrl: string
  onSave: (record: AgentRecord) => void
}) {
  const [draft, setDraft] = useState(record)
  const [dbUrlMasked, setDbUrlMasked] = useState('')
  const [dbUrlDraft, setDbUrlDraft] = useState('')
  const [settingsLoading, setSettingsLoading] = useState(false)
  const [settingsLoadError, setSettingsLoadError] = useState('')
  const [backendReachable, setBackendReachable] = useState(false)
  const [backendCheckBusy, setBackendCheckBusy] = useState(false)
  const [model, setModel] = useState(record.llm.model)
  const [tokens, setTokens] = useState(record.llm.maxTokens || 1024)
  const [gogiMcpUrl, setGogiMcpUrl] = useState(record.mcp.find((m) => m.id === 'gogi')?.endpoint || GOGI_ENDPOINT)
  const [llmApiKey, setLlmApiKey] = useState('')
  const [llmKeyTail, setLlmKeyTail] = useState(keyTail(readApiKey(record.id)))
  const [gogiApiKey, setGogiApiKey] = useState('')
  const [gogiKeyTail, setGogiKeyTail] = useState(keyTail(readGogiKey(record.id)))
  const [error, setError] = useState<string | null>(null)
  const [saveContext, setSaveContext] = useState('')
  const [busy, setBusy] = useState(false)
  const [saveSuccess, setSaveSuccess] = useState(false)
  const [researchPromptOpen, setResearchPromptOpen] = useState(false)
  const trading = isTradingAgent(record.template)
  const validator = record.template === 'validator'
  const researchConnected = researchHealth.status === 'ok' && Boolean(researchWorkerUrl.trim())

  useEffect(() => {
    if (!saveSuccess) return
    const timer = window.setTimeout(() => setSaveSuccess(false), 1200)
    return () => window.clearTimeout(timer)
  }, [saveSuccess])

  useEffect(() => {
    let active = true
    const backendUrl = record.backendUrl.trim()
    setSettingsLoading(Boolean(backendUrl))
    setSettingsLoadError('')
    setDbUrlMasked('')
    setDbUrlDraft('')
    setBackendReachable(false)
    if (!backendUrl) {
      setSettingsLoading(false)
      return () => { active = false }
    }

    void (async () => {
      const probe = await probeBackendUrl(backendUrl)
      if (!active) return
      setBackendReachable(probe.online)
      if (!probe.online) {
        setSettingsLoadError(probe.detail)
        setSettingsLoading(false)
        return
      }
      try {
        const settings = await loadAgentSettings(String(record.id), record.name, backendUrl)
        if (!active || !settings) return
        setDbUrlMasked(settings.db_url_masked || '')
        if (trading) {
          if (settings.model) setModel(settings.model)
          if (settings.tokens) setTokens(settings.tokens)
          if (settings.gogi_mcp_url) setGogiMcpUrl(settings.gogi_mcp_url)
          if (settings.llm_api_key) setLlmKeyTail(settings.llm_api_key.replace(/^•+/, ''))
          if (settings.gogi_api_key) setGogiKeyTail(settings.gogi_api_key.replace(/^•+/, ''))
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        if (active && !/^404\b/.test(message)) setSettingsLoadError(message)
      } finally {
        if (active) setSettingsLoading(false)
      }
    })()
    return () => { active = false }
  }, [record.id, record.name, record.backendUrl, record.template, trading])

  async function connectBackend() {
    if (validator && !researchConnected) {
      setResearchPromptOpen(true)
      setError('Connect the Research Worker before configuring this validator.')
      return
    }
    const backendUrl = draft.backendUrl.trim().replace(/\/+$/, '')
    if (!backendUrl) {
      setError('Enter this agent’s backend URL first.')
      return
    }
    setBackendCheckBusy(true)
    setBackendReachable(false)
    setSettingsLoadError('')
    try {
      const probe = await probeBackendUrl(backendUrl)
      if (!probe.online) throw new Error(probe.detail || 'Backend is unreachable.')
      setDraft((current) => ({ ...current, backendUrl }))
      setBackendReachable(true)
      setSaveContext('Backend connected. Enter its database URL and save settings.')
      try {
        const settings = await loadAgentSettings(String(record.id), record.name, backendUrl)
        if (settings?.db_url_masked) setDbUrlMasked(settings.db_url_masked)
        if (trading) {
          if (settings?.model) setModel(settings.model)
          if (settings?.tokens) setTokens(settings.tokens)
          if (settings?.gogi_mcp_url) setGogiMcpUrl(settings.gogi_mcp_url)
          if (settings?.llm_api_key) setLlmKeyTail(settings.llm_api_key.replace(/^•+/, ''))
          if (settings?.gogi_api_key) setGogiKeyTail(settings.gogi_api_key.replace(/^•+/, ''))
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        if (!/^404\b/.test(message)) setSettingsLoadError(message)
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setSettingsLoadError(message)
      setSaveContext('Backend connection failed. Check the URL and try again.')
    } finally {
      setBackendCheckBusy(false)
    }
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    setSaveSuccess(false)
    setError(null)
    setSaveContext('')
    setBusy(true)
    const dsn = dbUrlDraft.trim()
    if (validator && !researchConnected) {
      setResearchPromptOpen(true)
      setError('Connect the Research Worker before entering validator settings.')
      setSaveContext('Validator settings are locked until research is connected.')
      setBusy(false)
      return
    }
    if (!backendReachable) {
      setError('Connect to this agent backend before entering its database settings.')
      setSaveContext('Backend was not called. Connect to the backend first.')
      setBusy(false)
      return
    }
    if (!dsn) {
      setError('Enter the Postgres DSN for this agent backend.')
      setSaveContext('Backend was not called. Enter the Postgres DSN above.')
      setBusy(false)
      return
    }
    if (trading && !llmApiKey.trim() && !llmKeyTail) {
      setError('Enter the trading agent LLM API key.')
      setBusy(false)
      return
    }
    if (trading && !gogiMcpUrl.trim()) {
      setError('Enter the Gogi MCP URL for this trading agent.')
      setBusy(false)
      return
    }

    try {
      const res = await saveAgentSettings({
        agentType: trading ? 'trading' : record.template === 'validator' ? 'validator' : 'research',
        agent_id: String(record.id),
        name: draft.name,
        db_url: dsn,
        ...(trading ? {
          model: model.trim() || 'claude-sonnet-5-5',
          llm_api_key: llmApiKey.trim(),
          gogi_api_key: gogiApiKey.trim(),
          gogi_mcp_url: gogiMcpUrl.trim() || GOGI_ENDPOINT,
          tokens: Number(tokens) || 1024,
        } : {}),
          ...(validator ? { research_worker_url: researchWorkerUrl.trim() } : {}),
        backendUrl: draft.backendUrl,
      })
      if (!res.configured) throw new Error('The backend did not confirm that the settings were configured.')
      if (res.db_url_masked) {
        setDbUrlMasked(res.db_url_masked)
        setDbUrlDraft('')
      }
      setSettingsLoadError('')
      setSaveContext(`Backend accepted the settings. Registered database: ${res.db_url_masked || 'configured'}.`)
    } catch (err) {
      setBusy(false)
      const message = err instanceof Error ? err.message : String(err)
      let detail = message
      try {
        const match = message.match(/\{.*\}/s)
        if (match) {
          const parsed = JSON.parse(match[0])
          if (parsed.detail) detail = parsed.detail
        }
      } catch {}
      setError(detail)
      setSaveContext(`Backend save failed: ${detail}`)
      return
    }

    if (trading) {
      if (llmApiKey.trim()) {
        writeApiKey(record.id, llmApiKey.trim())
        setLlmKeyTail(keyTail(llmApiKey))
      }
      if (gogiApiKey.trim()) {
        writeGogiKey(record.id, gogiApiKey.trim())
        setGogiKeyTail(keyTail(gogiApiKey))
      }
    }

    setBusy(false)
    const nextRecord: AgentRecord = {
      ...draft,
      llm: trading ? {
        ...draft.llm,
        model: model.trim() || draft.llm.model,
        maxTokens: Number(tokens) || draft.llm.maxTokens,
      } : draft.llm,
      mcp: trading ? draft.mcp.map((m) =>
        m.id === 'gogi' ? { ...m, endpoint: gogiMcpUrl.trim() || GOGI_ENDPOINT } : m
      ) : draft.mcp,
    }
    onSave(nextRecord)
    setSaveSuccess(true)
  }

  const allModelOptions = Object.values(MODEL_OPTIONS).flat()

  return (
    <>
    <form className="grid gap-8" onSubmit={handleSubmit}>
      {trading && <Field label="Name"><input className={fieldClass} value={draft.name} disabled={locked} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></Field>}
      <Field label="Backend URL">
        <div className="flex gap-6">
          <input
            className={`${fieldClass} flex-1`}
            value={draft.backendUrl}
            disabled={locked}
            placeholder="Enter this agent’s backend URL"
            onChange={(event) => {
              setDraft({ ...draft, backendUrl: event.target.value })
              setBackendReachable(false)
            }}
          />
          <button type="button" className="desk-btn desk-btn-sm desk-btn-primary" disabled={locked || backendCheckBusy} onClick={() => void connectBackend()}>
            {backendCheckBusy ? 'Connecting…' : 'Connect'}
          </button>
        </div>
      </Field>
      {backendReachable && (!validator || researchConnected) && (
        <Field label="Database (Postgres DSN)">
          <div className="grid gap-3">
            <input
              className={fieldClass}
              type="password"
              autoComplete="off"
              disabled={locked}
              placeholder={dbUrlMasked ? `Registered database: ${dbUrlMasked}` : 'Enter this agent’s Postgres DSN'}
              value={dbUrlDraft}
              onChange={(event) => setDbUrlDraft(event.target.value)}
            />
            <p className="m-0 text-2xs text-text-muted">
              The database URL is sent to the connected backend and is not saved in browser storage.
              {dbUrlMasked ? ` Registered database (password masked): ${dbUrlMasked}` : ''}
            </p>
          </div>
        </Field>
      )}
      {backendReachable && trading && <>
        <Field label="Model">
          <select className={fieldClass} value={model} disabled={locked} onChange={(event) => setModel(event.target.value)}>
            {Object.entries(MODEL_OPTIONS).map(([provider, list]) => (
              <optgroup key={provider} label={provider.toUpperCase()}>
                {list.map((item) => <option key={item} value={item}>{item}</option>)}
              </optgroup>
            ))}
            {!allModelOptions.includes(model) && <option value={model}>{model}</option>}
          </select>
        </Field>
        <Field label="LLM API Key"><input className={fieldClass} type="password" autoComplete="off" disabled={locked} placeholder={llmKeyTail ? `••••${llmKeyTail}` : 'Enter API key'} value={llmApiKey} onChange={(event) => setLlmApiKey(event.target.value)} /></Field>
        <Field label="Gogi API Key"><input className={fieldClass} type="password" autoComplete="off" disabled={locked} placeholder={gogiKeyTail ? `••••${gogiKeyTail}` : 'Enter Gogi API key'} value={gogiApiKey} onChange={(event) => setGogiApiKey(event.target.value)} /></Field>
        <Field label="Gogi MCP URL"><input className={fieldClass} disabled={locked} value={gogiMcpUrl} onChange={(event) => setGogiMcpUrl(event.target.value)} /></Field>
        <Field label="Maximum tokens"><input className={fieldClass} type="number" min={1} disabled={locked} value={tokens} onChange={(event) => setTokens(Number(event.target.value))} /></Field>
      </>}
      {error && <p className="m-0 text-2xs text-red-500 font-bold">{error}</p>}
      {settingsLoading && <p role="status" aria-live="polite" className="m-0 text-2xs text-text-muted">Checking backend and loading saved settings…</p>}
      {settingsLoadError && <p role="alert" className="m-0 text-2xs text-red-500 font-bold">Backend connection/settings error: {settingsLoadError}</p>}
      {saveContext && <p role="status" aria-live="polite" className="m-0 text-2xs text-text-muted">{saveContext}</p>}
      {!locked && <button type="submit" disabled={busy || settingsLoading || !backendReachable || saveSuccess} style={saveSuccess ? { backgroundColor: '#64748b', borderColor: '#64748b', opacity: 0.8 } : undefined} className="text-xs bg-accent text-white border-2 border-accent px-10 py-6 cursor-pointer disabled:opacity-40">{busy ? 'Saving to backend…' : settingsLoading ? 'Loading...' : saveSuccess ? 'Saved ✓' : 'Save settings'}</button>}
    </form>
    {researchPromptOpen && (
      <div className="chat-research-popup-backdrop" role="presentation" onMouseDown={(event) => {
        if (event.target === event.currentTarget) setResearchPromptOpen(false)
      }}>
        <div className="chat-research-popup" role="alertdialog" aria-modal="true" aria-labelledby="research-required-title">
          <div className="chat-research-popup-icon">R</div>
          <div>
            <h3 id="research-required-title" className="m-0 text-sm">Research connection required</h3>
            <p className="m-0 mt-4 text-xs text-text-muted">
              Connect the Research Worker and configure its backend URL before entering validator details.
            </p>
          </div>
          <button type="button" className="desk-btn desk-btn-primary" onClick={() => setResearchPromptOpen(false)}>Got it</button>
        </div>
      </div>
    )}
    </>
  )
}

function LlmForm({ record, draftKey, savedNote, locked, onDraftKey, onChange, onActivate }: { record: AgentRecord; draftKey: string; savedNote: string; locked: boolean; onDraftKey: (value: string) => void; onChange: (record: AgentRecord) => void; onActivate: () => void }) {
  const tail = keyTail(readApiKey(record.id))
  const models = MODEL_OPTIONS[record.llm.provider].includes(record.llm.model) ? MODEL_OPTIONS[record.llm.provider] : [record.llm.model, ...MODEL_OPTIONS[record.llm.provider]]
  return (
    <div className="grid gap-8">
      <Row label="Status" value={record.activated ? 'activated' : 'not activated'} /><Row label="Key" value={tail ? `••••${tail}` : 'missing'} /><Row label="Calls" value={String(record.callsThisHour)} /><Row label="Tokens" value={String(record.tokensToday)} /><Row label="Daily budget" value={`$${record.llm.dailyBudget}`} />
      <Field label="Provider"><select className={fieldClass} disabled={locked} value={record.llm.provider} onChange={(event) => { const provider = event.target.value as LlmProvider; onChange({ ...record, llm: { ...record.llm, provider, model: defaultModel(provider) } }) }}>{PROVIDERS.map((provider) => <option key={provider}>{provider}</option>)}</select></Field>
      <Field label="Model"><select className={fieldClass} disabled={locked} value={record.llm.model} onChange={(event) => onChange({ ...record, llm: { ...record.llm, model: event.target.value } })}>{models.map((model) => <option key={model} value={model}>{model}</option>)}</select></Field>
      <Field label="API key"><input className={fieldClass} type="password" autoComplete="off" disabled={locked} placeholder={tail ? `on file ••••${tail}` : 'paste key to activate'} value={draftKey} onChange={(event) => onDraftKey(event.target.value)} /></Field>
      {!locked && <button type="button" className="text-xs bg-accent text-white border-2 border-accent px-10 py-6 cursor-pointer" onClick={onActivate}>{record.activated ? 'Update and keep active' : 'Activate agent'}</button>}
      {savedNote && <p className="m-0" style={{ color: '#89d185' }}>{savedNote}</p>}
    </div>
  )
}

function McpPanel({ record, canAdd, algoTools, manage, onManage, onInstall, onTools, onSaveKey }: { record: AgentRecord; canAdd: boolean; algoTools: boolean; manage: string | null; onManage: (id: string | null) => void; onInstall: (id: 'gogi' | 'research') => void; onTools: (id: string, tools: string[]) => void; brokers: Array<{ id: string | number; label: string; paper: boolean; allowed: boolean }>; onSaveKey: (key: string) => void; onRemove: (id: string) => void }) {
  const gogi = record.mcp.find((connection) => connection.id === 'gogi')
  return (
    <div className="mcp-market">
      <div><strong>Marketplace</strong><p className="m-0 text-text-muted">Plugins for this agent.</p></div>
      {MCP_PLUGINS.map((plugin, index) => {
        const installed = record.mcp.some((connection) => connection.id === plugin.id); const open = manage === plugin.id
        return (
          <article key={plugin.id} className="plugin-card">
            <header><div><div className="text-2xs text-text-muted">{index === 0 ? 'Default' : 'Plugin'}</div><h3>{plugin.name}</h3></div><span className={`side-pill ${installed ? 'on' : ''}`}>{installed ? 'Installed' : 'Available'}</span></header>
            <p className="m-0">{plugin.blurb}</p>
            <div className="plugin-actions">
              {plugin.id === 'gogi' && installed && <button type="button" className="text-xs bg-btn-bg text-text border-2 border-border px-10 py-4 cursor-pointer" onClick={() => onManage(open ? null : plugin.id)}>{open ? 'Close' : 'Manage'}</button>}
              {plugin.id === 'gogi' && !installed && canAdd && <button type="button" className="text-xs bg-accent text-white border-2 border-accent px-10 py-4 cursor-pointer" onClick={() => onInstall('gogi')}>Install</button>}
            </div>
            {plugin.id === 'gogi' && installed && open && gogi && (
              <div className="grid gap-8">
                <GogiKeyField saved={hasGogiKey(record.id)} tail={keyTail(readGogiKey(record.id))} onSave={onSaveKey} />
                <ToolSelect selected={gogi.tools} onChange={(tools) => onTools(gogi.id, tools)} algoTools={algoTools} />
              </div>
            )}
          </article>
        )
      })}
    </div>
  )
}

function PolicyPanel({ record, busy, onRefresh }: { record: AgentRecord; busy: boolean; onRefresh: () => void }) {
  const lines = policyLines(record.feed)
  return (
    <div className="grid gap-8">
      <p className="m-0 text-text-muted">Policy for this agent’s Gogi key.</p>
      <button type="button" disabled={busy || !hasGogiKey(record.id)} className="text-xs bg-accent text-white border-2 border-accent px-10 py-6 cursor-pointer disabled:opacity-40" onClick={onRefresh}>{busy ? 'Reading Gogi…' : 'Refresh policy'}</button>
      {!lines && <p className="m-0">No policy yet.</p>}
      {lines?.map((line) => <Row key={line.label} label={line.label} value={line.value} />)}
    </div>
  )
}

function GogiKeyField({ saved, tail, onSave }: { saved: boolean; tail: string; onSave: (key: string) => void }) {
  const [value, setValue] = useState('')
  return (
    <form className="grid gap-6" onSubmit={(event) => { event.preventDefault(); if (!value.trim()) return; onSave(value.trim()); setValue('') }}>
      <p className="m-0">{saved && tail ? `Gogi key ••••${tail}` : 'Gogi key required'}</p>
      <Field label={saved ? 'Replace key' : 'Gogi key'}><input className={fieldClass} type="password" value={value} placeholder={saved ? 'Paste a new key' : 'Paste the Gogi key'} onChange={(event) => setValue(event.target.value)} autoComplete="off" /></Field>
      <button type="submit" className="text-2xs bg-btn-bg text-text border-2 border-border px-8 py-4 cursor-pointer">Save key</button>
    </form>
  )
}

function ToolSelect({ selected, onChange }: { selected: string[]; onChange: (tools: string[]) => void; algoTools: boolean }) {
  return (
    <div className="grid gap-6">
      <Field label={`Tools (${selected.length})`}>
        <select className={fieldClass} value="" onChange={(event) => { const name = event.target.value; if (!name || selected.includes(name)) return; onChange([...selected, name]) }}>
          <option value="">Add a tool</option>
          {GOGI_GROUPS.map((group) => <optgroup key={group} label={group}>{GOGI_TOOLS.filter((tool) => tool.group === group).map((tool) => <option key={tool.name} value={tool.name} disabled={selected.includes(tool.name)}>{tool.label}</option>)}</optgroup>)}
        </select>
      </Field>
      {selected.map((name) => { const tool = toolByName(name); return <div key={name} className="flex justify-between gap-8 border-2 border-border px-8 py-4"><span><strong>{tool?.label ?? name}</strong></span><button type="button" className="text-2xs text-text-muted bg-transparent border-0 cursor-pointer" onClick={() => onChange(selected.filter((item) => item !== name))}>Remove</button></div> })}
    </div>
  )
}

function DataPanel({ record, backendUrl, onChange }: { record: AgentRecord; backendUrl?: string; onChange: (next: AgentRecord) => void }) {
  const initialKeys = readDataApiKeys()
  const [finnhub, setFinnhub] = useState(initialKeys.finnhub)
  const [tiingo, setTiingo] = useState(initialKeys.tiingo)
  const [statusMsg, setStatusMsg] = useState('')
  const [saving, setSaving] = useState(false)

  const handleSaveKeys = async (e: FormEvent) => {
    e.preventDefault()
    setSaving(true)
    setStatusMsg('')
    try {
      writeDataApiKeys({ finnhub: finnhub.trim(), tiingo: tiingo.trim() })
      if (finnhub.trim() || tiingo.trim()) {
        await saveApiKeys(finnhub.trim(), tiingo.trim(), backendUrl)
      }
      setStatusMsg('API keys saved to local storage & backend.')
    } catch (err) {
      setStatusMsg(`Saved locally. Backend response: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="grid gap-12">
      <form onSubmit={handleSaveKeys} className="border-2 border-border p-8 rounded-lg bg-bg-dark grid gap-6">
        <div>
          <strong className="text-sm">External Data API Keys</strong>
          <p className="m-0 text-text-muted mt-1">
            Configure Finnhub and Tiingo API keys for live market data and research streams.
          </p>
        </div>

        <Field label="Finnhub API Key">
          <input
            className={fieldClass}
            type="password"
            placeholder="paste finnhub key..."
            value={finnhub}
            onChange={(e) => setFinnhub(e.target.value)}
            autoComplete="off"
          />
        </Field>

        <Field label="Tiingo API Key">
          <input
            className={fieldClass}
            type="password"
            placeholder="paste tiingo key..."
            value={tiingo}
            onChange={(e) => setTiingo(e.target.value)}
            autoComplete="off"
          />
        </Field>

        <div className="flex items-center justify-between gap-4 mt-2">
          {statusMsg && <span className="text-2xs font-mono text-green-400">{statusMsg}</span>}
          <button
            type="submit"
            disabled={saving}
            className="text-xs bg-accent text-white border-2 border-accent px-10 py-6 cursor-pointer disabled:opacity-40 ml-auto"
          >
            {saving ? 'Saving...' : 'Add API Key'}
          </button>
        </div>
      </form>

      <MarketplacePanel record={record} onChange={onChange} />
    </div>
  )
}

function chatBody(value: unknown): string {
  const text = normalizeChatText(value)
  const start = text.search(/\n?STRATEGY:/i)
  return (start >= 0 ? text.slice(0, start) : text).trim()
}

function formatChatAt(at: string): string {
  const time = Date.parse(at)
  if (!Number.isFinite(time)) return at
  return new Date(time).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

function messagePlan(record: AgentRecord, message: ChatMessage): StrategyPlan | undefined {
  if (message.planId) return record.strategies.find((plan) => plan.id === message.planId)
  const text = normalizeChatText(message.text)
  return record.strategies.find((plan) => text.includes(plan.title))
}

function ChatPanel({ record, input, busy, sendSuccess, killed, unavailableReason, brokers, cap, onInput, onSend, onApprove, onReject, onStart, onNewChat, onOpenChat }: { record: AgentRecord; input: string; busy: boolean; sendSuccess: boolean; killed: boolean; unavailableReason: string | null; brokers: Array<{ id: string | number; label: string }>; cap: number | null; onInput: (value: string) => void; onSend: (event: FormEvent) => void; onApprove: (id: string, choice: { brokerId: number; spend?: number; lotSize?: number; coinSize?: number }) => void; onReject: (id: string) => void; onStart: (id: string) => void; onNewChat: () => void; onOpenChat: (id: string) => void }) {
  const end = useRef<HTMLDivElement>(null)
  const history = (record.chats ?? []).filter((thread) => thread.id !== record.chatId && thread.messages.length > 0)
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }) }, [record.chat.length, record.chatId, busy])
  return (
    <div className="flex flex-col gap-8 h-full min-h-0">
      <div className="chat-toolbar">
        <div className="chat-toolbar-title">
          <span className="chat-toolbar-dot" />
          <span className="truncate">{record.chat.length ? chatTitle(record.chat) : 'New chat'}</span>
        </div>
        <button type="button" className="chat-new-button" disabled={busy || record.chat.length === 0} onClick={onNewChat}>
          <span aria-hidden="true">＋</span>
          <span>New chat</span>
        </button>
      </div>
      {history.length > 0 && (
        <div className="chat-history">
          <div className="chat-history-heading">Recent history</div>
          <div className="chat-history-list">
            {history.map((thread) => (
              <button key={thread.id} type="button" disabled={busy} className="chat-history-item" onClick={() => onOpenChat(thread.id)}>
                <span className="chat-history-time">{formatChatAt(thread.at)}</span>
                <span className="chat-history-title">{thread.title}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="flex-1 overflow-auto flex flex-col gap-8 min-h-0">
        {record.chat.length === 0 && <p className="m-0 text-text-muted">No messages yet.</p>}
        {record.chat.map((message, index) => {
          const mine = message.role === 'user'; const body = mine ? message.text : chatBody(message.text); const plan = mine ? undefined : messagePlan(record, message)
          return (
            <div key={`${record.chatId}-${index}`} className={`max-w-[92%] grid gap-6 ${mine ? 'self-end' : 'self-start'}`}>
              <article className={`chat-message-card ${mine ? 'chat-message-user' : 'chat-message-agent'}`}>
                <div className="chat-message-role">{mine ? 'You' : record.name}</div>
                {body && <p className="chat-message-content">{mine ? body : formatChatMarkdown(body)}</p>}
                {message.proposal && !plan && <p className="chat-message-content mt-8">{message.proposal}</p>}
              </article>
              {plan && <PlanCard plan={plan} brokers={brokers} cap={cap} killed={killed} paused={record.paused} onApprove={onApprove} onReject={onReject} onStart={onStart} />}
            </div>
          )
        })}
        {busy && <div className="self-start text-2xs text-text-muted">Writing…</div>}
        <div ref={end} />
      </div>
      {unavailableReason && <p role="status" aria-live="polite" className="m-0 text-2xs text-text-muted">{unavailableReason}</p>}
      <form className="flex gap-8 items-end" onSubmit={onSend}><textarea className={`${fieldClass} flex-1 min-h-48 max-h-96`} value={input} onChange={(event) => onInput(event.target.value)} disabled={busy} placeholder="Message this agent" /><button type="submit" disabled={busy || !input.trim()} style={sendSuccess && !input.trim() ? { backgroundColor: '#64748b', borderColor: '#64748b', opacity: 0.8 } : undefined} className="text-xs bg-accent text-white border-2 border-accent px-10 py-6 cursor-pointer disabled:opacity-40">{busy ? 'Sending…' : sendSuccess && !input.trim() ? 'Sent ✓' : 'Send'}</button></form>
    </div>
  )
}

function PlanCard({ plan, brokers, killed, paused, onApprove, onReject, onStart }: { plan: StrategyPlan; brokers: Array<{ id: string | number; label: string }>; cap: number | null; killed: boolean; paused: boolean; onApprove: (id: string, choice: { brokerId: number; spend?: number; lotSize?: number; coinSize?: number }) => void; onReject: (id: string) => void; onStart: (id: string) => void }) {
  return (
    <div className="border-2 border-border bg-bg p-8 grid gap-6">
      <div className="flex justify-between gap-8"><strong>{plan.title}</strong><span className="text-2xs text-text-muted">{plan.status} · {plan.at}</span></div>
      <p className="m-0">{plan.thesis}</p>
      {plan.actions.map((action) => <p key={action} className="m-0">- {action}</p>)}
      {plan.status === 'pending' && <div className="flex gap-8"><button type="button" disabled={killed} className="text-2xs bg-accent text-white border-2 border-accent px-8 py-4 cursor-pointer disabled:opacity-40" onClick={() => onApprove(plan.id, { brokerId: Number(brokers[0]?.id ?? 0) })}>Approve</button><button type="button" className="text-2xs bg-btn-bg text-text border-2 border-border px-8 py-4 cursor-pointer" onClick={() => onReject(plan.id)}>Reject</button></div>}
      {plan.status === 'approved' && <button type="button" disabled={killed || paused} className="text-2xs bg-accent text-white border-2 border-accent px-8 py-4 cursor-pointer disabled:opacity-40" onClick={() => onStart(plan.id)}>Start in paper</button>}
    </div>
  )
}

function LogsPanel({ record, backendConnected }: { record: AgentRecord; backendConnected: boolean | null }) {
  if (record.template === 'validator') return <ValidatorDataPanel record={record} backendConnected={backendConnected} />
  if (record.template === 'research') return <PipelineLogs record={record} backendConnected={backendConnected} />
  
  const isConnected = Boolean(record.backendUrl?.trim()) && backendConnected === true
  const executionCards = buildExecutionCards(record).filter((card) => card.reason.trim())
  const quietLogs = record.logs.filter((line) => !parseDecisionLog(line)).map(formatLogLine).filter(Boolean)

  return (
    <div className="flex flex-col gap-12">
      {!isConnected && (
        <AgentServerGuideCard backendUrl={record.backendUrl} backendConnected={backendConnected} />
      )}
      <div className="flex items-center justify-between">
        <div className="desk-section-title">Agent statements</div>
      </div>
      {!isConnected ? (
        <p className="m-0 text-xs text-text-muted">Connect the agent server to see ticks.</p>
      ) : executionCards.length === 0 && quietLogs.length === 0 ? (
        <p className="m-0 text-xs text-text-muted">Connected. No statements yet.</p>
      ) : (
        <div className="flex flex-col gap-10">
          {executionCards.slice(0, 8).map((card, idx) => (
            <ExecutionCard key={`${card.timestamp}-${card.symbol}-${idx}`} item={card} />
          ))}
          {quietLogs.slice(0, 12).map((line, idx) => (
            <p key={`${line}-${idx}`} className="m-0 text-xs text-text" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{line}</p>
          ))}
        </div>
      )}
    </div>
  )
}

function PipelineLogs({ record, backendConnected }: { record: AgentRecord; backendConnected: boolean | null }) {
  const isConnected = Boolean(record.backendUrl?.trim()) && backendConnected === true
  const rows = record.logs.flatMap((line, index) => { const row = parseCompare(line); return row ? [{ ...row, index }] : [] })
  const rest = record.logs.filter((line) => !parseCompare(line))
  const formatNum = (val: number | null | undefined) => { if (val == null) return 'N/A'; return val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) }
  return (
    <div className="log-readable grid gap-10">
      {!isConnected && (
        <AgentServerGuideCard backendUrl={record.backendUrl} backendConnected={backendConnected} />
      )}
      <div className="flex justify-between items-center">
        <div style={{ color: 'var(--color-text-muted)' }}>Comparisons</div>
        {record.backendUrl && (
          <span className="text-2xs font-mono text-text-muted">Server: {record.backendUrl}</span>
        )}
      </div>
      {isConnected && rows.length === 0 && rest.length === 0 && (
        <p className="m-0 text-text-muted">Connected to research server at {record.backendUrl}. Waiting for research data comparisons...</p>
      )}
      {rows.map((row) => {
        let data: any = null
        try { data = JSON.parse(row.detail) } catch { return <div key={`${row.time}-${row.index}`} className="grid items-start gap-6" style={{ gridTemplateColumns: '92px 1fr' }}><span>{row.time}</span><span>{row.detail}</span></div> }
        const status = data.comparison?.status || data.status || 'unavailable'; const gogiPrice = data.comparison?.gogi_price || data.intent?.gogi_price; const sources = data.comparison?.sources || {}
        const statusColor = status === 'match' ? '#89d185' : status === 'mismatch' ? '#ffb15a' : '#888'
        const sourcePrices = Object.values(sources).map((s: any) => s.price).filter((p: any) => typeof p === 'number')
        const avgSource = sourcePrices.length ? sourcePrices.reduce((a: number, b: number) => a + b, 0) / sourcePrices.length : null
        const isGogiAbsurd = gogiPrice && avgSource && (gogiPrice > avgSource * 10 || gogiPrice < avgSource / 10)
        return (
          <div key={`${row.time}-${row.index}`} className="mb-8 border-2 border-border p-8 rounded-lg bg-bg-dark grid gap-6">
            <div className="flex justify-between items-center border-b border-border pb-4"><div><span style={{ color: '#89d185', fontWeight: 650 }}>{row.who} · {row.kind}</span></div><span className="text-2xs px-6 py-2 rounded uppercase font-bold tracking-wider" style={{ color: statusColor, border: `1px solid ${statusColor}` }}>{status}</span></div>
            <div className="grid grid-cols-2 gap-8"><div className="p-6 border border-border rounded bg-bg"><div className="text-2xs text-text-muted mb-2 uppercase tracking-wide">Gogi MCP Price</div><div className="text-lg font-mono flex items-center gap-4">{gogiPrice ? `$${formatNum(gogiPrice)}` : 'N/A'}{isGogiAbsurd && <span className="text-2xs bg-red-900 text-red-300 px-4 py-2 rounded">⚠️ INVALID</span>}</div></div><div className="p-6 border border-border rounded bg-bg"><div className="text-2xs text-text-muted mb-2 uppercase tracking-wide">Research Worker</div>{Object.entries(sources).map(([provider, info]: [string, any]) => <div key={provider} className="flex justify-between text-xs font-mono"><span className="uppercase text-text-muted">{provider}</span><span>${formatNum(info.price)}</span></div>)}</div></div>
          </div>
        )
      })}
      {rest.map((line, index) => <LogLine key={`${line}-${index}`} line={line} />)}
    </div>
  )
}

function parseCompare(line: string): { time: string; who: string; kind: string; detail: string } | null {
  const match = line.match(/^(\d{1,2}:\d{2}:\d{2}(?:\s*[AP]M)?)\s+Compare \[([^\]]+)\]:\s*([\s\S]*)$/)
  if (!match) return null
  const bracket = match[2].trim(); const kind = bracket.split(' ').at(-1) ?? 'check'; const who = bracket.slice(0, Math.max(0, bracket.length - kind.length)).trim() || bracket
  return { time: match[1], who, kind, detail: match[3] }
}

function LogLine({ line, live = false }: { line: string; live?: boolean }) {
  const tone = logTone(line); const time = line.match(/^\d{1,2}:\d{2}:\d{2}\s*[AP]M/)?.[0] ?? ''; const body = line.replace(/^\d{1,2}:\d{2}:\d{2}\s*[AP]M\s+/, '').replace(/^Action \[[^\]]+\]:\s*/, ''); const highlighted = tone === 'trade' || tone === 'alert'
  return (
    <p className="m-0" style={{ lineHeight: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', padding: highlighted || live ? '8px 10px' : '2px 0', borderLeft: tone === 'trade' ? '4px solid #89d185' : tone === 'alert' ? '4px solid #ff8d14' : live ? '4px solid #746fff' : '4px solid transparent', background: tone === 'trade' ? 'rgba(137, 209, 133, 0.16)' : tone === 'alert' ? 'rgba(255, 141, 20, 0.12)' : 'transparent', color: tone === 'alert' ? '#ffb15a' : 'rgba(255, 255, 255, 0.92)', fontWeight: highlighted ? 650 : 450 }}>
      {live && <span style={{ display: 'block', fontSize: 13, color: 'rgba(255,255,255,0.55)', marginBottom: 2 }}>Now</span>}{time && <span style={{ color: 'rgba(255,255,255,0.55)' }}>{time} </span>}{tone === 'trade' && <span style={{ color: '#89d185' }}>Trade taken. </span>}{body.replace(/^Trade taken\.\s*/, '')}
    </p>
  )
}

function logTone(line: string): 'trade' | 'alert' | 'work' {
  const text = line.toLowerCase()
  if (/action \[entry\]|trade taken|paper entry|paper long|paper short/.test(text)) return 'trade'
  if (/action \[limit\]|refused|daily agent limit|failed|error/.test(text)) return 'alert'
  return 'work'
}

function tradeNotice(plan: StrategyPlan, brokers: Array<{ id: string | number; label: string }>): string {
  const broker = brokers.find((item) => item.id === plan.brokerId); const size = [plan.lotSize ? `${plan.lotSize} lots` : '', plan.coinSize ? `${plan.coinSize} coin` : '', plan.spend ? `$${plan.spend} spend` : ''].filter(Boolean)
  return ['Trade taken', `Strategy: ${plan.title}`, `Account: ${broker?.label ?? 'no broker saved'}`, `Size: ${size.join(', ') || 'not set'}`, 'Mode: paper', 'This is the record of the start.'].join('\n')
}

function planChoice(plan: StrategyPlan, brokers: Array<{ id: string | number; label: string }>): string {
  const broker = brokers.find((item) => item.id === plan.brokerId); const parts = [broker?.label ?? 'No broker saved']
  if (plan.lotSize) parts.push(`${plan.lotSize} lots`)
  if (plan.coinSize) parts.push(`${plan.coinSize} coin`)
  if (plan.spend) parts.push(`$${plan.spend} spend`)
  return parts.join(' · ')
}

function ValidatorDataPanel({ record, backendConnected }: { record: AgentRecord; backendConnected: boolean | null }) {
  const backendUrl = record.backendUrl
  const logs = record.logs.flatMap((line) => {
    const separator = line.indexOf(' | ')
    if (separator < 0) return []
    try {
      const data = JSON.parse(line.slice(separator + 3)) as ValidationResult
      return [data]
    } catch {
      return []
    }
  }).slice(0, 20)
  const isConnected = Boolean(backendUrl?.trim()) && backendConnected === true

  return (
    <div className="log-readable grid gap-8">
      {!isConnected && (
        <AgentServerGuideCard backendUrl={backendUrl || ''} backendConnected={backendConnected} />
      )}
      <div className="flex justify-between items-center">
        <p className="m-0 text-text-muted">Live Validator Database (Last {logs.length} checks)</p>
        {backendUrl && (
          <span className="text-2xs font-mono text-text-muted">Server: {backendUrl}</span>
        )}
      </div>

      {isConnected && logs.length === 0 && (
        <p className="m-0 text-text-muted">Connected to validator server at {backendUrl}. No validation checks recorded yet.</p>
      )}
      
      {logs.map((data, i) => {
        const intent: Record<string, unknown> = data.intent || {}
        const sources = data.comparison?.sources || {}
        const status = String(data.comparison?.status ?? data.status ?? '').toLowerCase()
        const statusColor =
          status === 'match' ? '#89d185' : status === 'gap' || status === 'mismatch' ? '#ffb15a' : '#888'
        const timestamp = typeof data.timestamp === 'string' && Number.isFinite(Date.parse(data.timestamp))
          ? new Date(data.timestamp).toLocaleString()
          : typeof data.timestamp === 'string' ? data.timestamp : 'Timestamp unavailable'

        return (
          <div key={data.validation_id || `${data.timestamp}-${i}`} className="border-2 border-border p-8 rounded-lg bg-bg-dark grid gap-6">
            <div className="text-2xs text-text-muted border-b border-border pb-2">
              ID: {data.validation_id || 'Validation'} | {timestamp}
            </div>
            
            <div>
              <div className="text-xs text-blue-400 font-bold mb-3 tracking-wide">📥 REQUEST FROM AGENT {String(intent.agent_id || 'N/A')}</div>
              <div className="grid grid-cols-2 gap-4">
                <div className="bg-black/30 p-4 rounded">
                  <div className="text-2xs text-text-muted uppercase">Action / Market</div>
                  <div className="text-sm font-mono text-white">{String(intent.action || 'N/A')} · {String(intent.market_type || 'N/A')}</div>
                </div>
                <div className="bg-black/30 p-4 rounded">
                  <div className="text-2xs text-text-muted uppercase">Symbol</div>
                  <div className="text-sm font-mono text-white">{String(intent.symbol || 'N/A')}</div>
                </div>
                <div className="bg-black/30 p-4 rounded">
                  <div className="text-2xs text-text-muted uppercase">Submitted Price</div>
                  <div className="text-sm font-mono text-white">{String(intent.price ?? 'N/A')}</div>
                </div>
                <div className="bg-black/30 p-4 rounded">
                  <div className="text-2xs text-text-muted uppercase">Gogi Price</div>
                  <div className="text-sm font-mono text-white">{intent.gogi_price == null ? 'N/A' : `$${intent.gogi_price}`}</div>
                </div>
                <div className="bg-black/30 p-4 rounded">
                  <div className="text-2xs text-text-muted uppercase">Gogi Chart Price</div>
                  <div className="text-sm font-mono text-white">{intent.gogi_chart_price == null ? 'N/A' : `$${intent.gogi_chart_price}`}</div>
                </div>
                <div className="bg-black/30 p-4 rounded">
                  <div className="text-2xs text-text-muted uppercase">Trend</div>
                  <div className="text-sm font-mono text-white">{String(intent.trend || 'N/A')}</div>
                </div>
              </div>
            </div>

            <div>
              <div className="text-xs text-green-400 font-bold mb-3 tracking-wide">📤 VALIDATOR VERDICT</div>
              <div className="grid grid-cols-2 gap-4">
                <div className="bg-black/30 p-4 rounded">
                  <div className="text-2xs text-text-muted uppercase">Status</div>
                  <div className="text-lg font-mono font-bold" style={{ color: statusColor }}>
                    {status.toUpperCase() || 'UNAVAILABLE'}
                  </div>
                </div>
                <div className="bg-black/30 p-4 rounded">
                  <div className="text-2xs text-text-muted uppercase">Research Sources</div>
                  {Object.keys(sources).length === 0 ? (
                    <div className="text-xs text-orange-400 mt-1">None</div>
                  ) : (
                    <div className="grid gap-2 mt-1">
                      {Object.entries(sources).map(([provider, info]: [string, any]) => (
                        <div key={provider} className="flex justify-between text-xs font-mono">
                          <span className="uppercase text-text-muted">{provider}</span>
                          <span>
                            ${info.price} 
                            <span className="ml-2" style={{ color: info.match ? '#89d185' : '#ffb15a' }}>
                              ({info.gap > 0 ? '+' : ''}{info.gap})
                            </span>
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
            <details className="border-t border-border pt-4">
              <summary className="cursor-pointer text-2xs text-text-muted">Full validation record</summary>
              <pre className="m-0 mt-4 max-h-80 overflow-auto whitespace-pre-wrap break-words text-2xs text-text">{JSON.stringify(data, null, 2)}</pre>
            </details>
          </div>
        )
      })}
    </div>
  )
}

function AddAgentWizard({
  onClose,
  onCreate,
}: {
  onClose: () => void
  onCreate: (agent: FloorAgent, metaDraft: Omit<AgentCreationMetadata, 'total_existing_agents' | 'existing_agents_list'>) => void
}) {
  const [template, setTemplate] = useState<(typeof TEMPLATES)[number]>('trading')
  const [name, setName] = useState('New trader')
  const [algoTools, setAlgoTools] = useState(false)
  const [backendUrl, setBackendUrl] = useState('')
  const [backendConnected, setBackendConnected] = useState(false)
  const [checkingBackend, setCheckingBackend] = useState(false)
  const [dbUrl, setDbUrl] = useState('')
  const [model, setModel] = useState('claude-sonnet-5-5')
  const [llmApiKey, setLlmApiKey] = useState('')
  const [gogiApiKey, setGogiApiKey] = useState('')
  const [gogiMcpUrl, setGogiMcpUrl] = useState(GOGI_ENDPOINT)
  const [tokens, setTokens] = useState(1024)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const TEMPLATE_INFO: Record<(typeof TEMPLATES)[number], { title: string; desc: string }> = {
    trading: {
      title: 'Trading Agent',
      desc: 'Connects to broker feeds, computes indicators, executes algorithmic buy/sell decisions, and places orders.',
    },
    research: {
      title: 'Research Worker',
      desc: 'Gathers external market data and indicators without placing broker orders.',
    },
    validator: {
      title: 'Discrepancy Validator',
      desc: 'Cross-checks live market feeds against external research to validate data integrity.',
    },
  }

  async function connectBackend() {
    const url = backendUrl.trim().replace(/\/+$/, '')
    if (!url) {
      setError('Enter the backend URL first.')
      return
    }
    setCheckingBackend(true)
    setBackendConnected(false)
    setError(null)
    try {
      const result = await probeBackendUrl(url)
      if (!result.online) throw new Error(result.detail || 'Backend is unreachable.')
      setBackendUrl(url)
      setBackendConnected(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setCheckingBackend(false)
    }
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    setError(null)
    setBusy(true)

    const id = allocateLocalId()
    const cleanName = name.trim() || 'New agent'
    const cleanUrl = backendUrl.trim().replace(/\/+$/, '')
    const cleanMcp = template === 'trading' ? gogiMcpUrl.trim() : ''

    try {
      if (!backendConnected || !cleanUrl) {
        throw new Error('Connect to the agent backend before saving its settings.')
      }
      if (!dbUrl.trim()) {
        throw new Error('Enter a Postgres DSN to configure this agent database.')
      }
      if (template === 'trading' && !llmApiKey.trim()) {
        throw new Error('Enter the trading agent LLM API key.')
      }
      if (template === 'trading' && !gogiMcpUrl.trim()) {
        throw new Error('Enter the Gogi MCP URL for this trading agent.')
      }
      await saveAgentSettings({
        agentType: template,
        agent_id: String(id),
        name: cleanName,
        db_url: dbUrl.trim(),
        ...(template === 'trading' ? {
          model: model.trim() || 'claude-sonnet-5-5',
          llm_api_key: llmApiKey.trim(),
          gogi_api_key: gogiApiKey.trim(),
          gogi_mcp_url: gogiMcpUrl.trim() || GOGI_ENDPOINT,
          tokens: Number(tokens) || 1024,
        } : {}),
        backendUrl: cleanUrl,
      })
    } catch (err: unknown) {
      setBusy(false)
      const msg = err instanceof Error ? err.message : String(err)
      setError(msg)
      return
    }

    if (llmApiKey.trim()) {
      writeApiKey(id, llmApiKey.trim())
    }
    if (gogiApiKey.trim()) {
      writeGogiKey(id, gogiApiKey.trim())
    }

    const agent: FloorAgent = {
      id,
      key: `local-${id}`,
      name: cleanName,
      template,
      palette: id % 6,
      hueShift: (id * 17) % 360,
      locked: false,
      algoTools: template === 'trading' && algoTools,
      backendUrl: cleanUrl,
      mcpEndpoint: cleanMcp || undefined,
      note: TEMPLATE_INFO[template].desc,
      status: 'active',
    }

    const metaDraft: Omit<AgentCreationMetadata, 'total_existing_agents' | 'existing_agents_list'> = {
      id,
      key: agent.key,
      name: cleanName,
      template,
      backendUrl: cleanUrl,
      mcpEndpoints: cleanMcp ? [cleanMcp] : [],
      palette: agent.palette,
      hueShift: agent.hueShift,
      algoTools: Boolean(agent.algoTools),
      prompt: '',
      status: 'active',
      createdAt: new Date().toISOString(),
    }

    onCreate(agent, metaDraft)
  }

  return (
    <div className="desk-modal-backdrop">
      <form
        className="desk-modal"
        style={{ padding: 18, gap: 14, overflow: 'auto' }}
        onSubmit={handleSubmit}
      >
        <div className="flex justify-between items-center border-b border-border pb-4">
          <div className="text-sm font-bold text-text">Seat New Agent</div>
          <span className="text-2xs text-text-muted">ID will be auto-allocated</span>
        </div>

        {/* 1. Choose Agent Type */}
        <Field label="Agent Type / Template">
          <select
            className={fieldClass}
            value={template}
            onChange={(event) => {
              const next = event.target.value as (typeof TEMPLATES)[number]
              setTemplate(next)
              setBackendConnected(false)
              if (name === 'New trader' || name === 'New researcher' || name === 'New validator') {
                setName(next === 'trading' ? 'New trader' : next === 'research' ? 'New researcher' : 'New validator')
              }
            }}
          >
            {TEMPLATES.map((item) => (
              <option key={item} value={item}>
                {item.toUpperCase()} — {TEMPLATE_INFO[item].title}
              </option>
            ))}
          </select>
        </Field>

        <div className="p-4 bg-bg-dark border border-border/60 rounded text-2xs text-text-muted">
          <strong className="text-text block mb-1">{TEMPLATE_INFO[template].title}</strong>
          {TEMPLATE_INFO[template].desc}
        </div>

        {/* 2. Agent Name */}
        <Field label="Agent Name">
          <input className={fieldClass} value={name} onChange={(event) => setName(event.target.value)} required />
        </Field>

        <Field label="Backend URL">
          <div className="flex gap-6">
            <input
              className={`${fieldClass} flex-1`}
              value={backendUrl}
              placeholder="Enter this agent’s backend URL"
              onChange={(event) => {
                setBackendUrl(event.target.value)
                setBackendConnected(false)
              }}
            />
            <button type="button" className="desk-btn desk-btn-sm desk-btn-primary" disabled={checkingBackend} onClick={() => void connectBackend()}>
              {checkingBackend ? 'Connecting…' : 'Connect'}
            </button>
          </div>
        </Field>
        {backendConnected && <>
            <Field label="Database (Room DSN)">
              <input
                className={fieldClass}
                type="password"
                autoComplete="off"
                value={dbUrl}
                placeholder="Enter this agent’s Postgres DSN"
                onChange={(event) => setDbUrl(event.target.value)}
              />
            </Field>
          </>}

        {backendConnected && template === 'trading' && <>
        <Field label="Model">
          <select className={fieldClass} value={model} onChange={(event) => setModel(event.target.value)}>
            {Object.entries(MODEL_OPTIONS).map(([provider, list]) => (
              <optgroup key={provider} label={provider}>
                {list.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </Field>

        {/* 6. LLM API Key */}
        <Field label="LLM API Key">
          <input
            className={fieldClass}
            type="password"
            autoComplete="off"
            placeholder="Enter LLM provider API key"
            value={llmApiKey}
            onChange={(event) => setLlmApiKey(event.target.value)}
          />
        </Field>

        {/* 7. Gogi API Key */}
        <Field label="Gogi API Key">
          <input
            className={fieldClass}
            type="password"
            autoComplete="off"
            placeholder="Enter Gogi API key"
            value={gogiApiKey}
            onChange={(event) => setGogiApiKey(event.target.value)}
          />
        </Field>

        {/* 8. Gogi MCP URL */}
        <Field label="Gogi MCP URL">
          <input
            className={fieldClass}
            value={gogiMcpUrl}
            placeholder="Enter Gogi MCP URL"
            onChange={(event) => setGogiMcpUrl(event.target.value)}
          />
        </Field>

        <Field label="Maximum tokens">
          <input
            className={fieldClass}
            type="number"
            min={1}
            value={tokens}
            onChange={(event) => setTokens(Number(event.target.value))}
          />
        </Field>

        {/* 11. Gogi Tools (if Trading) */}
        <label className="flex items-center gap-8 text-xs cursor-pointer">
          <input type="checkbox" checked={algoTools} onChange={(event) => setAlgoTools(event.target.checked)} />
          Enable Gogi Market-Making Algo Tools
        </label>
        </>}

        {error && <p className="m-0 text-2xs text-red-500 font-bold">{error}</p>}

        <div className="flex gap-8 justify-end mt-2">
          <button type="button" className="text-xs bg-btn-bg text-text border-2 border-border px-10 py-6 cursor-pointer" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" disabled={busy || checkingBackend || !backendConnected || !dbUrl.trim()} className="text-xs bg-accent text-white border-2 border-accent px-10 py-6 cursor-pointer disabled:opacity-40">
            {busy ? 'Connecting...' : 'Seat Agent'}
          </button>
        </div>
      </form>
    </div>
  )
}

function AgentApiSpecModal({ onClose }: { onClose: () => void }) {
  return (
    <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center pointer-events-auto backdrop-blur-sm p-16">
      <div className="w-[720px] max-h-[85vh] bg-bg border-2 border-border shadow-pixel p-16 flex flex-col gap-10 rounded-lg overflow-hidden">
        <div className="flex justify-between items-center border-b border-border pb-8">
          <div>
            <h2 className="text-base m-0 text-text">Agent API Specifications & Types</h2>
            <p className="text-2xs text-text-muted m-0 mt-2">
              Route paths, parameter schemas, and payload structures (agnostic of port or host).
            </p>
          </div>
          <button type="button" className="text-xs bg-btn-bg text-text border border-border px-8 py-4 cursor-pointer" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="flex-1 overflow-auto grid gap-10 pr-4">
          {AGENT_API_SPECS.map((spec) => (
            <div key={`${spec.method}-${spec.path}`} className="border border-border rounded bg-bg-dark p-10 grid gap-6">
              <div className="flex items-center gap-6">
                <span className={`text-2xs font-bold uppercase px-6 py-2 rounded ${spec.method === 'GET' ? 'bg-blue-600 text-white' : spec.method === 'POST' ? 'bg-green-600 text-white' : 'bg-red-600 text-white'}`}>
                  {spec.method}
                </span>
                <span className="font-mono text-sm text-text font-bold">{spec.path}</span>
              </div>
              <p className="m-0 text-xs text-text-muted">{spec.description}</p>

              {spec.requestParams && (
                <div className="grid gap-2">
                  <div className="text-2xs font-bold uppercase tracking-wider text-text-muted">Route Parameters</div>
                  <pre className="m-0 p-6 rounded bg-bg text-2xs font-mono text-text border border-border/50 overflow-auto">
                    {JSON.stringify(spec.requestParams, null, 2)}
                  </pre>
                </div>
              )}

              {spec.requestBody && (
                <div className="grid gap-2">
                  <div className="text-2xs font-bold uppercase tracking-wider text-text-muted">Request Body (JSON)</div>
                  <pre className="m-0 p-6 rounded bg-bg text-2xs font-mono text-text border border-border/50 overflow-auto">
                    {JSON.stringify(spec.requestBody, null, 2)}
                  </pre>
                </div>
              )}

              <div className="grid gap-2">
                <div className="text-2xs font-bold uppercase tracking-wider text-text-muted">Response Body (JSON)</div>
                <pre className="m-0 p-6 rounded bg-bg text-2xs font-mono text-green-300 border border-border/50 overflow-auto">
                  {JSON.stringify(spec.responseBody, null, 2)}
                </pre>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function AgentCreationLogsModal({ onClose }: { onClose: () => void }) {
  const logs = readAgentCreationLogs()
  const registry = readAgentsRegistryLog()
  const [activeTab, setActiveTab] = useState<'registry' | 'creations'>('registry')

  const totalCount = registry?.total_agents ?? (logs[0]?.total_existing_agents || getAllFloorAgents().length)

  const handleDownload = () => {
    const dataToExport = activeTab === 'registry' ? registry : logs
    const dataStr = 'data:text/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(dataToExport, null, 2))
    const downloadAnchor = document.createElement('a')
    downloadAnchor.setAttribute('href', dataStr)
    downloadAnchor.setAttribute('download', `${activeTab === 'registry' ? 'agents-registry' : 'agent-creation-logs'}-${Date.now()}.json`)
    document.body.appendChild(downloadAnchor)
    downloadAnchor.click()
    downloadAnchor.remove()
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center pointer-events-auto backdrop-blur-sm p-16">
      <div className="w-[720px] max-h-[85vh] bg-bg border-2 border-border shadow-pixel p-16 flex flex-col gap-10 rounded-lg overflow-hidden">
        <div className="flex justify-between items-center border-b border-border pb-8">
          <div>
            <div className="flex items-center gap-4">
              <h2 className="text-base m-0 text-text">Agent Tracking & Creation JSON Logs</h2>
              <span className="text-2xs bg-accent text-white px-4 py-1 rounded font-bold font-mono">
                {totalCount} Active Agents
              </span>
            </div>
            <p className="text-2xs text-text-muted m-0 mt-2">
              Persistent JSON log recording how many agents exist and creation metadata.
            </p>
          </div>
          <div className="flex gap-4">
            <button type="button" className="text-xs bg-accent text-white px-8 py-4 cursor-pointer" onClick={handleDownload}>
              Download JSON
            </button>
            <button type="button" className="text-xs bg-btn-bg text-text border border-border px-8 py-4 cursor-pointer" onClick={onClose}>
              Close
            </button>
          </div>
        </div>

        <div className="flex gap-4 border-b border-border pb-4">
          <button
            type="button"
            className={`text-2xs px-8 py-3 border cursor-pointer rounded ${activeTab === 'registry' ? 'bg-accent text-white border-accent' : 'bg-btn-bg text-text border-border'}`}
            onClick={() => setActiveTab('registry')}
          >
            Active Agents Registry ({totalCount})
          </button>
          <button
            type="button"
            className={`text-2xs px-8 py-3 border cursor-pointer rounded ${activeTab === 'creations' ? 'bg-accent text-white border-accent' : 'bg-btn-bg text-text border-border'}`}
            onClick={() => setActiveTab('creations')}
          >
            Creation Event Logs ({logs.length})
          </button>
        </div>

        <div className="flex-1 overflow-auto bg-bg-dark p-8 border border-border rounded font-mono text-2xs text-text">
          {activeTab === 'registry' ? (
            <pre className="m-0 whitespace-pre-wrap">{JSON.stringify(registry, null, 2)}</pre>
          ) : logs.length === 0 ? (
            <p className="m-0 text-text-muted">No agent creations logged yet.</p>
          ) : (
            <pre className="m-0 whitespace-pre-wrap">{JSON.stringify(logs, null, 2)}</pre>
          )}
        </div>
      </div>
    </div>
  )
}