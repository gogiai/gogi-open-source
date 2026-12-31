import { checkHealth } from './api'

export type LocalProbe = {
  url: string
  online: boolean
  detail: string
}

export async function probeBackendUrl(url: string): Promise<LocalProbe> {
  const target = url.trim().replace(/\/+$/, '')
  if (!target) {
    return { url: '', online: false, detail: 'Enter a backend URL.' }
  }
  const health = await checkHealth(`${target}/health`)
  return {
    url: target,
    online: health.reachable ?? health.status === 'ok',
    detail: health.detail,
  }
}
