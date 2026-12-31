import { createElement, type ReactNode } from 'react'

export function formatChatMarkdown(text: string): ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*|\*[^*]+\*)/g)
  return parts.map((part, index) => {
    if (part.startsWith('**') && part.endsWith('**')) {
      return createElement('strong', { key: index }, part.slice(2, -2))
    }
    if (part.startsWith('*') && part.endsWith('*')) {
      return createElement('em', { key: index }, part.slice(1, -1))
    }
    return part
  })
}
