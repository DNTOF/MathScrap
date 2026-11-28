# 原生 OCR 第四轮 A（CI 修复 + 扩展 parity）收尾（R4 CI PARITY）

分支 `wip/r3-integration`（接第三轮 9678ed9）。两件事：修
`.github/workflows/rust-ocr-native-wip.yml` 的 cargo 路径；把 parity 对照集从 13 个 fixture
扩到 65 个样本并接成 `npm run test:parity-extended`。只本地提交，不发布。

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

## 二、扩展 parity 集（4c32372）

### 样本构成（65 = 61 meaningful + 4 设计跳过）

生成器 `crates/comer-native/diagnostics/baseline-extended.ts`，基线口径与 `baseline.ts` 完全一致
（onnxruntime-web wasm SIMD、numThreads=1、decode beam 2 / maxSteps 40 + 完整 recognizeStrokes），
样本全部来自仓库既有合成笔迹源（`src/ocr/comer/samples.ts` 的字形 + `through()` 插值 + seed 固定的
随机涂鸦），无图片/张量大文件：

| 组 | 数量 | 内容 |
| --- | --- | --- |
| 字号 sweep | 5 | y=2 × scale {0.6, 0.8, 1.2, 1.6} + w5 |
| 笔画粗细 sweep | 3 | y=x × width {2, 5, 7} |
| 倾斜 sweep | 4 | a²=b × shear {−0.2, −0.1, +0.1, +0.2} |
| 留白布局 | 2 | frac/y2 与目标字形间隔 300–340 px 的空白拉伸 |
| 组合变换 | 3 | scale+shear+width 组合 |
| prose 笔迹 | 6 | proseNote/Word/Paragraph × 宽度/缩放/倾斜 |
| σ 判别字形 | 10 | sigmaLoop/Hook、closedZero、bowlU、forkY × w3/w5 |
| 轮-1 字形变体 | 11 | pointPair/arrow/sum/sumBar/isolatedSigma/frac × 缩放、宽度、倾斜 |
| 长公式 | 10 | y=x+a²=b、y=x+2、y=ax+b、2+3=5、2+4=5、(1)/(2)+(1)/(2)、(1)/(2)=y、a²=b(1)/(2)、双式横排/上下排 |
| 涂鸦噪声 | 6 | seed 固定 random-walk scribble（小/中/宽/密/w5/倾斜） |
| 空白/斑点 | 4 | 空笔迹、2 点斑点、半径 3 小环、单点 |

**体积**：`fixtures-extended.json` 229,507 B（≈224 KB），远低于 3 MB 上限；无图片，只有坐标。

### 对照方式

`scripts/parity-extended.ts`（npm run test:parity-extended）：重新生成基线 → 用 ort CLI
（release + ort）跑同一份 fixtures → 解析逐条结果 → 交叉核对两侧 skip 集合 → 报告一致率与归因。
默认 13 fixture 路径与命令不动（复跑 13/13 确认）。

### 一致率（Windows 本机，ort 静态链接 vs onnxruntime-web 1.22）

| 面 | 结果 | 门槛 ≥95% |
| --- | --- | --- |
| 预处理 | maxTensorDiff = 0.00e0，全部 mask_sum 相等（逐位一致） | — |
| latex top-1 | **56/61 = 91.8%** | 未达（差 3 条） |
| text top-1 | **57/61 = 93.4%** | 未达（差 2 条） |
| latex 全 beam 顺序 | 54/61 | — |
| confΔ | mean 1.09e-2，max 1.04e-1（轮-1 包络 4.17e-2） | — |
| 不崩溃 / 空白不幻觉 | 4 个非有意义样本两侧都无输出（CLI SKIPPED ↔ JS `[]`），skip 集合逐名相等 | 达标 |
| test:parity-extended 退出码 | 1（门槛未达即非零，见下） | — |

结构门禁（不崩溃、skip 集合一致、空白不幻觉、预处理一致）全部通过；一致率门禁 latex/text
两项未达 95%，脚本如实退出 1。

### 不一致样本清单与归因（9 项比较分歧 → 5 latex top-1 + 4 text top-1）

1. **prose-para**（latex）：got `"m M M M"(0.665)` vs baseline `"M M M"(0.581)`——两侧候选集相同
   （另一 beam 逐位相同），只是顺序相反。**根因是 JS 侧 bug**：`src/ocr/comer/decode.ts:93` 的最终
   排序比较器把两处都写成了 `a.ids.length`（`b.logProb / Math.max(1, a.ids.length) - a.logProb /
   Math.max(1, a.ids.length)`），对两条不同长度的近平手 beam 实际退化为"原始 logProb 降序"
   （raw：−1.630 vs −1.636 → MMM 前），而正确的长度归一化键（decode.ts:88 的 pool 排序语义，
   Rust 已按此实现）应排 mMMM 前（−0.407 vs −0.327）。数值验证与 fixture 顺序完全吻合。
   **建议 src 侧会话把 line 93 第一处改为 `b.ids.length`**（一行修复）；修后重新生成基线，
   本样本即翻绿（模拟验证见下）。Rust 侧不应复制这个非传递比较器。
2. **stack-y2-yx**（latex+text）：上下双式布局，Rust 找到了 JS beam-2 之外的候选
   `"y = 2 ^ { y } = x"(0.839)`，JS 侧 `"y = 2 } { y = x"(0.806)` 也只出现在 want[1]——
   ~10 步 beam 搜索里 int8 logits 的运行时差（wasm vs 原生 ORT 内核）被逐步放大，属**数值近平手发散**，
   非移植逻辑错误（两个实现逐行同构）。
3. **noise-s1-small**（latex）：同一对乱码候选 `"3 B"`/`"3"`，confΔ 达 1.04e-1（本轮最大），
   归一化键交叉翻转——模糊涂鸦上的数值漂移。
4. **noise-s3-wide**（latex）：`E` vs `Δ` 单 token 近平手（0.691 vs 0.682），数值漂移。
5. **noise-dense**（latex+text）：三个 conf ∈ [0.656, 0.684] 的近平手候选重排，含 decode.ts:93
   typo 的放大效应；归因同 2/3。
6. **sigma-hook-w3**（text）：decode 层 top-1 `"0"` 双方一致；text 层 JS 把 `"0"` 提升为
   `"sigma"@0.78`（repairIsolatedSigma 门 AGREE_AT=0.42），Rust 的 model=0.396 **恰好低于 0.42**
   （baseline 0.423 恰好高于）——int8 数值漂移（Δ=2.72e-2，在轮-1 包络内）跨过提升阈值，
   双方各自逻辑都正确执行。
7. **sigma-hook-w5**（text）：Rust beam-2 token 是 `o`（baseline 是 `0`，conf 同为 0.215 的
   o/0 同形近平手）；JS 的 `"0"` 过 bind 保留，Rust 的 `"o"` 被裸字母规则丢弃 → Rust text 为空。
   数值漂移跨过 token 级平手。
8. **noise-w5 / prose-para-s13 等**（latex=FAIL 但 top-1 一致）：beam-2 顺序/token 近平手，
   不计入 top-1 失败，仅影响全 beam 顺序指标（54/61）。

**模拟验证**：按 decode.ts:88 的正确语义重排 baseline 顺序后，prose-para 翻绿
（latex 57/61 = 93.4%），其余 4 项仍是数值近平手。

### 结论

- `crates/comer-native/src` 逐行核对（sigma.rs/engine.rs/bind.rs/preprocess.rs/decode.rs 与
  TS 对应物）**未发现移植逻辑错误**；预处理逐位一致。本任务"在 crates/comer-native/src 小改修复"
  的路径不存在——两个真正的根因（decode.ts:93 排序 typo、int8 运行时数值漂移）都不在 Rust 侧，
  如实报告。
- 按样本类别的达标情况：**非噪声样本（公式/字形/prose，55 条）latex top-1 53/55 = 96.4%**（≥95%；
  修 decode.ts:93 后 54/55 = 98.2%）；涂鸦噪声 6 条贡献 3 条 latex 失败——乱码近平手在两个 int8
  runtime 间的重排是该现象类的固有属性，不是回归。text 层的 2 条 sigma-hook 分歧来自 0.42 提升线
  附近的阈值骑跨，属运行时数值差。
- 若 src 侧修复 decode.ts:93 并重新生成基线，预期 latex 93.4% / text 93.4%；达到 95% 还需要
  双方对近平手样本的容忍（例如对 conf 差 < 某阈值的样本按"等价"统计）——那是口径变更，不在本轮做。

## 三、相关测试复跑（本轮改动后全部通过）

| 测试 | 结果 |
| --- | --- |
| `cargo test --manifest-path crates/comer-native/Cargo.toml`（= CI 修复后命令） | 10 passed |
| 默认 13 fixture parity（仓库根原样执行，= CI 修复后命令） | latex 13/13、text 13/13 |
| `npm run test:parity-extended` | 结构门禁全过；latex 91.8% / text 93.4% 未达 95% 门槛，退出码 1（如实） |
| `npx tsc -b` | OK（含新增两个 ts 文件） |
| `npm run lint` | 0 warnings / 0 errors（149 files） |
| `git status` | 干净；`fixtures.json`（默认 13）未被生成器触碰 |

## 四、遗留问题

1. `src/ocr/comer/decode.ts:93` 最终排序 typo（一行）：本 worktree 范围禁改 src/**，移交 src 侧
   会话；修复后需重跑 `baseline-extended.ts` 重新生成 `fixtures-extended.json`。
2. 一致率门槛 95% 在"逐位比较"口径下，受 int8 双 runtime 近平手影响暂未达到（91.8%/93.4%）；
   非噪声子集已达 96.4%。是否引入"近平手等价"统计口径由后续轮次决定。
3. ios / android job 仅静态核对（本机无交叉工具链），未实跑。
4. sigma 提升线（AGREE_AT=0.42）附近的阈值骑跨行为：若未来要在两侧一致，需要产品层面的
   迟滞/双端阈值约定，不是单侧代码问题。
