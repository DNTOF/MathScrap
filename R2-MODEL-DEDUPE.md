# 模型去重（R2 MODEL-DEDUPE）

分支 `wip/r2-model-dedupe`，基于 `wip/rust-ocr-native-20261113` 的 d82e147。
目标：消除 Windows 包内 CoMER 模型的重复副本——模型此前在前端 dist（WASM 回退用）和
Tauri bundle resources（原生管线用）各装一份。只做本地提交，不发布。

## 调研结论（方案比较）

| 方案 | 结论 |
| --- | --- |
| (A) Windows 构建剔除 dist 副本，WASM 回退经 Tauri 命令读同一份 resource | **采用**。改动小（1 个命令 + 1 个前端回退分支 + 1 个 strip 脚本），可测试，收益约 5.6 MB |
| (B) 原生也读 dist 里的文件 | 不可行：Windows 上 dist 由 `tauri build` 内嵌进 exe（brotli 压缩），Rust 侧没有读取内嵌资产的公开 API |
| (C) 回退懒加载、不放 dist | 与 A 等价：模型本就是首次识别才加载，A 即 C 的实现形态 |
| (D) 什么都不做 | 收益（约 5.6 MB/装机）明确，且不触碰静态 ORT 那部分（+19 MiB，本轮不动），故不选 |

## 改了什么

- **Tauri 壳（src-tauri/src/ocr_native.rs、lib.rs）**：
  - 新命令 `ocr_native_model_bytes(file)`：按 `NativeOcrPaths::resolve`（resource_dir → exe 目录）
    定位 `models/comer/`，**白名单**只允许三个 resource 文件（encoder_int8.onnx、decoder_int8.onnx、
    vocab.json），其余名字一律报 `unknown model file '…'; this command serves only the bundle resources …`
    ——无路径穿越、无任意读。返回 `tauri::ipc::Response` 走原始字节 IPC（JS 侧 `invoke` 直接得到
    `ArrayBuffer`；`Vec<u8>` 走 JSON 数组会把 4 MB 膨胀成 ~12 MB 文本）。
  - 仅 `native-ocr` feature 注册此命令；无 feature 的壳不注册——fetch 是那里的主路径，
    命令缺失时前端按原样报错，行为不变。
- **前端（src/ocr/comer/web.ts、native.ts）**：
  - `loadModelBytes(url, file)`：先 `fetch`（web/移动/dev 的原路径，命中即用）；fetch 失败
    （Windows 剔除后的 404、或网络错误）→ `nativeModelBytes(file)` 经 invoke 读 bundle resource。
    没有 Tauri 后端时保持原有的 `t('modelFiles')` 报错；后端失败时错误自带原因（哪个文件、哪个路径）。
  - vocab 改从字节 `TextDecoder` 解码；compat 分支的 `decoder_int8_compat.onnx` 仍在 dist（未被去重），
    字符串保留（`scripts/ocr-smoke.ts` 有 grep 断言）。
  - iOS/Android/Web 构建不合并 tauri.windows.conf.json，fetch 主路径不受影响，行为不变。
- **Windows 打包**：
  - `scripts/strip-dist-models.mjs`（新增）：`MATHSCRAP_STRIP_DIST_MODELS=1` 时从 dist 剔除三个重复
    文件（保留 compat decoder + LICENSE/NOTICE.md）；无开关时 no-op。
  - `tauri.windows.conf.json`：`beforeBuildCommand` 改为
    `npm run build && node scripts/verify-packaged-dist.mjs && node scripts/strip-dist-models.mjs`
    ——verify 先对**全量** dist（含模型哈希）校验，然后才剔除，最后 `tauri build` 内嵌。校验没有被削弱。
  - `scripts/package-windows.sh`：`export MATHSCRAP_STRIP_DIST_MODELS=1`（CI windows job 调同一脚本）。
    **裸 `tauri build`（pack:desktop，无 native-ocr feature）不设开关**，dist 保持自包含——那类壳没有
    model_bytes 命令，WASM 回退必须还能 fetch 到模型。

## 体积对照（0.0.2，本机 x64，unsigned）

| 项 | 之前 | 之后 | 变化 |
| --- | --- | --- | --- |
| dist 内模型三件套（encoder+decoder+vocab） | 7,582,760 B | Windows 打包剔除，0 B | −7,582,760 B |
| dist 总量 | 41,368,305 B | 33,785,868 B | −7,582,437 B |
| bundle resources（models/comer 三件套） | 7,582,760 B | 7,582,760 B | 不变（唯一一份） |
| NSIS 安装包 `…-setup.exe` | 27,807,680 B（26.5 MB） | 22,191,878 B（21.16 MiB） | **−5,615,802 B（−5.35 MiB）** |
| 便携版 zip | 30,139,702 B（28.8 MB） | 24,531,464 B（24 MiB） | **−5,608,238 B（−5.35 MiB）** |
| `mathscrap.exe` 本体 | 40,124,928 B（38.3 MB） | 34,517,504 B（32.9 MB） | −5,607,424 B（−5.35 MiB） |

实测方式：`npm run pack:windows` 全量构建（verify → strip → 内嵌 → NSIS + zip），SHA256SUMS 生成；
exe/NSIS/zip 字节数来自产物文件。exe 降幅是 5.35 MiB 而非 7.58 MB 原始大小，因为 Tauri 内嵌
dist 资产时先做了 brotli 压缩（int8 权重压到约 71%）；NSIS 的 LZMA 在此基础上的再压缩与内嵌
体积一致。安装包内容用 7-Zip 列表核对：`mathscrap.exe` + `models/comer/{encoder,decoder,vocab}`
各一份，权重在包内只出现一次。

## 测试结果（全部通过，2026-11-29 本机）

| 测试 | 结果 |
| --- | --- |
| `cargo test --manifest-path crates/comer-native/Cargo.toml`（debug + release） | 10 passed |
| `src-tauri` `--features native-ocr` `tests/native_ocr.rs`（debug + release） | 4 passed（新增 2 个 model_bytes 用例 + status + 13 fixtures） |
| ort CLI parity（`--features ort`，13 fixtures） | latex 13/13、text top-1 13/13（maxConfΔ 4.17e-2、maxTensorDiff 2.05e-2，与第一轮一致） |
| `npx tsx --test src/ocr/comer/native.test.ts` | 13 passed（原 7 个 + 新 6 个） |
| `npx tsx --test src/ink/*.test.ts` | 58 passed |
| `crates/mathcore` / `crates/mcpserve` cargo test | 135 / 7 passed |
| `npx tsc -b`、`npm run lint` | 通过（146 文件 0 警告） |
| `npm run smoke` / `smoke:ocr` / `smoke:ai` / `smoke:ink` / `test:pack` | 全过（smoke 115/115 + 20/20；i18n 349 keys） |

说明：package.json 没有 `test` 脚本（本轮确认），"完整 npm test"按第一轮的口径执行了上述
脚本全集。新测试覆盖任务要求的两点：(i) 回退路径能拿到模型字节——404/网络错误 → invoke →
ArrayBuffer，以及 Rust 侧 `model_bytes_at` 逐文件与仓库副本比对长度；(ii) 路径解析失败有清晰
错误——白名单外的名字、`../` 穿越、models 目录缺失分别得到带原因的报错（Rust 与 JS 两侧）。

## 尚存缺口

1. **装机级运行验证仍未做**（同第一轮缺口 #1）：NSIS 静默安装和便携版启动没有在本机执行。
   "安装后 fetch 404 → invoke → ort-web 建会话"这条链路由单测（mock invoke + 假 fetch）与
   Rust 侧逐字节测试覆盖，但没有在真实安装目录里端到端跑过一次。
2. Windows 上强制 `?ocr-compat=1` 的回退理论可用（compat decoder 留在 dist，encoder/vocab 走
   invoke），未实机验证；正常 Windows WebView2 恒走 SIMD 路径。
3. macOS/Linux 桌面照搬时，strip 脚本需要对应平台的入口（命令与资源映射本身是通用的）。
4. 既有事项不动：comer-native 的 3 个编译警告（unused_mut、Bounds.x0 dead_code、main.rs
   未用参数）与 vocab CRLF 的 `.gitattributes` 修正，均为本轮之前遗留。
