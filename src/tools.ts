import { Repair } from './repair.ts'
// tools.ts — 工具注册（Cordis 壳；核心逻辑在 library/transcribe/search 纯函数里）。

import type { Context } from '@deepseek-ai/cordis'
import { registerCatalogTools } from './catalog-tools.ts'
import { byPaperId, type CatalogHooks } from './catalog.ts'
import { ID_TOPIC } from './paper-record.ts'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { librarySnapshot, listPapers, resolvePaper, type PaperRef } from './library.ts'
import { ensurePaperPdf } from './zotero.ts'
import { ensureLibraryDir, parsePaperSessionId, resolveLibraryDir, sessionPrefixFor, sessionScopeFor } from './storage-config.ts'
import { transcribePaper, readTranscript, type SourceArg } from './transcribe.ts'
import { checkCitations, chunkQuote, citationContext, citationUnits, citationWarnings, overviewUnits, pageChunks } from './citations.ts'
import { queryVariantsFor, searchChunksMulti, formatHits, overviewChunks, type SearchHit } from './search.ts'
import { readTranscriptMeta } from './transcribe.ts'
import { EMBED_DEFAULTS, embeddingsPathFor, embeddingRecallFor, fuseHybridCandidates, type EmbedConfig } from './embed.ts'
import { resolveEmbedConfig } from './embed-config.ts'
import { resolveRerankClient, resolveShortlistSize, rerankHits, type RerankConfig } from './rerank.ts'
import { completeStep, formatStudy, readStudy, recordQuiz, setPlan } from './study.ts'
import { resolveMineruConfig, type MineruConfig } from './mineru-config.ts'

export interface PluginConfig {
  /** 文献库数据目录（profile / 部署方默认）；默认 ~/.dsh-paper-reader/data。
   *  用户在「设置 → 论文伴读 → 存储目录」里改过的以设置页为准（优先级见 src/storage-config.ts）。 */
  dataDir?: string
  /** 中文翻译（babeldoc）用的 OpenAI 兼容端点；不配则「生成中文版」不可用 */
  translate?: {
    baseUrl?: string
    apiKey?: string
    model?: string
  }
  /** 检索语义重排（Jev / TypeSafe）。凭据优先级：设置面板 > 此 YAML > 环境变量 TYPESAFE_API_KEY；都没有时退回纯关键词排序 */
  typesafe?: RerankConfig
  /** MinerU 解析后端（本地 legacy API + mineru.net v4 云端）。mode 默认 off，未配置时行为与改造前一致 */
  mineru?: MineruConfig
  /** 嵌入模型检索（OpenAI 兼容 /embeddings）。凭据优先级：设置面板 > 此 YAML > 环境变量 DSH_EMBED_API_KEY；
      三者缺任一项时嵌入检索整体关闭（默认关闭），search_paper 退回纯关键词排序 */
  embed?: EmbedConfig
}

const MINERU_SOURCES = ['auto', 'pdfjs', 'mineru-local', 'mineru-cloud'] as const
function sourceArg(v: unknown): SourceArg {
  return (MINERU_SOURCES as readonly string[]).includes(v as string) ? (v as SourceArg) : 'auto'
}

/** 文献定位参数（三工具共用的 args 子集）。 */
interface LocateArgs {
  id?: string
  path?: string
  topic?: string
  name?: string
}

const locateParams = {
  id: { type: 'string', description: '文献永久 ID，可从 get_paper_metadata 获取。' },
  path: { type: 'string', description: 'PDF 绝对路径。与 topic+name 二选一。' },
  topic: { type: 'string', description: '专题路径（如 A 或 A/B）。同名论文优先匹配该专题本身。' },
  name: { type: 'string', description: '文献名（不带 .pdf 后缀）。省略时自动使用当前会话绑定的论文（伴读会话），只有查询别的论文才需要显式指定。' },
} as const

function locateIn(dataDir: string, args: LocateArgs, exec?: { agent?: { id?: string } }, scope: string | null = null): PaperRef {
  if (args.id) return resolvePaper(dataDir, byPaperId(dataDir, args.id))
  const refArgs: { path?: string; topic?: string; name?: string } = {}
  if (args.path) refArgs.path = args.path
  if (args.topic) refArgs.topic = args.topic
  if (args.name) refArgs.name = args.name
  // 未指定论文时回退到「当前会话绑定的论文」：伴读会话 id 形如 dpr-<base64url(topic/name)>-N
  // （设置页指定过存储目录时是 dps-<位置>-<…>-N），工具执行上下文里的 agent.id 就是会话 id。
  // 直接在输入框提问（不经选中即问）时靠它定位。
  if (!refArgs.path && !refArgs.name) {
    const paper = paperFromSessionId(exec?.agent?.id)
    if (paper?.topic === ID_TOPIC) {
      const prefix = sessionPrefixFor(ID_TOPIC, paper.name, scope)
      if (exec?.agent?.id?.replace(/-\d+$/, '') !== prefix) throw new Error('文献库位置已改变，请重新打开文献')
      return resolvePaper(dataDir, byPaperId(dataDir, paper.name))
    }
    if (paper) return resolvePaper(dataDir, paper)
  }
  return resolvePaper(dataDir, refArgs)
}

/**
 * 从伴读会话 id 反解论文（`dpr-<base64url(topic/name)>[-N]`，或设置页指定过存储目录时的
 * `dps-<位置>-<base64url(topic/name)>[-N]`）；非伴读会话返回 null。实现与 host / 客户端共用同一份规则。
 */
export function paperFromSessionId(sessionId: string | undefined): { topic: string; name: string } | null {
  return parsePaperSessionId(sessionId)
}

/** 4 个 source 值的文案（§10.1：不得把 MinerU 结果误报成「本地提取」）。 */
function sourceLabel(source: string): string {
  switch (source) {
    case 'cache': return '缓存复用'
    case 'local': return '本地提取(pdf.js)'
    case 'mineru-local': return '本地 MinerU 解析'
    case 'mineru-cloud': return '云端 MinerU 解析'
    default: return source
  }
}

function producerLabel(producer: string): string {
  switch (producer) {
    case 'pdfjs': return 'pdf.js'
    case 'mineru-local': return '本地 MinerU'
    case 'mineru-cloud': return '云端 MinerU'
    default: return producer
  }
}

export function registerTools(ctx: Context, config: PluginConfig, hooks: CatalogHooks = {},
  getImages: () => import('./ask-images.ts').ImageService | undefined = () => undefined) {
  const shortlistSize = resolveShortlistSize(config.typesafe)
  // 跟列表和 HTTP 路由共用同一套位置优先级；每次执行重新解析，不能缓存注册时的目录。
  const location = () => resolveLibraryDir(config.dataDir)
  const locate = (args: LocateArgs, exec: { agent?: { id?: string } }) => {
    const loc = location()
    return locateIn(loc.dir, args, exec, sessionScopeFor(loc, config.dataDir))
  }
  // 基准目录（profile / 环境变量 / 默认）不存在就建——与改造前「注册时 mkdir」一致（headless profile 没有路由，只靠这里）
  ensureLibraryDir(location())
  registerCatalogTools(ctx, () => {
    const loc = location()
    const status = ensureLibraryDir(loc)
    if (!status.ok) throw new Error(status.error)
    return loc.dir
  }, hooks, exec => {
    const { topic, name } = locate({}, exec)
    return { topic, name }
  })

  const capabilities = [
    ['inspect','inspect','先分析校对选区，读取原译文、代码边界、注释列表和可选方案。按返回指令询问用户。'],
    ['restore_code','code','从原 PDF 恢复代码和注释，保留等宽字体和缩进，生成候选。'],
    ['restore_formula','formula','按原位置恢复原文公式，生成候选。'],
    ['translate_comments','comments','仅替换注释。按 pdf_inspect 的 comments 顺序传入简短译文，空字符串保留原文。'],
    ['reflow','reflow','离线重排当前页；requestRetry 仅请求读者授权付费重译。'],
    ['preview','preview','提交完整选区译文生成候选，或仅传 candidate 切换已有候选。'],
    ['visual','visual','查看当前候选实际渲染图，仅复核，不应用。'],
  ] as const
  const definitions=capabilities.map(([suffix,op,description])=>defineTool({
    name:'pdf_'+suffix,
    description,
    parameters:{
      ...(op==='preview'?{
        text:{type:'string' as const,description:'完整译文，保留换行，支持 t_{Ack} 和 x^{2}'},
        reason:{type:'string' as const,description:'简短方案名称'},
        cell:{type:'integer' as const,description:'表格单元格编号，从 1 开始'},
        candidate:{type:'integer' as const,description:'已有候选序号，从 1 开始'},
      }:{}),
      ...(op==='comments'?{comments:{type:'array' as const,items:{type:'string' as const},required:true as const}}:{}),
      ...(op==='reflow'?{requestRetry:{type:'boolean' as const}}:{}),
    },
    output: {schema:{type:'string'},render:(_args,value)=>{
      const {attachment,...report}=JSON.parse(value)
        if (attachment?.attachmentId) return [
          {type:'text' as const,text:JSON.stringify(report)},
          {type:'image' as const,attachment},
        ]
      return [{type:'text' as const,text:value}]
    }},
    execute: async (args,exec)=>{
      const action=op==='preview' && args.candidate!=null?'select':
        op==='reflow' && args.requestRetry?'retry':op
      const result=await Repair.agent(location().dir,exec?.agent?.id,
        {action,cell:args.cell,text:args.text,reason:args.reason,comments:args.comments,candidate:args.candidate},
        name=>exec?.agent ? ctx.tools.get(name,exec.agent) : undefined,
        !!(exec?.agent && ctx.tools.get('ask_user_question',exec.agent)))
      const {candidateImage,...report}=JSON.parse(result)
      if(!candidateImage) return JSON.stringify(report)
      try {
        // Only the injected child scope can read Cordis attachments.
        const service=getImages()
        const data=Buffer.from(candidateImage,'base64')
        const attachment=await service?.saveImage?.({data,mediaType:'image/png',name:'repair-preview.png'})
        if(attachment?.attachmentId) return JSON.stringify({...report,attachment,
          visualReview:'附图为本次候选 PDF 实际渲染。请检查字体、行距、缩进、断行、遮挡与缺字，发现问题时修正后复核。看不到图时请明确说明，不得声称已目视复核。'})
      } catch { /* Do not expose document bytes or host errors. */ }
      return JSON.stringify({...report,visualReview:'无法附加候选图，仅做文字与几何校验。禁止读取文件、执行命令或切换服务商。'})
    },
  }))

  // Use the host composition contract directly. Older plugin SDKs lack the
  // pipeline export. The execution path also checks the bound document/session.
  type Scope={id?:string}
  type Registry={get(name:string,agent?:Scope):typeof definitions[number]|undefined
    getAll(agent?:Scope):typeof definitions}
  const host=ctx.tools as unknown as {include?:(registry:Registry)=>()=>void}
  if(host.include){
    const visible=(agent?:Scope)=>agent===undefined || Repair.active(agent.id)
    ctx.effect(()=>host.include!({
      get:(name,agent)=>visible(agent)?definitions.find(d=>d.name===name):undefined,
      getAll:agent=>visible(agent)?definitions:[],
    }))
  } else {
    for(const definition of definitions) ctx.tools.register(definition)
  }
  const events=ctx as unknown as {on?:(name:string,handler:(session:{id:string},event:Parameters<typeof Repair.event>[1])=>void,opts:{global:true})=>void}
  events.on?.('session/event',(session,event)=>Repair.event(session.id,event),{global:true})

  ctx.tools.register(defineTool({
    name: 'list_papers',
    description:
      '列出文献库里的专题和文献。当用户提到某篇论文但你不知道它是否在库中、或用户问"我有哪些论文"时使用。',
    parameters: {
      topic: { type: 'string', description: '只看某个专题；省略则列出全部。' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          dataDir: { type: 'string', required: true, description: '文献库根目录。' },
          storageError: {
            oneOf: [{ type: 'string' }, { type: 'null' }],
            required: true,
            description: '存储目录不可用的原因（磁盘没连接 / 没有权限）；可用时为 null。此时列表为空不代表文献库真的为空。',
          },
          topics: {
            type: 'array',
            required: true,
            items: { type: 'string' },
            description: '专题列表。',
          },
          papers: {
            type: 'array',
            required: true,
            items: { type: 'string', description: '形如 专题/文献名' },
            description: '文献列表。',
          },
        },
        additionalProperties: false,
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: value.storageError !== null
            ? `文献库的存储目录不可用（${value.dataDir}）：${value.storageError}。此时查不到论文不代表库里没有论文，先别下结论——请到 设置 → 论文伴读 → 存储目录 检查后再试。`
            : value.papers.length === 0
              ? `文献库为空（${value.dataDir}）。把 PDF 放进 <专题>/ 目录即可。`
              : `文献库（${value.dataDir}）：\n${value.papers.map((p) => `- ${p}`).join('\n')}`,
        },
      ],
    },
    execute: async (args, exec) => {
      const loc = location()
      const avail = ensureLibraryDir(loc)
      if (!avail.ok) return { dataDir: loc.dir, storageError: avail.error, topics: [], papers: [] }
      const snapshot = librarySnapshot(loc.dir)
      return {
        dataDir: loc.dir,
        storageError: null,
        topics: snapshot.topics,
        papers: (args.topic ? listPapers(loc.dir, args.topic) : snapshot.papers).map((p) => `${p.topic}/${p.name}`),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'transcribe_pdf',
    description:
      '把一篇 PDF 论文转录为纯文本（默认本地 pdf.js 提取，带页码索引），结果落盘缓存。' +
      '可指定 source=mineru-local/mineru-cloud 改走 MinerU 解析后端（本地/云端，适合扫描件）。' +
      '读一篇新论文的第一步：先转录，再用 search_paper 检索。已有缓存时秒回。',
    parameters: {
      ...locateParams,
      force: { type: 'boolean', description: '忽略缓存重新转录。' },
      source: {
        type: 'string',
        enum: ['auto', 'pdfjs', 'mineru-local', 'mineru-cloud'],
        description:
          '解析来源：auto=有缓存复用、无缓存按配置（默认 pdfjs）；pdfjs=本地 pdf.js 文本层；' +
          'mineru-local=本地 MinerU API；mineru-cloud=mineru.net v4 云端。',
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          paper: { type: 'string', required: true },
          txtPath: { type: 'string', required: true, description: '转录文本路径。' },
          chars: { type: 'integer', required: true },
          pageCount: { type: 'integer', required: true },
          hasPageIndex: { type: 'boolean', required: true, description: '是否有页码索引（检索结果能否带页码）。' },
          source: { type: 'string', required: true, enum: ['cache', 'local', 'mineru-local', 'mineru-cloud'] },
          producer: {
            type: 'string',
            required: true,
            enum: ['legacy', 'pdfjs', 'mineru-local', 'mineru-cloud'],
            description: '产出这份文本的引擎；legacy=旧缓存（缺来源标记，等价 pdfjs）。',
          },
          backend: {
            oneOf: [{ type: 'string' }, { type: 'null' }],
            required: true,
            description: '实际 MinerU backend（本地）或 modelVersion（云端）；非 MinerU 为 null。',
          },
        },
        additionalProperties: false,
      },
      render: (_args, value) => [
        {
          type: 'text',
          text:
            `已转录《${value.paper}》：${value.chars} 字符，${value.pageCount} 页` +
            `（${sourceLabel(value.source)}${value.hasPageIndex ? '，含页码索引' : '，无页码索引'}）。` +
            (value.source !== 'cache' && value.producer !== 'pdfjs' && value.producer !== 'legacy'
              ? ` 引擎：${producerLabel(value.producer)}${value.backend ? `（${value.backend}）` : ''}。`
              : '') +
            `接下来可用 search_paper 检索具体内容。`,
        },
      ],
    },
    execute: async (args, exec) => {
      const ref = locate(args, exec)
      const mineru = await resolveMineruConfig(config.mineru)
      // 引用模式：转录读 Zotero 里的 PDF（产物仍落文献库）
      ref.pdfSource = await ensurePaperPdf(ref)
      const t = await transcribePaper(ref, { force: args.force === true, source: sourceArg(args.source), mineru })
      return {
        paper: `${ref.topic}/${ref.name}`,
        txtPath: ref.txtPath,
        chars: t.chars,
        pageCount: t.pageCount,
        hasPageIndex: t.pages.length > 0,
        source: t.source,
        producer: t.producer,
        backend: t.backend,
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'search_paper',
    description:
      '查论文原文和出处。用户问“这里”“这一页”且未明确引用对象时，用 query=":current" 读取当前会话可见页，省略论文参数。通俗讲解、概括整篇时，先单独调用一次 query=":overview"，在本地一次选取摘要、方法、结果与局限。足够就直接回答。' +
      '查具体细节用原文术语或章节号。每个〔引文 N.M〕对应右侧一行，只为关键判断引用最直接的一行。不要生成网址或文件路径。' +
      '论文未转录时会自动先转录。' +
      '概览只在本地选句。具体问题用关键词检索，配置了嵌入端点时可同时语义召回。',
    parameters: {
      query: { type: 'string', required: true, description: '当前可见页填 :current，整篇概览填 :overview，具体问题填检索关键词，如 "backup task" 或 "locality"。' },
      k: { type: 'integer', description: '返回片段数量，默认 5（整篇概览 6，当前页 8），最多 8。' },
      ...locateParams,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          paper: { type: 'string', required: true },
          query: { type: 'string', required: true },
          totalChunks: { type: 'integer', required: true },
          reranked: {
            type: 'boolean',
            required: true,
            description: '返回片段是否经过语义重排（配置了 Jev/TypeSafe 凭据且候选充足时为 true）。',
          },
          compactQuery: {
            oneOf: [{ type: 'string' }, { type: 'null' }],
            required: true,
            description:
              '查询侧 LaTeX 紧凑写法（MinerU 来源论文才会一并匹配，如 Q_{t} → Q_t）；无需归一化时为 null。',
          },
          embedding: {
            type: 'object',
            required: true,
            description: '嵌入语义召回的状态：未配置时 configured=false 且不影响结果；降级时 degraded 给出原因。',
            properties: {
              configured: { type: 'boolean', required: true },
              used: { type: 'boolean', required: true },
              fromCache: { type: 'boolean', required: true },
              degraded: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            },
            additionalProperties: false,
          },
          hits: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              properties: {
                chunk: { type: 'integer', required: true },
                page: {
                  oneOf: [{ type: 'integer' }, { type: 'null' }],
                  required: true,
                  description: '片段所在的原 PDF 页码；无可靠索引时为 null。',
                },
                text: { type: 'string', required: true },
                citation: { type: 'string', description: '片段编号。展示给模型时按原句细分。' },
                quote: { type: 'string', description: '与检索词匹配的原文短句。' },
              },
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
      // dsh 将 presentationMeta 与本次工具结果一起回放。只记实际命中的片段编号与页号，正文、引文和地址都不重复保存。
      presentationMeta: (_args, value) => ({
        dprSearch: {
          ...(value.query.trim() === ':overview' ? { overview: true } : {}),
          paper: value.paper,
          pages: [...new Set(value.hits.flatMap(h => h.page === null ? [] : [h.page]))],
          refs: value.hits.flatMap(h => h.page === null ? [] : [[h.chunk, h.page]]),
        },
      }),
      render: (_args, value) => {
        const notes: string[] = []
        const overview = value.query.trim() === ':overview'
        const hits = value.hits.map(h => {
          const hit = { chunk: { index: h.chunk, start: 0, end: 0, text: h.text }, score: 0, page: h.page }
          if (h.page === null) return hit
          const units = citationUnits(h.text)
          return { ...hit, units: overview ? overviewUnits(units, value.hits.length) : units }
        })
        if (value.query.trim() === ':current') {
          notes.push('（当前页）读者正在看第 ' + hits[0]?.page + ' 页，这里仅提供该页原文。未指定具体句子，若有歧义请读者划选。')
        }
        if (overview) {
          const warnings = citationWarnings()
          for (const hit of hits) {
            if (!('units' in hit)) continue
            hit.units.forEach((unit, i, units) => {
              if (unit) warnings.add(hit.chunk.index + '.' + (i + 1), unit, units[i + 1])
            })
          }
          notes.push(...warnings.lines())
          notes.push('（整篇概览）只问大意时直接回答，约 400～600 字。顺着作者的论证讲清问题、动机、做法、结果和限制，解释各部分为何衔接，材料不足时不猜章节。无需补搜例题、穷举数据或重复总结。' +
            '挑约 5～8 条原句，每条只用一次。把每一条忠实翻成通俗的话，紧跟该行的标记，再讲下一个要点。类比不用标。' +
            '读者点击后只看到这一行。对照专名和数字，保留原句的比较对象、条件和区间两端，不增加例子、频率或因果关系。转录丢失上下标时不要猜数字。省略号处不可引用。用户另有具体要求时按要求回答。')
        }
        if (value.compactQuery) {
          notes.push(`（查询已按紧凑写法 \`${value.compactQuery}\` 一并匹配；原查询保留）`)
        }
        if (value.embedding.degraded) {
          notes.push(`（嵌入检索不可用，已降级为纯关键词：${value.embedding.degraded}）`)
        } else if (value.embedding.configured && value.embedding.used) {
          notes.push(value.embedding.fromCache ? '（含嵌入语义召回；分块向量命中缓存）' : '（含嵌入语义召回）')
        }
        return [
          {
            type: 'text',
            text:
              formatHits(hits, value.totalChunks, value.query) +
              (notes.length ? '\n' + notes.join('\n') : ''),
          },
        ]
      },
    },
    execute: async (args, exec) => {
      const ref = locate(args, exec)
      const current = args.query.trim() === ':current'
      // 只在调用时读取一次，不能在等待转录时跟着滚动换页。
      const visible = current && exec?.agent?.id ? hooks.readingPage?.(location().dir, exec.agent.id, ref) : undefined
      if (current && !visible) throw new Error('无法确定当前阅读页，请读者划选原文或说明页码，不要猜测。')
      let cached = await readTranscript(ref)
      if (!cached) {
        const mineru = await resolveMineruConfig(config.mineru)
        ref.pdfSource = await ensurePaperPdf(ref)
        await transcribePaper(ref, { source: 'auto', mineru })
        cached = await readTranscript(ref)
      }
      if (!cached) throw new Error('转录失败，无法检索')
      const { chunks, pages } = pageChunks(cached.text, cached.pages)
      const overview = args.query.trim() === ':overview'
      const k = Math.max(1, Math.min(args.k ?? (current ? 8 : overview ? 6 : 5), 8))
      const present = ({ chunk, page }: SearchHit) => {
        const hit = { chunk: chunk.index, page, text: chunk.text }
        if (page === null) return hit
        const span = pages?.find(p => p.page === page)
        const quote = span && !overview ? chunkQuote(cached.text, chunk, span, args.query) : ''
        return { ...hit, text: span ? citationContext(cached.text, chunk, span) : chunk.text, citation: `〔引文 ${chunk.index}〕`, ...(quote ? { quote } : {}) }
      }
      if (visible) {
        const span = pages?.find(p => p.page === visible.page)
        if (!span || visible.total !== cached.pageCount) {
          throw new Error('当前页与原文页码无法可靠对应，请读者划选原文，不要猜测。')
        }
        const hits = chunks.filter(c => c.start >= span.start && c.end <= span.end)
          .slice(0, k).map(chunk => present({ chunk, page: span.page, score: 0 }))
        if (!hits.length) throw new Error('当前页没有可检索的文字，请读者提供截图或具体内容。')
        return {
          paper: `${ref.topic}/${ref.name}`, query: args.query, totalChunks: chunks.length, hits,
          reranked: false, compactQuery: null,
          embedding: { configured: (await resolveEmbedConfig(config.embed)).enabled, used: false, fromCache: false, degraded: null },
        }
      }
      if (overview) {
        // 概览按论文结构抽取，不发嵌入或重排请求。与关键词路径共用页码、原句和展示元数据。
        const embed = await resolveEmbedConfig(config.embed)
        return {
          paper: `${ref.topic}/${ref.name}`, query: args.query, totalChunks: chunks.length,
          hits: overviewChunks(chunks, pages, k).map(present),
          reranked: false, compactQuery: null,
          embedding: { configured: embed.enabled, used: false, fromCache: false, degraded: null },
        }
      }
      // 折叠项 1（查询侧 LaTeX 归一化）：投影侧只对 MinerU 产物做紧凑写法归一化，
      // 因此查询侧的同名变体也**只对 MinerU 来源的论文**追加；原查询永远保留 →
      // pdfjs/旧缓存论文既不丢命中也不引入新行为（与改造前逐字节一致）。
      const producer = (await readTranscriptMeta(ref))?.producer ?? null
      const variants = queryVariantsFor(producer, args.query)
      const compact = variants.length > 1 ? variants[1]! : null
      // 关键词快搜捞 shortlist（宽召回）→ 可选语义召回 → 既有重排 → top-k。
      // 凭据每次现查（设置面板保存即生效）；未配置时三段都退回纯关键词，行为与改造前一致。
      const rerankClient = await resolveRerankClient(config.typesafe)
      const embedCfg = await resolveEmbedConfig(config.embed)
      const wideRecall = Boolean(rerankClient) || embedCfg.enabled
      const recallSize = wideRecall ? Math.max(k, shortlistSize) : k
      let hits = searchChunksMulti(chunks, pages, variants, recallSize)
      // 嵌入召回：惰性（首次检索该论文才算）+ 缓存（<论文>.embeddings.json）；失败只影响本次召回。
      const embedding = await embeddingRecallFor({
        configured: embedCfg.enabled,
        cachePath: embeddingsPathFor(ref.txtPath),
        chunks,
        pages,
        query: args.query,
        chunkSize: 1500,
        limit: embedCfg.cfg.candidateSize ?? EMBED_DEFAULTS.candidateSize,
        ...(embedCfg.enabled
          ? {
              req: {
                baseUrl: embedCfg.cfg.baseUrl!,
                apiKey: embedCfg.cfg.apiKey!,
                model: embedCfg.cfg.model!,
                ...(embedCfg.cfg.timeoutMs !== undefined ? { timeoutMs: embedCfg.cfg.timeoutMs } : {}),
              },
              ...(embedCfg.cfg.batchSize !== undefined ? { batchSize: embedCfg.cfg.batchSize } : {}),
            }
          : {}),
      })
      // 融合候选保持 RRF 相关性序直到最终选定 k 条，选定之后再恢复原文序展示（issue #13：
      // 融合层若先按原文排序，下面 slice(0, k) 会按文档位置截取，把最相关的片段挤出去）。
      const fused = embedding.hits.length > 0
      if (fused) hits = fuseHybridCandidates(hits, embedding.hits, recallSize)
      if (embedding.degraded) {
        console.warn('[dsh-paper-reader] 嵌入检索降级为纯关键词:', embedding.degraded)
      }
      let reranked = false
      if (rerankClient && hits.length > k) {
        try {
          hits = await rerankHits(rerankClient, args.query, hits, k, config.typesafe?.deadlineMs ?? 1500)
          reranked = true
        } catch (e) {
          console.warn('[dsh-paper-reader] 检索重排失败，退回本地排序:', e)
        }
      }
      if (!reranked && hits.length > k) {
        // 关键词的宽召回已按页序排列。重排或嵌入不可用时先恢复相关性，避免截掉靠后的强命中。
        // 融合候选已是 RRF 相关性序，不能按单路的 score 重排。
        if (!fused) hits.sort((a, b) => b.score - a.score || a.chunk.index - b.chunk.index)
        hits = hits.slice(0, k)
      }
      if (!reranked && wideRecall) hits.sort((a, b) => a.chunk.index - b.chunk.index)
      return {
        paper: `${ref.topic}/${ref.name}`,
        query: args.query,
        totalChunks: chunks.length,
        hits: hits.map(present),
        reranked,
        compactQuery: compact,
        embedding: {
          configured: embedding.configured,
          used: embedding.used,
          fromCache: embedding.fromCache,
          degraded: embedding.degraded,
        },
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'check_paper_citations',
    description: '仅当用户明确要求逐句查证、逐条审校时使用。普通问答、概述、查出处直接用 search_paper 返回的原句，无需调用此工具。对用户指定的每项传本轮检索的 N.M 和逐字摘录的关键短语，核对本地原文与编号。无需传回答或用户问题。',
    parameters: {
      evidence: {
        type: 'array', required: true, description: '每批 1 到 64 条，按回答顺序提交。',
        items: {
          type: 'object',
          properties: {
            ref: { type: 'string', required: true, description: '检索结果中的编号字符串 N.M，保留末尾的零。' },
            phrase: { type: 'string', required: true, description: '该行连续原文，建议 5 到 15 个词，保持原语言、大小写、数字和标点。不要翻译或加省略号。' },
          },
          additionalProperties: false,
        },
      },
      ...locateParams,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    execute: async (args, exec) => {
      const cached = await readTranscript(locate(args, exec))
      if (!cached) throw new Error('请先用 search_paper 检索当前论文。')
      const { chunks, pages } = pageChunks(cached.text, cached.pages)
      return checkCitations(cached.text, chunks, pages, args.evidence)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'study_progress',
    description:
      '读取一篇论文的学习档案：分步阅读计划（每步状态）和历次检验成绩。' +
      '开始伴读、或用户想继续学习/查看进度时先调用；没有记录时返回空，此时应制定计划（study_update 的 set_plan）。',
    parameters: { ...locateParams },
    output: {
      schema: {
        type: 'object',
        properties: {
          paper: { type: 'string', required: true },
          hasRecord: { type: 'boolean', required: true },
          plan: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              properties: {
                id: { type: 'integer', required: true },
                title: { type: 'string', required: true },
                status: { type: 'string', required: true, enum: ['pending', 'current', 'done'] },
                note: { type: 'string' },
              },
              additionalProperties: false,
            },
          },
          quizzes: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              properties: {
                time: { type: 'string', required: true },
                score: { type: 'integer', required: true },
                total: { type: 'integer', required: true },
                summary: { type: 'string' },
              },
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: `《${value.paper}》学习档案：\n` + formatStudy(
            value.hasRecord ? { paper: value.paper, plan: value.plan, quizzes: value.quizzes } : null,
          ),
        },
      ],
    },
    execute: async (args, exec) => {
      const ref = locate(args, exec)
      const record = await readStudy(ref)
      return {
        paper: `${ref.topic}/${ref.name}`,
        hasRecord: record !== null,
        plan: record?.plan ?? [],
        quizzes: record?.quizzes ?? [],
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'study_update',
    description:
      '更新一篇论文的学习档案（老师用）：' +
      'set_plan=制定阅读计划（steps 为 3~6 个分步标题，会重置计划但保留历史成绩）；' +
      'complete_step=当前步检查已通过后才可记录完成（step_id + 可选 note 点评，自动推进到下一步；未通过不得调用）；' +
      'record_quiz=记录一次检验成绩（score/total + 可选 summary 薄弱点小结）。',
    parameters: {
      action: { type: 'string', required: true, enum: ['set_plan', 'complete_step', 'record_quiz'] },
      steps: { type: 'array', items: { type: 'string' }, description: 'set_plan 用：分步标题列表，如 "读摘要与引言（第 1 页），说出论文要解决的问题"。' },
      step_id: { type: 'integer', description: 'complete_step 用：完成的步骤号。' },
      note: { type: 'string', description: 'complete_step 用：对学生这一步表现的点评。' },
      score: { type: 'integer', description: 'record_quiz 用：得分。' },
      total: { type: 'integer', description: 'record_quiz 用：满分。' },
      summary: { type: 'string', description: 'record_quiz 用：本次检验小结（考点/薄弱点）。' },
      ...locateParams,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          paper: { type: 'string', required: true },
          summary: { type: 'string', required: true, description: '更新后的档案摘要。' },
        },
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: `《${value.paper}》档案已更新：\n${value.summary}` }],
    },
    execute: async (args, exec) => {
      const ref = locate(args, exec)
      let record
      if (args.action === 'set_plan') {
        if (!args.steps?.length) throw new Error('set_plan 需要 steps')
        record = await setPlan(ref, args.steps)
      } else if (args.action === 'complete_step') {
        if (!args.step_id) throw new Error('complete_step 需要 step_id')
        record = await completeStep(ref, args.step_id, args.note)
      } else {
        if (args.score === undefined || args.total === undefined) throw new Error('record_quiz 需要 score 和 total')
        record = await recordQuiz(ref, args.score, args.total, args.summary)
      }
      return { paper: `${ref.topic}/${ref.name}`, summary: formatStudy(record) }
    },
  }))
}
