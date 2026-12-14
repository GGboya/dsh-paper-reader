# 论文伴读演示 · 从回答回到论文

录制基于 dsh-paper-reader v1.20.0 与 DeepSeek Harness 0.3.0-rc.1。中英文 README 共用一段 12 秒的无声循环，演示在中文视图核对实验数据。

## 回放素材

- 使用隔离的 dsh profile 和文献库，只放 [MapReduce 论文](https://research.google/pubs/mapreduce-simplified-data-processing-on-large-clusters/)和已有译本。关闭真实账号与外部模型调用，画面中只保留演示会话。
- 本地回放此前排序实验的中文回答。回放适配器让 dsh 调用当前版本的 `search_paper` 检索 `1283 seconds`，把检索返回的第 10 页引文标记放在数值旁，保留回答原句并加粗数字。画面中的耗时、用量和模型名称来自回放环境。
- 在 Chrome 中记录实际的应用状态。小书本、预览框、译句高亮和返回箭头均由插件生成。后期加入标题、指针、点击反馈和局部放大，方便在 README 中阅读。

## 分镜

| 时间 | 镜头 | 验收 |
| --- | --- | --- |
| 0–1.5 秒 | 放大回答中关于排序耗时的结论 | 首帧同时能看到 1283 秒、44% 和小书本 |
| 1.5–4.6 秒 | 从第 9 页图 3 悬停到小书本，放大预览 | 预览显示第 10 页的中文句子，PDF 仍在第 9 页 |
| 4.6–7.4 秒 | 点击引文，放大中文第 5.4 节 | 临时高亮包含同一组数值，阅读语言不变 |
| 7.4–10.5 秒 | 指针移向页码旁的返回箭头并点击 | 回到第 9 页图 3，原来的缩放比例不变 |
| 10.5–12 秒 | 镜头重新落到回答 | 首尾衔接，不出现黑帧或加载占位 |

## 导出与复核

- `docs/demo.gif` 为 1120 × 723、12 fps 采样、无限循环。用 gifski 合并重复帧，保留各镜头的停留时间。
- `docs/demo.mp4` 为 1440 × 930、30 fps、H.264、yuv420p，启用 faststart。两份文件都从无损帧导出。
- `docs/screenshot-default.png` 和 `docs/screenshot-reading.png` 是同一隔离环境的默认工作区与完整伴读视图，分辨率为 1480 × 908。
- 解码检查 GIF 和 MP4 的开场、预览、定位、返回与循环接缝。检查桌面与手机宽度下的两份 README，确认数字、章节和译句清晰，画面不含个人目录、凭据或私人会话。

从各自帧率的 PNG 序列导出时可用以下命令。

```bash
gifski --quality 86 --motion-quality 82 --lossy-quality 84 --fps 12 \
  --width 1120 --repeat 0 -o docs/demo.gif compact/*.png

ffmpeg -framerate 30 -i frames/f%04d.png -c:v libx264 -crf 22 \
  -preset slow -pix_fmt yuv420p -movflags +faststart -an docs/demo.mp4
```
