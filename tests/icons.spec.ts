import { describe, expect, it } from 'vitest'
import * as primitives from '@deepseek-ai/dsh-client-ui-primitives'
import * as icons from '../src/client/host/icons.ts'
import { resolveIcon } from '../src/client/host/icons.ts'

const Modern = () => null
const Legacy = () => null

describe('resolveIcon', () => {
  it('优先选择 0.1.7 的 weight 命名导出', () => {
    expect(resolveIcon({ Modern, Legacy }, 'Modern', 'Legacy')).toBe(Modern)
  })

  it('在旧宿主回退到 size 命名导出', () => {
    expect(resolveIcon({ Legacy }, 'Modern', 'Legacy')).toBe(Legacy)
  })

  it('导出都缺席时返回空图标组件而非 undefined', () => {
    expect(resolveIcon({}, 'Modern', 'Legacy')).toBeTypeOf('function')
  })

  it('24 个映射在 0.3 primitives 下都解析出真实图标', () => {
    const mapped = Object.entries(icons).filter(([name]) => name.startsWith('Icon'))
    const legacy = primitives as unknown as Readonly<Record<string, unknown>>
    // 0.3 起 primitives 改用 weight 命名（IconXxxRegular），同名旧导出可能已不在，
    // 这里断言每个映射都落到真实导出而不是回退出的空图标。
    const empty = resolveIcon({}, 'Modern', 'Legacy')
    expect(mapped).toHaveLength(24)
    for (const [name, component] of mapped) {
      expect(component).toBeTypeOf('function')
      expect(legacy[name] === undefined || component !== empty).toBe(true)
    }
    expect(mapped.filter(([, component]) => component !== empty)).toHaveLength(24)
  })
})
