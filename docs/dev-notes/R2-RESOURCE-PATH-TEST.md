# 原生 OCR 第二轮（资源路径回归测试）收尾（R2 RESOURCE PATH TEST）

分支 `wip/r2-resource-path-test`（基于 `wip/rust-ocr-native-20261113` 的 d82e147）。
目标：给"安装后模型资源路径解析"补回归测试，只做本地提交，不发布。

## 改了什么

- **`src-tauri/src/ocr_paths.rs`（新增，特性无关模块）**：把原 `ocr_native.rs` 里的
  `models/comer` 解析逻辑抽成纯函数——`candidate_roots(resource_dir, exe_dir)`（探测顺序：
  resource 先、exe 后，`None` 侧丢弃）与 `resolve_roots(dirs)`（第一个含 `models/comer`
  目录者胜，否则报 `models/comer not found in the bundle`）；`status_at`、`NativeOcrStatus`、
  `missing_piece`、三个模型文件名常量一并迁入。**外部行为零变化**：命令名、wire 格式
  `{available, reason?}`、reason 字符串逐字节保持原样。
- **`src-tauri/src/ocr_native.rs`**：只剩管线与两个 Tauri 命令；`NativeOcrPaths::resolve`
  变成对纯函数的两行组合（AppHandle → 两个 Option\<PathBuf\>）。模块仍由 `native-ocr`
  feature 门控。
- **模块保持特性无关是刻意的**：解析规则是安装包、便携 zip、`tauri dev` 三种布局都必须
  一致的契约，放出门控之外后 8 个回归测试在 `cargo test` 带/不带 `native-ocr` 下都会真跑
  （带 feature 时文件本来也编译，纯函数不依赖 ort/tauri）。
- **测试（`ocr_paths.rs` 内联 `#[cfg(test)]`，与 crates 各 crate 的惯例一致）**：临时目录
  构造布局，占位文件，不加载真实模型、不开 Tauri 窗口：
  - (a) 安装版布局 `<resource_dir>/models/comer/{encoder,decoder,vocab}` → Ok + available；
  - (b) 便携 zip 布局 exe 同目录 `models/comer/…` → Ok + available；
  - (c) 两处都有时 resource 侧胜（含 `candidate_roots` 顺序本身的断言）；
  - (d) 逐个缺失三个文件之一 → available=false 且 reason 含缺失文件名与 `models/comer`；
        空目录 → reason 指向第一个被检查的文件；
  - (e) 路径含中文 + 空格（`MathScrap 测试 目录 …`）→ 解析成功，缺文件 reason 仍正确；
  - (f) 目录不存在（空候选 / 不存在的根）→ Err 且 `status_at` 原样透传 reason；
        `models/comer` 是文件而非目录 → 不算数，且探测落到 exe 侧（resource 根存在但无
        模型时同样落穿）。
- **`scripts/check-ocr-resources.mjs` + `npm run test:ocr-resources`（任务 3，可选）**：
  纯静态校验 `tauri.windows.conf.json` 声明的 bundle resources 与仓库文件、`build.rs`
  的 exe 旁摆放、`package-windows.sh` 便携 zip 段的摆放完全一致（同一组文件名、同一
  `models/comer` 目录），不实际打包。已验证三个来源各解析出同一组 3 个文件名。

## 测试结果（全部通过，2026-11-29 本机，debug）

| 测试 | 结果 |
| --- | --- |
| `cargo test --manifest-path src-tauri/Cargo.toml`（无 feature） | 8 passed（即新路径测试；native_ocr 集成测试按 cfg 为空） |
| `cargo test … --features native-ocr` | 8 + 2 passed（status + 13 fixtures，集成测试 2.56 s） |
| `cargo test -p comer-native` | 10 passed |
| ort parity（`--features ort`，13 fixtures） | top-1 latex 13/13、text top-1 13/13（maxConfΔ 4.17e-2、maxTensorDiff 2.05e-2，与第一轮逐位一致） |
| `npx tsx --test src/ocr/comer/native.test.ts` | 7 passed |
| `npx tsx --test src/ink/*.test.ts` | 58 passed |
| `npm run lint` | 0 warnings / 0 errors（146 files） |
| `npm run smoke` / `smoke:ocr` / `smoke:ai` / `smoke:ink` | 全过（smoke 115/115 + 20/20；i18n 349 keys 在 test:pack） |
| `npm run test:pack` | pack-smoke ok 0.0.2 · i18n ok |
| `npm run test:ocr-resources`（新增） | ok：3 个声明文件，仓库/build.rs/package-windows.sh 三处一致 |

parity 说明：CLI 单行里 a2-eq-b-w5 标 `latex=FAIL` 指的是 **beam-2 近平手重排**
（got `… \cdot b` vs want `… b`），summary 的门槛是 top-1（`pass=13 fail=0`），与
comer-native README 记录的"第二 beam 偶有近平手重排，confΔ≤4.2e-2"一致，非回归。

编译警告仅剩两处既有告警（mcpserve 未用导入、comer-native `source.rs` 的 mut），本轮
新增代码零告警。`npm test` 在 package.json 中不存在（无该 script），npm 侧以上表为准；
浏览器 e2e 与 `pack:windows` 实际打包本轮未重跑——改动只触及 Rust 解析与新增静态检查，
前端/打包路径未动，round 1 已在相同基线验证过。

## 体积/数据

无产物、无体积变化：不打包、不改 feature、不改依赖（Cargo.toml/package.json 依赖项均
未动，只加了 npm script）。新增代码：`ocr_paths.rs` ~250 行（约一半是测试）+
`check-ocr-resources.mjs` ~55 行。

## 本地环境说明（非真实失败）

- 测试中途 C 盘被填满到 0（ENOSPC，两个 cargo 编译与一次 npm 运行报 os error 112），
  磁盘腾出空间后全部重跑，上表为重跑结果。
- `git commit` 时本机 `core.autocrlf=true` 对新文件报 LF→CRLF 提示，与 round 1 记录的
  vocab.json CRLF 现象同源，仅提示非错误。

## 遗留问题

1. `NativeOcrPaths::resolve` 本体（AppHandle 取 resource_dir/exe_dir 的两行）仍是未直测的
   薄胶水：优先级顺序由 `candidate_roots` + `resolve_roots` 的组合测试锁定。若要直测可走
   tauri 的 `test` feature mock resource_dir（round 1 缺口 3 的 e2e 方向）。
2. 装机级验证（NSIS 安装后 `resource_dir()` 实际落盘）仍未做，round 1 缺口 1 依旧；
   `test:ocr-resources` 只保证"声明与两处摆放一致"，不证明安装器行为。
3. vocab.json 的仓库级 CRLF 修正（`.gitattributes`）仍为 round 1 遗留。
4. macOS/Linux 桌面默认启用原生 OCR 仍留待后续轮次照搬。
