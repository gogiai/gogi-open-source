import { GOGI_ENDPOINT } from './gogiCatalog'

export const RESEARCH_TOOLS = ['quote', 'headlines']

export type McpPlugin = {
  id: 'gogi' | 'research'
  name: string
  blurb: string
  detail: string
  endpoint: string
}

export const MCP_PLUGINS: McpPlugin[] = [
  {
    id: 'gogi',
    name: 'Gogi',
    blurb: 'Quotes, accounts, and orders.',
    detail: 'Installed by default. Uses this agent’s Gogi key for live prices, accounts, and orders.',
    endpoint: GOGI_ENDPOINT,
  },
  {
    id: 'research',
    name: 'Research',
    blurb: 'Public prices and headlines outside Gogi.',
    detail: 'Yahoo, Coinbase, CoinGecko, and headlines for one symbol. It does not trade and it does not supply a strategy.',
    endpoint: '/research',
  },
]
