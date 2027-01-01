# AGENTS.md — 给 AI 协作者的项目说明

## 第一原则 · 让用户专注于阅读和思考

**Agent 越强，插件用起来就该越简单。** 设计新功能时，先想清楚它能为用户省去哪些操作，又会增加多少心智负担。

能由插件或 Agent 可靠完成的杂务，优先自动处理。尽量减少手动填写、配置和不必要的确认，避免堆叠入口或用弹窗打断阅读。

## 项目定位

[DeepSeek Harness (dsh)](https://github.com/deepseek-ai/deepseek-harness) 插件：论文伴读工作台（文献库 + PDF 阅读器 + AI 伴读）。npm 包 `@ggboy123/dsh-paper-reader`（裸名被别的插件占用，必须带 scope）。

- `dist/` 是构建产物，**不入库**；发布只走 npm。**不要建议用户用 `github:` 安装**——profile 会起不来。
- engines.dsh 与 peer 兼容范围同步：`@deepseek-ai/dsh-tools >=0.2.0-rc.2 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0`（0.3.0-rc.1、0.4.0-rc.1 已做真实安装 + 浏览器冒烟）。开发依赖保留最低支持版本 0.2.0-rc.2。声明式 `paper-reader` preset 依赖 dsh 0.2+，0.1.5 不再支持。
- Node 要求 `^22.19.0 || >=24`。

## 常用命令

```bash
pnpm install && pnpm run build     # 清理 dist 后 tsc（避免已删源码残留进 npm 包），改完 build + 重启 profile 生效
npm test                           # node --test 全量（pretest 自动 build），CI 在 ubuntu/macos/windows 三平台跑
pnpm smoke:engine clean|managed-uv|pip-fallback|repair|translate   # babeldoc 引擎冒烟（Windows 依赖完整性）
pnpm release patch|minor|major "一句话摘要"   # 发版：测试→同步 README→commit/tag/push→手动 npm publish→--finish 建 Release
```

本地调试：`dsh plugin --profile web add ./dsh-paper-reader`（从父目录或绝对路径）→ `dsh --profile web`；浏览器 Cmd+Shift+R 强刷避免旧阅读器缓存。

## 发布与发布记录

- **发布记录统一放 GitHub Releases**：https://github.com/GGboya/dsh-paper-reader/releases 。README 只保留「当前版本」一行，**不追加版本历史**。
- 发版先跑主流程；push 后脚本会停下，由维护者手动输入 npm 2FA：

  ```bash
  pnpm release minor "划词翻译 + 中英分屏"    # 可加 --dry-run 预览、--skip-tests 跳过测试
  npm publish --otp=<6位验证码>              # 脚本不代跑，手动完成 npm 发布
  pnpm release X.Y.Z "划词翻译 + 中英分屏" --finish  # 确认 npm 已发布后补建 GitHub Release
  ```

  `scripts/release.mjs` 主流程会：跑 `npm test` → 把两份 README 的旧版本号同步成新版本（按 C3 守卫同规则自检）→ `npm version` → commit + annotated tag → `git push --follow-tags`，然后打印手动 `npm publish` 与 `--finish` 续跑命令。`--finish` 要求显式填写当前版本和同一摘要，确认本地/远端 tag 与 npm 版本都存在后执行 `gh release create --generate-notes`。脚本要求工作区干净、当前在 `main`、`gh auth status` 正常且 npm 已登录。
- Release 标题统一 `vX.Y.Z — 一句话摘要`；notes 写用户可感知的修复 / 新增 / 升级注意，不要直接堆 commit。
- 历史记录已补齐到 v1.2.1 起；更早版本只有 tag/commit，不补 Release。

## 架构

```
src/
  index.ts      Cordis 壳：inject tools；webServer 等服务就绪后挂路由
  paper-record.ts / catalog.ts   同名 .paper.json 为文献 ID、revision、书目、标签、多集合、附件清单。旧库只读扫描不写盘，首次更新记录或添加附件时自动补 ID。entryOnly 允许无 PDF。附件路径只认 .attachment-<UUID>。
  catalog-tools.ts  9 个 Agent 工具，侧栏不做手填资料、分类管理、查重或批量登记表单。get_paper_metadata 只在 inspect=true 时按需用 PDF.js 读本地原文首页和属性，不自动回填。写操作和单篇文字笔记读取经 tools/pre-execute 请求授权，不读取高亮。修改带 id + revision，移动和笔记写入共用 host 占用检查。
  tools.ts      6 个阅读与学习工具：list_papers / transcribe_pdf / search_paper / check_paper_citations / study_progress / study_update
                search_paper 通过 dsh output.presentationMeta 提供 dprSearch（论文标识和实际命中页码），不重复记录检索正文与地址
  host.ts       已登记文献的新伴读会话用 .dpr-id/<UUID> 编码，工作区在 .dpr-workspaces/<UUID>，保留位置作用域。登记前的旧会话在原位置兼容，不重写 dsh 历史。
                webServer 路由（/paper-reader/*），connection.requestRejection 鉴权；
                sessionController.create/prompt + follow SSE 桥（论文入口不默认套用 preset）
  library.ts    纯函数：文献库目录约定与解析（.txt/.pages.json/.transcript.json/.mineru.* 产物路径）
  storage-config.ts 纯函数：存储目录（设置页 > profile dataDir > 环境变量 > 默认，同步解析带 mtime 缓存）、目标校验（根/系统目录/用户目录或其上级一律拒）、
                整库搬迁（复制到临时目录 → 逐文件核对 → 改名 → 才切配置；**原目录绝不自动删**）、伴读会话 id 按位置区分（老位置 `dpr-<b64>`，设置页指到别处 `dps-<位置12位>-<b64>`）
  library-manage.ts 纯函数：删除/重命名/跨专题移动（回收站、精确 stem、路径穿越防护、批量清空）；嵌套专题边界（boundaryOnly 不查长度上限）、碰撞预检（论文目录祖先/平铺产物/大小写变体）；
                Zotero 引用论文用常规 `.zotero.json` 侧车识别，改名/移动/清空/回收与恢复不要求本地 PDF，也不访问 Zotero；
                文末「回收站」一节 = 列表/恢复/彻底删除/清空（条目只认 id 并重新读盘；恢复 = 整个论文目录 rename 回原专题，不覆盖、不跟随符号链接）
  migrate.ts    纯函数：旧平铺布局 → 按论文分文件夹迁移（干跑报告/先复制后删/幂等可复跑/按日志回滚；CLI 默认 dry-run、退出码契约、坏日志逐行显式报错）
  theme-config.ts 纯函数：PDF 深色模式配置（follow/off/light/dark + 四档强度 + brightness/contrast 滑杆，0600）
  scope.ts      纯函数：按范围提问（专题子树展开，正文+命中预算 40k 逐篇 coverage、同名 omitted-duplicate、cutToCodePoint re-export）
  transcribe.ts 纯函数：pdf.js 提取 + 页码偏移表 + MinerU 后端选择与缓存来源语义
  mineru.ts     纯函数：MinerU 客户端（本地自动识别传统 /tasks 与 V1 Tasks，预检及任务请求带本地密钥，V1 仅允许同源上传和下载；mineru.net v4 云端 + 最小 ZIP 读取器）
  mineru-structured.ts 纯函数：V1 structured_content.json 转逐页块，OCR 逆变换后转阅读器千分坐标，缺页号不猜
  mineru-config.ts / embed-config.ts / translate-config.ts / typesafe-config.ts 纯函数：各端点配置读写（0600）+ 预检；翻译空配置默认跟随 Harness，显式 file/profile 为翻译专用覆盖
  citations.ts  仅给论文会话追加检索和引用规则（systemPrompt 可选服务）。按页切分，search_paper 展示给模型的每行带〔引文 N.M〕，N 为片段编号，M 为片段内的原句、长句分段或数据行编号。会话里只问“这里”时用 search_paper 的 :current 查当前可见页。页码只在宿主内存短时保留，按库、论文、会话核对。窗口冲突、不同步分屏或页码不可靠时不猜。翻页不发送正文或选区。普通概览用 search_paper 的 :overview 按结构选块、摘句。按入选原句给出比较对象、数值范围和条件等提醒，放在结果尾部，不并入引文，不另发请求。明确标记 overview 的结果才允许用独占一行的 … 保留空位，不能给空位绑定按钮或跨空位拼上下文。具体问题按关键词检索。只有用户要求逐句核查时，提示模型用 check_paper_citations 在本地按相同规则重算编号和引文，逐条核对模型摘录的短语并返回原句供模型判断，按原文特征提示表格、图注、计划、限定词等转述风险。复核不授权按钮，不代表语义一定正确。search_paper 的 presentationMeta 标识论文及片段到页号的映射；工具不给模型提供本机阅读器网址。没有可靠索引时只检索，不猜页码
  search.ts     纯函数：分段 + 关键词打分 + 公式查询归一化 + 嵌入混合召回
  embed.ts      纯函数：/embeddings 客户端 + 分块向量缓存
  formulas.ts   纯函数：MinerU 公式索引（LaTeX + bbox → 阅读器热区/面板）
  study.ts      纯函数：学习档案（计划 + 检验成绩）读写
  translate.ts  纯函数：babeldoc 调用（中文/中英对照 PDF 生成）；重译只创建候选版本，成功发布后自动切换，不先删旧版
  translation-versions.ts 纯函数/清单 IO：不可变译文版本（v1 兼容旧 -zh/-dual；vN 目录 + activeId 指针；预览/切换/删除；符号链接与坏清单防护）
  translation-alignment.ts 从本次 BabelDOC 的 translate_tracking.json 只提取逐页中英文段落对，保存至不可变版本目录的 alignment.json。/api/zh/alignment 仅按显式版本、页码和总页数返回当前页。日志、提示词、端点信息不入索引
  translation-options.ts 纯函数：整篇翻译的上下文拆段、输出预算、QPS 与版面检测设备（默认 100000/32768/16/cpu，配置校验）
  harness-translate.ts Harness 当前模型的只读适配：agentDefaultModel + llm；临时 127.0.0.1 OpenAI 端点供 BabelDOC，任务结束即关闭，不读写 Harness 凭据
  babeldoc-install.ts 纯函数：无 Python 环境时自动安装 babeldoc（uv → 托管 Python → venv）；版面检测选 dml/auto 时按需补装 onnxruntime-directml（uv 两段式 → pip 自举兜底，失败如实回落 CPU）
  translate-selection.ts 纯函数：划词翻译（公式保留——行内公式与 MinerU 块文本对齐还原、提示词契约、逐公式保全校验、内存 LRU）
  zotero-details.ts  详细导入显式开启，独立文字笔记进入 .notes.json，主 PDF 标注只归档到 Zotero.json 附件。其他 PDF 直接复制。
  zotero.ts     Zotero 本地 API（127.0.0.1:23119，只读）客户端 + 映射：集合树→专题、条目→论文、主 PDF 选择（跳过 -zh/-en/-dual 变体）、file:// 302 路径解析；
                支持独立 PDF 附件；导入拒绝专题链接及布局碰撞，附件查询失败与无原文 PDF 分开报告；
                导入方式 reference（默认，只引用不复制）/ lazy（首次使用复制）/ copy（导入即复制），配置落 `.dsh-paper-reader/zotero.json`；
                `ensurePaperPdf()` 解析引用论文的物理 PDF（lastPath 缓存 → 附件 key 现解析），产物一律落文献库，绝不写回 Zotero
  rerank.ts     纯函数：search_paper 语义重排（TypeSafe/Jev，无凭据时退回关键词排序）
  annotation-store.ts 标注文件进程内排队、按条 expectedUpdated 冲突检测、损坏时保留原件并拒绝覆盖。host 在入队前登记在途，阻止同路径迁移/移动/删除
  notes.ts      纯函数：文献级笔记（`<论文>.notes.json` 读写、anchor 只当不透明区间校验）
  highlights.ts 纯函数：文献级高亮（`<论文>.highlights.json` 读写；与笔记分文件存——旧版读 notes.json 会把无正文条目当坏数据丢掉；四色 yellow/green/blue/pink，批注可空）
  opencode.ts   纯函数：OpenCode Go 端点识别 + x-opencode-session 稳定会话 ID（0600 secret 派生，scope 明文不落盘；非 opencode.ai 端点零行为变化）
cordis.patch.yml      bundle 声明插件本体 + 可选「论文伴读」agent preset（dsh-agent-preset；persona 完整提示词 + compaction）
reader/evidence.js  伴读引用只带 page 和可选 q，不带 doc，跟随点击时的语言。原文唯一匹配，译文按版本段落对核验，旧译文按同栏位置和数字、术语、子图编号或相邻句估计，长引文还可按首行缩进和多处标点位置估计并明示。旧〔引文 N〕仅在本轮同一片段内按术语、数字区间和已加载译文用词选节选，核对 PDF 唯一命中后展示。无 q 的同篇页码链接在本地比对图表编号、明确引语、数值和单位或两处措辞，尽量定位完整句子。回答正文不写入链接、存档或提交服务端。无法核对时只跳页或近似位置，临时色带与用户标注隔离
reader/desk.js + desk.css 目录和页书签、同篇返回/前进、标注停靠与 Markdown 导出（页链接带 doc 指定标注所在语言，不改视图偏好）。host 仅对白名单文件提供静态路由。专注时通过 dpr:focus 请求宿主临时展开当前 iframe
reader/index.html      阅读器页面（pdf.js，独立于 React 宿主，iframe 承载）；按篇记住阅读位置 `dpr.page.<专题>/<论文名>`
                      专注阅读保留翻页、缩放、适宽、笔记和退出按钮，不得隐藏翻译进度或取消入口。Windows 桌面壳用 dprReaderBounds 给原生标题栏留位。适宽与手动缩放共用 clampZoom（10%–300%）。
                      手动转录放当前语言菜单，扫描件放在提示处。「… → 翻译设置」显示版本号。全文翻译预选默认模型，只有一个可用模型时省去下拉框，仍需用户确认费用提示后启动。
                      划词只显示工具栏，不聚焦输入框或预填问题。点「提问」才显示引用、范围和输入框，公式引用继续沿用原入口。翻页控件在顶栏，不遮盖 PDF 正文。
                      划词高亮：气泡 `#ask-hl-row` 四个色点 → `/api/highlights` 落 `<论文>.highlights.json`；色带 `.hlLayer/.hl-band` 跟着笔记的时机铺（notePaintPageDiv 开头调 hlPaintPageDiv）；
                      笔记搜索只筛列表（正文、引文、类型和颜色），切换论文时重置。列表悬停、键盘聚焦或触屏显示独立编辑与删除入口，删除仍需二次确认。
                      笔记窗口把笔记与高亮合成一份列表；锚点带 `doc`（orig/zh/dual，归页节点的 `data-variant` 管），只画回自己那份文档——中文版里划的必须能画回中文版；铺之前 `dprAnchorRange` 核对引文，对不上不画；点列表条目时文档不在屏上先切视图（noteShowDoc）
                      （{p 恢复用顶端页, r 页内比例, d 展示用当前页（滚到底为末页）, n 总页数, u 最后阅读时间}；换文献时存、首帧画完后恢复；带页码的打开 = 引文跳转，以跳转为准）。连续查证复用同一出发位置，查证期间不覆盖 dpr.page，主动翻页、另选位置或手动滚读约四分之三屏后恢复记录
lib/client.js          浏览器半边：文献库树(sidebar.workspaces 接管) + PDF 页签 + 主面板 + 回收站面板（入口 = 侧栏头部按钮）+ 设置面板 StorageCard（存储目录）；
                      选篇时并行准备 PDF 和会话，晚到的会话不能切走当前论文。没有打开论文时单篇上传后打开，批量不抢焦点。双栏宽度沿用 DSH 原生记忆。
                      仅在伴读模式挂 conversation.chat.turnTail。按 useChat 本轮已完成的检索结果为最终回答正文和表格生成无 href 的行内出处按钮，页码放在预览及无障碍标签内。兼容旧页码与链接，只有本轮检索确认的片段及行号才能转为按钮，原句从同一工具结果逐行读取，编号冲突不绑定，跨篇或来源不明不自动补。简写〔N.M〕需核对完整两级编号，不把普通〔N〕当片段。旧结果遇到 vs. 截断的数值比较仅在同次返回的同一片段内补全。旧记录严格核对检索结果头，已有阅读器链接在应用内打开，跨本机端口只允许当前论文。只改显示，卸载恢复，不回写会话。本轮检索片段只在内存中按回答、页号和片段编号关联。页码另起一段时优先核对紧邻的单段引文，只给该段首个页码使用，不按页复用句子。悬停或键盘聚焦与点击共用阅读器定位逻辑，预览不滚动、不更改进度、不调用模型
                      文献库用 dprFilterPapers 按名称、路径、阅读状态筛选，临时展开命中路径，不写回 dpr.treeClosed。设置按文献库、阅读、翻译、转录与检索分组，切换时保留表单。
                      文献库「添加」收纳上传 PDF、新建专题、Zotero 导入。未读行尾留空，保留筛选和无障碍状态。阅读器用当前语言切换视图，「…」收纳下载、公式引用与翻译设置。
                      工作区侧栏「隐藏工作区」（dpr.hidePaperChats，默认关闭）按完整 sessionIds 隐藏纯伴读工作区，含当前、运行、置顶与归档草稿。保留混合工作区和父级入口。仅匹配 sidebar.workspaces 槽内的行键，不限定提供者，不改归档状态。
                      Zotero 导入窗口由侧栏和设置页共用；显示所用模式、导入进度和完整结果，导入成功即刷新文献树；
                      论文行可拖到别的专题（HTML5 拖拽，只带 `application/x-dpr-paper`；dragover 读不到数据 ⇒ 只认类型，drop 时 dprCanDropPaper 校验；专题不拖拽）
                      每篇论文的阅读进度复用 dpr.page（当前页/总页数，24px 紧凑行、行尾百分比，**无悬停弹窗**）；
                      专题→论文用 VSCode 式浅灰层级竖线 + 论文图标/名字右移（当前论文只用背景选中）；侧栏树的可用高度是量出来的（顶层纯函数 dprTreeAvailableHeight：从插件根往上找裁切边界 → 给套在树外的容器限高 → 树自己滚、头部固定）
```

## 硬约定（都有测试守着，改了会红）

- **README 守卫**（`test/merge-readme-parity.test.mjs`）：
  - README.md 与 README_EN.md 必须**各自存在一条 bullet** 完整列出 `PAPER_STEM_SUFFIXES` + `PDF2ZH_VARIANT_SUFFIXES`（定义在 `src/library-manage.ts`）。代码新增产物后缀时，两个 README 的这条 bullet 必须同步加。
  - README 里**每一个 `docs/...` 引用**都必须能解析到 git 已跟踪的文件（含 raw.githubusercontent URL 里的路径）。新增 docs 文件记得 `git add`，否则守卫直接红。
- **文档内容守卫**：用户向细节（MinerU 配置/实测声明、嵌入隐私提示、划词翻译与分屏前提）归口在 `docs/features.md` / `docs/features_EN.md`，由 `library-clear-and-busy.test.mjs` C2、`embed-search.test.mjs` I1、`embed-verification.test.mjs` 4.2/10.2 守住——改这些事实声明时中英两份 docs 一起改。
- **版本号守卫**（`library-clear-and-busy.test.mjs` C3）：README 必须出现 package.json 当前版本号，且不得残留其它 `vX.Y.Z` / `@X.Y.Z`。
- **回收站守卫**（`test/trash-bin.test.mjs`）：恢复不覆盖/不越界/不跟随符号链接、彻底删除只作用于回收站内；界面上「彻底删除 / 清空」必须过确认框；两份 README 与两份 `docs/features*.md` 都必须交代回收站入口（不得再写「无一键恢复 UI」）。契约见 `docs/reader-ux-requirements.md` §2.10。
- **部署校验器**会核对英文侧功能的正式命名（如 "**Click to cite a formula**"），改功能名时中英 README 一起改。
- **按篇的本地记忆键**：阅读器新增 `dpr.<前缀>.<专题>/<论文名>` 形式的 localStorage 键时（现有 `dpr.variant.` 语言版本、`dpr.page.` 阅读位置、`dpr.bookmarks.` 页书签、`dpr.askScope.` 提问范围；`dpr.sessionN.` 在宿主侧），必须同步加进 `lib/client.js` 的 `migrateLsKeys`（论文/专题改名时跟着搬家），由 `test/reader-resume-position.test.mjs` M1 守着；两份 README 与两份 `docs/features*.md` 都要写到「记住读到哪」。
- **阅读进度**（`test/reading-progress.test.mjs` + `reader-resume-position.test.mjs` P10/P11）：复用 `dpr.page.` 的 `{p,d,n,u}`，**不另建进度键**；百分比 = 展示页 d/总页数（回看会下降），高视口滚到最底部时 d=末页（恢复用 p 不变），旧 `{p,r}` 存档不伪造百分比、单独显示「续读」而非误报未读。24px 紧凑行、只留行尾百分比（**不画标题下方的进度条、不做重复信息弹窗**）、末页绿色。专题→论文用 VSCode 式浅灰层级竖线 + 名字右移，**不画短横线或短蓝色当前指示条**，由同一测试守住。
- **译文版本**（`test/translation-versions*.test.mjs`）：`restartTranslation` 绝不先删 `-zh/-dual`；候选完整发布后更新 `.translations/index.json` 的 `activeId` 并自动切换，失败/取消不动当前版本。全部成功版本保留、当前版本不可直接删除；预览不改指针。版本目录随论文改名/移动/删除/恢复（旧平铺 `.<论文>.translations` 收进新布局 `.translations`）；版本元数据不得包含 API Key/baseUrl。准备阶段 `progress:null` 顶栏也必须可见。
- **侧栏树滚动**（`test/sidebar-tree-scroll.test.mjs` + `reader-scanned-fallback.test.mjs` S5）：宿主不给侧栏槽确定高度，树的高度靠 `LibraryTree` 自己量（`treeMax`，量之前先撤掉限高做「探针」）。树元素本身保持 `style: S.treeScroll`；**不要再给树的滚动容器写 `overscroll-behavior: contain`**——树一旦不自己滚，它会把滚轮事件吞掉（2026-11-25「论文一多看不到下面的论文」的根因）。
- **存储目录**（`test/storage-config.test.mjs`）：`libDir()` / `resolveLibraryDir()` **每次现算**（不许再 `const dataDir = …` 一次性解析）；优先级 设置页 > profile > 环境变量 > 默认；搬迁 = 复制到临时目录 → 逐文件核对 → 改名 → 才切配置，**原目录绝不自动删**；目录不可用要如实报（侧栏提示 + `list_papers.storageError`），不能显示成「文献库为空」。设置页把库指到别处后，伴读会话 id 用 `dps-<位置12位>-<b64>`（tools / host / 客户端三处的解析共用 `storage-config.ts` 的规则）。
- **高亮**（`test/highlights.test.mjs`）：与笔记**分文件**存（`<论文>.highlights.json`，已登记 `PAPER_STEM_SUFFIXES`）；锚点按**文档归属**（`anchor.doc` = orig/zh/dual，由页节点的 `data-variant` 决定），只画回同一份文档：原文锚点不在译文视图画，**中文版里划的必须能画回中文版**（2026-12-07 真机：一刀切「译文视图不画」让在中文版里阅读的用户看到的就是「高亮没生效」——用户主要就在中文版里读）；铺色带前 `dprAnchorRange` 核对引文，对不上（重译 / 换译文版本）不画（宁可不画也不画错）；扫描件不给高亮入口；伴读模型**不读**高亮（文档不得暗示会读）。
- **拖拽**（`test/drag-drop.test.mjs`）：只有**论文行**可拖（HTML5 拖拽，载荷只有 `application/x-dpr-paper`）；dragover 阶段读不到数据 ⇒ 只认类型，drop 时 `dprCanDropPaper` 校验并复用 `doMovePaper`；**专题不拖拽**（避开官方侧栏的拖拽手柄，仍用「移动到…」）。
- 文档漂移是这个仓库历史上唯一的反复缺陷源——改代码行为时，同步检查 README / docs/features.md / 本文件。

## 设计原则（评审时按这个把关）

- `src/` 下模块尽量纯函数；副作用集中在 `index.ts` / `host.ts`。
- 默认不改官方界面（侧栏只多一行开关）；可选能力默认关闭，**未配置端点一条请求都不发**。
- 降级必须**如实提示**（如划词翻译未 MinerU 转录时气泡明说「译文可能不准」），不静默失败、不粉饰限制。
- 端点凭据落盘 `$DSH_HOME/.dsh-paper-reader/`，权限 0600，界面只回掩码。

## 数据与目录约定

- 文献库默认 `~/.dsh-paper-reader/data`，可在 profile 的 `cordis.patch.yml` 改（可直指 pdfqa 的 `data/` 复用缓存）；用户也可在「设置 → 论文伴读 → 存储目录」改（`$DSH_HOME/.dsh-paper-reader/storage.json`，**优先于 profile**，立即生效不用重启；可把已有论文一起搬走，原目录保留不删）。host/tools 里的库目录一律用 `libDir()` / `resolveLibraryDir()` **每次现算**，不要再 `const dataDir = …` 一次性解析。存储目录不可用时（磁盘没接上）侧栏与 `list_papers` 都要如实报「不可用」，不能显示成「文献库为空」。
- 布局：专题可嵌套（`<专题>/<子专题>/…`，上限 16 层）；每篇论文的全部产物收进 `<专题>/<论文>/` 一个文件夹。旧平铺库**兼容读**（`listPapers` 带 `legacy: true`，同名时文件夹优先），新写入一律落论文文件夹；旧库由迁移工具收纳（`npm run migrate`，默认 dry-run）。
- 文献产物命名：`<文献>.pdf/.txt/.pages.json/.transcript.json/.mineru.md/.mineru.json/.embeddings.json/.study.json/.notes.json/.highlights.json/.zotero.json/.paper.json/.attachment-<UUID>`，译文变体 `<文献>-en.pdf/-zh.pdf/-dual.pdf`（中断残留 `.tmp-*`）。译文版本目录：新布局 `<论文>/.translations/`（旧平铺为 `.<文献>.translations/`），旧 `-zh/-dual` 作为 v1，新版本为 `vN/zh.pdf|dual.pdf` + `index.json`，全部成功版本不自动清理。`.zotero.json` 是 Zotero 导入溯源（itemKey/DOI/附件 key），只读 Zotero、不写回。
- 删除 = 移入 `data/.trash/<时间戳>/`（带 manifest，可手工恢复）；路径穿越（`..`/绝对路径/符号链接逃逸）一律拒绝；中途失败自动回滚。
- 侧栏与 list_papers 隐藏只有普通文件的目录，旧空专题继续兼容。用户主动创建的专题用空目录 `.dpr-topic/` 标记。扫描不回写旧库，标记不计入其他文件，也不单独产生回收站记录。
- 删除专题始终先取 clear-plan，普通 delete-topic 只删空专题。手输专题路径后，topic/clear 逐篇检查占用并重新核对 contentsToken。默认只回收文献产物，其他文件原地保留。只有显式勾选 includeExtras 才整目录回收，topic-folder 包的 contents/ 是用户原目录，恢复不覆盖。拒绝链接和特殊文件。旧 archiveToken 只接受无文献目录。标注、学习进度和向量缓存写入不得重建已删目录。
- 回收站有界面入口：侧栏头部按钮 → 列表 / 恢复 / 彻底删除 / 清空（`/paper-reader/api/library/trash*`，实现全在 `library-manage.ts`）。恢复只认条目 id、服务端重新读盘；回收站不自动清理。

## 功能细节文档

用户向的前提/代价/已知限制在 [docs/features.md](docs/features.md)（英文 [docs/features_EN.md](docs/features_EN.md)）；阅读器 UX 需求与报错排查在 [docs/reader-ux-requirements.md](docs/reader-ux-requirements.md)。
