/// <reference types="vite/client" />

import { afterEach, describe, expect, it, vi } from 'vitest'

import { checkHealth, fetchAgentActions, fetchAgentState, saveAgentSettings } from '../src/trading/api'
import { countRunningAgents, setAgentRunning } from '../src/trading/floor'
import { probeBackendUrl } from '../src/trading/localBackends'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('agent backend settings and health', () => {
  it('distinguishes a reachable validator with an unconfigured database', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: 'degraded', database_connected: false }), { status: 200 }),
    )
    vi.stubGlobal('fetch', fetchMock)

    await expect(checkHealth('http://127.0.0.1:8002/health')).resolves.toEqual({
      status: 'error',
      detail: 'degraded · database disconnected',
      reachable: true,
    })
  })

  it('reports a research pool that is not started as not ready', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({
        status: 'healthy',
        pool_started: false,
        database_connected: true,
      }), { status: 200 }),
    )
    vi.stubGlobal('fetch', fetchMock)

    await expect(checkHealth('http://127.0.0.1:8001/health')).resolves.toEqual({
      status: 'error',
      detail: 'market-data pool not started',
      reachable: true,
    })
  })

  it('allows connecting to a reachable backend that still needs setup', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: 'degraded', database_connected: false }), { status: 200 }),
    )
    vi.stubGlobal('fetch', fetchMock)

    await expect(probeBackendUrl('http://127.0.0.1:8002')).resolves.toMatchObject({
      online: true,
      detail: 'degraded · database disconnected',
    })
  })

  it('sends the backend URL as server_url when saving agent settings', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({
        status: 'success',
        configured: true,
        db_url_masked: 'postgresql://test:***@localhost:5432/validator',
      }), { status: 200 }),
    )
    vi.stubGlobal('fetch', fetchMock)

    await saveAgentSettings({
      agent_id: '3',
      name: 'Validator',
      db_url: 'postgresql://test:secret@localhost:5432/validator',
      model: '',
      llm_api_key: '',
      gogi_api_key: '',
      gogi_mcp_url: '',
      tokens: 1024,
      backendUrl: 'http://127.0.0.1:8002/',
    })

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect(JSON.parse(String(init.body)).server_url).toBe('http://127.0.0.1:8002')
  })

  it.each(['research', 'validator'] as const)('sends only backend and DB settings for %s agents', async (agentType) => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: 'success', configured: true, db_url_masked: 'postgresql://***' }), { status: 200 }),
    )
    vi.stubGlobal('fetch', fetchMock)

    await saveAgentSettings({
      agentType,
      agent_id: '4',
      name: 'External agent',
      db_url: 'postgresql://user:secret@db/room',
      backendUrl: 'https://agent.example/',
    })

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect(JSON.parse(String(init.body))).toEqual({
      agent_id: '4',
      name: 'External agent',
      db_url: 'postgresql://user:secret@db/room',
      server_url: 'https://agent.example',
    })
  })

  it('keeps validator action logs timestamped and includes the complete validation record', async () => {
    const timestamp = '2026-12-09T14:00:00Z'
    const validation = {
      validation_id: 'val-1',
      timestamp,
      intent: { action: 'BUY', symbol: 'BTCUSD' },
      comparison: { status: 'mismatch', sources: { finnhub: { price: 90, gap: 10, match: false } } },
      policy: { allowed: true },
    }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify([validation]), { status: 200 })))

    const state = await fetchAgentState(3, 'Validator', 'https://validator.example', 'validator')

    expect(state.logs[0]).toContain(`[${timestamp}]`)
    expect(state.logs[0]).toContain('val-1')
    expect(state.logs[0]).toContain('"policy":{"allowed":true}')
  })

  it('fetches paginated trading actions with an optional strategy filter', async () => {
    const response = {
      actions: [{
        id: 42,
        agent_id: '2',
        strategy_id: 7,
        strategy_name: 'RSI_STRATEGY',
        decision: 'BUY',
        reason: 'RSI dropped below 30.',
        symbol: 'BTCUSD',
        timeframe: '5m',
        position_state: 'Flat',
        created_at: '2026-12-11T18:10:25Z',
      }],
      pagination: {
        page: 1,
        page_size: 6,
        total_items: 13,
        total_pages: 3,
        has_previous: false,
        has_next: true,
      },
    }
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(response), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(fetchAgentActions(2, 'https://trading.example/', 1, 7)).resolves.toEqual(response)
    const requestedUrl = String(fetchMock.mock.calls[0]?.[0])
    expect(requestedUrl).toContain('api%2Factions%2F2')
    expect(requestedUrl).toContain('page%3D1')
    expect(requestedUrl).toContain('strategy_id%3D7')
  })

  it('rejects incomplete action pagination metadata', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      actions: [],
      pagination: { page: 1, page_size: 6, total_items: 0 },
    }), { status: 200 })))

    await expect(fetchAgentActions(2, 'https://trading.example/')).rejects.toThrow('Agent actions response is invalid.')
  })

  it('counts running agent IDs from browser storage', () => {
    const values = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    })

    setAgentRunning(1, true)
    setAgentRunning(2, true)
    setAgentRunning(2, false)

    expect(countRunningAgents([1, 2, 3])).toBe(1)
  })
})
