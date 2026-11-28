# 原生 OCR 第二轮子任务：行尾归一（R2 GITATTRIBUTES）

分支 `wip/r2-gitattributes`（基于第一轮 d82e147，独立 worktree）。只做本地提交，不发布。

问题：本机 Git 系统配置 `core.autocrlf=true`（来自 `C:/Program Files/Git/etc/gitconfig`）把
工作区的 `public/models/comer/vocab.json` 检出成 CRLF，`npx tsx scripts/ocr-real-smoke.ts`
在第一个哈希门就抛 `OCR model hash mismatch: vocab.json` 退出（exit 1）。CI（Linux）不受影响。
这正是 NATIVE-OCR-ROUND1.md「本地环境说明」和「尚存缺口 #4」登记的仓库级修正。

## 改了什么

- **新增 `.gitattributes`（43 行，仓库此前没有）**，提交 de8de4b：
  - `* text=auto eol=lf` 兜底：所有文本一律仓库存 LF、检出 LF，与平台无关；
  - 显式 `text eol=lf`：`*.rs` `*.ts` `*.tsx` `*.js` `*.mjs` `*.py` `*.sh` `*.json` `*.toml`
    `*.yml` `*.yaml` `*.xml` `*.html` `*.css` `*.svg` `*.md` `*.txt` `*.asc`（PGP armor 必须字节稳定）
    以及无扩展名文本 `LICENSE` `NOTICE` `.gitignore` `SHA256SUMS`（模式按任意层级匹配）；
  - 显式 `-text`：`*.onnx` `*.png` `*.ico` `*.icns` `*.wasm` `*.cer`，以及未来产物 `*.zip` `*.exe` `*.dll`
    （转换彻底关闭，检出/提交字节不变）。
- **重新检出**：`git rm --cached -r . && git reset --hard` 把整个工作区从 CRLF 刷成 LF。
  期间试过 `git checkout-index -f -a`，无效——`git add --renormalize .` 刚刷新过 stat 缓存，
  checkout-index 把所有条目当作"已最新"跳过了重写；清缓存索引再 reset 是可靠做法。
- **没有任何已跟踪文件的仓库内容变化**：逐 blob 扫描确认历史上不存在 CRLF blob（第一轮所有
  提交都以 LF 入库），`git add --renormalize .` 后暂存区 diff 只有 `.gitattributes` 本身，
  且「除 .gitattributes 外的索引条目 sha256」在 renormalize 前后逐字节一致。

## 为什么之前失败、现在通过

smoke 用 `scripts/ocr-model-pins.json` 对 `public/models/comer` 四个文件做 sha256 校验，
直接读工作区字节。repo 里的 blob 是 LF，但 autocrlf=true 检出后：

| | 行尾 | 大小 | sha256 |
| --- | --- | --- | --- |
| 修复前工作区 | CRLF | 3,934 B | `6ef75b58…`（≠ pin，脚本报错退出） |
| 修复后工作区 | LF | 3,697 B | `1d75cbbe…`（= pin，命中） |

`.gitattributes` 的 `eol=lf` 优先于 autocrlf，检出不再加 `\r`，哈希门通过；
后续 WASM 推理照常（本轮实测 exit 0）。

## 验证数据

- 301 个跟踪文件 = 241 个 `i/lf w/lf`（`git ls-files --eol`）+ 60 个 `-text` 二进制，无遗漏；
- 修复前后对 60 个二进制（3 onnx、52 png、ico、icns、wasm、2 cer）逐一 sha256：**60/60 字节不变**；
- 修复前复现失败（`OCR model hash mismatch: vocab.json`，exit 1）→ 修复后同一命令 exit 0；
- 意外收获：第一轮 Windows 打包（bundle resources）装入 NSIS/便携包的 vocab.json 副本其实
  也是 CRLF 字节（3,934 B，与 pin 不符但功能无害）。本轮之后打包内容即 pin 的 LF 字节
  （3,697 B），模型资源与 `scripts/ocr-model-pins.json` 完全一致。

## 测试结果（2026-11-29 本机，全部通过）

| 测试 | 结果 |
| --- | --- |
| `npx tsx scripts/ocr-real-smoke.ts`（本任务主验证） | 修复前 exit 1（vocab hash）→ 修复后 exit 0，7 组合成识别 + compat 路径全过 |
| `cargo test`（crates/comer-native，默认 feature） | 10 passed |
| ort CLI parity（`--release --features ort`，13 fixtures） | latex 13/13、text top-1 13/13（maxConfΔ 4.17e-2，maxTensorDiff 2.05e-2，与第一轮一致） |
| `cargo test`（src-tauri，`--features native-ocr`，tests/native_ocr.rs） | 2 passed（status + 13 fixtures top-1 全对） |
| `cargo test`（crates/mathcore / crates/mcpserve） | 135 / 7 passed |
| `npx tsx --test src/ocr/comer/native.test.ts` | 7 passed |
| `npx tsx --test src/ink/*.test.ts` | 58 passed |
| `npm run lint` | 0 warnings, 0 errors（145 文件） |
| `npm run smoke` / `smoke:ocr` / `smoke:ai` / `smoke:ink` | 115/115 + 20/20，其余 ok |
| `npm run build` + `npm run test:pack` | dist 构建成功；pack-smoke ok 0.0.2；i18n 349 keys |

package.json 没有 `test` 脚本，「完整 npm test」按第一轮同款 npm 侧套件执行（上表 5 行）。

## 环境插曲（如实记录）

1. 期间磁盘瞬时满（C: 曾到 98%，build 期间 src-tauri/target 生成 4.3G），出现过一次 npm ENOSPC
   和一次 cargo 秒退；清理可再生 npm cache（-2.9G）后重跑即恢复。另因 Windows 临时目录清理
   删掉了 /tmp 下的测试日志，Tauri 测试用 worktree 内被 .gitignore 覆盖的 `tauri-test-out.txt`
   重跑留证（构建已缓存，重跑很快）。
2. **e2e 未重跑**：三个 e2e 脚本要求先起 `npm run dev`（127.0.0.1:47321）再连浏览器，本轮任务
   清单不含 e2e 且约束不起常驻 dev server；本轮改动不涉及任何运行时代码（仅 .gitattributes +
   工作区行尾），第一轮 e2e 全绿的结论不受影响。

## 遗留问题 / 后续

1. **其他 worktree 与已检出副本**：本修复只改属性与 HEAD 之后的检出行为；其他分支/worktree
   （MathScrap、MathScrap-release 等）里已检出为 CRLF 的文件不会自动变 LF，合并本分支后需在
   各自 worktree 执行一次 `git rm --cached -r . && git reset --hard` 刷新（对它们是无内容变化
   的行尾刷新，二进制不受影响）。CI/Linux 环境本来就检出 LF，无需处理。
2. `core.autocrlf=true` 是系统级 Git 配置，未改动（也不需要改，`.gitattributes` 已覆盖）。
3. 未来若引入 Windows 批处理类脚本（`*.bat`/`*.cmd`），需在 `.gitattributes` 补 `eol=crlf`；
   当前仓库没有此类文件。
4. 第一轮遗留 #1/#2/#3（装机级运行验证、macOS/Linux 桌面默认原生、资源路径 e2e）不属于本
   子任务，维持原状。
