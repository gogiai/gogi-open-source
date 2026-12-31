export type BackendConnectionStatus = 'offline' | 'disconnected' | 'connecting' | 'connected'

export const BACKEND_CONNECTION_LABELS: Record<BackendConnectionStatus, string> = {
  offline: 'Offline',
  disconnected: 'Disconnected',
  connecting: 'Connecting',
  connected: 'Connected',
}

export function backendConnectionTone(status: BackendConnectionStatus): string {
  if (status === 'connected') return 'ok'
  if (status === 'disconnected') return 'bad'
  return 'warn'
}
