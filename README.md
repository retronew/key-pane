# KeyPane

**KeyPane** 是一款面向 **Matrix Lab / AMK 协议**带屏客制化键盘的现代浏览器端屏幕动画工作台。基于 **WebHID** 免驱动直连键盘闪存，集成 **Rust WebAssembly + Web Worker** 4 阶段智能瘦身内核与 Liquid Glass 液态玻璃交互界面。

## 核心特性

- **WebHID 免驱动直连 & 自动连回**
  - 完整兼容 AMK 屏幕协议（`0xFD` 文件系统、`0xFE` Vial XZ 配置自动识别屏幕规格与辅助屏）。
  - 记住上次连接的设备，支持刷新页面静默连回与重新插拔 USB 热插拔自动重连。
  - 传输期间自动暂停键盘屏幕刷帧以减少 SPI Flash 总线竞争，并提供实测校准的速率与预计剩余时间（ETA）。
- **直观画布编辑与 1:1 真实物理像素预览**
  - 支持拖入 GIF、MP4/WebM 短视频、PNG/JPG/WebP 图片、`.CRS` 与 `.MXA/.MXAL` 归档。
  - 画布支持四角等比缩放、四边单轴调整、顶柄旋转与磁吸对齐辅助线，自动切换高对比棋盘格底纹。
  - 时间轴进度条直接拖动蓝柄裁剪起止帧；支持按显示器 DPR 换算的 **1:1 真实物理像素**实机输出预览。
- **Rust WebAssembly 后台 Worker 智能瘦身引擎**
  - 7 KB 无依赖 `#![no_std]` Rust Wasm 内核运行在独立 Web Worker 线程，调参不卡主线程：
    1. **自动循环周期检测**：识别隐藏的 2×/3×/4× 重复循环并无损裁成单周期；
    2. **抗噪分块感知差异**：过滤压缩抖动噪点同时保护局部微动细节；
    3. **$O(N)$ 增量累积失真关键帧求解**：支持一键设定 `512K / 256K / 128K` 目标体积上限；
    4. **Wasm 加速 Floyd-Steinberg RGB565 抖动编码**。
- **键盘闪存图库 & 本地收藏库 SHA-256 哈希去重**
  - 支持极速扫封面（单句柄仅读第 0 帧）、加载全部动图实时播放、一键智能优化对比后先删旧再原名替换写入。
  - 读取的闪存动画自动按 **SHA-256 内容哈希去重**转存至本地 IndexedDB 收藏库，支持导出标准 GIF 与 `.mxa/.mxal` 备份包。

## 技术栈

- **前端**：Vite+ (`vp`) · React 19 · TypeScript · Tailwind CSS v4 · `@ui-sdk/react` · Liquid Glass (WebGL2 + Three.js)
- **核心算法**：Rust (`wasm32-unknown-unknown`, `#![no_std]`) + Web Worker
- **协议与存储**：WebHID API · `xz-decompress` · `gifenc` · IndexedDB

## 本地开发与构建

```bash
pnpm install
pnpm dev
```

常用命令：

```bash
pnpm lint        # 代码与类型检查
pnpm build       # 生产构建（tsc -b && vp build）
pnpm build:wasm  # 重新编译 Rust WebAssembly 内核（需要 rustup target add wasm32-unknown-unknown）
```

> 部署到 Vercel 时无需云端安装 Rust 工具链，仓库内已包含预编译好的 Wasm 模块（`src/lib/wasm/matrixOptimizerWasm.ts`），直接导入仓库即可自动构建上线。

## 浏览器兼容性

WebHID 仅在安全上下文（`https://` 或 `http://localhost`）下可用，请使用最新版 **Chrome**、**Edge** 或其他 Chromium 内核桌面浏览器。
