// dsh-paper-reader — Cordis 插件壳。
// 壳保持薄：agent 循环/模型层交给 dsh 框架，本插件只注册工具和 HTTP 路由。
// 核心逻辑（转录/检索）是 src/ 下不依赖 Cordis 的纯函数模块，方便日后迁移。

import type { Context } from '@deepseek-ai/cordis'
import { registerTools, type PluginConfig } from './tools.ts'
import { citationInstructions } from './citations.ts'
import type { CatalogHooks } from './catalog.ts'
import { registerRoutes } from './host.ts'

export const name = 'dsh-paper-reader'

// 等宿主的工具注册服务（ctx.tools）就绪后再运行。
export const inject = ['tools']

export function apply(ctx: Context, config: PluginConfig = {}) {
  const catalog: CatalogHooks = {}
  let images: import('./ask-images.ts').ImageService | undefined
  registerTools(ctx, config, catalog, () => images)
  console.log(`[dsh-paper-reader] registered reading, study and library tools`)

  // dsh 0.2 / 0.3 的提示词服务是可选能力。自定义完整 persona 仍由宿主优先处理。
  ctx.inject(['systemPrompt'], scope => {
    scope.systemPrompt.section({
      name: 'paper-reader:citations', order: 900, interpolate: false, text: citationInstructions,
    })
  })

  // webServer 是可选服务（web profile 有，headless 没有）：出现时再挂路由。
  // connection/sessionController/workspaceController/workspaceRegistry 同属 web profile（cordis 要求访问前先声明 inject）。
  // agentDefaultModel + llm 用于「全文翻译默认跟随 Harness」：只读当前选择并调用，不写宿主配置。
  ctx.inject(['webServer', 'connection', 'sessionController', 'workspaceController', 'workspaceRegistry', 'agentDefaultModel', 'llm'], (rctx) => {
    // Optional on older hosts. Keep text-only routes alive when absent.
    rctx.inject(['attachments'], scope => {
      scope.effect(() => {
        images = (scope as unknown as { attachments: typeof images }).attachments
        return () => { images = undefined }
      })
    })
    registerRoutes(rctx, config, () => images, catalog)
  })
}
