# OCR 低置信度重解码（wip/ocr-accuracy）

基于 `wip/r3-integration`（da80cb0）。只在本地提交，没有 push。

## 做了什么

1. **精度回退。** 仓库里只有 INT8 权重，没有 FP16 或 FP32。`scripts/make-w8f32-models.py`
   离线把现有 INT8 图改写成"权重仍是 INT8，激活用 float 计算"：
   `DynamicQuantizeLinear → MatMulInteger/ConvInteger → Cast → Mul`
   改成 `DequantizeLinear(W) → MatMul/Conv`。
   - 生成 `encoder_w8f32.onnx`（3,367,571 B）和 `decoder_w8f32.onnx`（4,091,325 B）。
   - 权重字节不变，脚本是确定性的，可以重复生成。整个过程不联网，也没有新增任何下载路径。
   - 实测发现，两套 runtime（onnxruntime-web 与原生 ORT）之间的漂移主要来自激活的动态量化。
2. **宽 beam + LaTeX 合法性重排。** Rust 和 TS 两端逐行对应实现：
   `crates/comer-native/src/robust.rs` ↔ `src/ocr/comer/robust.ts`。
   - 先走快路径：INT8、beam 2，与原来完全一样。
   - 满足以下任一条件时，整张图重新解码：
     - top-1 置信度 < 0.62（`low`）；
     - top-1 与 top-2 的差 < 0.12（`tie`，0.12 大于两端实测最大漂移 0.104）；
     - top-1 不是合法 LaTeX（`invalid`）。
   - 重解码用 beam 4，优先跑在 w8f32 上；w8f32 缺失或加载失败时，退回 INT8。
   - 结果按"合法的排前面、各组内保持原模型顺序"做稳定排序，再截回 2 条。
   - 合法性检查包括：`{}` 配对、`\left`/`\right` 配对、`\frac` 带两个参数、`\sqrt` 带参数（可选 `[…]`）、`^`/`_` 后面带参数。
3. **策略开关。**
   - App 读 `MATHSCRAP_OCR_PRECISION`，CLI 和 parity 用 `--policy` / `COMER_POLICY`。
   - 可选值：`auto`（默认）、`beam`（只做宽 beam，不换精度）、`precise`（所有样本都用 w8f32）、`int8`（旧引擎）。
   - Tauri 端在第一次需要时才懒加载 w8f32；浏览器 compat runtime 不支持 Trilu，所以只做宽 beam。
4. **打包与 CI 跟进。**
   - 打包相关脚本都加上了两个 w8f32 文件：tauri 三平台的 resources、`build.rs`、`package-windows.sh`、`strip-dist-models`、`verify-packaged-dist`、`check-windows-package`、`packaged_layout`、model-bytes 白名单。
   - 启动时必需的文件仍是原来那 3 个，w8f32 缺失不影响 `ocr_native_available`。
   - 13-fixture CI 对照的基线是 INT8，所以那两条 CI 命令显式加了 `--policy int8`。

## 数字（Windows 本机，2026-11-29）

门槛口径不变：只统计非噪声样本；noise 必须无幻觉；近平手按 eps 0.05 判定且计为失败；原始数字照常打印；95% 阈值不降。

| 策略 | structured latex | structured text | noise 幻觉 | 门槛 |
| --- | --- | --- | --- | --- |
| int8（改动前，复现） | 54/55 = 98.2% | 52/55 = 94.5% | 无 | FAIL |
| beam（只做方案 2） | 55/55 = 100% | 53/55 = 96.4% | **noise-s1-small** | FAIL |
| **auto（方案 1+2，默认）** | **55/55 = 100%** | **55/55 = 100%** | 无（6/6 精确一致） | **PASS** |
| precise（所有样本都用 w8f32） | 55/55 = 100% | 55/55 = 100% | 无（1 条近平手） | PASS |

auto 下 confΔ 均值 4.69e-3、最大 3.87e-2；int8 下分别是 9.58e-3 和 1.04e-1。

### 回退触发率

61 个有意义样本里有 19 个触发：structured 13/55，noise 6/6。按原因分：`low` 5 个，`tie` 14 个。

### 解码延迟

每个样本重复 5 次取最小值，下表是这些最小值的中位数和 p95。

| 策略 | 原生 ORT CPU 中位 | p95 | wasm（1 线程）中位 | p95 |
| --- | --- | --- | --- | --- |
| int8 | 65.4 ms | 182 ms | 270 ms | 582 ms |
| auto | 92.3 ms | 349 ms | 357 ms | 1642 ms |
| precise | **57.6 ms** | 192 ms | 422 ms | 930 ms |

DirectML 没有测：CLI 只有 CPU EP。

### 输出变化

和旧的 web INT8 基线相比，structured 样本只有原来失败的 3 条输出变了：
- `stack-y2-yx` 从非法的 `y = 2 } y = x` 变成合法的 `y = 2 ^ { y } = x`；
- `sigma-hook-w3` 从 `sigma` 变成 `0`；
- `sigma-hook-w5` 从 `0` 变成无输出。

这 3 条现在都和原生 INT8 原来的输出一致，所以桌面原生路径上的 structured 输出没有变化。

**注意：** 这些样本都是合成笔迹，没有真值标注。parity 衡量的是两端是否一致，不代表准确率。`sigma-hook` 的笔迹本意是 σ，w8f32 模型给 0.402，低于 0.42 的提升线，所以不再提升成 sigma。

### 包体

- NSIS：19,161,795 → 19,263,995 B，增加 102,200 B（约 0.1 MiB）。w8f32 的权重字节和 INT8 相同，LZMA solid 压缩几乎把它们完全去重了。
- 便携 zip：21,546,589 → 27,313,074 B，增加约 5.5 MiB。

## 待决定

- 默认策略选 `auto` 还是 `precise`：
  - 原生端 `precise` 比 INT8 更快，parity 也是 100%；如果选它，还可以考虑以后不再打包 INT8。
  - wasm 端 `precise` 更慢，`auto` 的 p95 有 1.6 s。
- 真实手写准确率需要标注数据来评估，可以等卷子样本收集好之后再做。