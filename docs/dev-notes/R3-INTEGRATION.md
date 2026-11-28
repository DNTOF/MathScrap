# 原生 OCR 第三轮（r2 整合）收尾（R3 INTEGRATION）

分支 `wip/r3-integration`（基于第一轮 d82e147，独立 worktree）。任务：把三个 r2 分支
依次 `git merge --no-ff` 整合进本分支，全量测试保持全绿，`pack:windows` 复核产物。
只做本地提交，不发布。

## 合并了什么

| 合并提交 | 分支 | 带入内容 |
| --- | --- | --- |
| `042b5a9` | `wip/r2-gitattributes`（de8de4b、0ed8619） | `.gitattributes`：`* text=auto eol=lf` 兜底 + 源码/配置显式 `eol=lf` + 二进制 `-text`，根治 autocrlf 把 vocab.json 检出成 CRLF 的问题 |
| `da17c3e` | `wip/r2-resource-path-test`（ace64be、50b3776、9f7954e） | `src-tauri/src/ocr_paths.rs`：`models/comer` 解析抽成特性无关纯函数（`candidate_roots`/`resolve_roots`/`status_at`），8 个回归测试在带/不带 `native-ocr` 的构建里都真跑；新增 `scripts/check-ocr-resources.mjs`（npm run test:ocr-resources） |
| `ea42f47` | `wip/r2-model-dedupe`（5ffd6bf、cd91ead、b854c6e） | 新命令 `ocr_native_model_bytes`（白名单三文件、原始字节 IPC），前端 fetch 失败回退 invoke 读 bundle resource；Windows 打包剔除 dist 重复模型（strip 脚本 + verify→strip 顺序 + `MATHSCRAP_STRIP_DIST_MODELS=1`）；JS 侧 6 个新测试 |

## 合并冲突怎么解的

冲突发生在 `ocr_native.rs` 与 `tests/native_ocr.rs`（`lib.rs` 为相邻改动自动合并，已人工核对）：

- **`src-tauri/src/ocr_native.rs`**：resource-path-test 把常量（`MODEL_DIR`、三个文件名）与
  `find_dir`/`missing_piece`/`status_at` 移进了 `ocr_paths.rs`，model-dedupe 则在原位置引用它们并新增
  `model_bytes_at`/`ocr_native_model_bytes`。解法：**保留 ocr_paths 重构**，丢弃 dedupe 侧的本地重复定义；
  把 `MODEL_DIR` 提为 `pub(crate)` 并新增 `pub(crate) MODEL_FILES`（带 dedupe 原注释）放进 `ocr_paths.rs`，
  `missing_piece` 与 `model_bytes_at` 共用同一份白名单清单。`model_bytes_at` 仍留在 `ocr_native.rs`
  （特性门控、导出路径 `mathscrap_lib::ocr_native::model_bytes_at` 与 dedupe 分支一致），路径解析经
  `NativeOcrPaths::resolve` → `ocr_paths` 纯函数；白名单、无路径穿越、返回原始字节的行为不变。
- **`src-tauri/tests/native_ocr.rs`**：只冲突在 import 块。合并两边用例——resource-path-test 的
  `status_at`/`NativeOcrPaths` 改从 `ocr_paths` 导入，dedupe 的 `model_bytes_at` 加入
  `ocr_native` 导入；`status_reports_a_usable_install`、`all_fixtures_match_the_web_baseline`（r1）、
  `model_bytes_serve_the_bundled_files`、`model_bytes_reject_unknown_names_and_missing_directories`（r2）
  四个用例全保留，`ocr_paths.rs` 内联 8 个测试也全保留。
- **`src-tauri/src/lib.rs`**：合并后核对——`pub mod ocr_paths;`（resource-path-test）与
  `use ocr_native::{ocr_native_available, ocr_native_model_bytes, ocr_native_recognize}` +
  `native_handler!` 宏里的 `ocr_native_model_bytes`（model-dedupe）都在，且 model_bytes 仅在
  `#[cfg(feature = "native-ocr")]` 下注册；无 feature 壳照旧只应答 `ocr_native_available` stub。

过程说明：三个合并提交最初用了 worktree 默认作者，随后用 filter-branch 一次性把这几个提交的
author/committer 改为 DNTOF（树内容 diff 为空，仅身份修正）。

## .gitattributes 生效验证

本 worktree 建立时还没有 .gitattributes，合并后按 r2 验证过的方式刷新检出
（`git rm --cached -r . && git reset --hard`，无内容变化、只刷行尾）：

- `git ls-files --eol`：247 个 `i/lf w/lf` + 60 个 `-text` 二进制 = 307 个跟踪文件，无 w/crlf、无 mixed；
- `public/models/comer/vocab.json`：检出 3,697 B、LF，sha256 `1d75cbbe…` 与 `scripts/ocr-model-pins.json` 一致；
- `npm run test:ocr-resources`：通过，并按任务扩展了两项静态检查——
  (i) `tauri.windows.conf.json` 的 `beforeBuildCommand` 里 `verify-packaged-dist` 在 `strip-dist-models`
  之前（verify 对全量 dist 含模型哈希校验，然后才剔除）；(ii) `package-windows.sh` 设了
  `MATHSCRAP_STRIP_DIST_MODELS=1`。

## 警告清理（dbdad04，单独提交，不改行为）

任务列出的 4 处全部处理：comer-native `source.rs` 的 `unused_mut`、`sigma.rs` 的 `Bounds.x0`
dead_code（连同构造点一起删字段）、`main.rs` `build_sessions` 未用参数（改为函数入口一处
`let _ = (models, decoder_file, pad_len, pad)`，替换原先散在各 cfg 分支里的局部静默）、
mcpserve `secret.rs` 的三个测试专用 SID 导入（移进 `#[cfg(test)]` 局部导入）。

编译中还暴露了任务清单之外、基线就存在的 3 条 CLI 死代码警告（前几轮输出被截断未记录）：
`sum_diff` 计算后从未使用、`Dims.height/width` 与 `Fixture.dims`/`tensor_abs_sum` 反序列化后从未
读取——同提交一并移除。`mask_diff` 及其 top-1 判定逻辑、fixture JSON 格式（serde 默认忽略未知键）
均未动，CLI 输出与判定完全不变。

修复后 `cargo build`（默认 / `--features ort` / `--features tract`）与 `cargo check -p mcpserve`
全部 0 警告。

## 全量测试（2026-11-29 本机，全部通过）

| 测试 | 结果 |
| --- | --- |
| `cargo test`（crates/comer-native，默认 feature） | 10 passed |
| `src-tauri` cargo test（无 feature） | 8 passed（ocr_paths 回归；native_ocr.rs 按 cfg 为空） |
| `src-tauri` cargo test `--features native-ocr` | 8 + 4 passed（status、model_bytes×2、13 fixtures，集成测试 2.68 s） |
| ort CLI parity（`--release --features ort`，13 fixtures） | latex 13/13、text top-1 13/13（maxConfΔ 4.17e-2、maxTextConfΔ 1.94e-2、maxTensorDiff 2.05e-2，与 r1/r2 逐位一致；a2-eq-b-w5 单行 latex=FAIL 仍是已记录的 beam-2 近平手重排，top-1 通过） |
| `npx tsx --test src/ocr/comer/native.test.ts` | 13 passed（r1 的 7 + dedupe 新增 6） |
| `npx tsx --test src/ink/*.test.ts` | 58 passed |
| `crates/mathcore` cargo test | 135 passed |
| `crates/mcpserve` cargo test | 7 passed |
| `npx tsc -b` | OK |
| `npm run lint` | 0 warnings / 0 errors（147 files） |
| `npm run smoke` | 115/115 formula + 20/20 shared-sheet |
| `npm run smoke:ocr` / `smoke:ai` / `smoke:ink` | ok |
| `npm run test:pack` | pack-smoke ok 0.0.2 · i18n 349 keys |
| `npm run test:ocr-resources`（扩展后） | ok（3 个声明文件三处一致 + 构建顺序两项新检查） |
| `npx tsx scripts/ocr-real-smoke.ts` | exit 0（本机 core.autocrlf=true 直接通过，即 r2 gitattributes 的主验证项） |

package.json 没有 `test` 脚本；npm 侧以上表脚本全集为准，口径与 r1/r2 相同。浏览器 e2e 本轮未跑
（约束不起常驻 dev server；前端改动全部来自 r2 已验证分支，r1 在同基线 e2e 全绿）。

## 体积表（0.0.2，本机 x64，unsigned，pack:windows 实跑）

| 项 | r2-model-dedupe 报告 | 本轮 | 差异 |
| --- | --- | --- | --- |
| NSIS 安装包 `…-setup.exe` | 22,191,878 B | **22,191,167 B**（21.16 MiB） | −711 B |
| 便携版 zip | 24,531,464 B | **24,531,097 B**（24 MiB） | −367 B |
| `mathscrap.exe` 本体 | 34,517,504 B | **34,515,968 B** | −1,536 B |

差异原因：本轮警告清理从 CLI/管线二进制里删掉了少量死代码（exe −1,536 B），NSIS/zip 的剩余差值
来自 exe 内容变化与每次构建不同的时间戳/元数据；打包流程与 r2 完全一致（verify 全量 dist → strip
三件套 → tauri 内嵌 → NSIS + zip + SHA256SUMS）。

产物内容核对（7-Zip 列表 + 抽取验证）：

- NSIS 与 zip 内 `models/comer` 各只有 **一份** 三件套（encoder 3,460,779 + decoder 4,118,047 +
  vocab 3,697），dist 里的重复副本确认被 strip；
- zip 内 `vocab.json`：3,697 B、LF、sha256 `1d75cbbe…` = `scripts/ocr-model-pins.json` 的 pin；
- zip 布局与安装后一致：`mathscrap.exe` + `models/comer/…`（共 4 个文件）；
- SHA256SUMS 由 `checksum-artifacts.mjs` 生成（setup `ca70c9ec…`，zip `1cb085d3…`）。

## 遗留问题

1. **装机级运行验证仍未做**（继承 r1 缺口 #1）：NSIS 静默安装与便携 zip 启动没有在本机执行过；
   "安装后 fetch 404 → invoke → ort-web 会话"链路由单测覆盖（mock invoke + 假 fetch + Rust 侧逐字节），
   但未在真实安装目录端到端跑过。
2. **macOS / Linux 桌面**默认启用原生 OCR 仍留待后续轮次照搬（r1 缺口 #2）。
3. `NativeOcrPaths::resolve` 本体（AppHandle 取 resource_dir/exe_dir 的两行胶水）仍未直测，优先级
   顺序由 `candidate_roots` + `resolve_roots` 组合测试锁定；直测需 tauri mock resource_dir 或 e2e
   （r1 缺口 #3 方向）。
4. Windows 强制 `?ocr-compat=1` 的回退理论可用（compat decoder 留在 dist，encoder/vocab 走
   invoke），未实机验证（r2 dedupe 遗留 #2）。
5. 三个合并提交经 filter-branch 修正作者后 SHA 已变（现为 `042b5a9`/`da17c3e`/`ea42f47`）；旧 SHA
   只存在于本分支 reflog，不影响其他分支与 worktree。
6. e2e（浏览器三脚本）本轮未重跑，理由见测试表下方说明。
