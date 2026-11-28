# 原生 OCR 第一轮收尾（NATIVE-OCR ROUND 1）

分支 `wip/rust-ocr-native-20261113`，rebase 到 `origin/main`（2c3fcb5，0.0.2）之后。
目标：把 `crates/comer-native` 的原生 CoMER 推理接进应用真实 OCR 流程，Windows 桌面打包默认携带，
失败自动回退现有 web/WASM 路径，对用户无感。只做本地提交，不发布。

## 改了什么

- **rebase**：无冲突合入 origin/main；`src-tauri/Cargo.lock` 与 0.0.2 的依赖树一致（`cargo metadata --locked` 通过）。
- **前端（src/ocr/comer/native.ts、web.ts、native.test.ts）**：
  - 旧的"显式 opt-in（`?ocr-native=1`）"改为**Tauri 内默认优先原生**：先调一次
    `ocr_native_available` 探测（结果整个会话缓存），可用就走 `ocr_native_recognize`；
    `?ocr-native=0` / localStorage `mathscrap.ocr-native=0` 强制走 web，`=1` 强制尝试原生。
  - 原生失败（命令缺失、模型缺失、一次识别出错）→ **静默回退** onnxruntime-web 路径，
    本次请求照常返回，之后本会话不再尝试原生（一个 `console.info` 便于排查，用户不可见）。
  - `native.ts` 不再引用裸 `location`/`localStorage`（一律走 `globalThis`）：顺带修掉了
    wip 提交在 node tsconfig（`scripts/ocr-smoke.ts` 引入 `web.ts → native.ts`）下的 `tsc -b` 编译错误。
- **Tauri 壳（src-tauri）**：
  - `ocr_native.rs` 重写：模型与 vocab **不再 `include_bytes!` 编进二进制**，运行时按路径解析——
    先 `resource_dir()`（安装后的资源目录），再退到可执行文件所在目录（`tauri dev` / cargo 直接运行，
    由 build.rs 预先摆放同样布局的文件）。
  - 新命令 `ocr_native_available`：只做文件存在性检查（不初始化推理），返回 `{available, reason}`。
    所有 shell 都注册它（无 feature 的壳由 lib.rs 里的私有 stub 以同名 wire name 应答 `available:false`），
    前端探测永远有应答，不产生 missing-command 错误；iOS/Android/Web 行为不变。
  - 推理管线（encoder/decoder/vocab）仍懒加载、进程内缓存；13 条 parity fixtures 的
    `recognize_at` 核心函数由 `tests/native_ocr.rs` 直接驱动，另加 status 用例。
- **Windows 打包**：
  - `scripts/package-windows.sh` 给 `tauri build` 加 `--features native-ocr`（CI 的 windows job 调同一脚本，自动生效）。
  - `src-tauri/tauri.windows.conf.json`（新增）：把 `public/models/comer/` 三个文件作为 bundle resources
    装进 NSIS 安装目录（`models/comer/…`）。只有 Windows 桌面目标合并此配置，iOS/Android/Web 不受影响。
  - 便携版从裸 exe 改为 **zip**（`mathscrap.exe` + `models/comer/`），与安装后布局一致。
  - `build.rs`：feature 开启时把模型摆到 `target/<profile>/models/comer/`（dev、cargo run、集成测试用）。
  - `docs/release-check.md`、`README.md` 的产物名同步（便携 exe → zip）。

## 关键决策：ONNX Runtime 用静态链接，不携带 onnxruntime.dll

任务书预期"ort 动态库（onnxruntime.dll）随包带上，缺失时回退"。实际验证发现：
**ort 官方 Windows 预编译（pyke 下载，`download-binaries`）只提供 303 MB 的静态 `onnxruntime.lib`
（加 DirectML.dll），没有 onnxruntime.dll 可拿**。动态加载需要另行引入微软 nuget 包的二进制
（版本需与 ort 2.0.0-rc.10 的 C API 匹配），第一轮不引入这个供应链面。

因此决定：Windows 保持静态链接（wip 轮 1-4 的 13/13 parity 就是静态链接跑出来的）。"缺失时回退、不崩溃"
的语义由此**结构性成立**：运行时不存在"找不到 dll"这一失败模式（无 dll 可缺）；会话/模型层面的失败
（文件缺失、解析失败）全部走 `Result`，前端收到 `available:false` 或识别异常后静默回退 WASM。
`comer-native` 的 `load-dynamic` feature（未来移动端用官方 runtime 包时）保留未动。

## 体积变化（0.0.2，本机 x64，unsigned）

| 产物 | 之前（无原生 OCR） | 现在（native-ocr） | 变化 |
| --- | --- | --- | --- |
| NSIS 安装包 `…-setup.exe` | 17,718,637 B（16.9 MB） | 27,807,680 B（26.5 MB） | +10,089,043 B（+9.6 MiB） |
| 便携版 | `MathScrap.exe` 20,089,856 B（19.2 MB） | `MathScrap.zip` 30,139,702 B（28.8 MB） | 产物形态变化，见下行 |
| `mathscrap.exe` 本体 | 20,089,856 B（19.2 MB） | 40,124,928 B（38.3 MB） | +20,035,072 B（+19.1 MiB，静态 ORT） |

说明：exe 增量 ≈ 静态 ONNX Runtime；NSIS 增量 ≈ 模型资源（7,582,760 B：encoder 3,460,779 +
decoder 4,118,047 + vocab 3,934）+ NSIS 元数据。前端 dist 里的模型副本保留（WASM 回退仍需要），
所以模型在包内是两份（webview 资源 + bundle resources）。基线 B1 与 B2 共用同一前端改动
（探测逻辑本身 <2 KB，体积影响忽略）。

## 测试结果（全部通过，2026-11-28 本机）

| 测试 | 结果 |
| --- | --- |
| `cargo test -p comer-native`（默认 feature，debug + release） | 10 passed |
| ort CLI parity（`--features ort`，13 fixtures） | latex 13/13、text top-1 13/13（maxConfΔ 4.17e-2，maxTensorDiff 2.05e-2） |
| `src-tauri` `--features native-ocr` `tests/native_ocr.rs`（debug + release） | 2 passed（status + 13 fixtures top-1 全对；release：首次 385 ms，热 33.5–71.8 ms，峰值 138.1 MB） |
| `crates/mcpserve` cargo test | 7 passed |
| `crates/mathcore` cargo test | 135 passed |
| `npx tsx --test src/ocr/comer/native.test.ts` | 7 passed |
| `npx tsx --test src/ink/*.test.ts` | 58 passed |
| `npm run lint` / `npm run smoke` / `smoke:ocr` / `smoke:ai` / `smoke:ink` / `test:pack` | 全过（smoke 115/115 + 20/20；i18n 349 keys） |
| `npm run e2e:sheet` / `e2e:ink` / `e2e`（Edge） | 全过（plots 113/113 桌面 + 14/14 手机） |
| `npx tauri build --bundles nsis --ci`（无 feature，B1）与 `npm run pack:windows`（B2） | 产物齐全，SHA256SUMS 生成 |

## 本地环境说明（非真实失败）

`npx tsx scripts/ocr-real-smoke.ts` 在本机失败于 `OCR model hash mismatch: vocab.json`：
这台机器 `core.autocrlf=true` 把工作区的 `vocab.json` 检出成了 CRLF。把 CRLF 归一成 LF 后
sha256 为 `1d75cbbe…`，与 `scripts/ocr-model-pins.json` 的 pin 完全一致，内容本身没问题；
CI（Linux runner）不受影响。后续可选：`.gitattributes` 给该文件标 `eol=lf`。

## 尚存缺口

1. **装机级运行验证未做**：NSIS 静默安装和便携版启动没有在本机执行（本轮验证到"构建包含资源 + 代码路径
   + 集成测试"为止）。资源加载路径（`resource_dir()` → exe 目录回退）由单测覆盖的是 exe 目录一侧。
2. **macOS / Linux 桌面**未默认启用原生 OCR（ort 在这两个平台同样有静态预编译，后续轮次照搬 Windows 的
   打包方式即可）；移动端 feature 保持关闭。
3. **安装包内资源路径的回归测试**缺失：`NativeOcrPaths::resolve` 依赖 `AppHandle`，集成测试只能覆盖
   显式路径的核心函数；可在后续轮次加一个 Tauri mock/试运行的 e2e。
4. vocab CRLF 的仓库级修正（`.gitattributes`）留作后续。
