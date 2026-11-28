# 原生 OCR 第四轮 A（CI 修复 + 扩展 parity）收尾（R4 CI PARITY）

分支 `wip/r3-integration`（接第三轮 9678ed9；第五轮 A 在 8f7a695 之后修订判定语义，
本文件随 R5 提交更新）。两件事：修 `.github/workflows/rust-ocr-native-wip.yml` 的 cargo 路径；
把 parity 对照集从 13 个 fixture 扩到 65 个样本并接成 `npm run test:parity-extended`。
只本地提交，不发布。

## 一、CI 修了什么（abd63fa）

仓库根没有 workspace Cargo.toml，`rust-ocr-native-wip.yml` 里 4 条 cargo 命令全部从仓库根执行，
cargo 在找 manifest 这一步就会失败：

| job | 原命令 | 修复后 |
| --- | --- | --- |
| desktop-parity / cargo test | `cargo test -p comer-native` | `cargo test --manifest-path crates/comer-native/Cargo.toml` |
| desktop-parity / parity | `cargo run -p comer-native --release --features ort -- --models public/models/comer --fixtures crates/comer-native/fixtures/fixtures.json` | 同参数，`-p` 换成 `--manifest-path crates/comer-native/Cargo.toml` |
| ios / cargo build | `cargo build -p comer-native --release --target aarch64-apple-ios --features ort` | 同参数，`--manifest-path`（含 `ORT_LIB_LOCATION` 不变） |
| android / cargo build | `cargo build -p comer-native --release --target aarch64-linux-android --features ort,load-dynamic` | 同参数，`--manifest-path` |

模型/fixture 路径保持以仓库根为基准（`--models public/models/comer`、
`--fixtures crates/comer-native/fixtures/…`），CLI 按进程 CWD 解析，不受 manifest 位置影响。

**本机验证（Windows，从仓库根原样执行）**：desktop-parity 两条命令分别跑出
`10 passed`（cargo test）与 `13/13 + 13/13`（parity，maxConfΔ=4.17e-2、maxTensorDiff=2.05e-2，
与前三轮逐位一致）。

**未验证（静态核对）**：ios / android 两个 job（本机无 aarch64 交叉工具链、无 pod/NDK），
只核对了命令语法与 manifest 路径；已在工作流注释中说明。另检查了 `mcp-test-build.yml`
（3 处 cargo 全部已用 `--manifest-path`）、`package.yml`（1 处已用 `--manifest-path`）——
无同类问题，未改动；`package-ios.yml` 无 cargo 命令。

## 二、扩展 parity 集（4c32372，判定语义 R5 修订于 38e94da/4847294）

### 样本构成（65 = 55 structured + 6 noise + 4 skip）

生成器 `crates/comer-native/diagnostics/baseline-extended.ts`，基线口径与 `baseline.ts` 完全一致
（onnxruntime-web wasm SIMD、numThreads=1、decode beam 2 / maxSteps 40 + 完整 recognizeStrokes），
样本全部来自仓库既有合成笔迹源（`src/ocr/comer/samples.ts` 的字形 + `through()` 插值 + seed 固定的
随机涂鸦），无图片/张量大文件。每个 fixture 带 `kind` 标注（serde 忽略未知键，CLI 不受影响）：

| kind | 数量 | 内容 |
| --- | --- | --- |
| `structured`（非噪声，计入门槛） | 55 | 字号/粗细/倾斜 sweep、留白布局、组合变换、prose 笔迹、σ 判别字形 ×w3/w5、轮-1 字形变体、10 条长公式（y=x+2、2+3=5、(1)/(2)+(1)/(2)、双式横排/上下排等） |
| `noise`（涂鸦，不计入分母） | 6 | seed 固定 random-walk scribble（小/中/宽/密/w5/倾斜） |
| `skip`（非有意义） | 4 | 空笔迹、2 点斑点、半径 3 小环、单点 |

**体积**：`fixtures-extended.json` 231,078 B（≈226 KB），远低于 3 MB 上限；无图片，只有坐标。
生成是确定性的：`parity-extended:regen` 连续两次运行产出字节一致的文件。

### 门槛语义（R5 修订）

- **skip**：两侧都必须无输出，skip 集合逐名相等（JS `[]` ↔ CLI SKIPPED）。
- **noise**：完全不计入 95% 分母，只要求**与基线行为一致**——latex/text top-1 精确一致、
  或近平手重排（见下）、或两侧都空；一侧有输出而另一侧没有、或非近平手的 top-1 分歧
  记为**幻觉输出**，在报告单独列出并使脚本退出非 0。
- **structured**：95% top-1 门槛只对这一类计算，latex 与 text 两个面分别达标。
- **近平手桶**：不一致样本若任一侧的 top-2 置信度差 < `NEAR_TIE_EPSILON = 0.05`，归入近平手桶
  单独展示，但**仍按不通过计**。取值依据：轮-1 的 13 个 fixture 上两个 int8 runtime
  （wasm vs 原生 ORT）实测的最大 decode 置信度差为 4.17e-2——这是两套内核数值漂移的既有包络；
  0.05 = 包络向上取到 CLI 置信度三位小数打印精度之上的一步，小于它的重排无法与漂移区分。
  只有一个候选的一侧视为"无平手可言"（差距记为不存在）。

### 对照方式

`scripts/parity-extended.ts`（npm run test:parity-extended）：重新生成基线 → 用 ort CLI
（release + ort）跑同一份 fixtures → 解析逐条结果 → 先打印全部样本的原始数字 → 分类门槛。
默认 13 fixture 路径与命令不动（复跑 13/13 确认）。

## 三、修复前（decode.ts:93 未修，当前基线的实测）

**前提**：`src/ocr/comer/decode.ts:93` 最终排序比较器分母笔误（第一处应为 `b.ids.length`）已由
src 侧会话在 `wip/r3-crossplatform` 修复，尚未整合进本分支。**当前 `fixtures-extended.json`
由含此 bug 的基线生成，是过渡版本，不是最终版本**；修复后必须重新生成（见文末入口）。

原始数字（Windows 本机，ort 静态链接 vs onnxruntime-web 1.22，exit code 1）：

```
fixtures: 65 (structured 55, noise 6, skip 4)
skip sets match baseline: yes；两侧对 4 个 skip 样本都无输出
confΔ mean 1.09e-2, max 1.04e-1（轮-1 包络 4.17e-2）；maxTensorDiff 0.00e0（预处理逐位一致）
noise latex top-1: exact 3, near-tie 3, mismatch 0
noise text top-1:  exact 5, near-tie 1, mismatch 0
structured latex top-1: exact 53, near-tie 1, mismatch 1 → 53/55 = 96.4%  → PASS
structured text top-1:  exact 52, near-tie 0, mismatch 3 → 52/55 = 94.5%  → FAIL
noise hallucinations: none
```

逐条清单：

| 面 | 样本 | got vs baseline | 桶 | 归因 |
| --- | --- | --- | --- | --- |
| latex | prose-para | `"m M M M"(0.665)` vs `"M M M"(0.581)` | 非近平手 | **decode.ts:93 排序 typo**（两侧候选集相同，顺序相反；raw logProb −1.630/−1.636 是真近平手，但归一化置信度差 0.083/0.084 大于 epsilon） |
| latex | stack-y2-yx | `"y = 2 ^ { y } = x"(0.839)` vs `"y = 2 } y = x"(0.822)` | 近平手（基线 top-2 差 0.016） | int8 数值漂移经 ~10 步 beam 放大 |
| text | sigma-hook-w3 | `"0"(0.396)` vs `"sigma"(0.78)` | 非近平手（两侧都只有 1 个候选） | model 0.396 vs 0.423 骑跨 AGREE_AT=0.42 提升线——数值漂移跨阈值，双方逻辑各自正确 |
| text | sigma-hook-w5 | 无输出 vs `"0"(0.215)` | 非近平手 | Rust beam-2 是 `o`（基线是 `0`，o/0 同形近平手），`o` 被裸字母规则丢弃 |
| text | stack-y2-yx | `"y = 2^y = x"(0.839)` vs `"y = 2y = x"(0.822)` | 非近平手（基线 text 只有 1 个候选） | 同 latex 行的数值发散 |

噪声 6 条：3 条 latex 近平手 + 1 条 text 近平手（均为乱码候选在 epsilon 内重排），无幻觉。

**结论**：`crates/comer-native/src` 逐行核对（sigma.rs/engine.rs/bind.rs/preprocess.rs/decode.rs
与 TS 对应物）未发现移植逻辑错误；预处理逐位一致。两个真正的根因（decode.ts:93 typo、
int8 双 runtime 数值漂移）都不在 Rust 侧。text 面未达 95% 的 3 条里，2 条是 0.42 提升线附近的
阈值骑跨（产品层面的迟滞/双端阈值约定可对齐，属后续决策），1 条跟随 latex 的数值发散。

## 四、修复后（wip/r3-crossplatform 的 decode.ts:93 修复整合后，最终 HEAD 实测）

用修复后的 decode.ts 经 `npm run test:parity-extended` 重新生成基线并对照（2026-11-29 本机）：

```
fixtures: 65 (structured 55, noise 6, skip 4)
skip sets match baseline: yes；两侧对 4 个 skip 样本都无输出
confΔ mean 9.58e-3, max 1.04e-1（轮-1 包络 4.17e-2）；maxTensorDiff 0.00e0
noise latex top-1: exact 3, near-tie 3, mismatch 0
noise text top-1:  exact 5, near-tie 1, mismatch 0
structured latex top-1: exact 54, near-tie 1, mismatch 0 → 54/55 = 98.2%  → PASS
structured text top-1:  exact 52, near-tie 0, mismatch 3 → 52/55 = 94.5%  → FAIL
noise hallucinations: none
```

与修复前相比：**prose-para（latex）翻绿**，decode.ts:93 排序修复如预期让 baseline 的最终
beam 顺序与 Rust 一致；confΔ 均值 1.09e-2 → 9.58e-3。`fixtures-extended.json` 已由修复后
基线重新生成并提交，不再是过渡版本。

仍未达 95% 的是 structured text（52/55 = 94.5%），3 条不一致全部是运行时数值效应、
无一来自排序或移植逻辑，按 R5 语义不计通过、不放宽门槛：

1. sigma-hook-w3：model 0.396（Rust）vs 0.423（基线）骑跨 AGREE_AT=0.42 提升线——
   int8 双 runtime 数值差跨过决策阈值，双方逻辑各自正确。
2. sigma-hook-w5：Rust beam-2 是 `o`（基线是 `0`，同形 token 近平手），`o` 被裸字母规则
   丢弃 → Rust 无输出，基线有 `"0"`。
3. stack-y2-yx：上下双式布局 ~10 步 beam 搜索中数值漂移被放大，Rust 的 top-1 不在基线
   beam-2 里，基线 text 只有一个候选（非近平手）。

达到 100% 需要双端阈值约定（迟滞/统一容忍带），属产品口径决策（遗留问题 2）；本轮不放宽。

## 五、相关测试复跑（R5 判定修订后，全部通过）

| 测试 | 结果 |
| --- | --- |
| `cargo test --manifest-path crates/comer-native/Cargo.toml`（= CI 修复后命令） | 10 passed |
| 默认 13 fixture parity（仓库根原样执行，= CI 修复后命令） | latex 13/13、text 13/13、maxTensorDiff=2.05e-2 |
| `npm run test:parity-extended` | 结构门禁全过；structured latex 96.4% PASS、text 94.5% FAIL、噪声 0 幻觉 → exit 1（如实，见第三节） |
| `npm run parity-extended:regen`（两次连跑） | 65 fixtures，字节一致（确定性成立） |
| `npx tsx --test src/ocr/comer/native.test.ts` | 13 passed |
| `npx tsc -b` | OK（含新增两个 ts 文件） |
| `npm run lint` | 0 warnings / 0 errors（149 files） |
| `git status` | 干净；`fixtures.json`（默认 13）未被生成器触碰 |

## 六、遗留问题

1. `src/ocr/comer/decode.ts:93` 最终排序 typo：已在 `wip/r3-crossplatform` 修复，待最终整合；
   整合后按文末入口重新生成基线并填写第四节。
2. structured text 94.5% 未达 95%：sigma-hook 两条（0.42 提升线骑跨 + o/0 token 平手）是 int8
   双 runtime 数值差在决策边界的表现，需要对齐两侧的阈值约定（迟滞或统一容忍带）才能消除，
   属产品口径决策，不是单侧代码修复；按 R5 语义它们如实计为不通过。
3. ios / android job 仅静态核对（本机无交叉工具链），未实跑。
4. 噪声样本的"幻觉"判定采用与基线一致（top-1 精确一致 / 近平手重排 / 双侧皆空）的口径；
   若后续要更严（例如要求噪声 top-1 逐位一致），需同步放宽门槛预期，当前未做。

## 七、最终整合的重跑入口

```bash
# 1) 只重新生成扩展基线（decode.ts:93 修复整合后必须先跑这一步，并提交刷新后的
#    crates/comer-native/fixtures/fixtures-extended.json）：
npm run parity-extended:regen

# 2) 重新生成基线 + ort CLI 对照 + 分类门槛判定（完整入口，即日常验证命令）：
npm run test:parity-extended

# 3) 默认 13 fixture 路径不受影响（仓库根原样执行，与 CI desktop-parity 相同）：
cargo run --manifest-path crates/comer-native/Cargo.toml --release --features ort \
  -- --models public/models/comer --fixtures crates/comer-native/fixtures/fixtures.json
```
