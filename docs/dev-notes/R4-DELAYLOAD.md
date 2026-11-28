# DirectML 图形栈：延迟加载 + 探测回退（R4 DELAYLOAD）

分支 `wip/r3-packaging-verify`（接 R3-PACKAGING-VERIFY.md 的遗留 #1/#2；后并入用户对
DirectML 处理方式的决定）。目标：关掉"带 native-ocr 的 mathscrap.exe 对 DirectML.dll /
d3d12.dll / dxgi.dll / dxcore.dll 是普通导入、缺失即 STATUS_ENTRYPOINT_NOT_FOUND 启动失败"
这个装机硬风险，同时不随包携带 DirectML.dll、不允许运行时下载。只做本地提交，不发布。

## 方案

**(a) 链接期延迟加载（采用）**：`src-tauri/build.rs` 新增 `delay_load_graphics_stack()`，
在**仅 Windows + 仅 `native-ocr` feature** 时发链接参数（`cargo:rustc-link-arg-bins`，只作用
包内 bin 目标，不影响 comer-native CLI 与测试二进制）：`/DELAYLOAD:DirectML.dll`、
`/DELAYLOAD:d3d12.dll`、`/DELAYLOAD:dxgi.dll`、`/DELAYLOAD:dxcore.dll`（拼写与导入表一致）+
`delayimp.lib`。效果：这四个 DLL 的 IAT 转成延迟加载桩，进程启动时加载器**不解析它们**，
只有真正调用其函数时才 LoadLibrary。备选 (b)（随包带 DirectML.dll，约 +10 MB）与运行时下载
均被用户决策排除，且 (a) 一次构建即生效，未再考虑。

**(b) 运行期探测与回退（现状 + 防护）**：现状核实——`crates/comer-native/src/ort_engine.rs`
的 `OrtSession` 用 ort 默认 builder，**代码里从未注册任何 ExecutionProvider**（无 DirectML、
无 CUDA），src-tauri 侧也无注册点，所以 CPU EP 是唯一的、结构性的回退目标，四个 DLL 的延迟
桩永远不会被触发。按用户要求，探测路径仍落地为可测试的实现：

- **新文件 `crates/comer-native/src/dml_probe.rs`**（平台探测 + 决策点）：
  - `DirectMlProbe::detect()` / `detect_with(forced)`：逐个 `LoadLibraryExW(name, NULL,
    LOAD_LIBRARY_SEARCH_SYSTEM32)` 探测 `DirectML.dll`、`d3d12.dll`、`dxgi.dll`、`dxcore.dll`
    （成功即 FreeLibrary）；**只搜 System32**——exe 旁植入的 DLL 不算数。非 Windows 一律
    unavailable（reason "not Windows"）。
  - `MATHSCRAP_FORCE_NO_DIRECTML=1`（仅测试用，默认不影响行为）：`detect()` 强制按
    "全部缺失"处理，`unavailable_reason()` 给出 `forced by …` 原因。
  - `available()` / `unavailable_reason()`：注册 DirectML EP 前的判定入口——未来谁要注册
    EP，必须先走这里；失败即回退 CPU，`reason` 逐 DLL 列出缺失项。
  - `execution_provider_log_line()` / `note_execution_provider()`：进程级一次性决策日志
    （OnceLock 缓存），格式按用户要求：缺失时
    `DirectML unavailable, using CPU EP: <原因>`（eprintln 一行，无弹窗、无 panic）。
- **接线（最小）**：`ort_engine.rs` 的 `OrtSession::load` 与 `from_memory` 各加一行
  `crate::dml_probe::note_execution_provider()`——首个会话构建前打印决策；`lib.rs` 加一行
  `pub mod dml_probe;`。**`src-tauri/src/` 本轮零改动**（ocr_native.rs 对外行为不变）。

## 证据

- 重建 `npm run pack:windows` 后 `node scripts/check-exe-imports.mjs`（断言：这四个 DLL
  必须只在延迟导入表，普通导入即 FAIL）：

  | DLL | R3（普通导入） | R4（延迟导入） | 延迟桩指向 |
  | --- | --- | --- | --- |
  | DirectML.dll | 1 函数（序号 #2） | 延迟加载 1 函数 | #2（DMLCreateDevice1） |
  | d3d12.dll | 2 函数 | 延迟加载 2 函数 | D3D12SerializeVersionedRootSignature、#101 |
  | dxgi.dll | 1 函数 | 延迟加载 1 函数 | CreateDXGIFactory2 |
  | dxcore.dll | 1 函数 | 延迟加载 1 函数 | DXCoreCreateAdapterFactory |

  普通导入 39 → **35** 条、延迟导入 **4** 条；其余全在系统白名单，仍无 `onnxruntime*`。
  四个延迟桩全是 DML 提供者的初始化入口，CPU 推理路径不触碰。
- **普通导入表的每个函数都能被加载器解析**（一次性脚本对本机 System32 导出表逐一校验）：
  563 个函数全部命中；唯一例外 `comctl32!TaskDialogIndirect` 只存在于 comctl32 v6（WinSxS），
  由 exe 内嵌的 v6 manifest 依赖解决（R3 机制）；api-ms-\* 为 API set，由加载器按 schema
  解析，非物理文件。
- **探测回退测试**（`crates/comer-native/tests/dml_probe.rs`，`--features ort`）：
  - `probe_matches_this_host`：本机（Win11 26300，System32 有四个 DLL）`detect_with(false)`
    → `available()==true`、reason None；
  - `forced_missing_env_falls_back_to_cpu_and_recognition_matches_baseline`：
    `MATHSCRAP_FORCE_NO_DIRECTML=1` 下 `detect().forced_missing==true`、决策日志行含
    `using CPU EP` 与开关名，且**识别仍成功**——前 3 个 parity fixture 的 top-1 与
    fixtures.json 基线逐一相等（同一基线是 ort parity 13/13 的判据）；
  - 单测 4 个（强制缺失 reason、部分缺失列名、available 无 reason、日志行格式）。
  env 开关只由这一个测试读取（其余测试走 `detect_with`），无进程环境竞态。
- 解压验证（7-Zip，不安装、不写注册表）：NSIS 与便携 zip 的 `models/comer` 三件套 sha256
  仍与 `scripts/ocr-model-pins.json` 一致（encoder `272f17c7…`、decoder `658901d8…`、vocab
  `1d75cbbe…`），exe 同级布局正确；`packaged_layout` probe 两种解压布局全过（真实 resolve →
  status available → 三件套逐字节回读 → fixture `y-eq-2-w3` → `y = 2`）。临时目录已删。
- `node scripts/check-windows-package.mjs`：静态检查 + 包内容核对全过；**随包
  DirectML.dll / onnxruntime\*.dll 从"如实报告"升级为硬断言 FAIL**（用户决策），包内确认
  无任何运行时 DLL。

## 体积变化

| 项 | R3 末次 | R4 最终 | 变化 |
| --- | --- | --- | --- |
| `mathscrap.exe` | 34,517,504 B | 34,524,160 B（sha256 `1bb5fc1a…`） | **+6,656 B**（延迟桩 + delayimp ≈ +3,584，dml_probe ≈ +3,072） |
| `mathscrap-mcp.exe` | — | 335,872 B（无图形栈导入，参数无操作） | 不变 |
| NSIS 安装包 | 22,197,507 B | 22,194,277 B（sha256 `9f790229…`） | −3,230 B（构建噪声，无实质变化） |
| 便携 zip | 24,531,421 B | 24,532,286 B（sha256 `91107dbd…`） | +865 B |

被排除的 (b) 的代价参照：随包 DirectML.dll 原始约 +10 MB（压缩后 +3~4 MB）——未发生。

## 最低 Windows 版本（核实而非猜测）

方法：对重建 exe 的普通导入表逐 DLL 核对"最早出现的 Windows 版本"，本机侧用 System32 导出
表验证函数可解析（上节 563/563），版本结论依据微软官方文档，无法本机实机验证的条目单独
标注：

| 普通导入（35 条） | 最早版本 | 依据 |
| --- | --- | --- |
| kernel32 / user32 / gdi32 / advapi32 / shell32 / shlwapi / ole32 / oleaut32 / imm32 / setupapi / dbghelp / ntdll / ws2_32 | 远早于 Win10（XP 及更早） | 公认基础库；本机导出表函数全部命中 |
| api-ms-win-crt-\*（UCRT，9 条） | Windows 10 1507 in-box | 微软 UCRT 文档（依据文档） |
| api-ms-win-core-\*（synch/winrt-error/path，3 条） | Win8–8.1 | 微软 API set 文档（依据文档） |
| bcryptprimitives / combase | Win8 | 微软文档（依据文档） |
| dwmapi | Vista | 微软文档（依据文档） |
| comctl32（TaskDialogIndirect 等 4 函数） | v6 SxS，Vista+ | 需 exe 内嵌 v6 manifest（R3 已嵌，本机实证 v5.82 缺该导出） |
| **MSVCP140.dll / MSVCP140_1.dll** | **VC++ 2015-2022 redist** | **Win11 in-box（本机实证）；Win10 由 redist 分发（依据文档，未实机验证裸机 Win10）** |

结论：普通导入表没有比 Win10 1803（WebView2 下限）更新的 OS 版本要求；唯一额外条件是
**VC++ 2015-2022 运行库可用**（Win11 无条件 in-box；Win10 依赖 redist 或等效系统组件）。
图形栈四 DLL 已完全移出启动路径（延迟加载），R3 遗留的"dxcore 抬高到 Win10 2004"不再成立。
`scripts/package-windows.sh` 的注释已按此更正（WebView2 下限 + VC++ runtime 条件）；
`README.md` 的"Windows 10 1803+"是**构建机**环境要求，未改动。运行期注意：DirectML EP
只在显式注册时才会经 `DirectMlProbe` 探测后使用——当前无人注册，CPU EP 恒定。

## 断言与 CI（防回退）

- `scripts/check-exe-imports.mjs`：`MUST_BE_DELAY_LOAD`（directml/d3d12/dxgi/dxcore）硬断言
  ——普通导入 FAIL、延迟导入 ok（打印桩名）、完全缺失放行。windows job 打包后运行。
- `scripts/check-windows-package.mjs`：包内出现 `onnxruntime*.dll` 或 `DirectML.dll`（除
  `$PLUGINSDIR` 安装器插件外）→ 硬断言 FAIL；`test:windows-package` npm script、Linux
  `checks` job 的静态部分不变。

## 回归测试（2026-11-29 本机，全部通过）

| 测试 | 结果 |
| --- | --- |
| `crates/comer-native` cargo test（无 feature） | 14 passed（原 10 + dml_probe 单测 4） |
| `crates/comer-native` cargo test `--features ort` | 14 lib + 3 集成（probe 匹配本机 / 强制缺失探测 / 强制缺失下识别与前 3 fixture 基线一致） |
| ort CLI parity（13 fixtures） | latex 13/13、text top-1 13/13（maxConfΔ 4.17e-2、maxTensorDiff 2.05e-2，与 R1-R3 逐位一致） |
| `src-tauri` cargo test `--features native-ocr` | 4 passed + packaged_layout 跳过路径 exit 0 |
| `src-tauri` cargo test（无 feature） | 全部 ok（5 个目标） |
| `packaged_layout` probe（NSIS/zip 解压布局，最终产物） | 两布局全过 |
| `npx tsx --test src/ocr/comer/native.test.ts` | 13 pass |
| `npx tsc -b` / `npm run lint` / `npm run test:pack` | 全过（lint 148 文件；pack-smoke 0.0.2；i18n 349 keys） |
| `npm run test:windows-package` | ok |
| `bash -n scripts/package-windows.sh`、`node --check scripts/*.mjs` | 通过 |
| `test:ocr-resources` | **跳过**：该 npm script 属 `wip/r2-resource-path-test` 分支，本分支不存在 |

警告说明：comer-native 现有编译警告均在 main.rs / source.rs / sigma.rs（R1/R2 记录的既有
遗留，stash 对比改动前后同为 14 条），本轮新增代码零警告。磁盘全程高于 15 GB 阈值（本轮
44 GB 起步）。

## 与用户决策逐条对照

| 决策 | 状态 | 证据 |
| --- | --- | --- |
| 不随包携带 DirectML.dll | ✅ | NSIS/zip payload 无任何运行时 DLL；check-windows-package 对 DirectML.dll 硬断言 |
| 无运行时下载 | ✅ | 探测只 `LoadLibraryExW` 查 System32，无任何网络路径；不注册 EP 则永不加载 |
| 四 DLL 只在延迟导入表，启动到 main() 前不依赖 | ✅ | check-exe-imports：35 普通 / 4 延迟，普通导入 FAIL；exe 启动期仅剩白名单系统 DLL |
| 运行期探测 + 静默回退 CPU | ✅（现状为"不注册 EP，结构性回退"+ 探测函数与决策日志就位） | `dml_probe.rs`：探测/System32-only/逐 DLL reason；`OrtSession` 首会话前打一行 `DirectML unavailable, using CPU EP: <原因>`；报告正文写明现状 |
| `MATHSCRAP_FORCE_NO_DIRECTML=1` 测试开关 + 识别与基线一致 | ✅ | 集成测试：强制缺失下前 3 fixture top-1 与 CPU 基线相等；本机正常时探测 available |
| 最低版本修正（验证而非猜） | ✅ | 35 条普通导入逐条版本结论（563 函数本机解析 + 文档依据；Win10 裸机 msvcp140 情况标注"依据文档，未实机验证"）；package-windows.sh 注释已更正 |

## 剩余风险

1. 若未来注册 DirectML EP：探测通过但注册/会话创建仍失败的场景（例如 GPU 驱动异常导致
   DMLCreateDevice1 失败）需要 ort 侧以 `Result` 返回并由调用方回退——当前无人注册，未
   实战；`DirectMlProbe` 的 reason 机制已就位，未来接线时沿用即可。
2. 延迟加载的运行期失败模式（真的有人调用桩而 DLL 缺失）默认会 abort——当前 CPU 路径不可
   达；`MATHSCRAP_FORCE_NO_DIRECTML` 只影响探测决策，不影响桩本身（不需要影响）。
3. MSVCP140（VC++ runtime）仍是普通导入：Win11 in-box（实证），Win10 依赖 redist（依据
   文档，未实机验证裸机 Win10 1803）。若要连这个也消除，需 ort 支持静态 CRT 或要求用户机
   器有 redist——超出本轮范围，维持记录。
4. comctl32 v6 依赖依赖 manifest（R3 已嵌）；若未来去掉 manifest 会重现
   STATUS_ENTRYPOINT_NOT_FOUND——check-exe-imports 抓导入表但不抓 manifest，留意。

## src / crates 改动清单（供合并参考；本轮 `src-tauri/src/` 零改动）

| 文件 | 改动 |
| --- | --- |
| `crates/comer-native/src/dml_probe.rs` | **新增**（~200 行）：`DirectMlProbe::detect/detect_with/available/unavailable_reason`、`FORCE_MISSING_ENV`、`execution_provider_log_line`、`note_execution_provider`、Windows `system_dll_present`（手写 kernel32 extern，无新依赖）、4 个单测 |
| `crates/comer-native/src/lib.rs` | `pub mod dml_probe;`（1 行） |
| `crates/comer-native/src/ort_engine.rs` | `OrtSession::load` 与 `from_memory` 各加 1 行 `note_execution_provider()`（决策日志，行为不变） |
| `crates/comer-native/tests/dml_probe.rs` | **新增**：3 个集成测试（本机探测、强制缺失探测、强制缺失下 CPU 识别与基线一致） |
| `src-tauri/build.rs` | `delay_load_graphics_stack()`（上一提交；本轮未再改） |
| `scripts/check-exe-imports.mjs`、`scripts/check-windows-package.mjs` | MUST_BE_DELAY_LOAD 硬断言；随包 DirectML/onnxruntime 硬断言（上一提交 + 本轮 check-windows-package） |
| `scripts/package-windows.sh` | 最低版本结论注释 + 提示行 |
| `src-tauri/tests/packaged_layout.rs`、`.github/workflows/package.yml`、`package.json`、`R3-PACKAGING-VERIFY.md` | R3 提交内容，本轮未改 |

未触碰：`src/**`（前端）、`mcp/**`、`src-tauri/src/**`、版本号、LICENSE/NOTICE。
