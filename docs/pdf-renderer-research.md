# PDF 绘制与交互选型

本次保留 PDF.js。缩放预览直接复用画面，用户停手后才发起高清绘制。性能轨迹分开记录输入分派、手势帧间隔、页面绘制、文字层与首屏显示。切换栅格器可能缩短冷页绘制，无法消除绘制之前的输入排队或分屏全量建页。

## 公开资料和集成判断

下表链接提供产品或实现依据。接入成本是针对本插件的工程判断。未公开的线程数、缓存大小和厂商速度不作假设。许可需按实际分发版本及其依赖核对。

| 方案 | 渲染与缩放 | 接入和约束 |
| --- | --- | --- |
| [Chromium PDFium](https://chromium.googlesource.com/chromium/src/%2B/refs/heads/main/pdf/pdfium/pdfium_engine.cc) | C++ 引擎按可见脏区渐进绘制，长任务可分次继续，清理不再需要的任务。 | Chrome 原生查看器的文本选择和查找由浏览器持有。外嵌查看器难以共享逐字坐标和选区。另看 [PDFium 许可](https://pdfium.googlesource.com/pdfium/%2B/refs/heads/main/LICENSE)。 |
| [Microsoft Edge](https://learn.microsoft.com/en-us/deployedge/microsoft-edge-policies/newpdfreaderenabled) | 内置查看器存在采用 Adobe Acrobat 引擎的版本。 | 本机使用 Edge 承载插件网页。不能把浏览器名称等同于所测 PDF 引擎。 |
| [Firefox](https://support.mozilla.org/en-US/kb/view-pdf-files-firefox-or-choose-another-viewer) 与 [PDF.js](https://github.com/mozilla/pdf.js) | Worker 解析文档，页面绘制落到 canvas。[队列](https://github.com/mozilla/pdf.js/blob/master/web/pdf_rendering_queue.js)优先可见页、局部视图和方向相邻页。[页面视图](https://github.com/mozilla/pdf.js/blob/master/web/pdf_page_view.js)支持延迟绘制和 CSS 变换。 | Apache-2.0。现有文字层、选区、跳转、深色模式和热区可复用。插件使用自建 UI，须自行调度任务。 |
| [PDFium/WASM](https://github.com/embedpdf/runtime) | 可在 Worker 内调用 C++ 光栅接口，按目标矩形绘制。需管理堆内存、位图上传、缓存与取消。 | 核心和封装许可分开核查。可提取文字，但浏览器可选文本、视口变换、双文档同步和标注叠层需桥接。 |
| [MuPDF.js](https://github.com/ArtifexSoftware/mupdf.js) | C 引擎编译到 WASM，页面按矩阵输出 pixmap。可移到独立线程，管理对象释放与图像传输。 | 提供结构化文本和注释。复用阅读器交互需做坐标适配。AGPL 或商业授权条件需要评估。 |
| [Poppler](https://poppler.freedesktop.org/)、[Okular](https://okular.kde.org/build-it/)、[Evince](https://github.com/GNOME/evince) | 桌面后端生成页面位图，查看器负责缩放、异步任务和缓存。 | 有查找和选择能力。移入 Electron 涉及原生依赖、进程通信、平台构建和 GPL 系列许可核查。 |
| [SumatraPDF](https://github.com/sumatrapdfreader/sumatrapdf) | Windows 查看器使用 MuPDF 等原生后端，按视图管理页面缓存。 | 独立桌面程序的滚动及缩放可作参考。要与宿主共用划词和笔记，需要跨进程映射，另核对 GPL 及各后端许可。 |
| [Nutrient / PSPDFKit](https://www.nutrient.io/sdk/web/)、[Foxit](https://developers.foxit.com/documents/development-guide/pdf-sdk-web/features/annotation/overview.html)、[Apryse](https://docs.apryse.com/web/guides/get-started) | 商业 Web 查看器提供缩放、选择与注释接口。工作线程、WASM 资源、服务端处理能力按产品和部署方式而异。 | 需核实离线许可和双实例成本，重接引用定位、深色滤镜、公式热区和笔记。未对这些产品跑本机基准。 |
| [Zotero Reader](https://github.com/zotero/reader) | 在 PDF.js 基础上实现文献阅读、选择和标注。 | 可参考 PDF 坐标与应用层标注的分工。直接集成其 UI 会引入第二套状态和许可审查。 |

## 本机测量

Windows、RX 590、D3D11、60 Hz、Edge、2560×1350、DPR 1，样本 AN4908 v1。原版 3.5 秒程序滚动时，原文、译文、dual 的平均帧间隔分别为 17.2、17.6、19.0 ms。dual 最大间隔 133.3 ms，4 个长任务。分屏全量 46 个画布用时 2786 ms，与下文首屏计时不同。

更新后，在 1.2 秒准备时间后滚动 3.5 秒。原文、译文、dual、同步分屏和独立分屏的帧间隔 P95 均约 16.8 ms，未记录到长任务。每帧采样视口中心所在页是否有画布，五组均未见空缺。此检查不能证明所有位置或冷启动瞬间都清晰。预览由独立 Worker 使用同一份 PDF 的受限副本绘制，最长边 480 像素，最多 28 页。大于 16 MiB 或 Worker 不可用时只走主视图队列。缩放暂停预览，截图直接重绘 PDF 选区。

每个视图五轮，每轮十次 CDP 滚轮输入。手势帧间隔 P95 为 16.8 ms，最大处理耗时 0.7 ms，锚点偏差小于 0.4 CSS 像素。提交至测试页画布替换后下一动画帧的 P95 约 41–80 ms。事件时间戳到 DOM 分派的 P95 在部分场景约 49 ms，超过拟定的 33.4 ms 反馈目标。动画回调不代表显示器实际呈现时间。

## 候选引擎隔离对比

同一 Edge 进程分别开新页面，本地读取 AN4908 v1 dual 第 8 页，输出 2528×1788。准备阶段包含模块加载及文档、页打开，首次绘制包含引擎惰性准备。暖绘取同一页后五次的中位数。计入必要的像素转换、写入 canvas 和单点回读。单位为毫秒。

| 引擎 | 准备 | 首次绘制 | 暖绘中位数 |
| --- | ---: | ---: | ---: |
| PDF.js 6.3.289 | 116.4 | 361.5 | 19.6 |
| @embedpdf/pdfium 2.15.1 | 118.8 | 102.0 | 19.6 |
| MuPDF.js 1.28.6 | 68.3 | 139.1 | 36.9 |

PDFium 和 MuPDF.js 在本次单页冷绘中较快。MuPDF 路径包含 JS RGB 到 RGBA 转换。只测了画布，未计入重建文字层、交互、双文档峰值内存和授权成本。当前最明显的超标发生在事件进入页面之前。单页样本不足以支持替换生产引擎。后续应对大扫描件和密集矢量页重复测量。

## 复现

独立测试环境提供 Playwright、Sharp、Edge 和 AN4908 样本目录。设置 DPR_BROWSER 为浏览器路径，DPR_PAPER 指向包含同名原文及 .translations/v1 的目录，DPR_OUTPUT 指向证据目录。运行 `node scripts/reader-interaction.mjs` 校验截图，设置 SCROLL=1 测滚动，或 PERF=1 测连续缩放。固定 BENCH_W=2560、BENCH_H=1350。服务仅监听回环地址，截图请求由测试用接收端校验。
