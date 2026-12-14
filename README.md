<h1 align="center"><img src="icon.svg" width="46" height="46" align="absmiddle" alt=""> dsh 论文伴读</h1>

<p align="center">
  在 <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> 里读论文、问 AI。<br>
  <strong>点回答里的小书本，核对原文或中文译句。</strong>
</p>

<p align="center">
  <a href="#安装">安装</a> · <a href="docs/features.md">使用手册</a> · <a href="https://github.com/GGboya/dsh-paper-reader/releases">更新记录</a> · <a href="README_EN.md">English</a>
</p>

![MapReduce 论文伴读演示。悬停小书本预览 44% 的依据，点击定位到中文译句，再返回刚才读的图 3。](docs/demo.gif)

<p align="center">
  <a href="docs/demo.mp4">高清演示 · 12 秒</a> · <a href="docs/screenshot-reading.png">完整工作区</a> · <a href="docs/screenshot-default.png">默认界面</a>
</p>

## 安装

当前版本 **[v1.20.0](https://www.npmjs.com/package/@ggboy123/dsh-paper-reader)**。支持 dsh 0.2.x（从 0.2.0-rc.2 起）与 0.3.x（从 0.3.0-rc.1 起）。

1. 登录 [DeepSeek 桌面端](https://www.deepseek.com/download/)，打开侧栏的 **插件 → 添加插件**，粘贴下面的包名。

   ```text
   @ggboy123/dsh-paper-reader@latest
   ```

2. 在插件详情中打开 **启用**，重启桌面端。
3. 点击侧栏底部的 **论文伴读**，新建专题并上传 PDF。再次点击可切回原来的工作区。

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

## 用一篇论文试试

从 [Google Research](https://research.google/pubs/mapreduce-simplified-data-processing-on-large-clusters/) 下载 MapReduce 论文，上传并打开 PDF。直接在对话框里问，或选中文字后点 **提问**。无需切换预设。

> 排序实验中，关闭备用任务后，计算耗时增加了多少？请引用论文中的实验结果。

| 想做什么 | 怎么操作 |
| --- | --- |
| 先看依据 | 回答完成后，悬停在小书本上，或用 Tab 聚焦。预览会显示论文名、页码和相关句子，按 Esc 收起。 |
| 看上下文 | 点击小书本，dsh 在「论文 PDF」页签定位并临时高亮。同一页的不同引文可以分别核对。 |
| 用中文核对 | 在顶栏选择「视图 → 中文」。有译文时，预览和跳转会留在中文版。分屏可同时对照原文与译文。 |
| 接着读 | 连续查看几条引用后，点页码旁的返回箭头，回到第一次跳转前的位置。 |

上方演示在本地回放了一次问答，并放大了关键操作。你可以从第 9 页的图 3 跳到第 10 页第 5.4 节，核对 **1283 秒**和 **44%** 这两个数。

> 引用入口只代表有出处可查。请核对原文、实验条件和数值。旧译文推测出的对应句会有提示，无法确认具体句子时只跳到相关页或大致位置。

## 阅读与管理

- **按专题、论文名或进度筛选**，论文可直接**拖到别的专题**。阅读器会记住每篇论文读到哪。侧栏用紧凑的百分比显示进度，按当前页除以总页数计算。
- **从 Zotero 导入**时，集合会变成专题。默认只引用 PDF，也可选择首次使用时复制或立即复制。需启动 Zotero 并启用本地 API，插件只读访问。
- **划词翻译和整篇翻译**默认使用 Harness 当前模型，可选中文、中英对照或左右分屏。重译时仍可阅读当前译文版本，成功后自动切换。全部历史版本都能预览和切回，非当前版本可删除。
- **划词高亮**有黄、绿、蓝、粉四种颜色，原文、中文版、对照版里都能划。选中文字后点色点即可高亮，还能添加批注。笔记可停靠在右侧，与高亮一起导出为 Markdown。
- **专注阅读**时可让 PDF 铺满工作区，按目录或书签跳转。长文档按需渲染，深色模式可跟随 dsh 主题。整页反色会影响图片颜色，可单独关闭。

可选的 MinerU 解析支持扫描件和**公式引用**，嵌入检索可按语义查找段落。想分阶段精读，也可以使用教练式伴读。配置方法、使用成本和限制见[使用手册](docs/features.md)。

## 文件与隐私

文献库默认保存在 `~/.dsh-paper-reader/data`。在 **设置 → 论文伴读 → 存储目录** 可迁移到其他磁盘，保存后立即生效，原目录的文件会保留。误删论文时，点击侧栏顶部的**回收站按钮**即可恢复或彻底删除。

提问或翻译时，相关内容会交给所选模型处理。第三方解析和嵌入服务默认关闭。使用云端解析或语义检索前，请先确认论文内容可以发送给相应服务。

<details>
<summary><strong>备份、迁移与文件清单</strong></summary>

- **备份文献库**时复制整个数据目录。只引用的 Zotero 原件需另行备份。阅读位置与书签保存在当前客户端，聊天历史由 dsh 管理，切换存储位置后旧对话不会自动关联到新位置。
- **每篇论文的文件**包括 `<文献>.pdf`、`.txt`、`.pages.json`、`.transcript.json`、`.mineru.md`、`.mineru.json`、`.embeddings.json`、`.study.json`、`.notes.json`、`.highlights.json`、`.zotero.json`，以及译文变体 `<文献>-en.pdf`、`-zh.pdf`、`-dual.pdf` 和译文版本目录 `.translations/`。实际文件取决于使用过的功能。
- **删除论文**会将相关文件一起移入库内的 `.trash/`，保留聊天历史。运行中会话或翻译任务占用论文时，请先等任务结束。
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

感谢[所有贡献者](https://github.com/GGboya/dsh-paper-reader/graphs/contributors)。项目采用 [MIT 许可证](LICENSE)。

[![npm 月下载量](https://img.shields.io/npm/dm/@ggboy123/dsh-paper-reader)](https://www.npmjs.com/package/@ggboy123/dsh-paper-reader)
[![CI](https://github.com/GGboya/dsh-paper-reader/actions/workflows/ci.yml/badge.svg)](https://github.com/GGboya/dsh-paper-reader/actions/workflows/ci.yml)
[![GitHub Stars](https://img.shields.io/github/stars/GGboya/dsh-paper-reader?style=social)](https://star-history.com/#GGboya/dsh-paper-reader&Date)
