/**
 * Anchor resolution shared by the badge layer (annotate/) and the annotation
 * dock (annotations/chip.tsx): rebuild live DOM ranges from stored anchors.
 *
 * 从 annotate/anchor.ts 抽到共享层（W08 跳回原文）：角标的可见性与 dock 的
 * 「回到引用位置」必须用同一套锚点语义，否则同一段引文在两处会指向不同位置。
 */
import type { Annotation } from './model.ts'
import { quoteSourceOf, quoteSourcesOfRange, quoteTextNodes, projectedRangeText, sourceBodies, sourceKey } from './source.ts'

/**
 * Rebuild a range covering the `occurrence`-th appearance of `text` inside
 * `root`'s text nodes. An ordinal no longer present is hidden rather than moved to another phrase.
 */
function rangeOfOccurrence(root: HTMLElement, text: string, occurrence: number): Range | null {
  if (text === '') return null
  const nodes = quoteTextNodes(root)
  const haystack = nodes.map(node => node.data).join('')
  let start = -1
  let at = haystack.indexOf(text)
  let seen = 0
  while (at !== -1) {
    if (seen === occurrence) { start = at; break }
    seen += 1
    at = haystack.indexOf(text, at + text.length)
  }
  if (start === -1) return null
  const end = start + text.length
  let offset = 0
  let startNode: Text | null = null
  let startOffset = 0
  let endNode: Text | null = null
  let endOffset = 0
  for (const node of nodes) {
    const length = (node.textContent ?? '').length
    const next = offset + length
    if (startNode === null && start < next) {
      startNode = node as Text
      startOffset = start - offset
    }
    if (startNode !== null && end <= next) {
      endNode = node as Text
      endOffset = end - offset
      break
    }
    offset = next
  }
  if (startNode === null || endNode === null) return null
  const range = document.createRange()
  range.setStart(startNode, startOffset)
  range.setEnd(endNode, endOffset)
  return range
}

/**
 * Resolve a live range for an annotation: the cached range while its nodes
 * are still connected, otherwise a re-anchored one (cached on success).
 * Returns null when the anchor is gone — callers skip rendering, never throw.
 */
export interface CachedRange { ranges: readonly Range[]; view: HTMLElement }

export function resolveRanges(annotation: Annotation, cache: Map<number, CachedRange>, currentSessionId = ''): readonly Range[] | null {
  if (annotation.document) return null
  try {
    const sessionId = annotation.sourceSessionId ?? annotation.sessionId
    const surface = annotation.sourceSurface ?? 'main'
    const anchors = annotation.anchors ?? [annotation]
    const valid = (ranges: readonly Range[], view: HTMLElement): boolean => ranges.length === anchors.length && ranges.every((range, index) => {
      if (!range.startContainer.isConnected || !range.endContainer.isConnected) return false
      const sources = quoteSourcesOfRange(range, currentSessionId)
      const source = sources?.[0]
      const anchor = anchors[index]!
      return sources?.length === 1 && source !== undefined && source.view === view
        && source.sessionId === sessionId && source.surface === surface
        && sourceKey(source) === anchor.anchorKey
        && projectedRangeText(source.body, range) === anchor.anchorText
    })
    const cached = cache.get(annotation.id)
    if (cached !== undefined && valid(cached.ranges, cached.view)) return cached.ranges
    cache.delete(annotation.id)
    const ranges: Range[] = []
    let view: HTMLElement | undefined
    for (const anchor of anchors) {
      if (!anchor.anchorKey || !anchor.anchorText) return null
      const bodies = sourceBodies(sessionId, surface, anchor.anchorKey, currentSessionId)
        .filter(body => body.getClientRects().length > 0)
      // Multiple visible copies without the original view are ambiguous.
      if (bodies.length !== 1) return null
      const body = bodies[0]!
      const source = quoteSourceOf(body, currentSessionId)
      if (!source || (view && source.view !== view)) return null
      view = source.view
      const range = rangeOfOccurrence(body, anchor.anchorText, anchor.occurrence)
      if (!range) return null
      ranges.push(range)
    }
    if (!view || !valid(ranges, view)) return null
    cache.set(annotation.id, { ranges, view })
    return ranges
  } catch { return null }
}
