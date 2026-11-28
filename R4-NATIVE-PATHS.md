# 原生 OCR 第四轮子任务：JS/WASM 路径审计与补齐（R4 NATIVE PATHS）

分支 `wip/r3-crossplatform`（合并 `wip/r3-integration` 后继续），目标：审计并补齐「还没走原生的
JS/WASM 路径」。只做本地提交，不发布。

## 合并

`git merge --no-ff wip/r3-integration`（尖端 abd63fa，含 r2 三分支全部成果：.gitattributes、
ocr_paths 抽取与 8 个回归测试、check-ocr-resources、模型去重的 model_bytes 命令 + strip 机制）。
**零冲突**：两个平台 conf、native-ocr-desktop-matrix workflow、R3-CROSSPLATFORM.md 等本分支脚手架
原样保留。合并提交 `0cebe6f`（作者 DNTOF）。

合并带入的 `.gitattributes` 对本 worktree 先前检出的 CRLF 文件不自动生效，按 r2-gitattributes
报告的方法刷新了一次检出（`git rm --cached -r . && git reset --hard`；提交后操作，工作区当时干净，
无内容变化、仅行尾刷新，`git ls-files --eol` 确认 `public/models/comer/*` 全部 w/lf）。

## 审计：入口表

判定基准：Windows 桌面 Tauri 壳（native-ocr feature 开启、WebView2、SIMD WASM 可用）。

| # | 入口 | 位置 | 当前路径 | 预处理/解码/后处理在哪个运行时 | 是否需要改 |
| --- | --- | --- | --- | --- | --- |
| 1 | 手动识别（工具栏按钮 / R 键） | `App.tsx` recognize → `mockRecognizer.recognize` → 动态 `import('./comer/web')` → `recognizeMath` | 分发器：JS gate → `nativePreferred()` 探测 → `ocr_native_recognize`（Rust 全管线）；原生失败静默回退 WASM，本次请求照常返回 | 原生路径：gate 在 JS，**preprocess / beam 解码 / bind / sigma / repair / agree 全部在 Rust**（comer-native engine.rs）；回退路径才用 JS（engine.ts） | 否 |
| 2 | 自动识别（`prefs.autoOcr`，落笔 900 ms 后逐簇） | `App.tsx` auto-OCR effect → 同一个 `mockRecognizer.recognize` | 同上；compat WebView 上禁用自动、改手动（桌面不受影响） | 同上 | 否 |
| 3 | classifyInk / gate 判定 | `web.ts:37`（分发器内、调用原生之前） | JS（`gate.ts` 的 `classifyInk`≈80 行几何启发式）。Rust 侧只有管线内部用的 `looks_like_isolated_sigma`，**没有完整 classifyInk 移植** | JS | 否（设计使然：轻量采集过滤，属「JS 负责采集」一侧；完整移植是新算法工作 → 见剩余缺口 1） |
| 4 | WASM 回退（原生失败 / `?ocr-native=0` / 非 Tauri） | `web.ts` `run()` → `engine.ts recognizeStrokes` | onnxruntime-web 会话注入 JS 引擎：preprocess + beam + postproc 全 JS | JS（回退路径定位如此） | 否 |
| 5 | compat 非 SIMD 路径 | `web.ts loadRuntime('compat')` → onnxruntime-web **1.18** + `decoder_int8_compat.onnx` | 桌面（WebView2 SIMD）永不触发；强制 `?ocr-compat=1` 时 **native 仍先行**（`nativePreferred` 与 `ocrRuntime` 相互独立），只有 native 被关/不可用才走 compat | JS | 否 |
| 6 | AI / MCP 工具 | `mcp/server.ts`、`src/ai/tools.ts` | **无任何 OCR**：工具只读写文本公式与 `stroke.recognized` 标志（page_read / page_add_formula / ink_read 等） | n/a | 否 |
| 7 | 墨迹框 | `src/board/InkFormula.tsx` | 渲染/拖拽组件，不做识别 | n/a | 否 |
| 8 | inkShape 旧几何识别器 | `src/ocr/inkShape.ts recognizeInk` | **应用已不调用**（仅 `scripts/ocr-smoke.ts` 作回归基线）；纯几何、无模型 | n/a | 否 |
| 9 | scripts smoke（ocr-smoke / ocr-live / ocr-real-smoke） | `scripts/` | 有意直打 JS 引擎与真实模型字节——它们是 WASM 路径的回归基线，不是应用运行时（且本会话禁改 scripts/） | JS（脚本） | 否 |
| 10 | 原生探测 `ocr_native_available` | `native.ts` → lib.rs（feature 开关真实命令/stub 同名 wire） | 会话级缓存；非 Tauri 环境 `tauriInvoke()` 为 null 直接不 invoke；无 feature 壳 stub 返回 `available:false` | Rust 命令 | 否 |

**旁路排查（结论：0 个）**：`InferenceSession` / `onnxruntime-web` 的 import 全库只在 `web.ts`；
进入 OCR 引擎的动态 import 只有 `recognizer.ts` → `recognizeMath` 一处；`src/ai`、`mcp/` 无视觉/OCR
调用；无拍摄/相册/图片导入功能；`recognizeStrokes`、`preprocessStrokes`、`decodeComer`、`bindInk`、
`repairIsolatedSigma` 在应用运行时的调用方只有 `engine.ts` 与 `gate.ts`（均在分发器服务路径上）。

## 补齐：改了什么

**运行时代码零改动**——审计未发现任何绕过分发器的调用点，也没有「comer-native 已具备对应实现却仍
在 JS 做」的预处理/后处理（gate 是唯一的 JS 残留，但 Rust 没有它的移植，按任务规则不硬上）。

补的是把审计结论锁成回归（`src/ocr/comer/native.test.ts`，提交 `0dadd44`，沿用既有 mock invoke 风格）：

1. **健康壳上 `recognizeMath` 走原生命令、永不加载 WASM 运行时**：invoke stub 只应答
   `ocr_native_available` / `ocr_native_recognize`，其余命令一律抛错——若分发器将来漂移到 WASM 路径，
   `loadSessions` 会先撞到 `ocr_native_model_bytes` 或未 stub 的 fetch，测试立刻失败。
2. **强制 compat（`mathscrap.ocr-compat=1`）不绕过原生**：`ocrRuntime()` 与 `nativePreferred()` 相互
   独立这一事实被锁住（桌面 compat 语义不变的关键）。
3. **应用唯一门面 `mockRecognizer.recognize` 到达原生命令**：App.tsx 的两个入口（手动/自动）都经它，
   门面级锁定。

## 测试结果（2026-11-29 本机 Windows，全部通过）

| 测试 | 结果 |
| --- | --- |
| `npx tsc -b` | 通过 |
| `npm run lint` | 0 warnings / 0 errors（147 files） |
| `npx tsx --test src/ocr/comer/native.test.ts` | **16 passed**（13 既有 + 3 新增） |
| `npx tsx --test src/ink/*.test.ts` | 58 passed |
| `src-tauri cargo test`（无 feature） | 8 passed（r2 的 ocr_paths 回归） |
| `src-tauri cargo test --features native-ocr` | 8 + 4 passed（status、2×model_bytes、13-fixture parity，集成 2.4 s） |
| `cargo test -p comer-native`（默认 feature） | 10 passed |
| `npm run smoke:ocr` | ok（gate prose/formula、log source、runtime choice） |
| `npm run test:pack` | pack-smoke ok 0.0.2 · i18n 349 keys |
| `npm run test:ocr-resources` | ok：3 个声明文件，仓库 / build.rs / package-windows.sh 三处一致 |
| `npx tsx scripts/ocr-real-smoke.ts` | exit 0：7 组合识别 + compat 路径全过（真实模型字节，哈希门通过） |

未运行（按约束）：`pack:windows`。合并后首验（tsc / native.test.ts 13/13 / cargo test --features
native-ocr 4/4）在测试提交前完成，Rust 侧其后无改动，最终复跑数字见上表。

## 剩余缺口

1. **classifyInk gate 未移植到 Rust**（`gate.ts` 的 classifyInk / looksLikeProse / mathCues ≈80 行，
   依赖 bind.ts 的 findOverArrow / looksLikeSumBars——这两个助手 Rust 已有）。原生路径上它仍在 JS 跑。
   影响极小（每请求一次轻量几何判断，属采集侧），但按「纯 Rust 完成」的口径它是一条 JS 依赖；移植
   属新算法工作，本会话不动。若移植，`web.ts:37` 的判定可改为一次 invoke 或随 recognize 下沉。
2. **App.tsx 两个入口无直接单测**（React 组件，无测试基建）；由门面测试（`mockRecognizer.recognize`
   → 原生命令）间接锁定。e2e 层面可再补一条「桌面 Tauri 内识别不出现 WASM 加载」的断言。
3. **compat decoder（decoder_int8_compat.onnx）在 stripped Windows 包里保留**（r2-model-dedupe 的
   有意决策）：`?ocr-native=0` + compat 的组合路径仍需它。桌面默认路径不触及。
4. 真实样本一致性（验收 (6)）目前由 13 fixtures（Rust/JS 两侧）+ ocr-real-smoke 的 7 合成组合
   （JS 侧 WASM）覆盖；「原生 vs 真人笔迹」的大样本一致性仍无数据，属整体验收项，不在本会话范围。

## 提交清单

- `0cebe6f` Merge branch 'wip/r3-integration' into wip/r3-crossplatform（作者 DNTOF）
- `0dadd44` test: lock the ocr dispatch routing to the native-first dispatcher
- （本报告提交见 git log 末条）
