import { expect, test } from 'vitest'

import { buildAgentActions, mapApiAction, mapApiActionsNewestFirst } from '../src/trading/actions'
import { defaultRecord } from '../src/trading/store'

test('keeps plain trading-engine log messages out of activity', () => {
  const record = defaultRecord({
    id: 2,
    key: 'trading-1',
    name: 'Trading 1',
    template: 'trading',
    palette: 1,
    hueShift: 28,
    locked: false,
    note: '',
    status: 'waiting',
  })
  const statement = 'EMA(9) is above EMA(21), so the sell condition is not met. Open long positions will be held.'
  record.logs = [`06:32:10 PM ${statement}`]

  expect(buildAgentActions(record)).toEqual([])
})

test('does not show frontend chat echoes as trading statements', () => {
  const record = defaultRecord({
    id: 2,
    key: 'trading-1',
    name: 'Trading 1',
    template: 'trading',
    palette: 1,
    hueShift: 28,
    locked: false,
    note: '',
    status: 'waiting',
  })
  record.logs = ['06:32:10 PM chat: buy bitcoin']

  expect(buildAgentActions(record)).toEqual([])
})

test('maps backend trading actions into activity cards', () => {
  expect(mapApiAction({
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
  })).toMatchObject({
    id: 'api-action-42',
    category: 'entry',
    badge: 'Trade Entry',
    headline: 'Took trade entry · BUY BTCUSD',
    reason: 'RSI dropped below 30.',
    symbol: 'BTCUSD',
    timeframe: '5m',
    strategy: 'RSI Strategy',
    positionState: 'Flat',
  })
})

test('orders backend activity with the latest action first', () => {
  const action = {
    agent_id: '2',
    strategy_id: 7,
    strategy_name: 'RSI_STRATEGY',
    decision: 'WAIT',
    reason: 'Waiting for a signal.',
    symbol: 'BTCUSD',
    timeframe: '5m',
    position_state: 'Flat',
  }
  const mapped = mapApiActionsNewestFirst([
    { ...action, id: 41, created_at: '2026-12-16T12:00:00Z' },
    { ...action, id: 42, created_at: '2026-12-16T13:00:00Z' },
  ])

  expect(mapped.map((item) => item.id)).toEqual(['api-action-42', 'api-action-41'])
})

test('maps backend SELL decisions with embedded policy errors as blocked actions', () => {
  const brokerResponse = JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    result: {
      isError: true,
      content: [{
        type: 'text',
        text: JSON.stringify({
          error: 'Policy Violation',
          violation_type: 'max_position_size',
          details: {
            current_exposure: 1116.02,
            resolved_cap_usd: 153.85,
            projected_exposure: 1120.29,
            new_margin_usd: 4.27,
            equity_usd: 192.31,
            units: 0.01,
            unit_label: 'units',
            notional_usd: 427.16,
          },
        }),
      }],
    },
  })

  const action = mapApiAction({
    id: 43,
    agent_id: '2',
    strategy_id: 7,
    strategy_name: 'BTC_EMA_9_21_CROSSOVER',
    decision: 'SELL',
    reason: `The bearish SELL condition is met because EMA 9 (42836.34) is below EMA 21 (42932.77). Execution response: SELL: ${brokerResponse}`,
    symbol: 'BTCUSD',
    timeframe: '15m',
    position_state: 'Long',
    created_at: '2026-12-16T15:43:00Z',
  })

  expect(action).toMatchObject({
    category: 'blocked',
    badge: 'Risk Limit',
    headline: 'SELL blocked by account limit · BTCUSD',
    outcome: 'Risk limit blocked',
  })
  expect(action.reason).toContain('The bearish SELL condition is met')
  expect(action.reason).toContain('Projected exposure: $1,120.29 · Account limit: $153.85')
  expect(action.reason).not.toContain('jsonrpc')
  expect(action.reason).not.toContain('violation_type')
})

test('builds a detailed wait action from backend decision and tape data', () => {
  const record = defaultRecord({
    id: 2,
    key: 'trading-1',
    name: 'Trading 1',
    template: 'trading',
    palette: 1,
    hueShift: 28,
    locked: false,
    note: '',
    status: 'waiting',
  })
  const reason = 'EMA 9 is above EMA 21, so the sell condition is not met while holding a long position.'
  record.logs = [
    `06:14:48 PM [BTC_EMA_9_21_CROSSOVER] Decision: WAIT | Reason: ${reason} | Symbol: BTCUSD | TF: 15m | Pos: Long`,
  ]
  record.tape = [{
    at: '06:14:48 PM',
    symbol: 'BTCUSD',
    timeframe: '15m',
    price: 47749.99,
    qty: null,
    side: null,
    unrealized: null,
    indicators: {},
  }]

  expect(buildAgentActions(record)).toMatchObject([
    {
      time: '06:14:48 PM',
      category: 'check',
      badge: 'Check · Wait',
      headline: 'Evaluated BTCUSD — held position',
      reason,
      symbol: 'BTCUSD',
      timeframe: '15m',
      strategy: 'BTC EMA 9 21 Crossover',
      positionState: 'Long',
      price: 47749.99,
    },
  ])
})

test('enriches legacy wait logs that already include backend metadata', () => {
  const record = defaultRecord({
    id: 2,
    key: 'trading-1',
    name: 'Trading 1',
    template: 'trading',
    palette: 1,
    hueShift: 28,
    locked: false,
    note: '',
    status: 'waiting',
  })
  const reason = 'EMA 9 is above EMA 21, so the sell condition is not met while holding an existing long position.'
  record.strategies = [{
    id: 'ema-9-21',
    title: 'BTC EMA 9 21 Crossover',
    thesis: '',
    actions: [],
    status: 'running',
    at: '',
  }]
  record.logs = [`06:14:48 PM ${reason} | Symbol: BTCUSD | TF: 15m | Pos: Long`]
  record.tape = [{
    at: '06:14:48 PM',
    symbol: 'BTCUSD',
    timeframe: '15m',
    price: 47749.99,
    qty: null,
    side: null,
    unrealized: null,
    indicators: {},
  }]

  expect(buildAgentActions(record)).toMatchObject([
    {
      category: 'check',
      badge: 'Check · Wait',
      headline: 'Evaluated BTCUSD — held position',
      reason,
      symbol: 'BTCUSD',
      timeframe: '15m',
      strategy: 'BTC EMA 9 21 Crossover',
      positionState: 'Long',
      price: 47749.99,
    },
  ])
})

test('shows validator actions with the full timestamp and validation payload', () => {
  const record = defaultRecord({
    id: 3,
    key: 'validator',
    name: 'Validator',
    template: 'validator',
    palette: 2,
    hueShift: 90,
    locked: false,
    note: '',
    status: 'active',
  })
  const timestamp = '2026-12-09T14:00:00Z'
  const payload = JSON.stringify({
    validation_id: 'val-1',
    timestamp,
    intent: { action: 'BUY', symbol: 'BTCUSD' },
    comparison: { status: 'mismatch', sources: { finnhub: { price: 90, gap: 10, match: false } } },
    policy: { allowed: true },
  })
  record.logs = [`[${timestamp}] [VALIDATOR] BTCUSD mismatch | ${payload}`]

  const actions = buildAgentActions(record)
  expect(actions).toHaveLength(1)
  expect(actions[0].time).toBe(new Date(timestamp).toLocaleString())
  expect(actions[0].reason).toBe(payload)
})

test('shows rejected SELL orders as risk blocks with readable broker details', () => {
  const record = defaultRecord({
    id: 2,
    key: 'trading-1',
    name: 'Trading 1',
    template: 'trading',
    palette: 1,
    hueShift: 28,
    locked: false,
    note: '',
    status: 'waiting',
  })
  const brokerResponse = JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    result: {
      isError: true,
      content: [{
        type: 'text',
        text: JSON.stringify({
          error: 'Policy Violation',
          violation_type: 'max_position_size',
          details: {
            resolved_cap_usd: 153.85,
            new_margin_usd: 432.7,
            equity_usd: 192.31,
            units: 1,
            unit_label: 'units',
            notional_usd: 43269.91,
          },
        }),
      }],
    },
  })
  record.logs = [
    `Action [order]: Sell 1 BTC | Broker TradeLocker paper | 5m | EMA crossover | ${brokerResponse}`,
  ]

  expect(buildAgentActions(record)).toMatchObject([
    {
      category: 'blocked',
      badge: 'Risk Limit',
      headline: 'SELL blocked by account limit · BTC',
      reason: expect.stringContaining('Required margin: $432.70 · Account limit: $153.85'),
      outcome: 'Risk limit blocked',
    },
  ])
  expect(buildAgentActions(record)[0].reason).not.toContain('jsonrpc')
})

test('formats execution errors embedded in a SELL decision log', () => {
  const record = defaultRecord({
    id: 2,
    key: 'trading-1',
    name: 'Trading 1',
    template: 'trading',
    palette: 1,
    hueShift: 28,
    locked: false,
    note: '',
    status: 'waiting',
  })
  const brokerResponse = JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    result: {
      isError: true,
      content: [{
        type: 'text',
        text: JSON.stringify({
          error: 'Policy Violation',
          violation_type: 'max_position_size',
          details: {
            current_exposure: 1116.02,
            resolved_cap_usd: 153.85,
            projected_exposure: 1120.29,
            new_margin_usd: 4.27,
            equity_usd: 192.31,
            units: 0.01,
            unit_label: 'units',
            notional_usd: 427.16,
            leverage: 100,
            leverage_source: 'assumed',
          },
        }),
      }],
    },
  })
  record.logs = [
    `[BTC_EMA_9_21_CROSSOVER] Decision: SELL | Reason: EMA 9 (42836.34) is below EMA 21 (42932.77); bearish signal confirmed. | Symbol: BTCUSD | TF: 15m | Pos: Long | Execution response: SELL: ${brokerResponse}`,
  ]

  const [action] = buildAgentActions(record)
  expect(action).toMatchObject({
    category: 'blocked',
    badge: 'Risk Limit',
    headline: 'SELL blocked by account limit · BTCUSD',
    outcome: 'Risk limit blocked',
    symbol: 'BTCUSD',
    timeframe: '15m',
    positionState: 'Long',
  })
  expect(action.reason).toContain('EMA 9 (42836.34) is below EMA 21 (42932.77)')
  expect(action.reason).toContain('Projected exposure: $1,120.29 · Account limit: $153.85')
  expect(action.reason).toContain('Already open: $1,116.02')
  expect(action.reason).toContain('Additional margin: $4.27')
  expect(action.reason).not.toContain('jsonrpc')
  expect(action.reason).not.toContain('violation_type')
})
