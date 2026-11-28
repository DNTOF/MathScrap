# 图形栈 DLL 延迟加载（R4 DELAYLOAD）

分支 `wip/r3-packaging-verify`（接 R3-PACKAGING-VERIFY.md 的遗留 #1/#2）。目标：关掉
"带 native-ocr 的 mathscrap.exe 对 DirectML.dll/d3d12.dll/dxgi.dll/dxcore.dll 是普通导入、
缺失即 STATUS_ENTRYPOINT_NOT_FOUND 启动失败"这个装机硬风险。只做本地提交，不发布。

## 方案（采用 (a)：链接期延迟加载）

`src-tauri/build.rs` 新增 `delay_load_graphics_stack()`，在**仅 Windows + 仅 `native-ocr`
feature** 时向链接器发参数（`cargo:rustc-link-arg-bins`，只作用于包内 bin 目标，不影响
comer-native CLI 与测试二进制）：

- `/DELAYLOAD:DirectML.dll`、`/DELAYLOAD:d3d12.dll`、`/DELAYLOAD:dxgi.dll`、
  `/DELAYLOAD:dxcore.dll`（拼写与导入表完全一致，/DELAYLOAD 按该名匹配）；
- `delayimp.lib`（提供 `__delayLoadHelper2`，rustc 为 MSVC 设置的 LIB 路径可解析）。

效果：链接器把这四个 DLL 的 IAT 转成延迟加载桩，进程启动时加载器**不再解析它们**；只有
真正调用这些 DLL 里的函数时才 LoadLibrary。推理只用 CPU——复核
`crates/comer-native/src/ort_engine.rs`：`OrtSession::load/from_memory` 用 ort 默认 builder，
**没有注册任何 ExecutionProvider**（无 DirectML/CUDA），src-tauri 侧也没有别的注册点，所以
CPU 路径永远不会触发这些调用。因此"缺 DLL 的机器只要不显式使用 DirectML EP 就能启动"，
这在导入表层面是结构性事实：普通导入表不含这四个 DLL → 加载器不会查找它们（按要求没用
"放损坏 DLL"这种误导性模拟，直接以导入表为证）。

备选 (b)（随包带 ort 的 DirectML.dll，约 +10 MB）**未采用**：(a) 一次构建即生效，实测通过。

## 证据

- 重建 `npm run pack:windows` 后，`node scripts/check-exe-imports.mjs`（断言已更新：这四个
  DLL 必须为延迟导入，普通导入直接 FAIL）：

  | DLL | R3（普通导入） | R4（延迟导入） | 延迟桩指向 |
  | --- | --- | --- | --- |
  | DirectML.dll | 1 函数（序号 #2） | 延迟加载 1 函数 | #2（DMLCreateDevice1） |
  | d3d12.dll | 2 函数 | 延迟加载 2 函数 | D3D12SerializeVersionedRootSignature、#101 |
  | dxgi.dll | 1 函数 | 延迟加载 1 函数 | CreateDXGIFactory2 |
  | dxcore.dll | 1 函数 | 延迟加载 1 函数 | DXCoreCreateAdapterFactory |

  普通导入 39 → **35** 条，延迟导入 0 → **4** 条；其余仍是系统白名单 DLL，仍无
  `onnxruntime*`。四个延迟桩全部是 DML 提供者的初始化入口，CPU 路径不触碰。
- `mathscrap-mcp.exe`（第二个 bin，同样收到参数）13 条导入全为系统 DLL，四个 DLL 完全不
  出现——delayimp 对无此导入的二进制是无操作，链接无副作用（check-exe-imports exit 0）。
- 解压验证（7-Zip，不安装、不写注册表）：NSIS 与便携 zip 里 `models/comer` 三件套 sha256
  仍与 `scripts/ocr-model-pins.json` 完全一致（encoder `272f17c7…`、decoder `658901d8…`、
  vocab `1d75cbbe…`），`mathscrap.exe` 与 `models/comer/` 同级布局正确，包内无任何运行时
  DLL。`packaged_layout` probe 在两种解压布局上重跑全过：真实 resolve → status available →
  三件套逐字节回读 → 真实 fixture `y-eq-2-w3` → `y = 2`。临时解压目录已删。
- `node scripts/check-windows-package.mjs`（= `npm run test:windows-package`）：全过。

## 体积变化

| 项 | R3 末次 | R4 | 变化 |
| --- | --- | --- | --- |
| `mathscrap.exe` | 34,517,504 B | 34,521,088 B（sha256 `5146284d…`） | **+3,584 B**（4 组延迟桩 + delayimp 辅助） |
| NSIS 安装包 | 22,197,507 B | 22,198,193 B（sha256 `2e98503d…`） | +686 B |
| 便携 zip | 24,531,421 B | 24,530,917 B（sha256 `dfc2f872…`） | −504 B（构建不可逐字节复现的噪声） |

对比未采用的 (b)：随包带 DirectML.dll 约 +10 MB（且 NSIS/zip 再压缩后约 +3-4 MB）——(a) 以
KB 级代价消除启动硬依赖。

## 最低 Windows 版本（核实后更正）

R3 曾记录"普通导入 dxcore.dll 把有效下限抬到 Win10 2004+"。延迟加载后**普通导入表不含
dxcore/d3d12/DirectML/dxgi**，启动不再触碰它们，下限回到 WebView2 自身的要求
（Windows 11，或 Windows 10 1803+）。已更正 `scripts/package-windows.sh` 的提示文案
（补充说明延迟加载与 CPU 路径不加载）。`README.md` 的"Windows 10 1803+"是**构建机**环境
要求（pack:windows 所需），不是目标机最低版本，未改动。运行期注意：若未来注册 DML EP，
缺 DLL 的机器会在**会话创建点**失败（delay-load helper 报 DLL 未找到），不再是启动点——
注册前应先探测，本轮无人注册。

## 断言与 CI（防止回退）

- `scripts/check-exe-imports.mjs`：新增 `MUST_BE_DELAY_LOAD`（directml/d3d12/dxgi/dxcore）
  硬断言——普通导入 → FAIL；延迟导入 → ok（打印桩函数名）；完全不存在 → note 并放行
  （未来 ort 不再链接 DML 提供者时依然通过）。windows job 打包后继续跑它。
- `scripts/check-windows-package.mjs`：随包 DLL 的提示文案更新为 R4 语义。
- 若未来链接器换成 lld-link（LLD 不支持 /DELAYLOAD），参数会失效——此时普通导入会重新
  出现，上述断言会把 CI 打红，不会悄悄回归。

## 回归测试（2026-11-29 本机，全部通过）

| 测试 | 结果 |
| --- | --- |
| `crates/comer-native` cargo test | 10 passed |
| `src-tauri` cargo test（无 feature） | 全部 ok（5 个目标） |
| `src-tauri` cargo test `--features native-ocr` | 4 passed（status + model_bytes×2 + 13 fixtures）+ packaged_layout 跳过路径 exit 0 |
| ort CLI parity（`--release --features ort`，13 fixtures） | latex 13/13、text top-1 13/13（maxConfΔ 4.17e-2、maxTensorDiff 2.05e-2，与 R1-R3 逐位一致） |
| `packaged_layout` probe（NSIS/zip 解压布局，最终产物） | 两布局全过 |
| `npx tsx --test src/ocr/comer/native.test.ts` | 13 pass |
| `npx tsc -b` / `npm run lint` | 通过（148 文件 0 警告） |
| `npm run test:pack` | ok（pack-smoke 0.0.2；i18n 349 keys） |
| `npm run test:windows-package` | ok |
| `bash -n scripts/package-windows.sh`、`node --check scripts/*.mjs` | 通过 |
| `test:ocr-resources` | **跳过**：该 npm script 与 `scripts/check-ocr-resources.mjs` 属 `wip/r2-resource-path-test` 分支，本分支不存在 |

磁盘：本轮开始 45 GB 可用，全程高于 15 GB 阈值。

## 剩余风险

1. **运行期而非启动期**：若未来有人注册 DirectML EP，在缺 DLL 的机器上失败点从进程启动
   转移到首次会话创建（delay-load helper 抛 DLL 未找到）。当前代码无注册点；若日后引入
   DML，应先做可用性探测并保证失败走 `Result` 回退而不是崩溃。
2. 本机无法真实模拟"完全没有这四个 DLL"的机器（按要求未用损坏 DLL 模拟）；启动不受影响的
   结论依据是导入表结构事实（普通导入表不含它们，加载器不查找），以及本机 probe 从无随包
   DLL 的目录加载成功。
3. `MSVCP140.dll`/`MSVCP140_1.dll`（VC++ 运行库，ort 静态库拉入）仍是普通导入：Windows 11
   in-box、Win10 由红分发普遍存在，且属任务范围外的既有事实（R3 白名单已记录），本轮不动。
4. 延迟加载把启动期风险移走的代价：二进制 +3,584 B，可忽略。

## 本分支相对 `wip/r3-integration` 的文件级改动清单（供合并参考）

merge-base 为 b854c6e；以下为本分支独有改动（`git diff wip/r3-integration...HEAD --stat`，
不含其他会话在 r3-integration 上的工作）：

```
.github/workflows/package.yml      |   7 +   （checks/windows job 接入两个打包回归检查）
R3-PACKAGING-VERIFY.md             | 179 +   （R3 报告）
R4-DELAYLOAD.md                    | ~120 +  （本报告）
package.json                       |   1 +   （test:windows-package）
scripts/check-exe-imports.mjs      | ~275 +  （PE 导入/延迟导入解析 + 断言）
scripts/check-windows-package.mjs  | ~163 +  （打包配置静态检查 + 产物 7z 核对）
scripts/package-windows.sh         |   1 +   （最低版本文案更正）
src-tauri/Cargo.toml               |  10 +   （dev-deps tauri test feature + packaged_layout 目标）
src-tauri/build.rs                 |  ~55 +  （测试 manifest 嵌入 + /DELAYLOAD 图形栈）
src-tauri/src/ocr_native.rs        |   5 +-  （resolve 泛型化，行为不变）
src-tauri/tests/packaged_layout.rs | 178 +   （解压布局无窗口 probe）
```

未触碰：`src/**`（前端）、`mcp/**`、`src-tauri/src/ocr_native.rs` 的对外行为、版本号、
LICENSE/NOTICE。
