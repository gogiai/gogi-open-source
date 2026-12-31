import { createElement, Fragment } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { formatChatMarkdown } from '../src/trading/chatFormatting'

describe('chat markdown formatting', () => {
  it('renders bold and italic spans without allowing raw HTML', () => {
    const markup = renderToStaticMarkup(createElement(
      Fragment,
      null,
      formatChatMarkdown('Use **bold** and *italic*; <b>plain</b>'),
    ))

    expect(markup).toContain('<strong>bold</strong>')
    expect(markup).toContain('<em>italic</em>')
    expect(markup).toContain('&lt;b&gt;plain&lt;/b&gt;')
  })
})
