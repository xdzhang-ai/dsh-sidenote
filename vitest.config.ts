import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

// 0.3 起 ui-primitives 的包根在 Node 中是空的 Host 入口，浏览器里才由模块表提供真实导出。
// 测试按官方迁移说明把包根别名到同一份客户端实现源码。
const primitivesClient = fileURLToPath(
  new URL(
    './node_modules/@deepseek-ai/dsh-client-ui-primitives/src/client/index.ts',
    import.meta.url,
  ),
)

export default defineConfig({
  resolve: {
    alias: [{ find: /^@deepseek-ai\/dsh-client-ui-primitives$/, replacement: primitivesClient }],
  },
  test: {
    include: ['tests/**/*.spec.{ts,tsx}'],
    environment: 'node',
    server: {
      deps: {
        // ToolCard 冒烟测（renderToString）需要真实 primitives；内联进
        // vitest 管道使 .css import 变空模块（node ESM 直加载会崩）。
        inline: ['@deepseek-ai/dsh-client-ui-primitives', primitivesClient],
      },
    },
  },
})
