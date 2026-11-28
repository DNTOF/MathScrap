# 原生 OCR 第五轮子任务：classifyInk gate 移植 Rust（R4 CLASSIFYINK RUST）

分支 `wip/r3-crossplatform`（f4b8b1e 之后继续）。目标：把 gate 的唯一 JS 残留（`src/ocr/gate.ts` 的
classifyInk 族）移植到 Rust 并接线，使「原生路径上模型之前的一切都在 Rust」。只做本地提交，不发布。
遵守本会话边界：未改 `src-tauri/src/ocr_native.rs`、`crates/comer-native/src/ort_engine.rs`、
`build.rs`、`.github/workflows/*.yml`、`crates/comer-native/fixtures|diagnostics`。

## 追加：decode.ts beam 最终排序比较器 bug（提交 ccf0b69）

扩展 parity 在 JS 基线里发现的真 bug，本会话修复：

- **bug**：`src/ocr/comer/decode.ts` 原 93 行，beam 最终排序比较器写成
  `b.logProb / Math.max(1, a.ids.length) - a.logProb / Math.max(1, a.ids.length)`——两处分母都是
  `a.ids.length`，比较器退化为 raw logProb 降序（且是不一致比较器：cmp(a,b) ≠ −cmp(b,a)），不同长度
  候选之间的最终 top-1 排序会错。同文件 88 行 pool.sort 的写法（各自长度）是对的。
- **修复后 JS↔Rust 语义对照**（逐条核对 `crates/comer-native/src/decode.rs` 尾部，完全一致）：
  1. finished 候选优先：两侧都是 `done 非空 ? done : beams`；
  2. 长度归一化分母用各自长度：`logProb / max(1, ids.length)` 逐候选；
  3. 并列稳定性：JS `Array.prototype.sort` 自 ES2019 起稳定（WebView2/现代内核均满足），Rust
     `sort_by` 稳定——并列时保持输入顺序；
  4. `slice(0, width)` 截断 + 去掉 sos（JS `ids.slice(1)`，Rust `ids.remove(0)`）。
- **测试**：排序逻辑抽成导出的纯函数 `rankFinalBeams`（beamSearch 尾部调用，运行时行为就是这一处
  修复），`src/ocr/comer/decode.test.ts`（新建）5 个单测直接构造 beams：长度不同的 LONG/SHORT 对
  （raw 排名与归一化排名相反，raw 排序会返回反序）、finished 优先、无 finished 回退、width 截断与
  sos 剥离、并列稳定性；另有 1 个假 session 的 greedy 端到端测试。**未重新生成 fixtures-extended.json**
  （该文件由 wip/r3-integration 会话管理，整合时在合并本修复后统一重新生成）。
- **对 parity 的影响**：13-fixture 集合从未触发此 bug——Rust（一直正确）与其 13/13 对齐；本机
  `ocr-real-smoke` 的 7 个合成样本 top-1 在修复后逐字不变（已实测）。偏差只会出现在「候选长度不同且
  raw 与归一化排名相反」的输入上，扩展 parity 语料正是这类输入的来源；合并本修复后重新生成
  fixtures-extended 应使 JS 基线与 Rust 一致。
- 测试结果：tsc ✓、lint 0/0（149 files）、decode.test.ts **6/6**、native.test.ts 19/19、ink 58/58、
  ocr-real-smoke exit 0、comer-native 20/20、src-tauri 带 feature 8+4+1、smoke:ocr / test:pack /
  test:ocr-resources / test:gate-parity 全过（均为修复后复跑）。

## 移植对照表（gate.ts → crates/comer-native/src/gate.rs）

| TS（src/ocr/gate.ts） | Rust（gate.rs） | 说明 |
| --- | --- | --- |
| `classifyInk(strokes): 'formula'\|'text'` | `classify_ink(&[Stroke]) -> InkRole` | `looks_like_prose ? Text : Formula`；空输入='formula'（与 TS 一致；分发器在此前已挡空墨迹） |
| `mathCues` | `math_cues(&[Stroke]) -> Vec<&'static str>` | 顺序逐项一致：arrow/equals/fraction/superscript/paren/sum/sigma |
| `looksLikeProse` | `looks_like_prose` | 含 boxes 的 `y1,x0` 排序、中位数取 `floor(len/2)`、行分组（对 `items[0].y1` 判定）、每行的 similar/stepped/span 三条 |
| `hasSumLike` | `has_sum_like` | `find` 第一个 tall zigzag；其余元素 = 索引过滤（对应 JS 对象同一性） |
| `looksLikeIsolatedSigma` | `looks_like_isolated_sigma`（已有，未动语义） | 改用共享的 `js_sign`（行为不变，原实现内联的符号判断即此语义） |
| `hasEquals` | `has_equals` | top/bot 选择、overlap/gap/width 三个阈值 |
| `hasFractionBar` | `has_fraction_bar` | others 按索引排除自身；above/below 判定 |
| `hasSuperscript` | `has_superscript` | `big !== small` → `i != j` |
| `hasParen` | `has_paren` | 高度下限、中点/chord 偏移 |
| `bounds` | `bounds`（gate 版，全 8 字段） | **空输入哨兵 {0,0,1,1,1,1,0,0}**——注意 cx/cy 与 x0/x1 不一致是 TS 原样；与 bind.ts 的 bounds（无哨兵）刻意不合并 |

### 语义差异点（都写在 gate.rs 模块注释里）

1. **Math.hypot**：ECMAScript 与 Rust `f64::hypot` 都是 implementation-approximated，可差 1-2 ulp；
   只影响恰好压线的比较，固定种子语料不构造这种点。引擎侧既有移植同样如此（13-fixture parity 一直绿）。
2. **Math.sign vs f64::signum**：JS 对 ±0 返回 0，Rust signum 返回 ±1。唯一调用点有 `|dx|≥1.5` 前置，
   仍实现了 `js_sign`（>0→1, <0→-1, 其余→0）防止复用时回归。
3. **比较器 falsy 语义**：JS `(a,b)=>a.y1-b.y1||a.x0-b.x0` 在首项为 0/−0/NaN 时落到次项；Rust 侧用
   `js_two_term`/`sort_x0` 显式表达（finite 输入下 NaN 不可达，仍防御）。
4. **对象同一性 → 索引比较**：`x !== sigma`、`big !== small`、`o !== s` 全部映射为索引不等。
5. **Unicode/正则**：gate 无正则、无字符串处理（纯几何+固定字面量），无 Unicode 分歧；正则差异
   只存在于 bind.ts 侧（Rust 早已移植并有 parity）。
6. **浮点顺序**：所有表达式保持 TS 的运算顺序与字面量（`28f64.max(b.w*1.35)` 等）。

## 分发器接线（任务 2）

- **`src-tauri/src/ocr_gate.rs`（新文件）**：命令 `ocr_classify_ink(strokes) -> Result<{role, cues}>`，
  核心 `classify_at(&[Stroke])` 供测试直接驱动；复用 `comer_native::preprocess::Stroke`（已 serde）。
- **`src-tauri/src/lib.rs`（最小接线）**：`pub mod ocr_gate` + `use` + `native_handler!` 两个宏分支各加一个
  命令；无 feature 壳注册同名 stub（返回 Err("native ink gate unavailable: …")），杂散调用得到其回退
  所预期的拒绝，而非 missing-command。**未触碰 ocr_native.rs。**
- **`src/ocr/comer/native.ts`**：`nativeClassify(ink)`（invoke `ocr_classify_ink`，校验 role 合法）；
  `gateBroken` 会话标记——gate 命令失败一次后本会话改用 TS gate，**与识别失败标记分开**（gate 故障
  不会拖垮原生识别）；`_resetNativeRuntimeForTests` 一并复位。
- **`src/ocr/comer/web.ts`**：gate 移入 job 队列：`gateAccepts(ink)` = 原生可用（`nativePreferred()`，
  复用既有探测缓存）时先试 Rust gate，任何异常静默落到 `classifyInk`；否则直接 TS gate。
  `?ocr-native=0` → TS gate；`?ocr-compat=1` 依旧不能绕过原生。Web/iOS/Android 构建不注册真实命令，
  probe=false，行为与之前逐字节相同。
- **gate 与识别合并成一次 invoke 的评估**：合并需改 `ocr_native_recognize` 入口（ocr_native.rs）——
  本轮另一会话正在改该文件，且会改变既有命令语义与 fixture 测试入口；**不做合并，保持两次 invoke**
  （gate invoke 是纯几何，开销远小于一次模型加载；探测本身仍会话级缓存一次）。

## 对照测试（任务 3）

- **生成器** `scripts/gate-parity.ts`（`npm run test:gate-parity`）：mulberry32(SEED=20261129) 确定性生成，
  坐标统一 3 位小数后分类。语料 223 例：
  - 仓库样本库全量（`samples.ts` 的 inkFixtures 7 个 + proseNote/Word/Paragraph、isolatedSigma、
    sigmaLoop/Hook、closedZero、bowlU、forkY、sumGlyph、sumBar、arrowLetter、pointPair——即
    ocr-real-smoke / ocr:live 用的同一批合成笔画）；
  - 13 条 CoMER parity fixtures 的原始笔画（读 `crates/comer-native/fixtures/fixtures.json`，未改动它）；
  - 约 190 个程序化边界用例：空、单点、两点线、equals/fraction/superscript/paren/sum/sigma 各自的
    过与不过（贴阈值两侧）、prose 布局（单行/双行/太小/太散/不 stepped/跨度过小）、prose+七种 cue
    的翻转、三档尺度 × 130 例随机 fuzz。
  - 生成器自带 13 条 JS 侧自检断言（预期值即 TS gate 的真实输出，含 `['paren','sum']` 这类复合 cue）。
- **产物** `crates/comer-native/gate-fixtures/classify-cases.json`：**223 例，298,454 B**（< 1 MB 预算，
  直接提交文件；重新生成字节稳定）。
- **Rust 侧比对**：`gate.rs` 内 `parity_with_the_ts_gate_over_the_generated_fixture_set` 逐例比较
  role + cues（gate 结果无数值字段，均为类别/字符串，故"1e-9 容差"一栏为空集，报告中如实说明）；
  另有 10 个 Rust 单元测试覆盖主要分支。`npm run test:gate-parity` = 生成 + `cargo test … gate`
  （10 passed，初版过滤词 `classify` 匹配不到测试名已修正为 `gate`）。
- **src-tauri** `tests/ocr_gate.rs`（新文件）：`classify_at` 的 equals/prose 冒烟，锁定命令面。

## compat decoder 移除决策（任务 4）：移除（提交 7a06101）

核实结论：
1. **唯一请求方**：`web.ts loadRuntime('compat')`；仅在 `ocrRuntime()==='compat'` 时加载。
2. **Windows 桌面可达条件**：WebView2 恒过 SIMD 探测 → 只有显式 `?ocr-compat=1`（或 localStorage
   `mathscrap.ocr-compat=1`）才进 compat；且原生可用时原生先行，compat 运行时根本不会被加载——
   必须**同时**手动关原生（`?ocr-native=0`）或原生已损坏。原生损坏后的自动回退走 SIMD 运行时 +
   `decoder_int8.onnx`（经 model_bytes），不需要 compat decoder。→ 真实用户不可达，纯测试组合。
3. **移除后该组合的行为**：fetch 404 → `nativeModelBytes('decoder_int8_compat.onnx')` → 后端白名单
   （三个 resource 文件）拒绝，报 `unknown model file 'decoder_int8_compat.onnx'; this command serves
   only the bundle resources …` → `run()` 拒绝 → `mockRecognizer` 捕获 → console.error + 空候选 →
   「未识别」toast。**清晰、无崩溃**（ocr_native.rs 只读核实，未改动）。
4. **真实 compat 用户**：iOS 16.4 前的 WebKit——iOS/Android/网页包从不 strip，dist 保持自包含，不受影响。
5. **静态检查**：`verify-packaged-dist.mjs` 在 beforeBuildCommand 里先于 strip 运行（build → verify →
   strip），检查的是全量 dist，网页构建也依赖 compat decoder——**不改它**（保留检查即保留网页包的
   正确性约束）；`check-windows-package.mjs` 在本分支不存在（任务书提到的该文件没有对应实现）；
   `check-ocr-resources.mjs` 只管三个 resource 文件，不受影响；`ocr-smoke.ts` 断言的是 web.ts 源码
   中的字符串（行 614），不查 dist，不受影响。
6. **体积（推算，未打包验证）**：dist 每装一份少 `decoder_int8_compat.onnx` = **4,118,267 B**；
   按 r2-model-dedupe 实测的 brotli 比例（int8 权重约压到 71%），内嵌体积约减 2.9 MB，NSIS/便携 zip
   再随内嵌等量缩减——最终安装包字节以整合会话跑 pack:windows 为准。

改动：`scripts/strip-dist-models.mjs` 剔除清单加入 compat decoder、注释改写原因与失败语义；
README 打包节补双语说明；LICENSE/NOTICE.md 照旧保留（包内剩余权重仍需携带）。

## 改动文件与函数清单（合并重点）

| 文件 | 改动 |
| --- | --- |
| `crates/comer-native/src/gate.rs` | 重写扩展：+classify_ink/math_cues/looks_like_prose/has_*、js_sign、全字段 Bounds（含空哨兵）、js_two_term/sort 比较器；保留 sigma 实现；+10 单测 +1 parity 测试 |
| `crates/comer-native/gate-fixtures/classify-cases.json` | 新增（生成产物，223 例） |
| `scripts/gate-parity.ts` | 新增（生成器 + JS 自检） |
| `package.json` | +`test:gate-parity`；`tsconfig.node.json` include +gate-parity.ts |
| `src-tauri/src/ocr_gate.rs` | 新增（ocr_classify_ink 命令 + classify_at） |
| `src-tauri/src/lib.rs` | +模块声明/use/两个宏分支各 +1 命令/无 feature stub（**其余未动**） |
| `src-tauri/tests/ocr_gate.rs` | 新增（命令核心冒烟） |
| `src/ocr/comer/native.ts` | +InkStroke 导入、+NativeGateResult/nativeClassify、+gateBroken 及复位 |
| `src/ocr/comer/web.ts` | recognizeMath 的 gate 移入队列；+gateAccepts（原生 gate + TS 回退）；import nativeClassify |
| `src/ocr/comer/native.test.ts` | healthyNativeShell 应答 gate；失败回退用例的 mock 应答 gate；新 4 个 gate 路由测试 |
| `scripts/strip-dist-models.mjs` | 剔除清单 +compat decoder、注释改写 |
| `README.md` | 打包节补 compat 剔除与原生 gate 说明（双语） |

## 测试结果（2026-11-29 本机 Windows，全部通过）

| 测试 | 结果 |
| --- | --- |
| `npx tsc -b` | 通过 |
| `npm run lint` | 0 warnings / 0 errors（148 files） |
| `npx tsx --test src/ocr/comer/native.test.ts` | **19 passed**（15 既有 + 4 新 gate 路由） |
| `npx tsx --test src/ink/*.test.ts` | 58 passed |
| `npm run test:gate-parity` | 生成 223 例 298,454 B + `cargo test … gate` **10 passed**（9 单测 + 1 parity 全对，0 mismatch） |
| `cargo test -p comer-native`（默认 feature） | 20 passed |
| `src-tauri cargo test`（无 feature） | 8 passed（ocr_paths） |
| `src-tauri cargo test --features native-ocr` | 8 + 4 + 1 passed（ocr_paths / native_ocr 13-fixture parity / ocr_gate） |
| `npm run smoke:ocr` | ok |
| `npm run test:pack` | pack-smoke ok 0.0.2 · i18n 349 keys |
| `npm run test:ocr-resources` | ok（3 个 resource 文件三处一致） |
| `npx tsx scripts/ocr-real-smoke.ts` | exit 0（7 组合 + compat 路径，真实模型字节） |

未运行：`pack:windows`（按约束，最终整合统一跑）；npm 脚本 `test` 不存在（沿用历轮口径）。

## 剩余缺口 / 备注

1. 原生路径上 JS 残留清零：gate 在 Rust、预处理/解码/后处理在 Rust、模型字节走 bundle resource。
   页面侧仅剩笔迹采集（toInk）与 IPC。
2. gate 结果无数值字段可对照（role + cues 均为类别/字符串），"1e-9 容差"没有对照对象；数值型
   parity 已由 13-fixture 置信度/张量对照覆盖（历轮）。
3. `Math.hypot` 的 ulp 级差异理论上可翻转压线比较；语料刻意不构造阈值精确点。若未来出现 mismatch，
   优先排查 hypot。
4. compat decoder 移除的安装包字节是推算；`?ocr-compat=1`+原生关闭的组合在精简包上的实际报错路径
   由代码路径推演（白名单文案逐字核实），未装机验证。
5. lib.rs 的接线刻意最小（模块声明 + use + 宏各一行 + stub），便于与另一会话的 ocr_native.rs/
   ort_engine.rs 改动合并；ocr_gate.rs 为独立新文件，无交集。

## 提交清单

- `2d4fef1` ocr: port the classifyInk gate to Rust
- `6607830` ocr: serve the ink gate from the tauri shell
- `88bb4b1` ocr: the dispatcher asks the native gate before any model loads
- `7a06101` windows: strip the compat decoder from the desktop package too
- （本报告提交见 git log 末条）
