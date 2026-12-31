import { describe, expect, it } from 'vitest'

import { backendConnectionTone, BACKEND_CONNECTION_LABELS, type BackendConnectionStatus } from '../src/trading/backendConnection'

describe('backend connection state', () => {
  it.each([
    ['offline', 'Offline', 'warn'],
    ['disconnected', 'Disconnected', 'bad'],
    ['connecting', 'Connecting', 'warn'],
    ['connected', 'Connected', 'ok'],
  ] satisfies Array<[BackendConnectionStatus, string, string]>)(
    'renders %s consistently',
    (status, label, tone) => {
      expect(BACKEND_CONNECTION_LABELS[status]).toBe(label)
      expect(backendConnectionTone(status)).toBe(tone)
    },
  )
})
