<h1 align="center"><img src="icon.svg" width="46" height="46" align="absmiddle" alt=""> dsh 论文伴读</h1>

<p align="center">
  在 <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> 里按专题整理论文，打开 PDF 就能边读边问。<br>
  <strong>英文论文原地翻译。读中文，就在中文里核对 AI 的出处。</strong>
</p>

<p align="center">
  <a href="#安装">安装</a> · <a href="docs/features.md">使用手册</a> · <a href="https://github.com/GGboya/dsh-paper-reader/releases">更新记录</a> · <a href="README_EN.md">English</a>
</p>

![MapReduce 阅读演示。原地切换中英文、分屏对读、划词高亮、拖动论文到子专题，再从回答跳回中文译句。](docs/demo.gif)

<p align="center">
  <a href="docs/demo.mp4">高清演示 · 26 秒</a> · <a href="docs/screenshot-reading.png">完整工作区</a> · <a href="docs/screenshot-default.png">默认界面</a>
</p>

## 平滑缩放

按住 **Ctrl（或 ⌘）+ 滚轮**，围绕鼠标位置缩放到 10%–300%。Ctrl+0 恢复适宽，Ctrl+= 和 Ctrl+- 调整倍率。分屏的同步开关同时控制滚动和缩放，关闭后可单独放大译文。双栏字小可切换到「中」满宽阅读。四档深色模式保留原有强度设置，提高细笔画对比度。

## 截图提问

点击顶栏 **截图提问**，在原文、译文、双栏或分屏的单页内拖出矩形，输入问题并发送。可以重画，按 Esc 取消。预览和附件保留当前 PDF 明暗效果。图片随问题进入 DSH 伴读会话并提交给模型，插件不把截图写入论文库或笔记。仅发送愿意与模型分享的内容。宿主不支持图片时仍可使用文字提问。

## 校对已有译文

在译文侧用 **截图提问** 框选问题，输入“修复这里”在伴读会话中选择方案，也可直接输入“保留代码原样，翻译所有注释”。需要本地 PDF 翻译环境。插件可能将选区扩展到完整内容块，相关原文、译文和预览图可能随会话发给模型。整页重译需要单独确认，可能产生费用。

在 PDF 上按住对比，切换候选或继续输入修改要求。接受后会发布并切换到新版本。可快速撤销最近一次校对，也可在版本列表中预览或切回早期译文。拒绝会丢弃本次候选。原始 PDF 保持不变。

## 安装

当前版本 **[v1.26.0](https://www.npmjs.com/package/@ggboy123/dsh-paper-reader)**。支持 dsh 0.2.x（从 0.2.0-rc.2 起）、0.3.x（从 0.3.0-rc.1 起）和 0.4.x（从 0.4.0-rc.1 起）。

1. 登录 [DeepSeek 桌面端](https://www.deepseek.com/download/)，打开侧栏的 **插件 → 添加插件**，粘贴下面的包名。

   ```text
   @ggboy123/dsh-paper-reader@latest
   ```

2. 在插件详情中打开 **启用**，重启桌面端。
3. 点击侧栏底部的 **论文伴读**，在 **文献库 → 添加** 里新建专题、上传 PDF 或从 Zotero 导入。再次点击可切回原来的工作区。

<details>
<summary><strong>命令行安装、升级与常见问题</strong></summary>

使用 web profile 时，运行以下命令，重启对应的 dsh 服务并刷新浏览器。

```bash
dsh plugin --profile web add @ggboy123/dsh-paper-reader@latest
```

- **升级**时也要带上 `@latest`。如果文献树还在，点击论文却没反应，请检查插件是否已启用，然后重启。
- **刚发布的版本装不上**时，检查 pnpm 的 `minimumReleaseAge` 设置。可等限制期结束后重试。
- **包名要带 `@ggboy123/`**。请从 npm 安装，Git 仓库不包含启动时需要的 `dist/`。
- 在客户端浏览更多插件可使用社区市场 [dshmarket](https://github.com/dsh-market/dsh-market)。

</details>

## 在原来的版面读中文

在阅读器「… → 翻译设置」或「设置 → 论文伴读 → 翻译」中选择翻译思考模式。默认关闭，也可开启或沿用模型默认值。从下一次全文、选页、批量或划词翻译生效，不改变 Harness 聊天设置。不支持开关的模型可能仍会思考。任务统计只显示服务商实际报告的推理用量。

标准中文批次会精简固定提示词，并合并同批原文和版面标签完全相同的片段。跨模型复用默认关闭。开启后，同一文档中相同请求可使用新版记录的其他模型译文，可能混合不同翻译风格。指定重译会跳过译文缓存。

打开论文，选 **原文 ▾ → 翻译全文为中文**，确认模型和费用提示后点 **开始翻译**。首次使用时，插件会准备 BabelDOC 引擎并翻译整篇 PDF。翻译默认跟随 Harness 当前模型，原文件保留。完成后，切回英文就能核对图注、公式和专业术语。

在兼容的 Windows x64 托管环境中，插件默认启用 [BabelDOC 实验排版](docs/evidence/babeldoc/README.md)，改善目录、页眉、封面、术语列表和中文强调字体。已有译文可通过「新建翻译版本」应用新版排版。[引擎源码与回退说明](runtime/babeldoc-layout/README.md)

| 阅读时遇到的情况 | 可以这样做 |
| --- | --- |
| 只卡在一句话 | 在原文、分屏左栏或对照页左半边选中句子，点 **翻译**。 |
| 想通读全文 | 用 **中文** 视图读译文，尽量保留原来的分栏和图表位置。 |
| 一次翻译多篇 | 打开 **文献库 → ⋯ 更多 → 批量翻译与队列**，勾选未译论文，确认模型后点 **加入队列**。重启 DSH 后，回到相应文献库点 **继续队列**。 |
| 想逐段核对 | 生成译文后选 **分屏**，左右两栏同步滚动。选 **对照** 可以在同一张加宽的 PDF 页面上看两种语言。 |
| 只翻译部分页面 | 在 **原文 ▾ → 选页翻译** 输入 PDF 页码，例如 `80-120, 150`。补译跳过已译页，未选页保留已有译文或原文，整本页码不变。 |
| 修复已有译文 | 进入 **译文版本 → 版本重译**，默认只处理有记录的已译页。重译会重新调用模型并生成新版本，旧版仍可切回。混合范围每次确认是否补译。重新排版仅使用本地译文归档，资料不足时停止。旧版无页码记录需手选，局部更新需要同时具备中文与双语 PDF。 |
| 想换个模型重译 | 点顶栏当前语言，选择 **新建翻译版本**。重译期间可以继续读，成功后自动切换。全部历史版本都能在 **译文版本** 里预览、切回，非当前版本可删除。 |

阅读器顶栏的 **…（更多工具）** 里可以下载 PDF、引用公式和调整翻译设置。

**划词高亮**有黄、绿、蓝、粉四种颜色，原文、中文版、对照版里都能划。点击笔记列表中的引文，会回到标注所在的语言视图和位置。笔记可以停靠在右侧，和高亮、批注一起导出为 Markdown。

**专注阅读**可以展开 PDF，按目录或页书签跳转，随时缩放或适宽。按 Esc 即可退出。长文档按需渲染，深色模式可跟随 dsh 主题。看彩色图表时可以单独关闭 PDF 反色。

## 按专题整理论文

- **隐藏论文工作区**。切回普通侧栏，在「论文伴读」旁点「隐藏工作区」，即可收起所有独立的论文工作区。点「显示 N 个」恢复。每篇论文仍有自己的对话历史。
- **从待读到归档**。先把 PDF 放进「待读」，再建「自然语言处理 → 长文本」这样的多级专题。论文可直接**拖到别的专题**，译文、笔记和高亮一起移动，新上传论文的对话也能一起移动，早期按路径创建的对话保留在原位置。移动整个专题请用菜单里的「移动到…」。
- **接着上次读**。按论文名、专题路径或阅读状态筛选。阅读器会记住每篇论文读到哪。侧栏用紧凑的百分比显示进度，按当前页除以总页数计算。
- **交给 Agent 整理**。没在读论文时，单独上传一份 PDF 就会打开。批量上传不会切走当前论文。需要参考文献时，直接说「根据原文为这篇论文生成 BibTeX，查不到的留空」。Agent 可以核对 PDF 首页，修改文献库或分享单篇文字笔记前会请求授权。高亮不会提供给模型。
- **从 Zotero 导入**。启动 Zotero 并启用本地 API，集合会映射为专题。插件只读访问，默认引用原 PDF，也可在首次使用时复制或导入时立即复制。

## AI 说耗时增加了 44%，依据在哪？

想先听总结，可以直接问「作者是怎么一步步展开论证的？」。读到有疑问的地方，也可以在同篇对话里问「这里为什么要这样做？」。Agent 可以按当前可见页查原文。要问某句话，划选后点 **提问** 更准确。

打开 [MapReduce 论文](https://research.google/pubs/mapreduce-simplified-data-processing-on-large-clusters/)，在右侧对话框直接问，无需切换预设。

> 排序实验中，关闭备用任务后，计算耗时增加了多少？请引用论文中的实验结果。

1. **先预览**。回答结束后，悬停在数字旁的小书本上，或用 Tab 聚焦。即使 AI 用自己的话概括，预览也会显示它引用的原句或数据行。按 Esc 收起。
2. **点进去核对**。点击小书本，dsh 在当前「论文 PDF」页签临时高亮对应句子。读中文时就定位中文译句，读英文时就定位原句。同一页的多处引文也能分别核对。
3. **回到刚才读的地方**。点页码旁的返回箭头，从第 10 页第 5.4 节回到第 9 页图 3，接着看实验曲线。

想比较几篇论文时，选中文字后点 **提问**，把范围从「本篇」切换到「所在专题」，子专题也会纳入检索。超出上下文预算时会列出截断或省略的论文。

> 演示使用已有译文，略去了翻译等待时间，并在本地回放了一次问答。模型可能漏引或选错出处。旧回答可能只标明检索片段，预览会注明「片段节选」。旧译文的推测匹配会有提示。无法核对文字时只跳到相关页或大致位置。

需要处理扫描件或**公式引用**时可启用 MinerU。嵌入检索支持按语义找段落，也可以用教练式伴读分阶段精读。配置、成本与限制见[使用手册](docs/features.md)。

## 文件与隐私

文献库默认保存在 `~/.dsh-paper-reader/data`。在 **设置 → 论文伴读 → 存储目录 → 更改目录** 可迁移到其他磁盘，保存后立即生效，原目录的文件会保留。误删论文时，点击**文献库 → ⋯ 更多**里的**回收站按钮**即可恢复或彻底删除。

提问或翻译时，相关内容会交给所选模型处理。第三方解析和嵌入服务默认关闭。使用云端解析或语义检索前，请先确认论文内容可以发送给相应服务。

<details>
<summary><strong>备份、迁移与文件清单</strong></summary>

- **备份文献库**时复制整个数据目录。只引用的 Zotero 原件需另行备份。阅读位置与书签保存在当前客户端，聊天历史由 dsh 管理，切换存储位置后旧对话不会自动关联到新位置。
- **每篇论文的文件**包括 `<文献>.pdf`、`.txt`、`.pages.json`、`.transcript.json`、`.mineru.md`、`.mineru.json`、`.embeddings.json`、`.study.json`、`.notes.json`、`.highlights.json`、`.zotero.json`、`.paper.json`、`.attachment-<UUID>`，以及译文变体 `<文献>-en.pdf`、`-zh.pdf`、`-dual.pdf` 和译文版本目录 `.translations/`。实际文件取决于使用过的功能。
- **删除论文**会将相关文件一起移入库内的 `.trash/`，保留聊天历史。运行中会话或翻译任务占用论文时，请先等任务结束。
- **删除专题**时，脚本、图片等其他文件默认留在原目录，侧栏会隐藏这些目录。勾选「同时将其他文件移入回收站」后，可从回收站一次恢复整个专题。
- **插件端点凭据**保存在 `$DSH_HOME/.dsh-paper-reader/`，文件权限为 `0600`，界面只显示掩码。

</details>

## 参与项目

欢迎到 [GitHub Issues](https://github.com/GGboya/dsh-paper-reader/issues) 反馈问题，也可以加入 QQ 交流群 **1127244508**。

<details>
<summary><strong>本地开发与测试</strong></summary>

需要 Node.js `^22.19.0 || >=24` 和 pnpm。

```bash
git clone https://github.com/GGboya/dsh-paper-reader
cd dsh-paper-reader
pnpm install
pnpm run build
dsh plugin --profile web add "$PWD"
dsh --profile web
```

修改后运行 `pnpm run build` 并重启 profile。用 `npm test` 跑全量测试。架构、测试约定与发布流程见 [AGENTS.md](AGENTS.md)。

</details>

## 贡献者

感谢每位帮忙改进阅读器的贡献者。

<a href="https://github.com/GGboya/dsh-paper-reader/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=GGboya/dsh-paper-reader" alt="贡献者头像墙" />
</a>

## Star 趋势

[![Star 趋势图](https://api.star-history.com/svg?repos=GGboya/dsh-paper-reader&type=Date)](https://star-history.com/#GGboya/dsh-paper-reader&Date)

项目采用 [MIT 许可证](LICENSE)。

[![npm 月下载量](https://img.shields.io/npm/dm/@ggboy123/dsh-paper-reader)](https://www.npmjs.com/package/@ggboy123/dsh-paper-reader)
[![CI](https://github.com/GGboya/dsh-paper-reader/actions/workflows/ci.yml/badge.svg)](https://github.com/GGboya/dsh-paper-reader/actions/workflows/ci.yml)
[![GitHub Stars](https://img.shields.io/github/stars/GGboya/dsh-paper-reader?style=social)](https://star-history.com/#GGboya/dsh-paper-reader&Date)
