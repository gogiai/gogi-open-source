import type { AgentRecord, ResearchTrigger } from './store'
import type { AgentApiAction } from './api'
import { summarizeToolResponse as summarizeReadableToolResponse } from './toolResponse'

export type ActionCategory = 'entry' | 'exit' | 'blocked' | 'rule' | 'alert' | 'check'

export type AgentActionItem = {
  id: string
  time: string
  category: ActionCategory
  badge: string
  headline: string
  reason: string
  outcome?: string
  symbol?: string
  timeframe?: string
  strategy?: string
  broker?: string
  positionState?: string
  price?: number
}

export function mapApiAction(action: AgentApiAction): AgentActionItem {
  const decision = action.decision.trim().toUpperCase()
  const isBuy = decision === 'BUY'
  const isSell = decision === 'SELL'
  const isFlat = /^flat$/i.test(action.position_state)
  const { reason, response } = splitExecutionResponse(action.reason)
  const responseDetail = executionDetail(response)
  const isPolicyViolation = response?.isPolicyViolation === true
  const isError = response?.isError === true
  const category: ActionCategory = isPolicyViolation ? 'blocked' : isError ? 'alert' : isBuy ? 'entry' : isSell ? 'exit' : 'check'
  const badge = isPolicyViolation ? 'Risk Limit' : isError ? 'Order Failed' : isBuy ? 'Trade Entry' : isSell ? 'Trade Exit' : 'Check'
  const parsedAt = Date.parse(action.created_at)
  const time = Number.isFinite(parsedAt) ? new Date(parsedAt).toLocaleString() : action.created_at

  return {
    id: `api-action-${action.id}`,
    time,
    category,
    badge,
    headline: isPolicyViolation
      ? `${decision} blocked by account limit${action.symbol ? ` · ${action.symbol}` : ''}`
      : isError
        ? `${decision} order failed${action.symbol ? ` · ${action.symbol}` : ''}`
        : isBuy
          ? `Took trade entry${action.symbol ? ` · BUY ${action.symbol}` : ''}`
      : isSell
        ? `Closed position${action.symbol ? ` · SELL ${action.symbol}` : ''}`
        : `Evaluated${action.symbol ? ` ${action.symbol}` : ' market'}${isFlat ? ' — no open position' : ''}`,
    reason: [reason, responseDetail].filter(Boolean).join('\n\n') || action.reason,
    outcome: isError ? response?.outcome : isBuy ? 'Entry triggered' : isSell ? 'Exit triggered' : 'Conditions evaluated',
    symbol: action.symbol || undefined,
    timeframe: action.timeframe || undefined,
    strategy: action.strategy_name ? formatStrategyName(action.strategy_name) : undefined,
    positionState: action.position_state || undefined,
  }
}

export function mapApiActionsNewestFirst(actions: AgentApiAction[]): AgentActionItem[] {
  return [...actions]
    .sort((left, right) => {
      const difference = Date.parse(right.created_at) - Date.parse(left.created_at)
      return Number.isFinite(difference) ? difference : 0
    })
    .map(mapApiAction)
}

const TIME_PREFIX = /^\[?(\d{1,2}:\d{2}:\d{2}(?:\s*[AP]M)?)\]?\s*([\s\S]*)$/i

function splitTime(line: string): { time: string; rest: string } {
  const timestamp = line.match(/^\[(\d{4}-\d{2}-\d{2}T[^\]]+)\]\s*([\s\S]*)$/)
  if (timestamp) {
    const parsed = Date.parse(timestamp[1])
    return {
      time: Number.isFinite(parsed) ? new Date(parsed).toLocaleString() : timestamp[1],
      rest: timestamp[2].trim(),
    }
  }
  const m = line.match(TIME_PREFIX)
  if (!m) return { time: '', rest: line.trim() }
  return { time: m[1].trim(), rest: m[2].trim() }
}

/** Pull a readable message out of a raw JSON-RPC or Gogi tool response string. */
function summarizeToolResponse(raw: string): { outcome?: string; detail?: string; isClose?: boolean; isError?: boolean; isPolicyViolation?: boolean } {
  const text = raw.trim()
  if (!text) return {}

  const isClose = /close_positions|no open positions to close|already_flat/i.test(text)
  const readableResponse = summarizeReadableToolResponse(text)
  if (readableResponse) {
    return {
      outcome: readableResponse.outcome,
      detail: readableResponse.text,
      isClose,
      isError: readableResponse.isError,
      isPolicyViolation: readableResponse.isPolicyViolation,
    }
  }

  if (/^Error calling Gogi tool/i.test(text)) {
    const cleaned = text.replace(/^Error calling Gogi tool\s+/i, '').replace(/:\s*$/, '').trim()
    return {
      outcome: 'Tool error',
      detail: cleaned ? `Gogi tool call failed (${cleaned}).` : 'Gogi tool call failed.',
      isClose,
      isError: true,
    }
  }

  // Try to unwrap JSON-RPC -> result.content[0].text -> inner JSON
  const jsonStart = text.indexOf('{')
  if (jsonStart >= 0) {
    const snippet = text.slice(jsonStart)
    try {
      const outer = JSON.parse(snippet) as Record<string, unknown>
      const result = outer.result as Record<string, unknown> | undefined
      const content = Array.isArray(result?.content) ? (result.content[0] as Record<string, unknown> | undefined) : undefined
      const innerText = typeof content?.text === 'string' ? content.text : ''
      if (innerText) {
        try {
          const inner = JSON.parse(innerText) as Record<string, unknown>
          const msg = typeof inner.message === 'string' ? inner.message.trim() : ''
          const status = typeof inner.status === 'string' ? inner.status : ''
          return {
            outcome: status ? status.toUpperCase() : 'Response',
            detail: msg || undefined,
            isClose,
          }
        } catch {
          return { detail: innerText.slice(0, 180), isClose }
        }
      }
      if (typeof outer.message === 'string') {
        return { detail: outer.message, isClose }
      }
    } catch {
      // Truncated JSON-RPC string: regex-extract "message": "..."
      const msgMatch = snippet.match(/\\?"message\\?"\s*:\s*\\?"([^"\\]{3,180})/i)
      if (msgMatch) {
        return {
          outcome: /no open positions/i.test(msgMatch[1]) ? 'No open position' : 'Broker reply',
          detail: msgMatch[1].trim(),
          isClose,
        }
      }
      const errMatch = snippet.match(/\\?"error\\?"\s*:\s*\\?"([^"\\]{3,180})/i)
      if (errMatch) {
        return { outcome: 'Error', detail: errMatch[1].trim(), isClose }
      }
    }
  }

  return { detail: text.length > 180 ? `${text.slice(0, 180)}…` : text, isClose }
}

function extractTrailingMeta(rawReason: string): {
  reason: string
  symbol?: string
  timeframe?: string
  positionState?: string
} {
  let reason = rawReason.trim()
  let symbol: string | undefined
  let timeframe: string | undefined
  let positionState: string | undefined

  const parts = reason.split(/\s*\|\s*/)
  const kept: string[] = []
  for (const part of parts) {
    const sym = part.match(/^Symbol:\s*(.+)$/i)
    if (sym) {
      symbol = sym[1].trim()
      continue
    }
    const tf = part.match(/^TF:\s*(.+)$/i)
    if (tf) {
      timeframe = tf[1].trim()
      continue
    }
    const pos = part.match(/^Pos:\s*(.+)$/i)
    if (pos) {
      positionState = pos[1].trim()
      continue
    }
    kept.push(part)
  }

  reason = kept.join(' · ').trim()
  return { reason, symbol, timeframe, positionState }
}

function splitExecutionResponse(rawReason: string): {
  reason: string
  response?: ReturnType<typeof summarizeToolResponse>
} {
  const match = /(?:\s*\|\s*|\s*·\s*|\s+)Execution response:\s*([\s\S]*)$/i.exec(rawReason)
  if (!match) return { reason: rawReason }

  const reason = rawReason.slice(0, match.index).replace(/[\s|·]+$/, '').trim()
  return {
    reason,
    response: summarizeToolResponse(match[1].trim()),
  }
}

function executionDetail(response?: ReturnType<typeof summarizeToolResponse>): string {
  return response?.detail
    ?.replace(/^\*\*(?:BUY|SELL|WAIT) decision\*\*\s*/i, '')
    .trim() ?? ''
}

function formatStrategyName(raw: string): string {
  return raw
    .trim()
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\b\w+/g, (w) => (w.length <= 4 && /^(EMA|SMA|RSI|MACD|HFT|ATR|VWAP|BTC|ETH|XAU|XAUUSD|BTCUSD)$/i.test(w) ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1).toLowerCase()))
}

function parseSingleLog(line: string, index: number, priceLookup: Map<string, number>): AgentActionItem | null {
  const { time, rest } = splitTime(line)
  if (!rest) return null

  // Skip raw chat echoes (they belong in the Chat tab)
  if (/^(chat|reply):/i.test(rest)) return null

  const matchedPrice = time ? priceLookup.get(time) ?? priceLookup.get(time.slice(0, 5)) : undefined

  // 1. Engine Decision lines: "[STRATEGY] Decision: BUY|SELL|WAIT | Reason: ... | Symbol: ... | TF: ... | Pos: ..."
  const decMatch = rest.match(/^(?:\[([^\]]+)\]\s*)?Decision:\s*(BUY|SELL|WAIT)\b\s*(?:\|\s*Reason:\s*([\s\S]*))?$/i)
  if (decMatch) {
    const rawStrat = decMatch[1] || 'Strategy'
    const decision = decMatch[2].toUpperCase()
    const metaWithExecution = extractTrailingMeta(decMatch[3] || '')
    const { reason: strategyReason, response } = splitExecutionResponse(metaWithExecution.reason)
    const meta = { ...metaWithExecution, reason: strategyReason }
    const strategy = formatStrategyName(rawStrat)
    const sym = meta.symbol || ''
    const isFlat = /^flat$/i.test(meta.positionState || '') || /pos:\s*flat/i.test(rest)
    const isLong = /^long$/i.test(meta.positionState || '') || /pos:\s*long/i.test(rest)

    if (response?.isError) {
      const isPolicyViolation = response.isPolicyViolation === true
      return {
        id: `act-${index}-${time}`,
        time,
        category: isPolicyViolation ? 'blocked' : 'alert',
        badge: isPolicyViolation ? 'Risk Limit' : 'Order Failed',
        headline: isPolicyViolation
          ? `${decision} blocked by account limit${sym ? ` · ${sym}` : ''}`
          : `${decision} order failed${sym ? ` · ${sym}` : ''}`,
        reason: [meta.reason, executionDetail(response)].filter(Boolean).join('\n\n'),
        outcome: response.outcome,
        symbol: sym || undefined,
        timeframe: meta.timeframe,
        strategy,
        positionState: meta.positionState,
        price: matchedPrice,
      }
    }

    if (decision === 'BUY') {
      if (isLong || /already open|buy not sent/i.test(meta.reason)) {
        return {
          id: `act-${index}-${time}`,
          time,
          category: 'blocked',
          badge: 'Buy Skipped',
          headline: `Skipped buy${sym ? ` on ${sym}` : ''}`,
          reason: meta.reason || 'Position is already open.',
          outcome: 'Already in position',
          symbol: sym || undefined,
          timeframe: meta.timeframe,
          strategy,
          positionState: meta.positionState,
          price: matchedPrice,
        }
      }
      return {
        id: `act-${index}-${time}`,
        time,
        category: 'entry',
        badge: 'Trade Entry',
        headline: `Took trade entry${sym ? ` · BUY ${sym}` : ''}`,
        reason: meta.reason || 'Strategy entry condition was met.',
        outcome: 'Entry triggered',
        symbol: sym || undefined,
        timeframe: meta.timeframe,
        strategy,
        positionState: meta.positionState,
        price: matchedPrice,
      }
    }

    if (decision === 'SELL') {
      if (isFlat || /sell not sent/i.test(meta.reason)) {
        return {
          id: `act-${index}-${time}`,
          time,
          category: 'blocked',
          badge: 'Sell Skipped',
          headline: `Skipped exit${sym ? ` on ${sym}` : ''}`,
          reason: meta.reason || 'Position is flat, so no close order was sent.',
          outcome: 'Position flat',
          symbol: sym || undefined,
          timeframe: meta.timeframe,
          strategy,
          positionState: meta.positionState,
          price: matchedPrice,
        }
      }
      return {
        id: `act-${index}-${time}`,
        time,
        category: 'exit',
        badge: 'Trade Exit',
        headline: `Closed position${sym ? ` · SELL ${sym}` : ''}`,
        reason: meta.reason || 'Strategy exit condition was met.',
        outcome: 'Exit triggered',
        symbol: sym || undefined,
        timeframe: meta.timeframe,
        strategy,
        positionState: meta.positionState,
        price: matchedPrice,
      }
    }

    // WAIT decision
    return {
      id: `act-${index}-${time}`,
      time,
      category: 'check',
      badge: 'Check · Wait',
      headline: `Evaluated${sym ? ` ${sym}` : ' market'} — held position`,
      reason: meta.reason || 'Entry/exit conditions were not met on this check.',
      symbol: sym || undefined,
      timeframe: meta.timeframe,
      strategy,
      positionState: meta.positionState,
      price: matchedPrice,
    }
  }

  // 2. Engine / Frontend Action [tag]: ...
  const actionMatch = rest.match(/^Action\s*\[([^\]]+)\]:\s*([\s\S]*)$/i)
  if (actionMatch) {
    const tag = actionMatch[1].trim().toLowerCase()
    const body = actionMatch[2].trim()

    if (tag === 'note') {
      return {
        id: `act-${index}-${time}`,
        time,
        category: 'blocked',
        badge: /sell/i.test(body) ? 'Sell Blocked' : /buy/i.test(body) ? 'Buy Blocked' : 'Guardrail',
        headline: /sell/i.test(body) ? 'Blocked sell order' : /buy/i.test(body) ? 'Blocked buy order' : 'Engine guardrail triggered',
        reason: body,
        outcome: 'Blocked by state check',
        price: matchedPrice,
      }
    }

    if (tag === 'limit') {
      return {
        id: `act-${index}-${time}`,
        time,
        category: 'alert',
        badge: 'Risk Limit',
        headline: 'Order blocked by risk limit',
        reason: body,
        outcome: 'Limit reached',
      }
    }

    // Action [order] / [entry] / [exit]
    const segments = body.split(/\s*\|\s*/)
    const head = segments[0] || body
    const brokerSeg = segments.find((s) => /^broker\s+/i.test(s))
    const broker = brokerSeg ? brokerSeg.replace(/^broker\s+/i, '').trim() : undefined
    const tfSeg = segments.find((s) => /^\d+\s*(?:m|min|h|hour|d|day|w)$/i.test(s))
    const rawResponse = segments.length >= 5 ? segments.slice(4).join(' | ') : ''
    const stratSeg = segments.length >= 4 && !/^{/.test(segments[3]) ? segments[3] : undefined
    const parsedResp = rawResponse ? summarizeToolResponse(rawResponse) : {}

    const headMatch = head.match(/^(Buy|Sell|Close)\s*([\d.]*)\s*([A-Z0-9/_-]+)?\s*(.*)$/i)
    const verb = headMatch?.[1]?.toLowerCase() || (tag === 'exit' ? 'close' : 'buy')
    const qty = headMatch?.[2]?.trim() || ''
    const sym = headMatch?.[3]?.trim() || ''
    const statusText = headMatch?.[4]?.trim() || ''

    const isExit = tag === 'exit' || verb === 'close' || verb === 'sell' || parsedResp.isClose === true
    const isPolicyViolation = 'isPolicyViolation' in parsedResp && parsedResp.isPolicyViolation === true
    const isError = /error|failed|refused/i.test(rawResponse) || parsedResp.outcome === 'Tool error' || isPolicyViolation
    const isPending = /waiting on gogi confirm|pending/i.test(statusText)

    const outcome = isError
      ? parsedResp.outcome || 'Order error'
      : isPending
      ? 'Pending Gogi confirm'
      : parsedResp.outcome || 'Sent to Gogi'

    const category: ActionCategory = isPolicyViolation ? 'blocked' : isError ? 'alert' : isExit ? 'exit' : 'entry'
    const badge = isPolicyViolation ? 'Risk Limit' : isError ? 'Order Failed' : isExit ? 'Exit Sent' : 'Entry Sent'
    const headline = isPolicyViolation
      ? `${isExit ? 'SELL' : 'BUY'} blocked by account limit${sym ? ` · ${sym}` : ''}`
      : isExit
        ? `Sent close order${qty ? ` (${qty})` : ''}${sym ? ` · ${sym}` : ''}`
        : `Sent buy order${qty ? ` (${qty})` : ''}${sym ? ` · ${sym}` : ''}`

    const reason =
      parsedResp.detail ||
      (isPending
        ? `Order was submitted to Gogi${broker ? ` on ${broker}` : ''} and is awaiting confirmation.`
        : `Order was dispatched to Gogi${broker ? ` on ${broker}` : ''}.`)

    return {
      id: `act-${index}-${time}`,
      time,
      category,
      badge,
      headline,
      reason,
      outcome,
      symbol: sym || undefined,
      timeframe: tfSeg,
      strategy: stratSeg ? formatStrategyName(stratSeg) : undefined,
      broker,
      price: matchedPrice,
    }
  }

  // 3. Direct Broker / Trade lines
  if (/^(Sent (Buy|Sell)|Broker order (filled|failed)|Filled \d|Trade taken)/i.test(rest)) {
    const isSell = /sell|close/i.test(rest)
    const isFailed = /failed|error/i.test(rest)
    return {
      id: `act-${index}-${time}`,
      time,
      category: isFailed ? 'alert' : isSell ? 'exit' : 'entry',
      badge: isFailed ? 'Order Failed' : isSell ? 'Trade Exit' : 'Trade Entry',
      headline: isFailed ? 'Broker order failed' : isSell ? 'Executed sell order' : 'Executed buy entry',
      reason: rest,
      outcome: /filled/i.test(rest) ? 'Filled' : isFailed ? 'Failed' : 'Submitted',
      price: matchedPrice,
    }
  }

  // 4. Rule updates / Strategy lifecycle / Activation
  if (/^(Updated\s+|strategy (approved|rejected|running|updated)|activated |gogi key saved|Agent Created:)/i.test(rest)) {
    const colonIdx = rest.indexOf(':')
    const hasSplit = colonIdx > 0 && colonIdx < 80
    return {
      id: `act-${index}-${time}`,
      time,
      category: 'rule',
      badge: /^Updated/i.test(rest)
        ? 'Rule Update'
        : /^strategy approved/i.test(rest)
        ? 'Approved'
        : /^strategy rejected/i.test(rest)
        ? 'Rejected'
        : /^activated/i.test(rest)
        ? 'Activated'
        : 'Config',
      headline: hasSplit ? rest.slice(0, colonIdx).trim() : rest.slice(0, 72),
      reason: hasSplit ? rest.slice(colonIdx + 1).trim() : rest,
    }
  }

  // 5. Broker timeouts, errors, kill switch
  if (/timed out|timeout|kill switch|failed|error|refused|blocked/i.test(rest)) {
    return {
      id: `act-${index}-${time}`,
      time,
      category: /kill switch|blocked/i.test(rest) ? 'blocked' : 'alert',
      badge: /timed out|timeout/i.test(rest) ? 'Broker Timeout' : /kill switch/i.test(rest) ? 'Kill Switch' : 'Alert',
      headline: /timed out|timeout/i.test(rest)
        ? 'Broker API timed out'
        : /kill switch/i.test(rest)
        ? 'Action blocked by kill switch'
        : 'Agent warning',
      reason: rest,
    }
  }

  // 6. Validator entries
  const valMatch = rest.match(/^\[VALIDATOR\]\s*([A-Z0-9/_-]+)?\s*([^|]+)(?:\|\s*(.*))?$/i)
  if (valMatch) {
    const sym = valMatch[1]?.trim()
    const status = valMatch[2]?.trim() || 'checked'
    const isGap = /gap|mismatch/i.test(status)
    return {
      id: `act-${index}-${time}`,
      time,
      category: isGap ? 'alert' : 'check',
      badge: isGap ? 'Discrepancy' : 'Validated',
      headline: `${sym ? `${sym} · ` : ''}${status}`,
      reason: valMatch[3]?.trim() || 'Cross-checked Gogi MCP feed against external research sources.',
      symbol: sym,
    }
  }

  return null
}

/** Build structured activity timeline for any agent. */
export function buildAgentActions(record: AgentRecord, researchTriggers: ResearchTrigger[] = []): AgentActionItem[] {
  const priceLookup = new Map<string, number>()
  for (const row of record.tape ?? []) {
    if (row.price == null || !row.at) continue
    const t = row.at.includes('T')
      ? new Date(row.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      : row.at
    if (t) {
      priceLookup.set(t, row.price)
      priceLookup.set(t.slice(0, 5), row.price)
    }
  }

  const items: AgentActionItem[] = []
  const seenKeys = new Set<string>()

  ;(record.logs ?? []).forEach((line, index) => {
    let parsed = parseSingleLog(line, index, priceLookup)
    if (!parsed && record.template === 'trading') {
      const { time, rest } = splitTime(line)
      const meta = extractTrailingMeta(rest)
      const waitReason = /\b(?:not met|not triggered|not satisfied|no trade action|no order|held position|will be held)\b/i.test(meta.reason)
      if (meta.symbol && meta.timeframe && meta.positionState && waitReason) {
        const strategy = record.strategies.find((plan) => plan.status === 'running')?.title
        const positionState = meta.positionState
        parsed = {
          id: `act-${index}-${time}`,
          time,
          category: 'check',
          badge: 'Check · Wait',
          headline: `Evaluated ${meta.symbol} — ${/^flat$/i.test(positionState) ? 'no open position' : 'held position'}`,
          reason: meta.reason,
          symbol: meta.symbol,
          timeframe: meta.timeframe,
          strategy,
          positionState,
          price: time ? priceLookup.get(time) ?? priceLookup.get(time.slice(0, 5)) : undefined,
        }
      }

      if (!parsed && /^(chat|reply):/i.test(rest)) return
    }
    if (!parsed) return
    const dedupeKey = `${parsed.time}|${parsed.category}|${parsed.headline}|${parsed.reason.slice(0, 80)}`
    if (seenKeys.has(dedupeKey)) return
    seenKeys.add(dedupeKey)
    items.push(parsed)
  })

  // Include research triggers for research / validator seats
  if (record.template === 'research' || record.template === 'validator') {
    researchTriggers
      .filter((t) => t.fromAgentId === record.id || record.template === 'validator')
      .forEach((trigger, idx) => {
        items.push({
          id: `trig-${idx}-${trigger.at}`,
          time: trigger.at,
          category: 'check',
          badge: trigger.marketType || 'Research',
          headline: `Checked ${trigger.symbol} (${trigger.fromName})`,
          reason: trigger.summary,
          symbol: trigger.symbol,
        })
      })
  }

  return items
}

export function isTradeAction(item: AgentActionItem): boolean {
  return item.category === 'entry' || item.category === 'exit'
}
