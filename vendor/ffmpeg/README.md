# 随插件分发的 FFmpeg

## 这是什么

`ffmpeg.exe` 是随本插件一起分发的 FFmpeg 可执行文件，用于在服务端把渲染出的 PNG 序列合成为 MP4。它放在这里是为了方便分发：使用者不需要自己安装 FFmpeg。

## 许可证（重要）

这个构建启用了 `--enable-gpl`（因为包含 libx264 等 GPL 组件），因此**整个二进制按 GNU General Public License v3 分发**，而不是 LGPL。

分发本插件时你应当：

1. 附带 GPLv3 许可证全文（见同目录 `LICENSE`）。
2. 提供对应源代码的获取方式——FFmpeg 源码见 <https://ffmpeg.org/download.html>。
3. 如果修改了 FFmpeg，需要一并提供修改后的源码。

本插件本身与 FFmpeg 是**独立的两个程序**：插件通过命令行调用这个可执行文件，不链接其库。插件代码不因随附该二进制而受 GPL 约束，但该二进制自身的分发必须遵守 GPL。

## 如果你不想分发 GPL 二进制

- 删除本目录，让使用者自备 FFmpeg（插件会去 `D3D_FFMPEG_PATH` 和 PATH 里找）。
- 或换一个 LGPL 构建（不含 `--enable-gpl`、不含 libx264）；插件在缺少 libx264 时会自动退到其他 H.264 编码器。

移除本目录不会破坏功能，只是使用者需要自己准备。

## 如何更新

```sh
node tools/refresh-ffmpeg.mjs
```
