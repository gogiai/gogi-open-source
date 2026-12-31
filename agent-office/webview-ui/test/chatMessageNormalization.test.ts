import { describe, expect, it } from 'vitest'

import { normalizeChatText } from '../src/trading/store'

describe('chat message normalization', () => {
  it('converts non-string API or persisted message text to displayable text', () => {
    expect(normalizeChatText({ content: 'Assistant reply' })).toBe('{"content":"Assistant reply"}')
    expect(normalizeChatText(null)).toBe('')
    expect(normalizeChatText('Already text')).toBe('Already text')
  })

  it('formats connected broker accounts as a readable list', () => {
    const response = {
      message: 'You have 3 connected broker accounts across 2 brokers.',
      data: {
        total_accounts: 3,
        brokers: [
          { display_label: 'Alpaca · paper/demo · •••••RWF87', is_enabled: true },
          { display_label: 'TradeLocker · paper/demo · •••••40054', is_enabled: true },
          { display_label: 'Alpaca · live · •••••dcf71', is_enabled: false },
        ],
      },
    }

    expect(normalizeChatText(response)).toBe([
      '**Connected broker accounts**',
      '3 accounts across 2 brokers',
      '',
      '1. **Alpaca · paper/demo · •••••RWF87** — Enabled',
      '2. **TradeLocker · paper/demo · •••••40054** — Enabled',
      '3. **Alpaca · live · •••••dcf71** — Disabled in Connections',
    ].join('\n'))
  })

  it('formats a JSON-encoded broker response too', () => {
    const response = {
      data: {
        total_accounts: 1,
        brokers: [{ display_label: 'Alpaca · paper/demo · •••••RWF87', is_enabled: true }],
      },
    }

    expect(normalizeChatText(JSON.stringify(response))).toContain('1 account across 1 broker')
  })

  it('combines the quoted message with humanized response data', () => {
    expect(normalizeChatText({
      message: 'A concise response for the user.',
      data: { relevant_id: 'item-123' },
    })).toBe('**"A concise response for the user."**\nRelevant ID: item-123')
  })

  it('formats a JSON-encoded message and data response', () => {
    const response = {
      message: 'A concise response for the user.',
      data: { relevant_id: 'item-123' },
    }

    expect(normalizeChatText(JSON.stringify(response))).toBe(
      '**"A concise response for the user."**\nRelevant ID: item-123',
    )
  })

  it('renders a SELL decision and nested broker risk-limit error as readable chat', () => {
    const response = JSON.stringify({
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
              projected_exposure: 432.7,
              new_margin_usd: 432.7,
              equity_usd: 192.31,
              units: 1,
              unit_label: 'units',
              notional_usd: 43269.91,
              leverage: 100,
              leverage_source: 'assumed',
            },
          }),
        }],
      },
    })

    const display = normalizeChatText(`Execution response: SELL: ${response}`)
    expect(display).toContain('**SELL decision**')
    expect(display).toContain('**Order blocked by account risk limit**')
    expect(display).toContain('Projected exposure: $432.70 · Account limit: $153.85')
    expect(display).toContain('Additional margin: $432.70')
    expect(display).toContain('Account equity: $192.31')
    expect(display).toContain('Order size: 1 unit · Notional: $43,269.91')
    expect(display).toContain('Leverage: 1:100 (assumed)')
    expect(display).not.toContain('jsonrpc')
    expect(display).not.toContain('violation_type')
  })

  it('formats structured SELL decisions without exposing JSON', () => {
    expect(normalizeChatText({ decision: 'SELL', reason: 'EMA(9) crossed below EMA(21).' })).toBe(
      '**SELL decision**\nEMA(9) crossed below EMA(21).',
    )
  })
})
