import { aggregateResearch } from './api'
import { getAllFloorAgents } from './floor'
import type { AgentRecord, DataDoc } from './store'

const SYMBOLS = ['BTC', 'ETH', 'SOL', 'AAPL', 'AMZN', 'TSLA', 'NVDA', 'SPY', 'QQQ', 'XAUUSD', 'XAU', 'ES', 'NQ', 'CL', 'GC', 'EURUSD']

export type Study = {
  brief: string
  docs: DataDoc[]
}

export async function researchBrief(record: AgentRecord, question: string): Promise<Study> {
  const parts: string[] = []
  const docs: DataDoc[] = []
  const prices = await priceBrief(record, question)
  if (prices) parts.push(prices)
  if (!parts.length) {
    return {
      brief: 'No outside brief this turn.',
      docs,
    }
  }
  return { brief: parts.join('\n\n'), docs }
}

async function priceBrief(record: AgentRecord, question: string): Promise<string> {
  if (!record.mcp.some((connection) => connection.id === 'research')) return ''
  const symbol = symbolIn(question) ?? symbolIn(runningPlanText(record))
  if (!symbol || !wantsLookup(question)) return ''
  
  try {
    const researchUrl = getAllFloorAgents().find((agent) => agent.template === 'research')?.backendUrl
    const body = await aggregateResearch(symbol, marketType(symbol), researchUrl)
    return formatBrief(symbol, body)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unreachable'
    return `Price desk did not answer (${message}).`
  }
}

function runningPlanText(record: AgentRecord): string {
  const plan = record.strategies.find((item) => item.status === 'running')
  return plan ? `${plan.title} ${plan.thesis}` : ''
}

function wantsLookup(question: string): boolean {
  if (symbolIn(question)) return true
  return /\b(research|headline|news|online|web|yahoo|coinbase|coingecko|price|quote)\b/i.test(question)
}

function symbolIn(text: string): string | null {
  if (/\bxau\b|xauusd|\bgold\b/i.test(text)) return 'XAUUSD'
  if (/\bbitcoin\b/i.test(text)) return 'BTC'
  if (/\bethereum\b/i.test(text)) return 'ETH'
  if (/\beur\/?usd\b/i.test(text)) return 'EURUSD'
  const match = text.toUpperCase().match(new RegExp(`\\b(${SYMBOLS.join('|')})\\b`))
  return match ? match[1] : null
}

function marketType(symbol: string): string {
  if (symbol === 'XAU' || symbol === 'XAUUSD' || symbol === 'GC' || symbol === 'CL') return 'commodity'
  if (symbol === 'BTC' || symbol === 'ETH' || symbol === 'SOL') return 'crypto'
  if (symbol === 'EURUSD') return 'forex'
  return 'stocks'
}

function formatBrief(
  symbol: string,
  data: { price?: number; prices?: Record<string, number>; status?: string; error?: string }
): string {
  if (data.error) return `Price lookup for ${symbol} failed: ${data.error}`
  if (typeof data.price === 'number') return `Live price for ${symbol} is $${data.price} (Status: ${data.status ?? 'live'}).`
  if (data.prices && Object.keys(data.prices).length > 0) {
    const sources = Object.entries(data.prices).map(([name, price]) => `${name}: $${price}`).join(', ')
    return `Live prices for ${symbol} (${data.status ?? 'live'}): ${sources}.`
  }
  return `Price desk returned no usable data for ${symbol}.`
}