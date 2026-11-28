# MathScrap

MathScrap 是一张连续的牛皮纸。笔迹和公式直接写在纸上，没有卡片，也没有贴在空白纸上的大块说明。右下角的坐标系把这张纸上能画的式子画进同一套坐标轴，并尽量推出交点、未知量和几何量。

MathScrap is one continuous sheet of kraft paper. Ink and formulas sit on the paper itself. There are no cards, and the blank sheet does not carry a large instruction panel. The coordinate button in the corner draws every plottable formula on that sheet onto one set of axes, and derives intersections, unknowns, and geometric quantities when it can.

计算在本机完成：浏览器或系统 WebView 里的 Rust/WebAssembly（`crates/mathcore`），手写公式在 Windows 桌面默认走 Rust 原生推理（`crates/comer-native`，见下），网页/移动端走随包的 CoMER INT8 ONNX（onnxruntime-web）。界面有简体中文和 English。许可证是 Apache-2.0。

Computation stays on the device: Rust compiled to WebAssembly (`crates/mathcore`) inside the browser or the system WebView; handwritten formulas run through the Rust-native pipeline by default on the Windows desktop (`crates/comer-native`, see below), and through the bundled CoMER INT8 ONNX models via onnxruntime-web on web and mobile. The interface is Simplified Chinese and English. The license is Apache-2.0.

仓库没有附带截图；占位说明：窗口是一张牛皮纸底色的书写面，右下角是半透明的坐标系小窗。（The repository ships no screenshot. Placeholder: the window is a kraft-colored writing sheet with a translucent coordinate plot in the corner.）

## 功能 Features

- 笔、荧光笔、橡皮；手写公式点击后识别，写成可编辑的 LaTeX 式子。
- Pen, marker, eraser; handwriting is recognized on demand and becomes editable LaTeX formulas.
- 坐标系：把可绘制的式子画进一套轴，自动求交点、解未知数，支持平面与空间。
- Coordinates: one set of axes for all plottable formulas, intersections and unknowns derived, plane and space.
- 数学引擎是 `crates/mathcore`（Rust → WASM）：对数语义、解三角形（含 X(91)/X(92)）、逐条作图，详见下文与 `npm run smoke`。
- The math engine is `crates/mathcore` (Rust → WASM): logarithm semantics, triangle solving (including X(91)/X(92)), per-formula plots; see below and `npm run smoke`.
- 手写墨迹分类（text/formula gate）在 Windows 桌面由 Rust 提供，与前端 TS 版逐例对齐。
- The ink gate (text/formula classification) runs in Rust on the Windows desktop, aligned case-for-case with the frontend TS gate.
- MCP 工具（`page_read`、`solve_analyze` 等）与可选的 AI 接口（OpenAI 兼容 / Anthropic / 本机 Ollama）。
- MCP tools (`page_read`, `solve_analyze`, and the rest) and an optional AI endpoint (OpenAI-compatible / Anthropic / local Ollama).
- 纸面导出/导入一页 JSON（`mathscrap.sheet`），文件只有字符串和数字。
- Sheet export/import as one JSON file (`mathscrap.sheet`); strings and numbers only.

## 原生 Rust OCR / Native Rust OCR

Windows 桌面包默认编译 cargo feature `native-ocr`：CoMER（ECCV 2022）的 INT8 ONNX 由静态链接的 ONNX Runtime 在本进程推理，CPU 执行。DirectML/d3d12/dxgi/dxcore 四个图形栈 DLL 在 `src-tauri/build.rs` 里是 `/DELAYLOAD` 延迟导入，`crates/comer-native/src/dml_probe.rs` 在会话加载时记录实际注册的 execution provider；CPU 推理路径从不加载这些 DLL，旧系统缺它们不影响启动与推理（`scripts/check-exe-imports.mjs` 检查导入表：无任何 `onnxruntime*.dll`，图形栈只允许出现在延迟导入表）。

The Windows desktop package compiles the cargo feature `native-ocr` by default: the CoMER (ECCV 2022) INT8 ONNX models run in-process on a statically linked ONNX Runtime, CPU execution. The four graphics-stack DLLs (DirectML/d3d12/dxgi/dxcore) are `/DELAYLOAD` imports wired in `src-tauri/build.rs`, and `crates/comer-native/src/dml_probe.rs` records which execution provider actually registered at session load; the CPU inference path never loads them, so older Windows installs without these DLLs start and infer fine (`scripts/check-exe-imports.mjs` verifies the import tables: no `onnxruntime*.dll` anywhere, graphics stack delay-load only).

模型（`public/models/comer/` 的 encoder/decoder/vocab）作为 Tauri bundle resources 装进安装目录（`tauri.windows.conf.json`），**随安装包内置，运行时不做任何下载**，也不访问公共 CDN。Windows 包里 dist 的重复模型副本在打包时剔除，WASM 回退经 `ocr_native_model_bytes` 命令读同一份资源（原始字节 IPC、文件名白名单）。网页与移动构建不剔除、不合并该平台配置，行为不变。

The models (`public/models/comer/`: encoder/decoder/vocab) ship as Tauri bundle resources into the install directory (`tauri.windows.conf.json`) — **bundled with the installer, no runtime downloads**, no public CDN. The duplicated dist copy is stripped from the Windows package; the WASM fallback reads the same bundled files through the `ocr_native_model_bytes` command (raw-byte IPC, filename allowlist). Web and mobile builds strip nothing and never merge that platform config.

失败即回退：探测（`ocr_native_available`，整会话缓存）或识别失败时静默退回 onnxruntime-web，本次请求照常返回。墨迹分类（classifyInk）同样有 Rust 版（`ocr_classify_ink`），与 TS gate 逐例对齐（`npm run test:gate-parity`，223 用例）。

Failure falls back: a failed probe (`ocr_native_available`, cached per session) or a failed recognition quietly drops to onnxruntime-web and the request still returns. The ink gate (classifyInk) has a Rust implementation too (`ocr_classify_ink`), aligned case-for-case with the TS gate (`npm run test:gate-parity`, 223 cases).

其他平台现状：`src-tauri/tauri.macos.conf.json` 和 `src-tauri/tauri.linux.conf.json` 是同一组资源映射的脚手架，目前没有对应的打包脚本或 CI 打包作业；`.github/workflows/native-ocr-desktop-matrix.yml` 是手动触发的 macOS/Linux 检查，写好后还没有实际运行过。iOS/Android 维持 WASM 路径（feature 不开）。 parity 汇总见 [PURE-RUST-FINAL.md](./PURE-RUST-FINAL.md)。

Other platforms: `src-tauri/tauri.macos.conf.json` and `src-tauri/tauri.linux.conf.json` are scaffolding for the same resource mapping; there is no matching packaging script or CI packaging job yet, and `.github/workflows/native-ocr-desktop-matrix.yml` is a manual macOS/Linux check that has not actually run since it was written. iOS/Android keep the WASM path (feature off). The parity summary lives in [PURE-RUST-FINAL.md](./PURE-RUST-FINAL.md).

## 安装 / Install

Windows 产物在 `packaging/out/`：NSIS 安装程序 `MathScrap-<版本>-windows-x64-unsigned-setup.exe` 与便携版 zip（`mathscrap.exe` 加 `models/comer/` 模型文件）。默认不签名（SmartScreen 会提示）；可选签名用环境变量 `WINDOWS_CERTIFICATE` 与 `WINDOWS_CERTIFICATE_PASSWORD`，脚本不打印它们。轮 6 实测体积（见 [PURE-RUST-FINAL.md](./PURE-RUST-FINAL.md)）：NSIS 19,161,795 B（18.27 MiB）、便携 zip 21,546,589 B（20.55 MiB）。

Windows artifacts land in `packaging/out/`: the NSIS installer `MathScrap-<version>-windows-x64-unsigned-setup.exe` and a portable zip (`mathscrap.exe` plus the `models/comer/` files). Unsigned by default (SmartScreen warns); optional signing reads `WINDOWS_CERTIFICATE` and `WINDOWS_CERTIFICATE_PASSWORD` only, and the scripts never print them. Measured in round 6 (see [PURE-RUST-FINAL.md](./PURE-RUST-FINAL.md)): NSIS 19,161,795 B (18.27 MiB), portable zip 21,546,589 B (20.55 MiB).

最低系统要求：Windows 10 1803 起（WebView2 的地板版本）或 Windows 11，且已装有 WebView2（安装包不带 WebView2 下载器）。exe 的普通导入表含 `MSVCP140.dll`/`MSVCP140_1.dll`（VC++ 2015-2022 运行时）：Windows 11 内置，Windows 10 需要装 VC++ redistributable；裸 Win10 1803 未在真机验证过。DirectML 系 DLL 缺失不是问题（延迟导入，CPU 路径不加载）。

Minimum system: Windows 10 1803 or later (the WebView2 floor) or Windows 11, with WebView2 already installed (the installer bundles no WebView2 downloader). The exe's normal import table contains `MSVCP140.dll`/`MSVCP140_1.dll` (the VC++ 2015-2022 runtime): in-box on Windows 11, and on Windows 10 the VC++ redistributable is required; a bare Windows 10 1803 box has not been verified on real hardware. Missing DirectML-family DLLs are not a problem (delay-load only; the CPU path never loads them).

Android（`npm run pack:android`）是 debug 签名的侧载 APK；正式签名要已有 keystore（`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`、`ANDROID_KEY_BASE64`）。iOS（`npm run pack:ios`，仅 macOS + Xcode）最低 iOS 15.0（arm64）；未签名 IPA 只能 TrollStore 或越狱安装，正式分发要 Apple 证书与描述文件（`IOS_CERTIFICATE`、`IOS_CERTIFICATE_PASSWORD`、`IOS_MOBILE_PROVISION` 或 `APPLE_API_*`）。这两条路径本仓库未在真机安装验证过。详见 [docs/release-check.md](./docs/release-check.md)。

Android (`npm run pack:android`) is a debug-signed sideload APK; a release signature needs an existing keystore (`ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`, `ANDROID_KEY_BASE64`). iOS (`npm run pack:ios`, macOS with Xcode only) targets iOS 15.0+ (arm64); the unsigned IPA installs only through TrollStore or a jailbroken device, and distribution needs Apple certificates and profiles (`IOS_CERTIFICATE`, `IOS_CERTIFICATE_PASSWORD`, `IOS_MOBILE_PROVISION`, or `APPLE_API_*`). Neither path has been device-verified from this repository. See [docs/release-check.md](./docs/release-check.md).

## 从源码构建 / Build from source

- Node.js 22（CI 口径，`.github/workflows/*.yml`）。 / Node.js 22 (what CI uses).
- 只改页面不需要 Rust：仓库带有编译好的 `src/wasm/pkg`。改了 `crates/mathcore` 才需要 Rust 1.90.0（`rust-toolchain.toml` 固定）和 wasm-pack，然后 `npm run build:wasm`。 / Page-only changes need no Rust: a built `src/wasm/pkg` is in the repository. Rust 1.90.0 (pinned in `rust-toolchain.toml`) and wasm-pack are needed only for `crates/mathcore`, then `npm run build:wasm`.
- Windows 打包需要 VS C++ 生成工具（MSVC）与 Rust 的 `x86_64-pc-windows-msvc` 目标；运行安装包需要 WebView2。 / Windows packaging needs the VS C++ build tools (MSVC) and the `x86_64-pc-windows-msvc` Rust target; running the installed app needs WebView2.
- cargo feature：`native-ocr`（src-tauri 壳，Windows 打包默认开）；`crates/comer-native` 另有 `ort`（静态 ONNX Runtime）、`tract`（纯 Rust 备选引擎）、`load-dynamic`（移动端动态加载）。 / cargo features: `native-ocr` (the src-tauri shell; on by default for Windows packaging); `crates/comer-native` also has `ort` (static ONNX Runtime), `tract` (pure-Rust alternative engine), and `load-dynamic` (runtime-dylib mode for mobile).

```bash
npm install
npm run dev          # http://127.0.0.1:47321
npm run preview      # 生产构建预览 :47322
npm run build        # tsc -b && vite build → dist/
npm run build:wasm   # 仅改 crates/mathcore 之后需要
npm run pack:windows # NSIS 安装程序 + 便携 zip（默认 --features native-ocr）
npm run pack:web     # dist/ + verify-packaged-dist.mjs
```

## 纸面、公式和坐标系

## The sheet, formulas, and coordinates

打开是一张空白牛皮纸。应用名只出现在窗口标题和「… / More」菜单里。

The app opens on a blank kraft sheet. The name MathScrap appears in the window title and in the More menu.

- 笔、荧光笔、橡皮直接画在纸上。双击纸面、按 `/`，或点 Σ 再点纸面，就在该处写式子。Enter 写上，Esc 放弃。
- Draw with the pen, marker, or eraser. Double-click the paper, press `/`, or choose Σ and click, to write a formula there. Enter commits it. Esc discards it.
- 选择工具（V）拖动式子。手指在检测到手写笔之后负责平移和缩放。
- The select tool (V) drags a formula. After a stylus is detected, a finger pans and zooms.
- 右下角「坐标系 / Coordinates」把能画的式子画进同一套轴，图是半透明的小窗。点「详情 / Details」才展开式子列表和推导。
- Coordinates draws the plottable formulas on one set of axes, in a small translucent window. Details is what expands the formula list and the derivations.
- 同名未知数一起解。只写条件的行归到它前面的式子。平面和空间可以切换。缩放过的视野不会被新式子重置。
- Unknowns that share a name are solved together. A condition-only line belongs with the formula before it. Plane and space can be switched. A zoomed view is not reset by a new formula.
- 「…」里可以把示例写到纸上，也可以导出或导入一页 JSON（`mathscrap.sheet`）。文件里只有笔迹、式子和字条的字符串与数字，导入不会执行代码，也不会改写式子的文字。
- More can write the examples onto the sheet, and can export or import one JSON sheet (`mathscrap.sheet`). The file holds only strings and numbers for ink, formulas, and notes. Import does not execute the file and does not rewrite formula text.

纸面保存在本机 `localStorage` 键 `mathscrap.doc.v2`。第一次打开是空白纸。

The sheet is stored locally under the `localStorage` key `mathscrap.doc.v2`. The first open is a blank sheet.

## 对数 / Logarithms

`ln` 是自然对数。单独的 `log` 和 `lg` 是常用对数，底数是 10。这三项不会被改成别的底。

`ln` is the natural logarithm. A unary `log` and `lg` are common logarithms, base 10. Those three are not silently given another base.

显式底数用这些写法，它们求的是同一个值：

Explicit bases use the forms below. They evaluate to the same value:

```
log_2(8)    log_{2}(8)    log₂(8)    log2(8)    log(2, 8)
```

`log(2)` 和 `log 2` 仍是 log₁₀(2)，不是以 2 为底。`lg` 不接受粘在后面的底数：`lg2(3)` 是 lg(2)·3。底数必须大于 0 且不等于 1，真数必须大于 0；否则实数结果是空的，图上不画穿过间断或渐近线的假线段。

`log(2)` and `log 2` stay log₁₀(2). They are not “base 2”. `lg` does not take a base glued to the name: `lg2(3)` is lg(2)·3. The base must be greater than 0 and not 1, and the argument must be greater than 0. Otherwise there is no real value, and the plot does not draw a fake segment across a gap or an asymptote.

解三角形时还会给出 X(91) 和 X(92)，分别是 X(47) 和 X(48) 的等角共轭。直角三角形里没有 X(92)。

Solving a triangle also reports X(91) and X(92), the isogonal conjugates of X(47) and X(48). A right triangle has no X(92).

## 语言 / Language

浏览器语言以 `zh` 开头时，界面初始是简体中文，否则是 English。右上角「… / More」里有一组紧凑的「中文 / EN」，选择写在 `mathscrap.lang`，下次打开仍用这个选择。空白纸上没有语言卡片。

If the browser language starts with `zh`, the interface starts in Simplified Chinese. Otherwise it starts in English. More contains a compact 中文 / EN control. The choice is stored in `mathscrap.lang` and is used again next time. The blank sheet has no language card.

切换语言会改按钮、菜单、对话框、占位符、提示、状态、面向人的错误，以及详情里的标题、分组和已收录的几何理由。不会翻译或改写公式、点名、已经写在纸上的内容、导入的纸，也不会改 MCP 工具名（`page_read`、`solve_analyze` 等）。计算引擎和 MCP 返回的原文仍是中文；只有屏幕上的显示会换成英文。个别较长的 Rust 句子还没有收录，英文模式下会仍以中文出现，详情底部有一句说明。

Switching language changes buttons, menus, dialogs, placeholders, hints, status text, user-facing errors, and the titles, groups, and listed geometry reasons in the details. It does not translate or rewrite formulas, point names, anything already on the sheet, or an imported sheet, and it does not change MCP tool names (`page_read`, `solve_analyze`, and the rest). The compute engine and MCP still return the original Chinese wording. Only the screen shows English. A few longer Rust sentences are not in the glossary and still appear in Chinese in English mode. The details panel says so at the bottom.

## 手写 / Handwriting

手写识别要点一下才开始：按 R，或点工具条上的识别。抬笔不会自动识别。先判断像不像算式。普通句子留在纸上，不送进公式模型。像算式才走本机 CoMER。置信度够就写成公式并更新角落的图，纸上没有确认条。设置里可以打开“写完稍停再认”。

Handwriting is recognized only when you ask: press R, or use the recognize button. Lifting the pen does not recognize it. A text gate decides whether it looks like a formula. Ordinary writing stays on the paper and is not sent to the formula model. Formula-like ink goes to the local CoMER model. A confident reading is written as a formula and the corner plot updates. There is no confirmation strip. Settings can turn on recognition after a short pause.

模型是 CoMER（ECCV 2022）的 INT8 ONNX，权重由 [ink-on](https://github.com/kimseungdae/ink-on) 以 Apache-2.0 分发。它能读一些清楚的短式，不能当作任意手写的完整识别器：认不出就保持笔迹，不会用 `y = x` 充数。单独的 `sigma` 是符号，求和与积分留在纸上，不因此打开坐标系。

The model is CoMER (ECCV 2022) INT8 ONNX. The weights are distributed by [ink-on](https://github.com/kimseungdae/ink-on) under Apache-2.0. It can read some clear short formulas. It is not a complete recognizer for arbitrary handwriting: a miss leaves the ink, and it does not substitute `y = x`. A lone `sigma` is the symbol. Sums and integrals stay on the paper and do not open the coordinate view by themselves.

模型把单独的 σ 读成 `0`、`Y` 或 `u`，而且笔迹本身像 σ 时，才改写成 `sigma`。公式、闭合的 0、u 形的碗和 Y 的分叉不会被改。求和号上下的两道横杠不当成字母上的箭头。

A lone σ that the model reads as `0`, `Y`, or `u` is rewritten to `sigma` only when the ink itself looks like σ. A formula, a closed 0, a u-shaped bowl, and a Y fork are left alone. The two bars of a summation are not treated as an arrow over a letter.

| 文件 File | 内容 / Contents |
| --- | --- |
| `public/models/comer/encoder_int8.onnx` | 编码器，约 3.4 MB。 / Encoder, about 3.4 MB. |
| `public/models/comer/decoder_int8.onnx` | 解码器，约 4.0 MB。 / Decoder, about 4.0 MB. |
| `public/models/comer/decoder_int8_compat.onnx` | 非 SIMD 回退解码器（Windows 精简包剔除）。 / The non-SIMD fallback decoder (stripped from the Windows package). |
| `public/models/comer/vocab.json` | 词表。 / Vocabulary. |
| `dist/ort/ort-wasm-simd-threaded.wasm` | 构建时从 onnxruntime-web 复制。运行时不再访问 node_modules 或公共 CDN。 / Copied from onnxruntime-web at build time. Runtime does not read node_modules or a public CDN. |

模型字节的 SHA-256 记在 `scripts/ocr-model-pins.json`，`npx tsx scripts/ocr-real-smoke.ts` 的哈希门与打包前校验（`scripts/verify-packaged-dist.mjs`）都会核对。

The model bytes' SHA-256 values live in `scripts/ocr-model-pins.json`; the hash gate in `npx tsx scripts/ocr-real-smoke.ts` and the pre-packaging verification (`scripts/verify-packaged-dist.mjs`) both check them.

## AI 和 MCP / AI and MCP

这两条路是分开的。

These are two separate paths.

设置里的 AI 接口是你自己的 OpenAI 兼容接口、Anthropic 或本机 Ollama。地址、模型名和密钥只在这台浏览器的 `mathscrap.ai.v1`。请求只发往你填的地址。密钥不进日志，也不交给 MCP。Base URL 或模型名还空着时，「测试连接」不会发请求。

The AI endpoint in Settings is your own OpenAI-compatible endpoint, Anthropic, or a local Ollama. The address, model name, and key stay in this browser under `mathscrap.ai.v1`. Requests go only to the address you entered. The key is not logged and is not given to MCP. Test connection sends nothing while the base URL or model name is still empty.

「帮我推一步 / Suggest a next step」把纸上的公式和你的一句请求发给那个模型。数值和几何仍由页面里的 Rust 工具计算。模型若不会函数调用，可以只返回 `{"add":["…"],"analyze":true,"note":"…"}`。

Suggest a next step sends the formulas on the sheet and one request to that model. Numbers and geometry are still computed by the Rust tools in the page. If the model cannot call tools, it may return only `{"add":["…"],"analyze":true,"note":"…"}`.

MCP 不保存密钥，也不调用那个聊天接口。工具名是稳定的：`page_read`、`page_add_formula`、`page_update_formula`、`solve_analyze`、`plot_open`、`plot_set_view`、`ink_read`。页面里可以调用 `window.mathscrap.tools.call(name, args)`。

MCP does not store the key and does not call that chat endpoint. The tool names are stable: `page_read`, `page_add_formula`, `page_update_formula`, `solve_analyze`, `plot_open`, `plot_set_view`, `ink_read`. The page can call `window.mathscrap.tools.call(name, args)`.

外部程序要同时开着 `npm run dev` 和本机页面。stdio 服务器是 `mcp/server.ts`，用 `node --import tsx mcp/server.ts` 启动，工作目录是仓库根。`MATHSCRAP_BRIDGE` 默认 `http://127.0.0.1:47321`。不要把 `npm run mcp` 当作 MCP 客户端的 command，npm 会往 stdout 打一行字，stdio 协议会坏。页面没连上时，`tools/call` 立刻返回错误，不会一直等。打包壳另有 `src-tauri/src/bin/mathscrap-mcp.rs`（窗口内 MCP 桥，见 [docs/packaged-mcp.md](./docs/packaged-mcp.md)），`crates/mcpserve` 是对应的 Rust 测试服务。

An external program needs both `npm run dev` and the local page. The stdio server is `mcp/server.ts`, started with `node --import tsx mcp/server.ts` and the repository root as its working directory. `MATHSCRAP_BRIDGE` defaults to `http://127.0.0.1:47321`. Do not use `npm run mcp` as the MCP client's command: npm writes a line to stdout and breaks the stdio protocol. If the page is not connected, `tools/call` returns an error immediately. The packaged shell ships `src-tauri/src/bin/mathscrap-mcp.rs` (an in-window MCP bridge, see [docs/packaged-mcp.md](./docs/packaged-mcp.md)), and `crates/mcpserve` is the matching Rust test service.

开发服务器会把浏览器的模型请求经 `POST /__mathscrap/ai/forward` 转发，以免 CORS 拦住页面。转发只允许 GET/POST，路径要落到模型列表、对话补全或 Messages，并拒绝链路本地地址和云元数据主机。直接打开 `dist/` 时没有这个转发。桥没有单独的口令：谁能访问开发端口，谁就能让开着的页面改公式。不要把 `npm run dev` 暴露到公网。

The dev server forwards the browser's model request through `POST /__mathscrap/ai/forward` so CORS does not block the page. The forwarder allows only GET and POST, only model-list, chat-completion, or Messages paths, and it refuses link-local and cloud-metadata hosts. Opening `dist/` by itself has no forwarder. The bridge has no separate password: anyone who can reach the dev port can change formulas on the open page. Do not expose `npm run dev` to the public internet.

## 测试 / Testing

| 命令 Command | 覆盖 / What it covers |
| --- | --- |
| `npm run lint` | oxlint，有警告也失败。 / oxlint. Warnings fail the command. |
| `npx tsc -b` | TypeScript 全量类型检查。 / Full TypeScript typecheck. |
| `npm run test:pack` / `test:i18n` | 打包元数据；中英词条、语言记忆。 / Packaging metadata; zh/en keys and saved language. |
| `npm run smoke` / `smoke:ocr` / `smoke:ai` / `smoke:ink` | 真实 WASM 数值与作图；OCR 预处理 gate；AI/MCP 假接口；墨迹命中与撤销栈。 / Real-WASM numbers and plots; the OCR preprocess gate; AI/MCP against local fakes; ink hit testing and undo. |
| `npm run test:ocr-resources` | 打包资源声明/摆放一致性（静态）。 / Static packaging-resource consistency. |
| `npm run test:gate-parity` | JS 与 Rust classifyInk 逐例对照（223 用例）+ gate.rs 测试。 / JS↔Rust classifyInk case-for-case (223 cases) plus the gate.rs tests. |
| `npx tsx --test src/ocr/comer/native.test.ts src/ocr/comer/decode.test.ts` | OCR 前端（dispatcher、model_bytes 回退）与 beam 解码。 / The OCR frontend (dispatcher, model_bytes fallback) and beam decoding. |
| `npm run test:parity-extended` | 65 样本扩展 parity（重新生成 onnxruntime-web 基线 → ort CLI 对照 → 分类门槛）。 / The 65-sample extended parity (baseline regen → ort CLI → gated report). |
| `npm run parity-extended:regen` | 只重新生成扩展基线。 / Regenerate the extended baseline only. |
| `cargo test --manifest-path crates/comer-native/Cargo.toml` | comer-native 单测 + dml_probe 集成。 / comer-native unit tests + dml_probe integration. |
| `cargo test --manifest-path src-tauri/Cargo.toml [--features native-ocr]` | 壳的路径回归（默认）与 13 fixture parity、ocr_gate（带 feature）。 / Shell path regressions (default) and the 13-fixture parity + ocr_gate (with the feature). |
| `npm run test:rust` | `crates/mathcore` 的 Rust 测试。 / Rust tests for `crates/mathcore`. |
| `npm run test:windows-package` | 打包配置与产物内容检查（含 7-Zip 列表）。 / Packaging config and artifact content checks (7-Zip listings included). |
| `npm run e2e` / `e2e:sheet` / `e2e:ink` | 需要先开着 dev。浏览器按 `CHROME_PATH`、Playwright 缓存、PATH，再按常见安装路径查找。 / Need a running dev server. The browser is `CHROME_PATH`, then the Playwright cache, then PATH, then common install paths. |
| `npm run ocr:live` | 本机用仓库里的 CoMER INT8 读几笔样例。 / Run the bundled CoMER INT8 on a few sample strokes. |

## 项目结构 / Project layout

```
crates/comer-native/    Rust CoMER 推理管线（preprocess/decode/gate/ort_engine/dml_probe + CLI parity runner）
crates/mathcore/        Rust 数学引擎（→ src/wasm/pkg）
crates/mcpserve/        MCP Rust 测试服务
src-tauri/              Tauri 2 壳（ocr_native、ocr_paths、ocr_gate、mathscrap-mcp bin）
src/                    页面（ocr/comer、ink、math、plot、board、ai、i18n…）
mcp/                    stdio MCP 服务器与开发桥
scripts/                构建/打包/校验脚本（package-windows.sh、check-*.mjs、smoke 与 parity）
public/models/comer/    CoMER INT8 模型与词表（sha256 pins 在 scripts/ocr-model-pins.json）
docs/                   发布核对与开发笔记（release-check.md、dev-notes/…）
.github/workflows/      package.yml、package-ios.yml、mcp-test-build.yml、rust-ocr-native-wip.yml、native-ocr-desktop-matrix.yml
```

## 路线图与已知限制 / Roadmap and known limits

来自 [PURE-RUST-FINAL.md](./PURE-RUST-FINAL.md) 的未完成项（截至该报告）：

From [PURE-RUST-FINAL.md](./PURE-RUST-FINAL.md), still open as of that report:

1. 真机安装与 GUI 启动未验证（NSIS 静默安装、便携 zip 启动、安装目录内的全链路识别）。
   Real-hardware install and GUI startup are unverified (silent NSIS install, portable zip launch, the full in-place recognition path).
2. macOS/Linux 运行时未验证：只有平台配置脚手架与手动触发的 CI 检查。
   macOS/Linux runtimes are unverified: platform config scaffolding and a manual CI check only.
3. 裸 Windows 10 1803 缺 VC++ 运行时的情形未在真机验证；安装包不内置 VC++ redistributable。
   A bare Windows 10 1803 box without the VC++ runtime is unverified; the installer bundles no VC++ redistributable.
4. 扩展 parity 的 structured text 面为 94.5%（门槛 95%，exit 1 如实保留）：3 条不一致均为 int8 双 runtime 数值差骑过决策边界，消除需双端阈值约定（见 PURE-RUST-FINAL.md 第四节）。
   The extended parity text surface sits at 94.5% against the 95% gate (exit 1 kept honestly): the three mismatches are int8 cross-runtime drift crossing decision boundaries; aligning them needs a two-sided threshold convention (PURE-RUST-FINAL.md, section four).
5. e2e 浏览器脚本在轮 6/7 未重跑（约束不启动常驻 dev server）；轮 1 同基线全绿。
   The e2e browser scripts were not rerun in rounds 6/7 (no long-lived dev server); round 1 passed them on the same baseline.

## 贡献 / Contributing

见 [CONTRIBUTING.md](./CONTRIBUTING.md)：报告问题、本地检查清单、拉取请求约定，以及第三方权重（CoMER / ink-on）的归属要求。

See [CONTRIBUTING.md](./CONTRIBUTING.md): how to report issues, the local check list, pull-request conventions, and the attribution rules for the third-party weights (CoMER / ink-on).

## 许可和作者 / License and authors

Apache-2.0。见 [LICENSE](./LICENSE) 和 [NOTICE](./NOTICE)。版权人是 DNTOF；提交历史里的作者身份不止一种，以 `git log` 为准。

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE). The copyright holder is DNTOF; commit authorship varies across the history, and `git log` is the record.
