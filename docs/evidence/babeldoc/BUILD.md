# 在独立副本中构建可选 BabelDOC 引擎

[查看效果和已知限制](README.md) · [上游构建指南](https://github.com/funstory-ai/BabelDOC/blob/9db85baad07e55dfd896f7b55507f9099925c9dd/docs/DEVELOPMENT.md)

本分支的 Windows x64 驱动已内置完整三阶段构建，详见[引擎说明](../../../runtime/babeldoc-layout/README.md)。以下步骤供自行构建或其他平台使用。手动安装并测试不同版本时，请先设置 `DPR_BABELDOC_ENGINE=system`，避免内置引擎优先加载。

## 版本和来源

起点固定为 [BabelDOC v0.8.2](https://github.com/funstory-ai/BabelDOC/tree/9db85baad07e55dfd896f7b55507f9099925c9dd)，提交 `9db85baad07e55dfd896f7b55507f9099925c9dd`。三份补丁由 clolckliang 的逐阶段 Git 差异导出。只需克隆公开发行版，实验分支无需在线可用。

| 顺序 | 补丁 | 对应的源提交 | 应用后的 Git tree |
| --- | --- | --- | --- |
| 01 | [目录与页眉](patches/01-toc-headers.patch) | [#665](https://github.com/funstory-ai/BabelDOC/pull/665) 的 `e32b154` | `e6c73fff0eea9801ba17be70909720e6a739a4d7` |
| 02 | [封面和定义列表](patches/02-cover-definitions.patch) | `c593e9e` | `de95ab27b75afe6e3102d6e06e87e5d6f4df9e29` |
| 03 | [简体中文强调字体](patches/03-zh-emphasis.patch) | `f585598` | `3ef16ddec67d4f428b76477966a6580f2fd2d649` |

按顺序应用，可以在任意一步停止。02 使用 01 增加的 Rust 类型和布局逻辑。03 只涉及 Python 字体配置，可单独用于同版引擎，但表中第三行的校验值对应全部三份补丁。其他引擎版本请先人工检查差异。上游的版本号仍是 0.8.2，单看版本无法辨认本地构建。

## 1. 准备与校验

以下示例使用 Windows 上的 PowerShell 7.3+、Git、uv、Python 3.12、Rust 和 Visual Studio C++ 构建工具。上游 CI 使用 Rust 1.100.1。示例从本阅读器仓库根目录运行，在临时目录中新建独立副本，避免修改已有的 BabelDOC 仓库。

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true  # PowerShell 7.3+
$patchDir = (Resolve-Path 'docs/evidence/babeldoc/patches').Path
$build = Join-Path ([IO.Path]::GetTempPath()) ("babeldoc-" + [guid]::NewGuid())
$src = Join-Path $build 'source'
New-Item -ItemType Directory -Path $build | Out-Null
git clone --depth 1 --branch v0.8.2 https://github.com/funstory-ai/BabelDOC.git $src
if ((git -C $src rev-parse HEAD) -ne '9db85baad07e55dfd896f7b55507f9099925c9dd') {
    throw 'Unexpected BabelDOC base'
}
$trees = [ordered]@{
    '01-toc-headers.patch'       = 'e6c73fff0eea9801ba17be70909720e6a739a4d7'
    '02-cover-definitions.patch' = 'de95ab27b75afe6e3102d6e06e87e5d6f4df9e29'
    '03-zh-emphasis.patch'       = '3ef16ddec67d4f428b76477966a6580f2fd2d649'
}
foreach ($name in $trees.Keys) {
    $patch = Join-Path $patchDir $name
    git -C $src apply --check --index $patch
    git -C $src apply --index $patch
    if ((git -C $src write-tree) -ne $trees[$name]) {
        throw "Unexpected result for $name"
    }
}
git -C $src diff --cached --check
git -C $src diff --cached --stat
```

三步全部应用后，应看到 16 个文件变化，增加 2,623 行、删除 58 行。Git tree 校验覆盖源文件、生成的 Rust IR 和实验记录。包含的实验记录描述 02 当时的离线环境，构建无需复制其中提到的临时文件或测试数据。

## 2. 构建并在隔离环境验证

继续使用同一个 PowerShell 会话。首次下载 Rust 依赖和 Python 包需要网络。Windows 的 `freetype-sys` 可能找不到 `zlib.h`，这里从已锁定的 Cargo 依赖定位头文件。Linux 和 macOS 可跳过 MSVC 专用设置。

```powershell
Push-Location -LiteralPath $src
try {
    $env:RUSTUP_TOOLCHAIN = '1.100.1'
    rustup toolchain install 1.100.1 --profile minimal
    $manifest = Join-Path $src 'rust/Cargo.toml'
    cargo fetch --locked --manifest-path $manifest
    if ($IsWindows) {
        $metadata = cargo metadata --locked --format-version 1 --manifest-path $manifest |
            ConvertFrom-Json -Depth 100
        $zlib = $metadata.packages | Where-Object { $_.name -eq 'libz-sys' } |
            Select-Object -First 1
        $headers = Join-Path (Split-Path $zlib.manifest_path) 'src/zlib'
        if (!(Test-Path (Join-Path $headers 'zlib.h'))) { throw 'Missing zlib.h' }
        $env:CFLAGS_x86_64_pc_windows_msvc = "-I`"$headers`""
    }
    $tools = Join-Path $build 'tools'
    uv venv --python 3.12 $tools
    $bin = if ($IsWindows) { Join-Path $tools 'Scripts' } else { Join-Path $tools 'bin' }
    $python = Join-Path $bin 'python'
    if ($IsWindows) { $python += '.exe' }
    $env:PYO3_PYTHON = $python
    uv pip install --python $python 'maturin==1.15.0' ruff
    & $python -m compileall -q babeldoc
    & $python -m ruff check .
    cargo test --manifest-path $manifest --locked --workspace
    & $python -m maturin build --release --locked --interpreter $python --out "$build/wheels"
} finally {
    Pop-Location
}
$wheel = @(Get-ChildItem -LiteralPath "$build/wheels" -Filter 'babeldoc-*.whl')
if ($wheel.Count -ne 1) { throw 'Expected a single BabelDOC wheel' }
$wheelPath = $wheel[0].FullName
Get-FileHash -Algorithm SHA256 -LiteralPath $wheelPath
uv pip install --python $python $wheelPath 'bitstring<5'
& $python -c "import babeldoc.main, babeldoc._rust_il, pymupdf, onnxruntime"
& $python -c "from babeldoc.assets.embedding_assets_metadata import CN_FONT_FAMILY as f; print(f['script'][:4])"
& (Join-Path $bin 'babeldoc') --version
& (Join-Path $bin 'babeldoc') --help
```

完整补丁的前四个字体候选应为 Noto Sans Italic、Noto Sans Bold Italic、Source Han Sans CN Regular、Source Han Sans CN Bold。字形和表格须用真实译文核对。仅解析或跳过排版的运行无法检验这三处变化。

## 3. 可选接入阅读器与回滚

只在确实需要试用时执行。先停止正在进行的翻译并退出桌面端。确认当前插件的翻译环境已经可用，版本为 0.8.2，并保留该环境原来使用的 wheel。下方代码假设使用默认文献库和 Windows。自定义文献库请核对实际使用的环境，阅读器优先找文献库目录同级的 `.venv-pdf2zh`。

```powershell
$venv = Join-Path $HOME '.dsh-paper-reader/.venv-pdf2zh'
$readerPython = Join-Path $venv 'Scripts/python.exe'
$readerCli = Join-Path $venv 'Scripts/babeldoc.exe'
if (!(Test-Path -LiteralPath $readerPython)) { throw 'Check the reader environment path' }
& $readerCli --version
$backup = "$venv.backup-$([guid]::NewGuid())"
Copy-Item -LiteralPath $venv -Destination $backup -Recurse -ErrorAction Stop
Write-Output "Backup saved to $backup"
uv pip install --python $readerPython --reinstall --no-deps $wheelPath
& $readerCli --version
& $readerCli --help
```

重开阅读器，用「重新翻译」创建候选版本并保留原版本。这会调用已配置的翻译端点，可能产生费用。依次检查目录页、封面、术语表和“注意”段落。切回旧译文只切换阅读内容，不改变下一次翻译使用的引擎。

若要恢复原环境，先退出桌面端，在同一会话把试用环境移到另一个未占用的目录，再把备份恢复到原绝对路径。不要在备份路径直接运行虚拟环境。

```powershell
if (!(Test-Path -LiteralPath "$backup/Scripts/babeldoc.exe")) { throw 'Verify the backup first' }
$trial = "$venv.trial-$([guid]::NewGuid())"
Move-Item -LiteralPath $venv -Destination $trial -ErrorAction Stop
Move-Item -LiteralPath $backup -Destination $venv -ErrorAction Stop
& $readerCli --version
```

## 许可与分发

补丁来自 BabelDOC，按该项目的 [GNU AGPL v3](patches/LICENSE) 单独提供。上游源代码与贡献记录可从上述基线和 #665 查阅。阅读器本身的许可证与默认依赖不变。此目录不附带编译产物、第三方字体、模型或翻译端点配置。
