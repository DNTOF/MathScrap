# R6 第二轮：Linux deb 重打包与 Android APK（本机 Debian 13 x86_64 实跑）

基点 `b59a685`（`wip/rust-multiplatform-agy-r6`）。作者 `DNTOF <183398652+DNTOF@users.noreply.github.com>`。只记录实际跑过的命令与结果，未验证项单列。

## 1. Linux deb（`MATHSCRAP_STRIP_DIST_MODELS=1 bash scripts/package-linux.sh --bundles deb`，exit 0，约 1m45s）

| | 重打包前（旧 deb，R5 时代，dist 内含模型副本） | 重打包后（R6 脚本） |
| --- | --- | --- |
| `.deb` | 43,846,862 B | 29,623,350 B（−14.2 MB，−32%） |
| `usr/bin/mathscrap` | 48,809,592 B | 34,593,016 B |
| Installed-Size | 62,908 KB | 49,025 KB |

- 构建日志：`strip-dist-models: removed 6/6 model files from dist/models/comer`（`verify-packaged-dist.mjs` 先校验完整 dist）。
- `dpkg-deb -x` 解包：`usr/lib/MathScrap/models/comer/` 下恰好 5 个文件（`encoder_int8` / `decoder_int8` / `encoder_w8f32` / `decoder_w8f32` / `vocab.json`），SHA-256 与仓库 `public/models/comer` 一致；二进制不再内嵌模型（体积差即重复的模型副本）。
- 解出的二进制在 `xvfb-run` 下启动 20 秒不崩溃（超时退出码 124，仅有 AT-SPI 警告）。
- OCR 冒烟（两路）：
  1. `comer-native --features ort --models <解包目录>/usr/lib/MathScrap/models/comer`：latex 13/13、text top-1 13/13，5/13 条触发 w8f32 回退。
  2. `src-tauri/tests/packaged_layout.rs` 现在支持解包的 Linux deb（`MATHSCRAP_PACKAGED_DIR=<解包根>`）：真实 `NativeOcrPaths::resolve` → status → 5 个模型字节往返 → fixture `y = 2` 真实推理，全部通过。
- 未验证：没有 root，未执行 `dpkg -i` 真安装；未点开 GUI 里的真实手写输入；AppImage 未打。

## 2. Android aarch64 debug APK（ort-dynamic 路径）

`scripts/package-android.sh --debug --native-ocr`（新增 `--native-ocr`：`--features native-ocr-load-dynamic` + `ORT_SKIP_DOWNLOAD=1` + 向生成的 Gradle 工程加入 `onnxruntime-android:1.22.0` AAR；`MATHSCRAP_ANDROID_TARGET` 可选 ABI）。工具链：JDK 17、NDK 27.2.12479018、`platforms;android-37.0`、`build-tools;37.0.0`、Gradle 9.6.1（Tauri 2.12.4 模板，AGP 9.3.1）。

APK 内容检查（65,340,110 B，apksigner v2/v3 校验通过，`zipalign -c -P 16` 通过）：

- `lib/arm64-v8a/libmathscrap_lib.so` 40.4 MB（aarch64；NEEDED 仅 libdl / libandroid / liblog / libm / libc）。
- `lib/arm64-v8a/libonnxruntime.so` 18.2 MB（AAR 1.22.0；SONAME `libonnxruntime.so`；NEEDED 仅 libdl / liblog / libm / libc，不需要 `libc++_shared.so`）。`libonnxruntime4j_jni.so`（Java 绑定，未使用）。
- 模型不在 `assets/`（`tauri.android.conf.json` 有意没有 `bundle.resources`），而是作为 Tauri 内嵌 frontendDist 资源 brotli 压缩进 `libmathscrap_lib.so`；从 `tauri-codegen-assets` 解码后 5 个模型 SHA-256 与仓库逐字节一致。即 R6 提取代码走的是 `AssetResolver` 回退路径，而非 `tauri-plugin-fs` 的 APK assets 路径。
- 不可在本机验证：设备/模拟器运行。`/dev/kvm` 对运行用户不可读写（`root:pulse-access`），Android 模拟器无法硬件加速，故 x86_64 / arm64 模拟器均未尝试。

### 本轮发现并修复的小问题

1. **16 KB 页对齐**：NDK r27 链接器默认 4 KB 段对齐，`libmathscrap_lib.so` 的 LOAD 对齐为 `0x1000`（AAR 的 `libonnxruntime.so` 已是 `0x4000`）。Android 15+ 的 16 KB 页设备 / Google Play 要求 16 KB。`src-tauri/build.rs` 现对 Android 目标加 `-Wl,-z,max-page-size=16384`；重建后三个 `.so` 均为 `0x4000`。
2. **内嵌资产回退到 index.html**：Tauri `AssetResolver::get` 对不存在的路径会回退到 `index.html`。若 dist 里的模型被剥掉（例如以后给 Android 也开 strip），R6 的 Android 提取会把 `index.html` 当成 `encoder_int8.onnx` 写进应用数据目录。新增 `ocr_extract::looks_like_html_fallback`（MIME `text/html` 或内容以 `<!doctype html` / `<html` 开头即拒收）并用于 Android 资产读取，附 1 个单测。
3. `scripts/package-android.sh`：debug 签名后残留 `*.apk.aligned.idsig`（原脚本只删了 `*.apk.idsig`），会被写进 `SHA256SUMS`；现已清理。

## 3. 仍需真机 / 模拟器验证（精确清单）

1. `adb install` 该 APK（minSdk 24，targetSdk 37）并能启动，WebView 正常。
2. 首次启动 OCR：`<app_local_data>/models/comer/` 出现 5 个文件 + `.comer-models-manifest.json`（`tag=0.0.2`）；第二次启动不重复拷贝。
3. `dlopen("libonnxruntime.so")` 从 APK 的 `nativeLibraryDir` 解析成功，`ocr_native_available` 为真，用 `y = 2` 之类的手写笔迹得到与桌面相同的文本。
4. debug 构建推理速度/内存（debug Rust 未优化；真实性能要看 release 构建）；低内存设备上两对模型（int8 + w8f32）同时加载的内存峰值。
5. 提取失败（磁盘满 / 无存储）时确实静默回退 `onnxruntime-web`。
6. 16 KB 页设备（Android 15+ 16 KB 开发者选项或 Pixel 模拟器镜像）上加载。
