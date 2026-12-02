/**
 * 「回到引用原文」(W08)：把带锚点的批注滚回正文位置。
 *
 * 复用角标层的锚点语义（resolve.ts），一次解析出全部锚点范围，滚动首段所在
 * 块到视口中央，并返回各段矩形供一次性闪烁高亮。失败（原文已删除、所在折叠
 * 区未展开、侧聊未打开）返回 null——调用方静默跳过，绝不打断 composer。
 */
import type { ChatAnnotation } from './model.ts'
import { resolveRanges } from './resolve.ts'

export interface JumpRect { left: number; top: number; width: number; height: number }

/** 最近的块级容器：滚动整段而不是行内零碎片段，长对话里落点更稳。 */
const BLOCK = 'p, li, pre, blockquote, td, th, h1, h2, h3, h4, h5, h6'

function scrollRangeIntoView(range: Range): void {
  try {
    const node = range.startContainer
    const element = node instanceof Element ? node : node.parentElement
    const block = element?.closest<HTMLElement>(BLOCK) ?? element
    block?.scrollIntoView?.({ block: 'center', inline: 'nearest', behavior: 'auto' })
  } catch { /* 定位失败不影响预览面板的操作 */ }
}

function rectsOfRanges(ranges: readonly Range[]): JumpRect[] {
  const rects: JumpRect[] = []
  for (const range of ranges) {
    try {
      for (const rect of range.getClientRects()) {
        if (rect.width > 0 && rect.height > 0) rects.push({ left: rect.left, top: rect.top, width: rect.width, height: rect.height })
      }
    } catch { /* 失效范围跳过 */ }
  }
  return rects
}

export interface JumpTarget { readonly rects: readonly JumpRect[] }

/**
 * Locate the annotation's source once: scroll it into view, then report the
 * on-screen rects (computed after the scroll so they match what the user sees).
 */
export function locateAnnotation(annotation: ChatAnnotation, currentSessionId: string): JumpTarget | null {
  const ranges = resolveRanges(annotation, new Map(), currentSessionId)
  if (ranges === null || ranges.length === 0) return null
  scrollRangeIntoView(ranges[0]!)
  return { rects: rectsOfRanges(ranges) }
}
