type ToolResponseSummary = {
  text: string
  outcome: string
  isError: boolean
  isPolicyViolation: boolean
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{')
  if (start < 0) return null
  try {
    const parsed: unknown = JSON.parse(text.slice(start).trim())
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

function formatCurrency(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return `$${value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function formatPolicyViolation(error: Record<string, unknown>): string {
  const details = error.details && typeof error.details === 'object' && !Array.isArray(error.details)
    ? error.details as Record<string, unknown>
    : {}
  const cap = formatCurrency(details.resolved_cap_usd)
  const equity = formatCurrency(details.equity_usd)
  const currentExposure = formatCurrency(details.current_exposure)
  const margin = formatCurrency(details.new_margin_usd)
  const exposure = formatCurrency(details.projected_exposure)
  const notional = formatCurrency(details.notional_usd)
  const leverage = typeof details.leverage === 'number' ? `1:${details.leverage}` : null
  const leverageSource = typeof details.leverage_source === 'string' && details.leverage_source !== 'confirmed'
    ? ' (assumed)'
    : ''
  const unitLabel = typeof details.unit_label === 'string' ? details.unit_label : 'units'
  const units = typeof details.units === 'number'
    ? `${details.units.toLocaleString()} ${details.units === 1 ? unitLabel.replace(/s$/i, '') : unitLabel}`
    : null
  const lines = ['**Order blocked by account risk limit**']

  if (exposure && cap) lines.push(`Projected exposure: ${exposure} · Account limit: ${cap}`)
  else if (margin && cap) lines.push(`Required margin: ${margin} · Account limit: ${cap}`)
  if (currentExposure) lines.push(`Already open: ${currentExposure}`)
  if (margin && exposure) lines.push(`Additional margin: ${margin}`)
  if (equity) lines.push(`Account equity: ${equity}`)
  if (units && notional) lines.push(`Order size: ${units} · Notional: ${notional}`)
  if (leverage) lines.push(`Leverage: ${leverage}${leverageSource}`)
  if (lines.length === 1 && typeof error.suggestion === 'string') {
    lines.push(error.suggestion.trim())
  }
  return lines.join('\n')
}

function summarizePayload(payload: Record<string, unknown>): Omit<ToolResponseSummary, 'text'> & { detail: string } {
  const result = payload.result && typeof payload.result === 'object' && !Array.isArray(payload.result)
    ? payload.result as Record<string, unknown>
    : {}
  const content = Array.isArray(result.content)
    ? result.content.find((item): item is { text: string } =>
      Boolean(item && typeof item === 'object' && 'text' in item && typeof item.text === 'string'))
    : undefined
  const inner = content ? parseJsonObject(content.text) : null
  const errorValue = inner?.error ?? payload.error
  const isError = result.isError === true || errorValue !== undefined
  let errorMessage = typeof errorValue === 'string' ? errorValue : null
  if (!errorMessage && errorValue && typeof errorValue === 'object' && !Array.isArray(errorValue)) {
    const message = (errorValue as Record<string, unknown>).message
    if (typeof message === 'string') errorMessage = message
  }

  if (inner && errorMessage && /policy violation/i.test(errorMessage)) {
    return {
      detail: formatPolicyViolation(inner),
      outcome: 'Risk limit blocked',
      isError: true,
      isPolicyViolation: true,
    }
  }

  if (isError) {
    const message = typeof inner?.message === 'string' ? inner.message : errorMessage
    return {
      detail: message ? `**Broker request failed**\n${message}` : content?.text ?? '',
      outcome: 'Order failed',
      isError: true,
      isPolicyViolation: false,
    }
  }

  const message = inner && typeof inner.message === 'string'
    ? inner.message
    : content?.text
  return {
    detail: typeof message === 'string' ? message : typeof payload.message === 'string' ? payload.message : '',
    outcome: isError ? 'Order failed' : 'Broker response',
    isError,
    isPolicyViolation: false,
  }
}

export function summarizeToolResponse(raw: string): ToolResponseSummary | null {
  const payload = parseJsonObject(raw)
  if (!payload || (!('jsonrpc' in payload) && !('result' in payload) && !('error' in payload))) return null

  const summary = summarizePayload(payload)
  const prefix = raw.slice(0, raw.indexOf('{')).trim()
  const decisionPrefix = prefix.match(/(?:execution response:\s*)?(BUY|SELL|WAIT)\s*:\s*$/i)
  const lead = decisionPrefix
    ? `**${decisionPrefix[1].toUpperCase()} decision**`
    : prefix.replace(/execution response:\s*/i, '').replace(/:\s*$/, '').trim()
  const text = [lead, summary.detail].filter(Boolean).join('\n\n')
  return { ...summary, text }
}
