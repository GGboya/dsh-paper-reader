# 论文伴读演示 · 从原地翻译到查证

录制使用 dsh-paper-reader v1.20.0 和 DeepSeek Harness 0.3.0-rc.1。中英文 README 共用 26 秒无声循环。首尾都停在 [MapReduce 论文](https://research.google/pubs/mapreduce-simplified-data-processing-on-large-clusters/)第 10 页的英文版。

## 素材和操作

- 在隔离的 dsh profile 中打开 MapReduce 原文及已有译本，跳过引擎安装和翻译等待。演示不计翻译耗时。文献库内的其他条目用来演示归档。
- 本地回放排序实验的问答。回放适配器让 dsh 调用当前版本的 `search_paper` 检索 `1283 seconds`，将返回的第 10 页引文标记放到数值旁。模型名称、耗时和用量来自回放环境。
- 在 Chrome 中记录真实菜单、PDF、标注、专题拖拽和引用状态。后期加入章节标题、鼠标轨迹、拖动标签、点击反馈、语言切换过渡和局部放大，方便在 README 中辨认。

## 分镜

| 时间 | 操作 | 复核重点 |
| --- | --- | --- |
| 0–4.6 秒 | 顶栏「视图 → 中文」 | 第 5.4 节从英文切换到中文，图 4 仍在右侧 |
| 4.6–7.7 秒 | 选择「分屏」 | 左侧原文和右侧中文同时显示第 10 页 |
| 7.7–12.7 秒 | 在中文摘要中划词，点黄色色点，打开笔记 | 摘要和笔记列表中出现同一条高亮 |
| 12.7–17.6 秒 | 从「待读」拖动 Lost in the Middle 到「自然语言处理 → 长文本」 | 子专题展开，论文出现在目标列表 |
| 17.6–21.5 秒 | 在第 9 页图 3 旁悬停回答里的小书本 | 预览第 10 页中文引文，阅读位置保持不变 |
| 21.5–24 秒 | 点击小书本 | 临时高亮第 5.4 节中的 1283 秒和 44% |
| 24–26 秒 | 点击页码旁的返回箭头 | 回到图 3，循环衔接开场画面 |

## 导出与复核

用同一时间线分别生成 12 fps 和 30 fps 的无损帧序列。GIF 宽 1120 像素，允许合并静止帧。MP4 为 1440 × 930 的 H.264 视频。解码检查菜单、标注、专题归档、中文出处、返回和循环接缝。在桌面和手机宽度下检查两份 README 的显示及链接。

```bash
gifski --quality 82 --motion-quality 76 --lossy-quality 74 --fps 12 \
  --width 1120 --repeat 0 -o docs/demo.gif tourframes/*.png

ffmpeg -framerate 30 -i tourmovie/f%04d.png -c:v libx264 -crf 20 \
  -preset medium -pix_fmt yuv420p -movflags +faststart -an docs/demo.mp4
```
