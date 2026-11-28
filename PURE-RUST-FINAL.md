# 纯 Rust 原生 OCR 终局收尾（PURE RUST FINAL）

分支 `wip/r3-integration`，整合基点 `origin/main`（2c3fcb5，0.0.2）。本文件是六轮工作的
最终汇总：验收定义的六项逐一对照、真实测试数字、包体对比、遗留限制与复现命令。
只做本地提交，不发布。

## 一、验收定义对照（六项全部落地）

1. **Windows 桌面默认走原生 Rust OCR，WASM/onnxruntime-web 只作静默回退**：Tauri 壳默认
   先探测 `ocr_native_available`（整会话缓存），可用即走 `ocr_native_recognize`；探测失败或
   识别异常时静默回退 onnxruntime-web，本次请求照常返回，用户无感（轮 1）。
2. **预处理/解码/推理/classifyInk 全在 Rust，JS 只采集**：`crates/comer-native` 的
   preprocess（与 TS 逐位一致，扩展集 maxTensorDiff=0.00e0）、decode（beam 2）、
   ort_engine（静态 ONNX Runtime + DirectML 延迟加载探测）、gate.rs（classifyInk 的 Rust 版，
   与 TS 侧 223 用例 parity）都在 Rust；`ocr_gate_classify` 命令让前端 dispatcher 在任何模型
   加载之前先问原生 gate（轮 6 合入）。
3. **全部测试绿**：见第三节真实数字。唯一例外 `npm run test:parity-extended` 的 text 面
   94.5% 未到 95%（exit 1，逐条归因见第四节——均为 int8 双 runtime 数值差，非逻辑缺陷，
   按约定不放宽门槛）。
4. **打包验证**：静态链接（无 onnxruntime*.dll）、DirectML 系 4 个 DLL 仅延迟导入、
   模型每包只装一份、无 compat decoder、资源布局检查通过（第四节第 5 条）。
5. **CI 配置可用**：rust-ocr-native-wip.yml 的 4 条 cargo 命令改 `--manifest-path`
   （desktop-parity 两条已在 Windows 本机原样验证，ios/android 静态核对）；
   mcp-test-build.yml/package.yml 无同类问题；native-ocr-desktop-matrix.yml 随
   crossplatform 分支带入。
6. **真实样本一致性不只靠 13 个 fixture**：扩展到 65 样本（55 structured + 6 noise + 4 skip），
   含字号/粗细/倾斜/留白 sweep、长公式、涂鸦噪声、空白图；R5 判定语义（近平手桶、
   分类门槛、噪声幻觉检查）。

## 二、Windows 原生管线形态

- **推理**：ort 2.0.0-rc.10 静态链接官方 Windows 预编译（无 onnxruntime.dll 可缺）；
  DirectML/d3d12/dxgi/dxcore 经 build.rs `/DELAYLOAD` 延迟导入，CPU 推理路径从不触碰，
  dml_probe 在会话加载时记录实际注册的 execution provider（docs/dev-notes/R4-DELAYLOAD.md）。
- **模型**：encoder/decoder/vocab 三个文件作为 bundle resources 装入 NSIS 与便携 zip 的
  `models/comer/`，包内唯一一份（dist 里的重复副本与 compat decoder 在打包时剔除，
  `MATHSCRAP_STRIP_DIST_MODELS=1`）；vocab.json 为 LF 字节、sha256 与
  `scripts/ocr-model-pins.json` 一致。
- **classifyInk**：Rust gate.rs（`ocr_gate_classify` 命令），前端 dispatcher 先问原生 gate
  再决定 text/formula 路径；gate parity 223 用例 JS↔Rust 全对。
- **回退语义**（对"无网络/无 GitHub"的要求）：**所有模型随安装包内置，无任何运行时下载**。
  包内没有任何 onnxruntime DLL；DirectML 系 DLL 仅延迟导入，CPU 推理从不加载，旧系统
  缺这些 DLL 不影响启动与推理。WASM 回退所需的模型在 Windows 包里走
  `ocr_native_model_bytes` 命令读同一份 bundle resource（原始字节 IPC，白名单、无路径穿越），
  同样不依赖网络。唯一的系统级依赖是 WebView2（安装机已有）与 VC++ 运行时
  （MSVCP140/_1，Windows 11 内置、Win10 需 redistributable，见未完成清单）。

## 三、测试结果（2026-11-29 本机，全部实跑；最终提交以 `git log --oneline wip/r3-integration` 为准）

| 测试 | 退出码 | 结果 |
| --- | --- | --- |
| `npx tsc -b` | 0 | OK |
| `npm run lint` | 0 | 0 warnings / 0 errors（153 files） |
| `npx tsx --test src/ocr/comer/native.test.ts` | 0 | 19 passed（含 dispatcher/model_bytes 用例） |
| `npx tsx --test src/ocr/comer/decode.test.ts` | 0 | 6 passed（含 beam 排序修复回归） |
| `npx tsx --test "src/ink/*.test.ts"` | 0 | 58 passed |
| `npm run test:gate-parity` | 0 | 223 分类用例 JS↔Rust 对照 + gate.rs 10 tests passed |
| `cargo test --manifest-path crates/comer-native/Cargo.toml` | 0 | 24 + 2 passed（lib 24：含 gate 10；集成 dml_probe 2） |
| ort CLI parity 13 fixtures（release + ort） | 0 | latex 13/13、text 13/13（maxConfΔ 4.17e-2、maxTensorDiff 2.05e-2，与轮 1-3 逐位一致） |
| `src-tauri` cargo test（默认 features） | 0 | 8 passed（ocr_paths 回归） |
| `src-tauri` cargo test `--features native-ocr` | 0 | 8 + 4（status/model_bytes×2/13 fixtures）+ 1（ocr_gate）passed；packaged_layout 探针编译通过（无 MATHSCRAP_PACKAGED_DIR 按设计 exit 0） |
| `npm run smoke` | 0 | 115/115 formula + 20/20 shared-sheet |
| `npm run smoke:ocr` | 0 | gate/log source/runtime choice ok |
| `npx tsx scripts/ocr-real-smoke.ts` | 0 | 7 组合成识别 + compat 路径全过 |
| `npm run test:pack` | 0 | pack-smoke ok 0.0.2 · i18n 349 keys |
| `npm run test:ocr-resources` | 0 | 3 个声明文件三处一致 + verify→strip 顺序 + 开关 |
| `npm run test:windows-package` | 0 | 见下（含对已构建产物的 7-Zip 内容核对） |
| `npm run test:parity-extended` | **1** | structured latex 98.2% PASS；structured text 94.5% 未达（exit 1，见第四节，不放宽） |

## 四、扩展 parity（修复后）与打包产物

### parity（65 样本，decode.ts:93 修复后的基线）

- 预处理逐位一致（maxTensorDiff=0.00e0）；skip 集合逐名相等、两侧对空白/斑点都无输出。
- **structured latex top-1：54/55 = 98.2% ≥ 95% PASS**（prose-para 因 beam 排序修复翻绿）。
- **structured text top-1：52/55 = 94.5%，未达 95%**（3 条，全部 int8 双 runtime 数值差）：
  1. sigma-hook-w3：model 0.396 vs 0.423 骑跨 AGREE_AT=0.42 σ 提升线；
  2. sigma-hook-w5：Rust beam-2 读 `o`（基线 `0`，同形近平手）被裸字母规则丢弃 → Rust 无输出；
  3. stack-y2-yx：上下双式 ~10 步 beam 数值漂移放大，Rust top-1 不在基线 beam-2 内。
  近平手桶另有 1 条（stack-y2-yx latex，基线 top-2 差 0.016），按 R5 语义不计通过。
- **noise 6 条：0 幻觉**（latex 3 exact + 3 近平手；text 5 exact + 1 近平手）。
- 达到 text 100% 需要双端阈值约定（迟滞/容忍带），属产品口径决策；本轮不放宽。

### 打包（pack:windows 实跑，unsigned）

| 项 | 轮 1（无去重） | 轮 3（模型去重） | **最终（去重 + 移除 compat decoder）** |
| --- | --- | --- | --- |
| NSIS 安装包 `…-setup.exe` | 27,807,680 B（26.5 MB） | 22,191,167 B（21.16 MiB） | **19,161,795 B（18.27 MiB）** |
| 便携 zip | 30,139,702 B（28.8 MB） | 24,531,097 B（24 MiB） | **21,546,589 B（20.55 MiB）** |
| `mathscrap.exe` 本体 | 40,124,928 B（38.3 MB） | 34,515,968 B | **31,554,560 B（30.1 MiB）** |

最终较轮 3 再减约 3.0 MB（dist 内 compat decoder 移除，内嵌资产 brotli 后约 2.9 MB）；
较轮 1 累计减 8.6 MB（模型去重 5.35 MiB + compat 移除 2.9 MiB）。

产物核对（`node scripts/check-exe-imports.mjs` exit 0 + `node scripts/check-windows-package.mjs` exit 0）：

- exe 导入表 35 项：**无任何 onnxruntime*.dll**；DirectML.dll/d3d12.dll/dxgi.dll/dxcore.dll
  全部**仅延迟导入**（CPU 推理路径永不加载）；其余全在系统 DLL 白名单内
  （含 MSVCP140/_1，见未完成清单）；SHA256SUMS 已生成
  （setup `660b62cc…`，zip `be33bae3…`）。
- NSIS 与 zip 内容：`mathscrap.exe` 与 `models/comer/{encoder,decoder,vocab}` 各恰好一份，
  无 compat decoder（7-Zip 列表 grep compat = 0），无任何应用 DLL 随包。
- 布局与 `tauri.windows.conf.json` 声明一致；verify-packaged-dist 在 strip 之前。

## 五、分支与提交清单（origin/main 2c3fcb5 起）

| 分支 | 最终 HEAD | 内容 |
| --- | --- | --- |
| `wip/rust-ocr-native-20261113` | `d82e147` | 轮 1：原生管线接入 + 静态 ORT + Windows 打包 |
| `wip/r2-gitattributes` | `0ed8619` | 轮 2：行尾归一（vocab.json LF / hash pin） |
| `wip/r2-resource-path-test` | `9f7954e` | 轮 2：资源路径纯函数 + 回归测试 |
| `wip/r2-model-dedupe` | `b854c6e` | 轮 2：模型去重 + model_bytes 命令 |
| `wip/r3-packaging-verify` | `b46e9f3` | DirectML 延迟加载 + dml_probe + 打包检查脚本 + packaged_layout 探针 |
| `wip/r3-crossplatform` | `7d1f590` | decode.ts:93 修复 + classifyInk 移植（gate.rs）+ dispatcher + compat 移除 + macOS/Linux 脚手架 |
| `wip/r3-integration` | 以 `git log --oneline wip/r3-integration` 为准 | 整合主干：轮 3-5 全部提交 + 两个最终合并 |

`wip/r3-integration` 上的合并：`042b5a9`（gitattributes）、`da17c3e`（resource-path-test）、
`ea42f47`（model-dedupe）、`728812b`（packaging-verify）、`fa35800`（crossplatform）。
全部提交作者为 DNTOF。

## 六、未完成 / 已知限制（如实）

1. **真机安装与 GUI 启动未验证**：NSIS 静默安装、便携 zip 解压后双击启动、资源目录落盘、
   真实 WebView2 内 dispatcher→原生 gate→原生推理全链路，均未在真实安装目录执行过
   （packaged_layout 探针已把"解析 + 真实识别"搬进模拟安装布局，但仍是探针而非安装器）。
2. **macOS / Linux 运行时未验证**：只有 tauri.macos/linux.conf.json、desktop matrix workflow
   与可行性脚手架；两平台无本机验证，DirectML 探测只在 Windows 有意义。
3. **旧版 Win10 缺 VC++ 运行时**：exe 普通 import 表含 MSVCP140.dll/_1——Windows 11 内置
   （打包机实测），Win10 需 VC++ 2015-2022 redistributable；**裸 Win10 1803 未在真机验证**，
   安装包也不内置 VC++ redist（NSIS 未配置），这是遗留的装机前提。
4. **扩展 parity text 面 94.5%**：3 条残余不一致（见第四节），根因均为 int8 双 runtime 数值差
   骑过决策边界（0.42 σ 提升线、o/0 token 平手、长链 beam 发散）；消除需双端阈值约定，
   或接受 text 面按近平手合并统计的口径变更——本轮均未做，exit 1 如实保留。
5. **过程内发现的其他缺口**：
   - `npm run test:parity-extended` 依赖 `cargo run`（首次运行需编译 release+ort，约数分钟）；
   - e2e 浏览器三脚本（e2e/e2e:ink/e2e:sheet）本轮未跑（约束不起常驻 dev server；轮 1 同基线全绿）；
   - `--dump-beam` CLI 子命令仍只面向 13 fixtures 的诊断，不识别扩展集参数；
   - 移动端（iOS/Android）feature 未启用原生推理，仅构建验证。

## 七、如何复现

```bash
# 0) 环境：Windows + Node + cargo；npm ci 一次
npm ci

# 1) 静态检查
npx tsc -b && npm run lint && npm run test:ocr-resources && npm run test:pack

# 2) node:test（OCR 前端与解码）
npx tsx --test src/ocr/comer/native.test.ts src/ocr/comer/decode.test.ts "src/ink/*.test.ts"

# 3) gate parity（JS classifyInk ↔ Rust gate.rs，223 用例）
npm run test:gate-parity

# 4) Rust 测试 + 13 fixture parity
cargo test --manifest-path crates/comer-native/Cargo.toml
cargo run --manifest-path crates/comer-native/Cargo.toml --release --features ort -- \
  --models public/models/comer --fixtures crates/comer-native/fixtures/fixtures.json

# 5) Tauri 壳（两种 feature）
cargo test --manifest-path src-tauri/Cargo.toml
cargo test --manifest-path src-tauri/Cargo.toml --features native-ocr

# 6) smoke 与真实样本 smoke
npm run smoke && npm run smoke:ocr && npx tsx scripts/ocr-real-smoke.ts

# 7) 扩展 parity（重新生成基线 + ort CLI 对照 + 分类门槛；65 样本）
npm run parity-extended:regen   # 只重生成基线
npm run test:parity-extended    # 重生成 + 对照 + 判定

# 8) 打包与产物检查
npm run pack:windows
node scripts/check-exe-imports.mjs
npm run test:windows-package

# 9) 窗口less 探测真实安装布局（可选，指向解压后的 NSIS/zip 目录）
MATHSCRAP_PACKAGED_DIR=<解压目录> cargo test --manifest-path src-tauri/Cargo.toml \
  --features native-ocr --test packaged_layout -- --nocapture
```
