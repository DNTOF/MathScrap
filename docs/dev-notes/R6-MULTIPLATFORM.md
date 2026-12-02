# 原生 OCR 多平台推进报告（R6 MULTIPLATFORM）

分支：`wip/rust-multiplatform-agy-r6`（基点 `01f6724`，同 `origin/wip/rust-multiplatform-agy`；作者 `DNTOF <183398652+DNTOF@users.noreply.github.com>`）。

本报告仅记录本轮 R6 实际修改内容、本机实跑命令、真实退出码与实际观察结果；未在本机验证的项（非 AMX Linux CPU 对照、Android 真机/模拟器 APK 实跑、R6 本轮全量 `.deb` 重打包）均明确标注「未验证」。

---

## 一、改了什么（代码与配置变更）

### 1. 将 Linux ORT 单线程固定收窄为仅对 x86_64 Intel AMX 宿主或显式环境变量生效（提交 `2c1f94e`）

- **`crates/comer-native/src/ort_engine.rs`**：
  - 新增 `ORT_INTRA_THREADS_ENV`（`"MATHSCRAP_ORT_INTRA_THREADS"`）、`LinuxThreadConfig`（`intra_threads` / `inter_threads`）、`cpuinfo_has_amx(&str)`、`resolve_linux_thread_config(is_x86_64, cpuinfo, env_override)`，以及 `#[cfg(target_os = "linux")] current_linux_thread_config()`（以 `OnceLock` 缓存 `/proc/cpuinfo`）。
  - `cpuinfo_has_amx` 仅在 `/proc/cpuinfo` 的 `flags:` 行按空白分词匹配 `amx_int8` 或 `amx_tile`（忽略 `model name:` 文本或子串误匹配）。
  - `resolve_linux_thread_config` 规则：
    - 若设置了 `MATHSCRAP_ORT_INTRA_THREADS`：`1` 将 `intra_threads` 与 `inter_threads` 均固定为 `1`；`n > 1` 仅设置 `intra_threads = Some(n)`；`0` / `auto` / `default`（不区分大小写）保留 ORT 默认线程数（即便在 AMX 宿主上）；无效/空值回退到 CPU 检测。
    - 未设置有效环境变量时，仅当 `x86_64` 且 `/proc/cpuinfo` 存在 `amx_int8` 或 `amx_tile` 时固定为 `(Some(1), Some(1))`；非 AMX Linux 保留 ORT 默认线程数。
  - `build_session_builder()` 在 Linux 上按 `current_linux_thread_config()` 按需调用 `with_intra_threads` / `with_inter_threads`；Windows / macOS / iOS / Android 会话线程行为保持不变。
  - 新增 3 个单元测试：`cpuinfo_has_amx_detects_amx_int8_and_amx_tile`、`linux_thread_config_pins_only_on_x86_64_amx`、`linux_thread_config_respects_env_override`。

### 2. Android 首次运行从 APK 资源解出 CoMER 模型到应用数据目录（提交 `bf5519c`）

- **方案选型（零新增第三方 crate）**：复用 `src-tauri/Cargo.toml` 中已有的 `tauri-plugin-fs` 与 Tauri 2 `AssetResolver`，无需引入 `ndk` 或额外 JNI crate。
- **`src-tauri/src/ocr_paths.rs`**：新增 `OPTIONAL_FILES`（`encoder_w8f32.onnx`、`decoder_w8f32.onnx`），与 `REQUIRED_FILES`（`encoder_int8.onnx`、`decoder_int8.onnx`、`vocab.json`）共享于提取模块。
- **`src-tauri/src/ocr_extract.rs`**（不依赖 Tauri 运行时和 `native-ocr` feature，Linux 下默认与 `--features native-ocr` 均可编译单测）：
  - 新增 `validate_model_filename`（仅允许 `MODEL_FILES` 中的单段普通文件名，拒绝空名、`/`、`\\`、`..`、未知文件如 `decoder_int8_compat.onnx`）。
  - 新增 `ModelAssetSource` trait、`DirAssetSource`、`SyncReport` 与 `sync_models_to_dir(source, dest_dir, tag)`：
    - 校验/记录 `.comer-models-manifest.json`（含 `tag` 与各文件字节数）；若 `tag` 与必需/可选文件大小均匹配，直接复用现有文件，不再重新读取/拷贝资产；
    - 缺失、截断或 `tag` 变更时通过 `.tmp` + `rename` 原子写入补齐/替换，并清理遗留 `*.tmp` 临时文件；
    - `OPTIONAL_FILES`（`w8f32` 对）存在即同步，不存在时不阻塞必需三文件就绪。
  - 新增 7 个 Linux 单元测试覆盖：全量首次拷贝并忽略无关文件、仅必需三文件首次拷贝、二次运行幂等跳过零重读、缺失/截断修复与 `.tmp` 清理、版本 `tag` 变更重解、缺少必需文件报错且不写完整 manifest、路径遍历与未知文件名拒绝。
- **`src-tauri/src/lib.rs`**：无条件声明 `pub mod ocr_extract;`。
- **`src-tauri/src/ocr_native.rs`**：
  - 在 `#[cfg(target_os = "android")]` 下新增 `TauriAndroidAssetSource`（优先通过 `tauri_plugin_fs::Fs::open` 读取 `resource_dir()/models/comer/<name>`，即 APK `assets/models/comer/`；其次回退 `app.asset_resolver().get("models/comer/<name>")` 读取内嵌 `frontendDist` 资源）与 `resolve_android_extracted`（互斥锁保护写入 `app_local_data_dir()/models/comer`，`tag` 为 `CARGO_PKG_VERSION`）。
  - `NativeOcrPaths::resolve` 在常规文件系统 `resolve_roots` 失败后，于 Android 上尝试 `resolve_android_extracted`；若提取也失败，保留原有 `"models/comer not found in the bundle"` 错误原因，永不 panic，前端保持静默回退 `onnxruntime-web`。
  - `init_pipeline` 仍对 `paths.models_dir` 调用 `ensure_runtime_loaded(&[paths.models_dir.clone()])`，并保留 Android 兜底加载 AAR `libonnxruntime.so`。
- **`scripts/package-android.sh`**：补充注释说明 Android 启用 `native-ocr-load-dynamic` + `ORT_SKIP_DOWNLOAD=1` + `onnxruntime-android` AAR 时，首次运行提取路径及静默回退逻辑。

### 3. 可选：Linux deb/AppImage 模型去重钩子与资源一致性检查（提交 `2be5607`）

- **`src-tauri/tauri.linux.conf.json`**：补充 `build.beforeBuildCommand`：`"npm run build && node scripts/verify-packaged-dist.mjs && node scripts/strip-dist-models.mjs"`（未设 `MATHSCRAP_STRIP_DIST_MODELS=1` 时 `strip-dist-models.mjs` 为 no-op，普通 `tauri build` 仍保留完整自包含 dist）。
- **`scripts/package-linux.sh`**：新增 Linux 打包脚本（支持 `--bundles deb|appimage|all`，默认 `deb`），设置 `CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-4}"` 与 `MATHSCRAP_STRIP_DIST_MODELS=1`，调用 `npx tauri build --bundles "$bundles_arg" --ci --features native-ocr` 并将产物复制至 `packaging/out/` 后生成校验和。
- **`scripts/check-ocr-resources.mjs`**：在保留全部 Windows 校验的基础上，增加对 `src-tauri/tauri.linux.conf.json`（5 个模型声明与 `beforeBuildCommand` 顺序）及 `scripts/package-linux.sh`（`--features native-ocr` 与 `MATHSCRAP_STRIP_DIST_MODELS=1`）的检查。

---

## 二、本机实跑命令与结果（Debian 13 / `Linux 6.12.113+ x86_64`）

本机 `/proc/cpuinfo` 含 `amx_bf16`、`amx_tile`、`amx_int8`。所有 Rust 命令均使用 `CARGO_BUILD_JOBS=4`。

| 命令 | 退出码 | 实测结果 |
| --- | --- | --- |
| `CARGO_BUILD_JOBS=4 cargo test --manifest-path crates/comer-native/Cargo.toml` | **0** | lib 27 passed + `dml_probe` 2 passed（0 warnings） |
| `CARGO_BUILD_JOBS=4 cargo test --manifest-path crates/comer-native/Cargo.toml --features ort` | **0** | lib 32 passed（含 3 个新增 AMX/线程配置单测）+ `dml_probe` 3 passed（0 warnings） |
| `CARGO_BUILD_JOBS=4 cargo run --manifest-path crates/comer-native/Cargo.toml --release --features ort -- --models public/models/comer --fixtures crates/comer-native/fixtures/fixtures.json --policy int8`（第 1 次） | **0** | latex 13/13、text top-1 13/13、`maxConfΔ=4.17e-2`、`maxTextConfΔ=1.42e-2`、`maxTensorDiff=2.05e-2`、decode median 136.8 ms / p95 308.9 ms |
| 同上命令（第 2 次） | **0** | latex 13/13、text top-1 13/13、`maxConfΔ=4.17e-2`、`maxTextConfΔ=1.42e-2`、`maxTensorDiff=2.05e-2`、decode median 141.7 ms / p95 321.1 ms |
| `CARGO_BUILD_JOBS=4 cargo test --manifest-path src-tauri/Cargo.toml` | **0** | lib 21 passed（含 `ocr_extract` 7 个 + `ocr_paths` 14 个单测）；`packaged_layout` 无 feature 正常退出 |
| `CARGO_BUILD_JOBS=4 cargo test --manifest-path src-tauri/Cargo.toml --features native-ocr` | **0** | lib 22 passed + `native_ocr` 4 passed + `ocr_gate` 1 passed；`packaged_layout` 未设 `MATHSCRAP_PACKAGED_DIR` 跳过退出 0 |
| Android NDK 27 `CARGO_BUILD_JOBS=4 cargo build --manifest-path crates/comer-native/Cargo.toml --target aarch64-linux-android --features ort-dynamic` | **0** | `aarch64-linux-android` 完整编译链接通过 |
| Android NDK 27 `CARGO_BUILD_JOBS=4 ORT_SKIP_DOWNLOAD=1 cargo check --manifest-path src-tauri/Cargo.toml --target aarch64-linux-android --lib --features native-ocr-load-dynamic` | **0** | `src-tauri` 含 `#[cfg(target_os = "android")]` 提取路径检查通过（0 warnings） |
| `bash -n scripts/package-linux.sh` | **0** | 语法检查通过 |
| `npm run test:ocr-resources` | **0** | Windows + Linux 5 个模型声明与 dist strip 顺序检查通过 |
| `npm run test:windows-package` | **0** | Windows 打包静态回归检查通过（无 `packaging/out` 产物，跳过归档内容检查） |
| `npm run smoke:ocr` | **0** | geometry / model path / bind / agreement / sigma / gate / log source / runtime choice 全过 |

注：本轮未修改任何 TypeScript 文件。

---

## 三、已验证 vs 未验证

| 项目 | 已验证 | 未验证 / 限制 |
| --- | --- | --- |
| **Linux AMX 线程门控** | 本机（含 `amx_int8` / `amx_tile`）单测 + release `--policy int8` 连续两次 13/13 确定性通过 | **未验证**：无非 AMX Linux CPU 机器实机对照 ORT 默认多线程行为 |
| **Android 模型提取** | Linux 单测覆盖全量/缺选拷贝、幂等跳过、坏损修复、`tag` 变更重提、路径遍历拒绝；NDK 27 `comer-native --features ort-dynamic` 编译与 `src-tauri --features native-ocr-load-dynamic` `cargo check` 通过 | **未验证**：未生成完整 `src-tauri/gen/android` 工程与 APK，未在 Android 真机/模拟器运行 `tauri-plugin-fs` / `AssetResolver` 提取与 `libonnxruntime.so` 推理 |
| **Linux deb 去重配置** | `tauri.linux.conf.json`、`scripts/package-linux.sh` 语法与 `check-ocr-resources.mjs` 静态校验通过 | **未验证**：R6 本轮未执行 `bash scripts/package-linux.sh` 全量 `.deb` 重构建与包内体积对比 |
---

## 四点五、监督方独立复核（2026-12-02 本机重跑）

在 Neon 提交之后于同一台 Debian 13 / AMX x86_64 机器重跑，结论与上表一致，全部 exit 0：

- `cargo test` comer-native default（27+2）与 `--features ort`（32+3，含 AMX 单测）；`src-tauri` default（21，含 `ocr_extract` 7 条）与 `--features native-ocr`（22+4+1）。
- release CLI `--policy int8` 连续两次 latex 13/13、text 13/13（`maxConfΔ=4.17e-2`，`maxTensorDiff=2.05e-2`）。
- `npm run test:ocr-resources`、`npm run smoke:ocr`。
- `cargo build --release --target aarch64-linux-android --features ort-dynamic`（NDK 27.2，产物为 aarch64 ELF）。
- 未重跑 `src-tauri` Android `cargo check`、`test:windows-package`、完整 `.deb` 打包，也未在真机验证提取路径。

