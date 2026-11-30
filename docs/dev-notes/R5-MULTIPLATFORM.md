# 原生 OCR 多平台推进报告（R5 MULTIPLATFORM）

分支：`wip/rust-multiplatform-agy`（基点 `wip/ocr-accuracy` `cff9759`；该基点上 R2–R4 笔记与 PURE-RUST-FINAL.md 仍在仓库根目录，`wip/readme-edge` 把它们移到了 `docs/dev-notes/`，两分支可无冲突合并）（作者 `DNTOF <183398652+DNTOF@users.noreply.github.com>`）。
目标：将纯 Rust 原生 CoMER OCR 管线（`crates/comer-native` 与 `src-tauri` `native-ocr`）从仅 Windows 验证推进到 Linux x86_64 全量跑通，并完成 macOS / Android / iOS 的编译、特征门控、运行时库解析与路径解析就绪。

本报告只记录本机实跑命令、真实退出码与实际观察结果；未在本机执行的步骤（Apple 端链接与真机运行、Android 真机运行、Linux deb/AppImage GUI 启动、GitHub Actions runner 实跑）均明确标注「未验证」。

---

## 一、改了什么（代码与配置变更）

### 1. Linux x86_64 稳定性与非 Windows 测试修复（提交 `fa254af`）

- **根因定位（Linux Xeon Intel AMX INT8 非确定性错乱）**：
  在本机 Linux x86_64（`Linux 6.12.113+`，Intel Xeon 含 `avx512_vnni` / `avx_vnni` / `amx_int8` / `hypervisor`）上，未修改前的 `--policy int8` 与 `tests/dml_probe.rs` 出现**同一进程、同一输入连续运行结果随机变化**的问题（如 `a2-eq-b-w3` 先后输出 `"a^2 = 10"`、`"a^2a_3b_3b_2"`、`"\theta _ { 0 } \cdot \theta _ { 7 } ..."`，即使 `taskset -c 0` 仍复现），而关闭动态激活量化的 `--policy precise`（`w8f32`）连续三次 100% 确定性通过。
  反汇编缓存的 `libonnxruntime.a`（ORT 1.22.0）确认其调用 `MlasInitAMX()` 并分派多线程 `MlasGemmQuantThreaded`（`QgemmU8S8KernelAmx.S.o`）。
  逐项验证 SessionBuilder 选项后确认：
  - `with_memory_pattern(false)`：**无效**（`dml_probe` 第 1 次即失败，`y-eq-x-w3` 报 `"y = x^n"`）；
  - `with_intra_threads(1)` + `with_inter_threads(1)`：**彻底消除非确定性**（`dml_probe` 连续 3 次 3/3 通过，`--policy int8` 连续 2 次 13/13 与 Windows 基线一致）。
- **`crates/comer-native/src/ort_engine.rs`**：新增 `build_session_builder()`，在 `#[cfg(target_os = "linux")]` 下将 `intra_threads` 与 `inter_threads` 固定为 `1`，同时在 `OrtSession::load` 与 `OrtSession::from_memory` 复用。
- **`crates/comer-native/src/dml_probe.rs`**：新增 `DirectMlProbe::missing_dlls(&self)` 消除非 Windows 下的 `DLLS` dead-code 告警；修正 `partially_missing_stack_names_the_missing_dll` 在非 Windows 下断言 `unavailable_reason() == Some("not Windows")`；新增 `non_windows_detect_reports_not_windows` 单测。
- **`crates/comer-native/src/main.rs`**：对 `encoder_default` 加 `#[cfg(...)]` 门控，消除默认 feature 构建告警。

### 2. 多平台 ORT Feature、Android 动态库路径与 Apple CoreML（提交 `1c59a79`）

- **`crates/comer-native/Cargo.toml`**：
  - 将 `[dependencies.ort]` 的默认 `features` 从 `["std", "download-binaries", "copy-dylibs"]` 收敛为 `["std"]`；
  - `ort = ["dep:ort", "ort/download-binaries", "ort/copy-dylibs"]`：桌面静态预编译模式（Linux / macOS / Windows）；
  - **新增 `ort-dynamic = ["dep:ort", "load-dynamic"]`**：面向不在 `ort-sys` `dist.txt` 预编译表中的动态库目标（如 `aarch64-linux-android`），无需设置 `ORT_SKIP_DOWNLOAD=1` 即可启用 `ort`；
  - 保留 `load-dynamic = ["ort?/load-dynamic"]`（可与 `ort` 组合，需配合 `ORT_LIB_LOCATION` 或 `ORT_SKIP_DOWNLOAD=1`）；
  - **新增 `coreml = ["ort?/coreml"]`**：核对 `ort-sys` `2.0.0-rc.10` `build.rs` 后确认 `coreml` 不改变 `feature_set`（仍下载同一份 `none` darwin 静态包，零额外下载）。
- **`crates/comer-native/src/lib.rs`、`main.rs`**：将 `ort_engine` 模块与 CLI 分支从 `feature = "ort"` 扩展到 `any(feature = "ort", feature = "ort-dynamic")`。
- **`crates/comer-native/src/ort_engine.rs`**：
  - 新增纯函数 `ort_dylib_filename(target_os)`（Windows `onnxruntime.dll`、macOS/iOS `libonnxruntime.dylib`、Linux/Android `libonnxruntime.so`）与 `resolve_ort_dylib(env_override, search_dirs, target_os)`（`ORT_DYLIB_PATH` 文件优先，其次按目录探测）及 2 个单测；
  - 新增 `ensure_runtime_loaded(search_dirs)`（`OnceLock` 进程级一次初始化；`load-dynamic` 下先查 `ORT_DYLIB_PATH` 与 `search_dirs`，Android 上兜底调用 `ort::init_from("libonnxruntime.so").commit()` 以从 APK `nativeLibraryDir` 加载 Maven AAR `onnxruntime-android` 的 `jni/<abi>/libonnxruntime.so`）；
  - 新增 `note_platform_execution_provider()` 与可选 `#[cfg(all(target_vendor = "apple", feature = "coreml"))]` 注册 `CoreMLExecutionProvider`（`error_on_failure` 默认 `false`，失败自动回退 CPU EP；Windows 继续走 `dml_probe::note_execution_provider()`）。
- **`src-tauri/Cargo.toml`、`src-tauri/src/ocr_native.rs`**：
  - 新增 `native-ocr-coreml` 与 `native-ocr-load-dynamic` pass-through features；
  - `init_pipeline()` 在构建首个 `OrtSession` 前调用 `ensure_runtime_loaded(&[paths.models_dir.clone()])`。

### 3. 跨平台模型路径解析与构建脚本修正（提交 `59f8a51`）

- **`src-tauri/src/ocr_paths.rs`**：
  - 新增 `PRODUCT_NAME = "MathScrap"`、`TargetPlatform` 枚举及 `candidate_roots_for(platform, resource_dir, exe_dir, appdir)`（保序去重）：
    - **Linux**：`resource_dir` → AppImage `$APPDIR/usr/lib/MathScrap` → deb/rpm `<exe>/../lib/MathScrap` → `/usr/lib/MathScrap` → `exe_dir`；
    - **macOS**：`resource_dir` → `<exe>/../Resources`（`.app/Contents/Resources`）→ `exe_dir`；
    - **iOS**：`resource_dir` → `<exe>/assets` → `exe_dir`；
    - **Android / Windows**：`resource_dir` → `exe_dir`（`asset://localhost` 等非文件系统 URI 在 `is_dir()` 探测时安全跳过）。
  - 新增 6 个单元测试覆盖上述全部平台路径场景；保留原有 `candidate_roots()` 不破坏兼容性；消除无 `native-ocr` feature 时的 dead-code 告警。
- **`src-tauri/src/ocr_native.rs`**：`NativeOcrPaths::resolve` 读取 `APPDIR` 并调用 `candidate_roots_for(TargetPlatform::current(), ...)`。
- **`src-tauri/build.rs`**：`embed_test_manifest()` 与 `delay_load_graphics_stack()` 增加 `CARGO_CFG_TARGET_ENV == "msvc"` 守卫；保留 `stage_native_ocr()` 中 `scripts/check-ocr-resources.mjs` 依赖的布局字符串。
- **`src-tauri/tests/packaged_layout.rs`**：将写死的 `"ocr-layout-probe.exe"` 改为 `format!("ocr-layout-probe{}", std::env::consts::EXE_SUFFIX)`。
- **`src-tauri/tests/native_ocr.rs`**：新增 `#[cfg(target_os = "linux")] peak_working_set_mb()` 读取 `/proc/self/status` 的 `VmHWM:`。
- 注：有意**未**给 `tauri.android.conf.json` / `tauri.ios.conf.json` 增加 `bundle.resources`，避免在移动端默认未启用 `native-ocr` 时向 APK/IPA 额外打入重复模型权重；Tauri `resource_dir()` 仍是移动端启用时的约定落点。

### 4. 手动 CI Workflows 更新（未随本分支推送：推送用的 token 没有 `workflow` 权限，改动以补丁形式保存在 `docs/dev-notes/patches/R5-ci-workflows.patch`，用有 workflow 权限的账号 `git apply` 后提交即可；未触发运行）

- **`.github/workflows/native-ocr-desktop-matrix.yml`**：在 `native-ocr-desktop`（`ubuntu-latest`, `macos-latest`）补充 `comer-native --features ort` 与 `src-tauri` 默认 feature 测试；新增 `native-ocr-cross-check` leg（Android `ort-dynamic`、`ORT_SKIP_DOWNLOAD=1` `ort,load-dynamic`、macOS `arm64`/`x86_64` `ort,coreml`、iOS `ORT_LIB_LOCATION="$PWD"` `ort,coreml`）。
- **`.github/workflows/rust-ocr-native-wip.yml`**：三个 job 统一钉死 `1.90.0` toolchain 与 `CARGO_BUILD_JOBS: 4`；`desktop-parity` 增加 `cargo test --features ort`；`android` 增加 NDK `CC`/`AR`/`LINKER` 环境变量并同时验证 `ort-dynamic` 与 AAR `ort,load-dynamic`。

---

## 二、本机实跑结果（Debian 13 / `Linux 6.12.113+ x86_64`，Rust `1.90.0`）

所有 Rust 命令均使用 `CARGO_BUILD_JOBS=4` 在当前提交状态下实跑。

### 1. Linux x86_64 本机测试与 Parity

| 命令 | 退出码 | 结果摘要 |
| --- | --- | --- |
| `CARGO_BUILD_JOBS=4 cargo test --manifest-path crates/comer-native/Cargo.toml` | **0** | lib 27 passed + `dml_probe` 2 passed（0 warnings） |
| `CARGO_BUILD_JOBS=4 cargo test --manifest-path crates/comer-native/Cargo.toml --features ort` | **0** | lib 29 passed（含 2 个 `ort_engine` dylib 解析单测）+ `dml_probe` 3 passed |
| `CARGO_BUILD_JOBS=4 cargo run --manifest-path crates/comer-native/Cargo.toml --release --features ort -- --models public/models/comer --fixtures crates/comer-native/fixtures/fixtures.json --policy int8` | **0** | latex 13/13、text top-1 13/13；`maxConfΔ=4.17e-2`、`maxTextConfΔ=1.42e-2`、`maxTensorDiff=2.05e-2`；decode median 197.2 ms / p95 482.6 ms |
| `CARGO_BUILD_JOBS=4 cargo run --manifest-path crates/comer-native/Cargo.toml --release --features ort -- --models public/models/comer --fixtures crates/comer-native/fixtures/fixtures.json --policy auto` | **0** | latex 13/13、text top-1 13/13；`maxConfΔ=1.66e-1`、`maxTextConfΔ=1.07e-2`、`maxTensorDiff=2.05e-2`；fallback 5/13（w8f32）；decode median 261.1 ms / p95 908.8 ms |
| `CARGO_BUILD_JOBS=4 cargo test --manifest-path src-tauri/Cargo.toml` | **0** | lib `ocr_paths` 14 passed（含 6 个跨平台路径单测）；`packaged_layout` 无 feature 正常退出 |
| `CARGO_BUILD_JOBS=4 cargo test --manifest-path src-tauri/Cargo.toml --features native-ocr -- --nocapture` | **0** | lib 15 passed + `native_ocr` 4 passed（13/13 parity，warm min 65.0 ms / avg 210.3 ms，peak RSS `VmHWM` 227.1 MB）+ `ocr_gate` 1 passed；`packaged_layout` 因未设 `MATHSCRAP_PACKAGED_DIR` 按设计跳过退出 0 |

### 2. 跨目标编译 / 检查矩阵（`crates/comer-native`）

Android NDK `27.2.12479018`（`/home/box/tools/android/ndk/27.2.12479018/toolchains/llvm/prebuilt/linux-x86_64/bin`）已配置 `CC_aarch64_linux_android=aarch64-linux-android24-clang`、`AR_aarch64_linux_android=llvm-ar`、`CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER=aarch64-linux-android24-clang`。

| 目标 | 命令 | 退出码 | 结果 / 原因 |
| --- | --- | --- | --- |
| `aarch64-apple-darwin` | `cargo check --features ort` | **0** | 编译/检查通过（`ort-sys` 下载 darwin prebuilt 元数据/静态库） |
| `aarch64-apple-darwin` | `cargo check --features ort,coreml` | **0** | 编译/检查通过（CoreML EP 代码路径启用且无额外下载） |
| `x86_64-apple-darwin` | `cargo check --features ort` | **0** | 编译/检查通过 |
| `x86_64-apple-darwin` | `cargo check --features ort,coreml` | **0** | 编译/检查通过 |
| `aarch64-apple-ios` | `cargo check`（default） | **0** | 通过 |
| `aarch64-apple-ios` | `cargo check --features ort`（无 env） | **101** | `ort-sys` `build.rs:547` panic：`downloaded binaries not available for target aarch64-apple-ios`（官方 pyke CDN 无 iOS 预编译，需 CocoaPods `onnxruntime-objc` + `ORT_LIB_LOCATION`） |
| `aarch64-apple-ios` | `ORT_LIB_LOCATION=/tmp cargo check --features ort` | **0** | Rust 代码检查通过（真实链接仍需 macOS Xcode + CocoaPods `libonnxruntime.a`） |
| `aarch64-apple-ios` | `ORT_LIB_LOCATION=/tmp cargo check --features ort,coreml` | **0** | Rust + CoreML EP 代码检查通过（同上，未在 macOS 链接） |
| `aarch64-linux-android` | `cargo check`（default） | **0** | 通过 |
| `aarch64-linux-android` | `cargo check --features ort`（无 env） | **101** | `ort-sys` `build.rs:547` panic：`downloaded binaries not available for target aarch64-linux-android` |
| `aarch64-linux-android` | `cargo check --features ort,load-dynamic`（无 env） | **101** | `ort` feature 带 `ort/download-binaries`，`ort-sys` `build.rs:547` 仍试图下载（改用 `--features ort-dynamic` 或设 `ORT_SKIP_DOWNLOAD=1` 即可） |
| `aarch64-linux-android` | `ORT_SKIP_DOWNLOAD=1 cargo check --features ort,load-dynamic` | **0** | 通过 |
| `aarch64-linux-android` | `cargo check --features ort-dynamic` | **0** | 无需任何环境变量直接通过 |
| `aarch64-linux-android` | NDK 27 `cargo build --features ort-dynamic` | **0** | **完整编译链接通过**（静态/NDK 工具链链接无报错，运行时由 `libloading` 加载 AAR `libonnxruntime.so`） |
| `aarch64-linux-android` | NDK 27 `ORT_SKIP_DOWNLOAD=1 cargo build --features ort,load-dynamic` | **0** | **完整编译链接通过** |

### 3. 前端 TS/JS 与资源一致性回归

| 命令 | 退出码 | 结果 |
| --- | --- | --- |
| `npx tsc -b` | **0** | 通过 |
| `npm run lint` | **0** | 0 warnings / 0 errors |
| `npm run smoke:ocr` | **0** | geometry / model path / bind / agreement / sigma / gate / log source / runtime choice 全过 |
| `npm run test:ocr-resources` | **0** | 5 个模型文件三处声明一致 |
| `npx tsx --test src/ocr/comer/native.test.ts` | **0** | 19 passed / 0 failed |

---

## 三、已验证 vs 未验证矩阵

| 平台 | 编译 / 测试 | 运行时推理 / 打包 |
| --- | --- | --- |
| **Linux x86_64** | **已验证**：`comer-native`（default + `ort` + `int8`/`auto` 13/13 parity）、`src-tauri`（default + `native-ocr` 13/13 + `ocr_gate`）、路径单测（deb/AppImage）全绿 | **部分未验证**：未构建 `.deb`/AppImage 产物，未在本机启动 Tauri GUI 窗口与 `packaged_layout` Linux 安装包目录实测 |
| **Windows x86_64** | 本轮未在 Windows 复跑（代码变动保持 `#[cfg(windows)]` 与 `msvc` 路径语义不变；参见 `PURE-RUST-FINAL.md`） | 见 `PURE-RUST-FINAL.md` |
| **macOS (arm64 / x86_64)** | **仅 `cargo check` 验证**（`ort` 与 `ort,coreml` 在 Linux 上 check 通过）；链接与 `src-tauri` 编译**未验证** | **未验证**：无 macOS 环境，`.app` 链接、CoreML EP 实际运行精度与延迟未测 |
| **Android (aarch64)** | **已验证 NDK 完整 `cargo build`**（`ort-dynamic` 与 `ORT_SKIP_DOWNLOAD=1` `ort,load-dynamic`）及 path/dylib 解析单测 | **未验证**：未集成进 `package-android.sh` / Gradle AAR，未在真机/模拟器运行 `libonnxruntime.so` 动态加载 |
| **iOS (aarch64)** | **仅 `cargo check` 验证**（`ORT_LIB_LOCATION` 绕过 CDN panic）；链接与 Xcode 构建**未验证** | **未验证**：需在 macOS 上通过 CocoaPods `onnxruntime-objc 1.22.0` 提供静态库并实测 |

---

## 三点五、监督方独立复核（2026-11-30 本机重跑）

- `cargo test`（comer-native default / `--features ort`，dml_probe 连跑 2 次）、`src-tauri` default / `--features native-ocr`、`npx tsc -b`、`npm run lint`、`npm run smoke:ocr`、`npm run test:ocr-resources`、`native.test.ts`+`decode.test.ts`、`npm run smoke`（115/115 + 20/20）：全部 exit 0。
- Linux 线程固定的对照：基点 `f320edd`（未固定线程）release CLI `--policy int8` 连跑 3 次均 exit 1（第 1 次 latex 8/13、text 7/13，3 次失败条数各不相同）；本分支 HEAD 连跑 3 次均 13/13。本机 CPU 含 `amx_int8`；"AMX 是根因"为推断，未在无 AMX 的 Linux CPU 上对照，线程固定目前对所有 Linux 生效。
- 跨目标：`aarch64-linux-android` `--features ort-dynamic` 与 `ORT_SKIP_DOWNLOAD=1 --features ort,load-dynamic` NDK r27c release 构建 exit 0（产物 ELF aarch64）；`aarch64-apple-darwin --features ort,coreml`、`x86_64-apple-darwin --features ort`、`ORT_LIB_LOCATION=/tmp aarch64-apple-ios --features ort,coreml` 的 `cargo check` exit 0；`aarch64-apple-ios --features ort` 不设 `ORT_LIB_LOCATION` 时 ort-sys build script 失败（exit 101，无 iOS 预编译，属预期）。
- Linux 打包：`npx tauri build --bundles deb --features native-ocr` exit 0，产出 `MathScrap_0.0.2_amd64.deb`（41.82 MiB）；包内 `usr/lib/MathScrap/models/comer/` 含 int8 + w8f32 共 5 个文件；`mathscrap` 无 onnxruntime `.so` 依赖（静态链接）；本机构建产物需要 GLIBC_2.39（由构建机决定，CI 用更老的 runner 可降低）。未设 `MATHSCRAP_STRIP_DIST_MODELS=1`，未启动 GUI 实测识别，未构建 AppImage。
- 已知限制：Android 上 Tauri `resource_dir()` 是 `asset://localhost`，模型不在文件系统路径上，原生路径会判定缺模型并回退 web；真正在 Android 跑原生需要先把模型从 APK assets 解出到 app 数据目录（未实现）。

## 四、后续建议步骤

1. 在 GitHub Actions 页面手动触发 `native-ocr desktop matrix`，验证 `ubuntu-latest` 与 `macos-latest` 上的全量构建、`src-tauri --features native-ocr` 与 `native-ocr-cross-check` leg。
2. 如需在 Linux 桌面默认开启原生 OCR：补充 `scripts/package-linux.sh`（`.deb` / AppImage + `MATHSCRAP_STRIP_DIST_MODELS=1`）并用 `MATHSCRAP_PACKAGED_DIR` 跑 `packaged_layout`；同时注意 Linux 宿主最低要求为 `glibc >= 2.35` 且 `libstdc++ >= 12`（`ort` `2.0.0-rc.10` 预编译限制）。
3. 若在 macOS 启用 `native-ocr-coreml`：需在真实 Apple Silicon 设备上重跑 parity，确认 CoreML EP 在 CoMER 动态 `input_ids` / INT8 算子上的数值精度与 `w8f32` 一致性。
4. 若在 Android 启用原生 OCR：在 `src-tauri/gen/android` 引入 `com.microsoft.onnxruntime:onnxruntime-android:1.22.0` AAR、将 `--features native-ocr-load-dynamic`（配合 `ORT_SKIP_DOWNLOAD=1`）或 `comer-native/ort-dynamic` 接入构建，并在真机验证 `libonnxruntime.so` 加载与模型资源目录落位。
