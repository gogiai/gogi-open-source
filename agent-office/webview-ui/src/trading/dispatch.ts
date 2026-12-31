import { getAllFloorAgents, READING_TOOLS, type FloorAgent } from './floor'

/** Vite dev bridges window "message" events into the pixel-agents transport. */
export function officeMessage(data: Record<string, unknown>): void {
  window.dispatchEvent(new MessageEvent('message', { data }))
}

export function spawnFloorAgent(agent: FloorAgent): void {
  officeMessage({
    type: 'agentCreated',
    id: agent.id,
    directoryName: agent.name,
    palette: agent.palette,
    hueShift: agent.hueShift,
  })
  officeMessage({
    type: 'agentStatus',
    id: agent.id,
    status: agent.status,
  })
  if (agent.toolName && agent.toolStatus) {
    officeMessage({
      type: 'agentToolStart',
      id: agent.id,
      toolId: `boot-${agent.id}`,
      toolName: agent.toolName,
      status: agent.toolStatus,
    })
  }
  officeMessage({
    type: 'agentContextUsage',
    id: agent.id,
    contextTokens: agent.key === 'trading' ? 0 : 1200,
    maxContextTokens: 8000,
  })
}

const shownActivity = new Map<number, string>()

/** Updates the pixel label. Same text is ignored so the floor does not flicker. */
export function showFloorActivity(id: number, status: string): void {
  if (shownActivity.get(id) === status) return
  shownActivity.set(id, status)
  officeMessage({ type: 'agentToolsClear', id })
  officeMessage({ type: 'agentStatus', id, status: 'active' })
  officeMessage({
    type: 'agentToolStart',
    id,
    toolId: `watch-${id}-${Date.now()}`,
    toolName: 'get_market_data',
    status,
  })
}

export function spawnTradingFloor(): void {
  officeMessage({
    type: 'providerCapabilities',
    readingTools: READING_TOOLS,
    subagentToolNames: [],
  })
  for (const agent of getAllFloorAgents()) {
    spawnFloorAgent(agent)
  }
}
