# BabelDOC experimental layout · f585598

Windows x64 下，阅读器默认在每个翻译任务的独立临时目录加载通过 SHA-256 校验的 BabelDOC。使用插件托管的 `.venv-pdf2zh`，需要常规 x64 CPython 3.11–3.14 和 BabelDOC 0.8.2 的依赖。新安装优先选择 3.11–3.13。不会覆盖环境里已安装的引擎。其他平台、不兼容的环境或载入失败时沿用现有引擎。

翻译日志的首个 driver 事件中，`layout-f585598` 表示内置构建，`system` 表示使用环境中的版本。要关闭内置引擎，在启动宿主前设置 `DPR_BABELDOC_ENGINE=system` 并重启。若环境中已手工安装实验版本，此开关仍会使用该环境中的版本。

## Source and license

BabelDOC 0.8.2 by funstory-ai and contributors, modified by clolckliang on 2026-12-29. The bundled engine is licensed separately under [AGPL-3.0](LICENSE). The reader invokes it in a separate Python process.

- [Corresponding source](babeldoc-f585598.tar.gz) from commit `f585598a8107c420640bc13f303507995fde5d3e`, excluding documentation images. Includes Rust and Python sources, build manifests and lockfiles.
- [Build instructions](../../docs/evidence/babeldoc/BUILD.md) and [changes and examples](../../docs/evidence/babeldoc/README.md). For the bundled source, extract the archive and start at the build step. All three patches are already applied.
- Windows wheel SHA-256 `533cfd7827730884f0d3daea7d600a0e2556bf40ff73e0d2ecb2ff0f62fff611`.

To opt out of the bundled engine, set `DPR_BABELDOC_ENGINE=system` before starting the host. Existing PDFs remain unchanged until you retranslate them.
