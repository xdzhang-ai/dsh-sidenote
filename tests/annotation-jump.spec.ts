/** @vitest-environment jsdom */
/**
 * 「回到引用原文」：单击 dock 引文时，滚动到正文里的锚点所在块。
 * jsdom 没有真实布局，这里只断言滚动目标与失败时的静默降级。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { locateAnnotation } from '../src/client/annotations/jump.ts'
import type { ChatAnnotation } from '../src/client/annotations/model.ts'

const rect = (left = 0, top = 0, right = 400, bottom = 500) => ({ left, top, right, bottom, width: right - left, height: bottom - top, x: left, y: top, toJSON() {} }) as DOMRect

function annotation(overrides: Partial<ChatAnnotation> = {}): ChatAnnotation {
  return {
    id: 1, number: 1, sessionId: 'main', text: 'quoted phrase', note: '', state: 'active', createdAt: 1,
    anchorKey: 'a:1', anchorText: 'quoted phrase', occurrence: 0, ...overrides,
  }
}

function mount(markup: string): HTMLElement[] {
  document.body.innerHTML = markup
  const bodies = [...document.querySelectorAll<HTMLElement>('[data-chat-flow-kind="assistant-step"]')]
  for (const body of bodies) body.getClientRects = () => [rect()] as unknown as DOMRectList
  return bodies
}

const reply = (html: string, key = 'a:1', turn = '3') =>
  `<div data-chat-anchor-key="${key}" data-chat-turn="${turn}"><div data-chat-flow-kind="assistant-step">${html}</div></div>`

const transcript = (...rows: string[]) => `<div data-conversation-session="main">${rows.join('')}</div>`

const spy = (element: Element) => {
  const scroll = vi.fn()
  ;(element as HTMLElement).scrollIntoView = scroll as unknown as HTMLElement['scrollIntoView']
  return scroll
}

afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks() })

describe('locateAnnotation', () => {
  it('scrolls the block that owns the quoted text to the viewport center', () => {
    const [body] = mount(transcript(reply('<p>before the quoted phrase after</p>')))
    const paragraph = body!.querySelector('p')!
    const scroll = spy(paragraph)
    expect(locateAnnotation(annotation(), 'main')).not.toBeNull()
    expect(scroll).toHaveBeenCalledWith({ block: 'center', inline: 'nearest', behavior: 'auto' })
  })

  it('picks the closest block even when the quote starts inside inline markup', () => {
    const [body] = mount(transcript(reply('<ul><li><strong>quoted phrase</strong> and tail</li></ul>')))
    const item = body!.querySelector('li')!
    const scroll = spy(item)
    locateAnnotation(annotation({ anchorText: 'quoted phrase' }), 'main')
    expect(scroll).toHaveBeenCalledTimes(1)
    expect(scroll.mock.contexts[0]).toBe(item)
  })

  it('scrolls the first of several cross-reply anchors', () => {
    mount(transcript(reply('<p>quoted phrase first</p>', 'a:1', '3'), reply('<p>quoted phrase second</p>', 'a:3', '4')))
    const first = document.querySelector<HTMLElement>('[data-chat-anchor-key="a:1"] p')!
    const second = document.querySelector<HTMLElement>('[data-chat-anchor-key="a:3"] p')!
    const scrollFirst = spy(first)
    const scrollSecond = spy(second)
    const target = locateAnnotation(annotation({
      anchors: [
        { anchorKey: 'a:1', anchorText: 'quoted phrase', occurrence: 0 },
        { anchorKey: 'a:3', anchorText: 'quoted phrase', occurrence: 0 },
      ],
    }), 'main')
    expect(target).not.toBeNull()
    expect(scrollFirst).toHaveBeenCalledTimes(1)
    expect(scrollSecond).not.toHaveBeenCalled()
  })

  it('degrades silently when the anchor text is gone, the source is unmounted or lives in an unopened side chat', () => {
    const [body] = mount(transcript(reply('<p>rewritten reply</p>')))
    const scroll = spy(body!.querySelector('p')!)
    expect(locateAnnotation(annotation(), 'main')).toBeNull()
    expect(scroll).not.toHaveBeenCalled()
    document.body.replaceChildren()
    expect(locateAnnotation(annotation(), 'main')).toBeNull()
    mount('')
    expect(locateAnnotation(annotation({ sourceSessionId: 'child', sourceSurface: 'side' }), 'parent')).toBeNull()
  })

  it('still jumps when scrollIntoView is unavailable (older hosts)', () => {
    const [body] = mount(transcript(reply('<p>quoted phrase</p>')))
    ;(body!.querySelector('p') as unknown as { scrollIntoView?: unknown }).scrollIntoView = undefined
    expect(locateAnnotation(annotation(), 'main')).not.toBeNull()
  })
})
