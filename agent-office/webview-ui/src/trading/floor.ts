export type FloorAgent = {
  id: number
  key: string
  name: string
  template: 'research' | 'trading' | 'validator' | 'system' | 'custom'
  palette: number
  hueShift: number
  locked: boolean
  backendUrl?: string
  mcpEndpoint?: string
  /** Some trading agents also get Gogi market-making algo tools. */
  algoTools?: boolean
  note: string
  toolName?: string
  toolStatus?: string
  status: 'active' | 'waiting'
}

/** Characters placed on the pixel office. Ids are the numeric ids the renderer requires. */
export const FLOOR_AGENTS: FloorAgent[] = [
  {
    id: 2,
    key: 'trading-1',
    name: 'Trading 1',
    template: 'trading',
    palette: 1,
    hueShift: 28,
    locked: false,
    backendUrl: '',
    note: 'Professional trader across equities, futures, FX, rates, commodities, options, and crypto. Researches with Gogi and places its own entries and exits.',
    status: 'waiting',
  },
  {
    id: 6,
    key: 'trading-2',
    name: 'Trading 2',
    template: 'trading',
    palette: 4,
    hueShift: 200,
    locked: false,
    backendUrl: '',
    algoTools: true,
    note: 'Professional trader across asset classes, with Gogi market-making algo tools. Researches with Gogi and places its own entries and exits.',
    status: 'waiting',
  },
  {
    id: 3,
    key: 'validator',
    name: 'Validator',
    template: 'validator',
    palette: 2,
    hueShift: 90,
    locked: false,
    backendUrl: '',
    note: 'Checks the differences research finds between Gogi MCP data and external research. It does not trade.',
    toolName: 'get_policy',
    toolStatus: 'standing by',
    status: 'active',
  },
  {
    id: 1,
    key: 'research',
    name: 'Research',
    template: 'research',
    palette: 0,
    hueShift: 0,
    locked: false,
    backendUrl: '',
    note: 'Does not trade. Uses its own sources and finds differences against the trading agent’s Gogi MCP data.',
    toolName: 'read_research',
    toolStatus: 'aggregating sources',
    status: 'active',
  },
]

export const READING_TOOLS = ['read_research', 'get_policy']

const CUSTOM_AGENTS_STORAGE_KEY = 'gogi-office-custom-floor-agents-v1'
const RUNNING_AGENTS_STORAGE_KEY = 'gogi-office-running-agents-v1'

function readRunningAgentIds(): number[] {
  try {
    const raw = localStorage.getItem(RUNNING_AGENTS_STORAGE_KEY)
    if (!raw) return []
    const ids: unknown = JSON.parse(raw)
    return Array.isArray(ids) ? ids.filter((id): id is number => Number.isInteger(id)) : []
  } catch {
    return []
  }
}

export function setAgentRunning(agentId: number, running: boolean): void {
  const ids = new Set(readRunningAgentIds())
  if (running) ids.add(agentId)
  else ids.delete(agentId)
  localStorage.setItem(RUNNING_AGENTS_STORAGE_KEY, JSON.stringify([...ids]))
}

export function countRunningAgents(agentIds: number[]): number {
  const knownIds = new Set(agentIds)
  return new Set(readRunningAgentIds().filter((id) => knownIds.has(id))).size
}

function readStoredCustomAgents(): FloorAgent[] {
  try {
    const raw = localStorage.getItem(CUSTOM_AGENTS_STORAGE_KEY)
    return raw ? (JSON.parse(raw) as FloorAgent[]) : []
  } catch {
    return []
  }
}

function writeStoredCustomAgents(list: FloorAgent[]): void {
  try {
    localStorage.setItem(CUSTOM_AGENTS_STORAGE_KEY, JSON.stringify(list))
  } catch (e) {
    console.error('Failed to write stored custom agents', e)
  }
}

let createdAgents: FloorAgent[] = readStoredCustomAgents()

export function rememberAgent(agent: FloorAgent) {
  if (!FLOOR_AGENTS.some((item) => item.id === agent.id) && !createdAgents.some((item) => item.id === agent.id)) {
    createdAgents.push(agent)
    writeStoredCustomAgents(createdAgents)
  }
}

export function getAllFloorAgents(): FloorAgent[] {
  const stored = readStoredCustomAgents()
  for (const a of stored) {
    if (!createdAgents.some((c) => c.id === a.id)) {
      createdAgents.push(a)
    }
  }
  return [...FLOOR_AGENTS, ...createdAgents]
}

export function floorAgent(id: number | null): FloorAgent | undefined {
  if (id == null) return undefined
  return getAllFloorAgents().find((agent) => agent.id === id)
}

export function allocateLocalId(): number {
  const all = getAllFloorAgents()
  const highest = all.reduce((max, a) => Math.max(max, a.id), 100)
  return highest + 1
}
