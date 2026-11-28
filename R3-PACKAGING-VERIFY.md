# Windows 打包产物验证与 CI 回归（R3 PACKAGING VERIFY）

分支 `wip/r3-packaging-verify`（基于 `wip/r2-model-dedupe` 顶端 b854c6e 的独立 worktree，不含
`wip/r2-resource-path-test` 与 `wip/r2-gitattributes` 的改动）。目标：用事实验证 Windows 打包
产物（静态链接、安装布局），并给 CI 加回归检查。只做本地提交，不发布。

## 改了什么

- **`scripts/check-exe-imports.mjs`（新增）**：纯 Node 解析 PE 的导入表与延迟导入表
  （不装第三方包；RVA→文件偏移、IMAGE_IMPORT_DESCRIPTOR、IMAGE_DELAYLOAD_DESCRIPTOR 全部按
  PE/COFF 规范 §6.5/§6.7 手写）。对 exe 列出所有导入/延迟导入的 DLL 与函数数，并断言：
  没有 `onnxruntime*`；DirectML.dll 的绑定方式如实报告（见下）；其余 DLL 必须在系统白名单内，
  白名单外一律失败（新的第三方 DLL 依赖无法悄悄进包）。默认目标是
  `src-tauri/target/release/mathscrap.exe`。延迟导入表解析路径用系统自带 `mmc.exe`
  （apphelp/DUI70/OLEACC/OLEAUT32，名称形式与序号形式都有）验证过解析正确。
- **`scripts/check-windows-package.mjs`（新增）+ `npm run test:windows-package`**：静态检查
  `tauri.windows.conf.json`（bundle resources 恰好是三个 `../public/models/comer/*` →
  `models/comer/*`，`beforeBuildCommand` 为 build → verify-packaged-dist → strip-dist-models
  且顺序固定）；`package-windows.sh`（含 `--features native-ocr`、
  `MATHSCRAP_STRIP_DIST_MODELS=1`、NSIS、便携版为 Compress-Archive zip）。当
  `packaging/out` 有产物时再用 7-Zip 列表核对：exe 与三个模型各恰好一份、models/comer 无额外
  文件、包内无 `onnxruntime*`；随包 DLL 情况如实打印。无产物时只跑静态部分（Linux CI 适用）。
  7-Zip 位置依次尝试 `MATHSCRAP_SEVENZIP`、PATH 上的 `7z`、`C:\Program Files\7-Zip\7z.exe`。
- **CI（`.github/workflows/package.yml`）**：`checks` job 新增 "Windows packaging config
  regression"（Linux 上跑静态部分）；`windows` job 在 `bash scripts/package-windows.sh` 之后
  新增 "Package regression checks"，依次跑 `check-windows-package.mjs`（此时产物存在，全量核对）
  与 `check-exe-imports.mjs`（对刚打出的 exe）。工作流确实调用 `scripts/package-windows.sh`
  （带 `--features native-ocr` 与 strip 开关，与 R1/R2 的接线一致）。
- **`src-tauri/tests/packaged_layout.rs`（新增，`harness = false` 的集成 probe）**：对
  `MATHSCRAP_PACKAGED_DIR` 指向的"解压后的安装包/便携包根目录"做无窗口验证（见下）。未设环境
  变量时打印用法并 exit 0（`cargo test` 带/不带 `native-ocr` 都有对应路径，不干扰其他测试）。
- **`src-tauri/build.rs`、`src-tauri/Cargo.toml`、`src-tauri/src/ocr_native.rs`**：
  - `NativeOcrPaths::resolve` 改成对 runtime 泛型（`R: tauri::Runtime`），行为与 wire 格式
    零变化——命令层仍用 Wry，仅为让 probe 能用 tauri 的 mock runtime 驱动真实解析。
  - dev-dependencies 加 `tauri = { version = "=2.12.4", features = ["test"] }`（仅测试编译时
    生效，打包的 bin 不受影响）。
  - build.rs 给**测试目标**嵌入 comctl32 v6 manifest（仅 `cargo:rustc-link-arg-tests`，不改
    bin）。原因见"probe"一节。

## 1. exe 导入表核实

**上轮产物被覆盖的原因（任务书里的疑问）**：`packaging/out` 里 00:50 打出的 NSIS（22,191,878 B）
与 R2-MODEL-DEDUPE.md 记录一致，但 `src-tauri/target/release/mathscrap.exe` 是 00:53 的
24,002,048 B——打包完成 3 分钟后，一次不带 `native-ocr` 的 release cargo 构建（典型是
`cargo test --release`）把 bin 目标重编译覆盖了。本轮用 `npm run pack:windows` 重建
（最终一次在全部源码改动完成后重跑，产物即提交树的产物），exe 恢复 **34,517,504 B**
（与 R2 记录完全一致）。

**最终导入清单**（`node scripts/check-exe-imports.mjs`，34,517,504 B 的
mathscrap.exe，sha256 `f8e30468…`；39 条普通导入，**延迟导入 0 条**）：

| DLL | 函数数 | 说明 |
| --- | --- | --- |
| kernel32.dll（+KERNEL32.DLL） | 148 + 1 | 两次链接、大小写不同（Rust 小写 / ort C++ 大写） |
| user32.dll | 121 | tao/wry 窗口 |
| MSVCP140.dll / MSVCP140_1.dll | 191 + 1 | 静态 ONNX Runtime（C++）拉的 VC++ 运行库 |
| api-ms-win-crt-\*（9 个）/ api-ms-win-core-\*（3 个） | — | UCRT / API set |
| advapi32.dll（+ADVAPI32.dll） | 4 + 21 | 同上大小写重复 |
| gdi32.dll | 13 | |
| ws2_32.dll | 19 | |
| ole32.dll（+OLE32.DLL）/ oleaut32.dll | 6 + 1 / 4 | |
| shell32.dll（+SHELL32.DLL）/ shlwapi.dll / combase.dll / comctl32.dll | 6 + 1 / 1 / 2 / 4 | |
| dwmapi.dll / imm32.dll / dbghelp.dll / setupapi.dll / ntdll.dll / bcryptprimitives.dll | 3 / 3 / 1 / 4 / 6 / 1 | |
| d3d12.dll / dxgi.dll / dxcore.dll | 2 / 1 / 1 | DirectML 提供者的图形栈 |
| **DirectML.dll** | **1（序号 #2）** | 见下 |

断言结果：**没有 `onnxruntime*.dll`**（静态链接成立，"无 dll 可缺"的推理部分仍成立）；
其余全部在系统白名单内（白名单即上表全部 + `vcruntime140(_1)` 预留，脚本内带逐条 justification）。

**DirectML.dll 结论**：
- **普通导入（不是延迟加载）**：1 个 thunk，按序号 #2（即 `DMLCreateDevice1`）绑定。ort
  2.0.0-rc.10 的 Windows download-binaries 静态库把 DML 提供者硬链进 exe，crate 侧没有任何
  feature 能把它变成延迟加载（`directml` feature 只控制是否注册 EP，静态库本身已包含）。
  `comer-native` 只建 CPU 会话，运行期从不走 DML 路径——但**加载器在进程启动时就要解析它**。
- **目标机器没有该 DLL 会怎样**：进程在 main() 之前死（STATUS_ENTRYPOINT_NOT_FOUND）。
  但本机实测（Windows 11 26300）：`C:\Windows\System32\DirectML.dll`（in-box，10,239,288 B）
  **导出序号 #2**，probe 二进制在**没有任何随包 DirectML.dll** 的解压目录里加载成功——即本机
  这一 OS 版本上启动不受影响。旧 Windows 10 的 in-box 副本是否导出同序号无法在本机验证（见遗留）。
- **包里是否随带**：不随带（NSIS 与 zip 的 payload 都无任何 DLL，ort 的 `copy-dylibs` 只把
  DirectML.dll 放进 `target/` 供本地运行，打包脚本不复制它）。R1 "只提供静态 lib（加
  DirectML.dll）"的说明与实测一致：ort 预编译包带一个 `DirectML.dll` 文件，但我们的 NSIS/zip
  没有把它装进去。

## 2. 安装布局验证（7-Zip 解压，不安装、不写注册表）

- NSIS `MathScrap-0.0.2-windows-x64-unsigned-setup.exe`（22,197,507 B）解压出：
  `mathscrap.exe`、`mathscrap-mcp.exe`、`models/comer/{encoder_int8.onnx,decoder_int8.onnx,vocab.json}`、
  `uninstall.exe`、`$PLUGINSDIR/*`（安装器内部插件，装的时候进临时目录，不进应用目录）。
- 便携 zip（24,531,421 B）解压出：`mathscrap.exe` + `models/comer/` 三件套——exe 同级布局正确。
- **sha256 核对（两种包都一致，且与 `scripts/ocr-model-pins.json` 完全一致）**：
  encoder `272f17c7…`、decoder `658901d8…`、vocab `1d75cbbe…`。每个文件各只出现一次。
  zip 里的 mathscrap.exe 与 `target/release/mathscrap.exe` 逐字节一致。
- **NSIS 里的 exe 与 target/release 哈希不同——3 字节差异**：cmp 定位到偏移 27,882,305，内容
  `…BUNDLE_TYPE_VAR_UNK` → `…BUNDLE_TYPE_VAR_NSS`。这是 tauri-utils
  （platform.rs，"modified by binary patching during build"）内嵌的打包类型标记，NSIS 打包时
  对 exe 副本做 UNK→NSS 等长补丁，让运行时能认出自己在 NSIS 里。属预期行为，不是损坏。
- **OCR probe（047a9fa 引入的 `ocr_native_available` 所在管线的无窗口验证）**：
  `src-tauri/tests/packaged_layout.rs` 把自己复制进解压根目录再执行——Windows 上 tauri 的
  `resource_dir()` 就是主可执行文件所在目录（tauri-utils `resource_dir()` = `current_exe()` 推导），
  于是子进程用 tauri mock runtime 走**真实的** `NativeOcrPaths::resolve`（与 IPC 命令同一实现），
  然后 `status_at` → `model_bytes_at`（三件套与解压文件逐字节比对 + 白名单拒绝
  `decoder_int8_compat.onnx`）→ `recognize_at` 跑一条真实 fixture。
  最终产物上两种布局全部通过：resolve 落在 `<解压根>/models/comer`，status available，
  字节一致，fixture `y-eq-2-w3` → `y = 2`（真实推理，用的就是解压出来的模型字节）。
- **probe 中途抓到的真实问题（已修）**：带 `native-ocr` 的测试二进制最初在解压目录里
  STATUS_ENTRYPOINT_NOT_FOUND（0xC0000139）加载即死。逐项比对导入表并用系统 DLL 导出表逐一
  校验后定位：muda 静态绑定 `comctl32!TaskDialogIndirect`，该 API 只在 comctl32 v6（WinSxS）里，
  tauri-build 把 v6 manifest 嵌进**打包的 bin**，但**测试目标没有 manifest**，加载器落到
  System32 的 v5.82 comctl32 → 入口点缺失。build.rs 现在给测试目标嵌同一 manifest（仅
  rustc-link-arg-tests），probe 可加载。产品 exe 本来就有 manifest，不受影响。
- 做到了：导入级（load）+ 资源级（resolve/status/bytes）+ 推理级（真实 fixture）的解压布局验证，
  全部无窗口、无注册表、无安装。没做到：真跑 NSIS 安装器和便携版 GUI 启动（R1/R2 遗留的
  "装机级运行验证"仍差最后一步 GUI/WebView2 启动）。验证用的临时解压目录已删除。

## 3. CI 回归

- `package.yml` 的 `windows` job 确认调用 `bash scripts/package-windows.sh`（带
  `--features native-ocr`、`MATHSCRAP_STRIP_DIST_MODELS=1`、NSIS、zip 便携版）。
- 新增两个检查的接线：`checks` job（Linux，静态）+ `windows` job 打包之后（产物存在，全量核对
  + exe 导入断言）。只改仓库内 workflow 文件，未推送。
- `package.json` 新增 `test:windows-package`（`check-windows-package.mjs`）。
- 两个新脚本都过了 `node --check`（`checks` job 的打包脚本语法步会对 `scripts/*.mjs` 全量执行）。

## 4. 测试结果（2026-11-29 本机，全部通过）

| 测试 | 结果 |
| --- | --- |
| `npx tsx --test src/ocr/comer/native.test.ts` | 13 passed |
| `src-tauri` `cargo test --features native-ocr` | 4 passed（status + model_bytes×2 + 13 fixtures）+ packaged_layout 无 env 跳过路径 exit 0 |
| `src-tauri` `cargo test`（无 feature）/ `cargo check` | exit 0（probe 打印 "built without native-ocr"） |
| `crates/comer-native` cargo test | 10 passed |
| ort CLI parity（`--release --features ort`，13 fixtures） | latex pass=13 fail=0、text top-1 pass=13 fail=0（maxConfΔ 4.17e-2、maxTensorDiff 2.05e-2，与 R1/R2 逐位一致） |
| `packaged_layout` probe（NSIS 解压布局 / zip 解压布局，各一次于最终产物） | 全过：resolve + status + 三件套字节一致 + fixture `y-eq-2-w3` → `y = 2` |
| `npx tsc -b` / `npm run lint` | 通过（lint 148 文件 0 警告，含两个新脚本） |
| `npm run smoke:ocr` / `npm run test:pack` | 全过（pack-smoke ok 0.0.2；i18n 349 keys） |
| `node scripts/check-exe-imports.mjs` / `node scripts/check-windows-package.mjs` | ok（39 导入 0 延迟加载、白名单净；包内容核对全过） |

## 5. 体积/数据

| 项 | 值 | 对照 |
| --- | --- | --- |
| `mathscrap.exe`（native-ocr） | 34,517,504 B（sha256 f8e30468…） | = R2 记录的字节数 |
| NSIS 安装包 | 22,197,507 B（sha256 6d6afefc…） | R2：22,191,878 B；差值来自 vocab 行尾与重建元数据 |
| 便携 zip | 24,531,421 B（sha256 b3618b37…） | R2：24,531,464 B |
| `packaging/out/SHA256SUMS` | 已重新生成，与上述一致 | |

说明：R2 打包时本机工作区的 vocab.json 是 autocrlf 检出的 CRLF（3,934 B，sha `6ef75b58…` ≠ pin）；
本轮打包前把它归一成 LF（3,697 B，= pin 的 `1d75cbbe…`，即 wip/r2-gitattributes 修复后 CI 会
得到的字节），所以包内三件套哈希与 pins 完全一致。验证完成后工作区已还原为原检出状态（该问题
属 wip/r2-gitattributes 分支的修复范围，不在本分支提交）。NSIS 的 +7 KB/zip 的 −36 B 差值
主要是 exe 重建（resolve 泛型化 + build.rs 触发的重链接）后压缩布局变化，构建不可逐字节复现。

磁盘：C 盘开始 68 GB 可用，结束时 49 GB（npm ci + 两次 tauri release 打包 + cargo test），
全程高于 15 GB 阈值，未触发 ENOSPC。

## 发现的问题与遗留

1. **DirectML.dll 是启动期硬依赖（普通导入），包内不带**。本机（Win11 26300）in-box 副本导出
   序号 #2，probe 在无随包 DLL 的解压目录加载成功——本机这一版本启动无碍；但更老的 Windows 10
   （in-box DirectML 自 1903 起）能否满足该序号无法在本机验证。若要在任意目标机上完全消除该
   依赖，后续轮次二选一：(a) 把 ort 预编译包的 `DirectML.dll` 装进 NSIS/zip（~10 MB，
   package-windows.sh 加一行复制 + check 脚本放行）；(b) 让 ort 链接剔除 DML 提供者
   （download-binaries 目前不可选，需换 runtime 库来源或上游支持）。
   `check-exe-imports.mjs` 会持续报告其绑定方式，防止悄悄变化。
2. **有效最低 Windows 版本上升**：exe 普通导入 `dxcore.dll`（in-box 自 Win10 2004）与
   `d3d12.dll`。package-windows.sh 里"Windows 10 from 1803"的说法在带 native-ocr 的构建上
   不再准确，实际下限应为 Win10 2004+（WebView2 的 1803 说法只适用于无原生 OCR 的壳）。
3. **装机级 GUI 启动验证仍未做**（R1 缺口 1）：本轮做到"导入级 + 资源级 + 推理级"的无窗口
   验证；NSIS 静默安装、便携版双击启动（WebView2 加载）仍留待后续。
4. muda → `comctl32!TaskDialogIndirect` 依赖 manifest 的机制今后对**新的测试二进制**同样成立；
   build.rs 的测试 manifest 嵌入已覆盖 `src-tauri` 全部测试目标。其他 crate 若引入窗口化依赖
   需各自处理（mcpserve 等无窗口化导入，未受影响）。
5. vocab.json CRLF：本机 autocrlf 现象如实记录于上，仓库级修复在 `wip/r2-gitattributes`
   （不在本分支）；Linux CI 打包不受影响。
6. `check-windows-package.mjs` 的 7z 产物核对依赖 CI runner 预装的 7-Zip（windows-latest
   自带；找不到时报错并给 `MATHSCRAP_SEVENZIP` 出口）。
7. 说明：probe 验证用的 `NativeOcrPaths::resolve` 泛型化与 dev-only tauri test feature 不改变
   打包二进制（`cargo build` 不参与 dev-deps 特性合并，`rustc-link-arg-tests` 只作用于测试
   链接），最终产物已按提交树重打包核对。
