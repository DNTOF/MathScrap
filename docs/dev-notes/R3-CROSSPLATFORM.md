# 原生 OCR 第三轮子任务：macOS/Linux 桌面可行性评估与脚手架（R3 CROSSPLATFORM）

分支 `wip/r3-crossplatform`（基于 `wip/rust-ocr-native-20261113` 的 d82e147，独立 worktree）。
目标：评估原生 CoMER 推理在 macOS / Linux 桌面默认启用是否可行，并只做安全的、可测试的脚手架。
只做本地提交，不发布。本机是 Windows，**没有在任何 macOS/Linux 环境执行过任何构建**；
下文所有跨平台结论凡未经真实运行验证的，一律标注「未验证」并注明证据来源（官方文档 / 官方源码 / 档案实测）。

## 结论速览

| 平台 | 结论 | 一句话依据 |
| --- | --- | --- |
| macOS | **需要先实测，倾向可行** | 结构性前提（ort 有 aarch64/x86_64 darwin 静态预编译、资源落点、配置合并、回退顺序）全部确认；但 ort darwin 链接+parity、打包落位、签名/部署目标全部未实测 |
| Linux | **需要先实测，倾向可行** | 同上，外加一条硬门槛：pyke 预编译要求 **glibc ≥ 2.35 且 libstdc++ ≥ 12**（Ubuntu ≥ 22.04 / Debian ≥ 12），老发行版直接出局 |
| 两者默认启用 | **实测前不建议** | 先跑通已备好的 CI 矩阵 + 一次真打包验证，再把 `--features native-ocr` 接进打包入口 |

## 一、调研（只读；来源=官方文档/官方仓库源码/CDN 实测）

### 1. ort 2.0.0-rc.10 预编译（download-binaries）

本仓库锁定 ort 2.0.0-rc.10（`crates/comer-native/Cargo.toml`），ort-sys 2.0.0-rc.10 的 `dist.txt`
与本机 cargo 缓存里的 build.rs 直接核对过，另做了只读网络实测：

- **目标覆盖**（官方 `ort-sys/dist.txt`，v2.0.0-rc.10 tag）：CPU-only（feature set `none`，本仓库正是这个组合）覆盖
  x86_64-unknown-linux-gnu、aarch64-unknown-linux-gnu、x86_64-apple-darwin、aarch64-apple-darwin、
  两个 windows-msvc、wasm32-emscripten——**任务关注的 4 个目标全部有**。
  **没有 linux-musl、没有 iOS**（移动端走 `load-dynamic`，与本仓库现状一致）。缺失 target 时 build.rs 直接 panic。
- **托管与校验**：不在 GitHub releases（资产数为 0），在 pyke 自家 CDN
  `https://cdn.pyke.io/0/pyke:ort-rs/ms@1.22.0/<target>.tgz`，dist.txt 内钉死 SHA-256，下载后强校验，
  缓存于 `{~/.cache,~/Library/Caches,%LOCALAPPDATA%}/ort.pyke.io/dfbin/<target>/<sha256>/`。
  ONNX Runtime 版本 **1.22.0**，与前端 onnxruntime-web 1.22.0 同版本（parity 基线一致，Windows 上 13/13 已实测）。
- **形态：四个目标全部是单一静态库** `onnxruntime/lib/libonnxruntime.a`（无 .so/.dylib）——与 Windows 的静态 .lib
  对应，Linux/macOS 的 `download-binaries` **必然静态链接**（存在 .a 且未设 `ORT_PREFER_DYNAMIC_LINK` 即
  `rustc-link-lib=static=onnxruntime`）。`copy-dylibs` 在纯静态档案下是空操作。实测档案体积（HEAD + 下载解包，SHA-256 与 dist.txt 一致）：
  linux-gnu x86_64 20,835,003 B / aarch64 20,465,652 B；darwin x86_64 20,512,981 B / aarch64 19,828,171 B；
  解包后 libonnxruntime.a 68–98 MB。**链接进二进制后的净增量无官方数据，未验证**（Windows 参考值：303 MB .lib → exe +19.1 MiB）。
- **Linux 系统要求（官方 rc.10 文档 platforms 页原文）**："glibc ≥ 2.35 & libstdc++ >= 12
  (Ubuntu ≥ 22.04, Debian ≥ 12 'Bookworm') required for pyke binaries"。build.rs 自动链 `stdc++`；
  无 libgomp/OpenMP 依赖（档案符号级分析佐证，属推断证据）。无 `@GLIBC_2.x` 版本标签符号引用。
  已知坑：**rc.11 起预编译库引用 `__isoc23_strtol@GLIBC_2.38` 导致老 glibc 链接失败（issue #523），
  报告者明确 "Downgrading to rc.10 works"**——本仓库锁 rc.10 不受影响，升级 ort 时要重新评估。
- **macOS 系统要求**：官方文档 ≥ 10.15；但 ort-artifacts 构建工作流当时设 `MACOSX_DEPLOYMENT_TARGET: 13.3`
  （官方口径不一致，**旧 Intel Mac 支持性未验证**；建议首个 macOS 产物以 aarch64 为主）。build.rs 自动链
  `c++`（libc++）、`framework=Foundation`、`clang_rt.osx`（compiler-rt，自动探测——这正是规避
  `___isPlatformVersionAtLeast` 未定义问题 issue #225/#360/#681 的机制）。CoreML EP 被编译进 darwin 档案
  （强引用 MLModel 等 ObjC 类，Foundation/CoreML.framework 系统自带，无需携带）。无 Accelerate 依赖。
- **`ORT_LIB_LOCATION`** 一旦设置即完全绕过 download-binaries（自备库路径）；`ORT_SKIP_DOWNLOAD`/
  `CARGO_NET_OFFLINE=true` 则不下载直接失败。

### 2. Tauri 2 资源目录与平台配置合并

证据分两层：本仓库 Cargo.lock 实际锁定的 **tauri-utils 2.10.2 源码（本机 cargo 缓存逐行读）**，
以及 tauri 官方文档 / dev 分支源码（tauri 2.13.0）。两处结论一致：

- **resource_dir()**（官方 PathResolver 文档 + tauri-utils/src/platform.rs）：
  - macOS：.app 内 `${exe_dir}/../Resources` = **`MathScrap.app/Contents/Resources`**（bundler 侧 macos/app.rs 同样落 Contents/Resources）；
    cargo target 目录内运行时（`tauri dev`/cargo run/集成测试）直接返回 exe 目录，且 tauri-build 会把 resources 预拷到该目录（本机已实证该拷贝行为，见下文验证节）；
    **裸二进制放到 target 外**：`canonicalize(exe_dir/../Resources)` 失败 → resource_dir() 返回 Err，无内部回退。
  - Linux（源码判定顺序）：① `${exe_dir}/../lib/{productName}` 存在 → 用它（deb/rpm 安装后二进制在 /usr/bin → 命中 **/usr/lib/MathScrap**）；
    ② AppImage 有 `APPDIR` 环境变量 → **`${APPDIR}/usr/lib/MathScrap`**；③ 否则兜底 `/usr/lib/{productName}`（可能不存在也照样返回）。
    bundler 侧 deb/rpm/AppImage 三个源文件均把资源装到 `usr/lib/{product_name}/`，与 runtime 侧同键（productName），一致。
  - Windows：exe 目录（现状，无需改动）。
- **`ocr_native.rs` 的 `resource_dir() → exe 目录` 回退顺序在两个平台都成立**（源码推演，未实机运行）：
  - macOS：.app 安装 → resource_dir 命中 Contents/Resources/models/comer；裸二进制 → resource_dir() 为 Err → `.ok()` 得 None → 落到 exe 目录回退（便携 zip 布局可行）；
  - Linux：deb/rpm/AppImage → resource_dir 命中 /usr/lib/MathScrap；裸二进制（如 tar.gz 便携形态）→ resource_dir() 返回不存在的 /usr/lib/MathScrap，
    `find_dir` 对其 `is_dir()==false` 自动跳过 → 落到 exe 目录回退；
  - `tauri dev` / cargo test（两平台）→ resource_dir() 直接返回 target 目录，tauri-build 已预拷资源 → 命中第一候选。
- **平台配置合并**：`tauri-utils/src/config/parse.rs`（2.10.2，本仓库锁定版本）`into_platform_file_name(Target)`
  严格按 cargo `TARGET` 的 OS 选**一个**文件：macos→`tauri.macos.conf.json`、linux→`tauri.linux.conf.json`、
  windows→`tauri.windows.conf.json`、android→`tauri.android.conf.json`、ios→`tauri.ios.conf.json`；
  `read_platform` 文件不存在就跳过；JSON Merge Patch (RFC 7396) 合并进 tauri.conf.json。
  tauri-cli 侧 iOS/Android 构建路径硬编码 `Target::Ios`/`Target::Android`（dev 分支 mobile/ios/build.rs、
  mobile/android/build.rs）——**Mac 上构建 iOS 只读 ios conf，Linux 上构建 Android 只读 android conf，
  互相不会泄漏；Web/Vite 构建完全不经过 tauri CLI，不读任何 conf**。
- **resources 声明缺失源文件会让构建失败**：两道关卡——tauri-build 编译期把 resources 拷到 target 目录
  （`copy_file` 对缺失文件报错）+ 打包期 `ResourcePaths` 抛 `ResourcePathNotFound`（tauri-utils/src/resources.rs）。
  本仓库 `public/models/comer/` 三件套是入库文件，恒存在，两个新 conf 文件不会触发失败。
- **CI 系统依赖**（官方 prerequisites 页）：ubuntu 需要 `libwebkit2gtk-4.1-dev build-essential curl wget file
  libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev`（跑 cargo test 链接 tauri 即需 webkit2gtk-4.1）；
  macOS 无需额外系统包。

## 二、仓库阅读：默认启用还缺什么

现状盘点（本分支 = 第一轮终态；r2 三个分支的改动不在本分支）：

| 项 | 现状 | macOS/Linux 默认启用还差 |
| --- | --- | --- |
| feature 开关 | `src-tauri/Cargo.toml` `native-ocr = [dep:comer-native, comer-native/ort]`；lib.rs 门控注册命令 | 无需改动（平台无关） |
| ort 链接 | `download-binaries` 静态，Windows 已实测 | 无需改动（Linux/macOS 同为静态 .a；glibc 门槛见上） |
| 资源映射 | `tauri.windows.conf.json`（本轮新增 macos/linux 两份同构文件） | 无需再改；资源落点两平台已确认 |
| build.rs 摆放 | feature 开启时把模型摆到 `target/<profile>/models/comer`，平台无关 | 无需改动 |
| 前端探测/回退 | `native.ts` 探测 `ocr_native_available`，失败静默回退 WASM，平台无关 | 无需改动 |
| 打包脚本 | 只有 `package-windows.sh` | **缺 `package-macos.sh`（.app [+ dmg]，`tauri build --bundles app --features native-ocr`）与 `package-linux.sh`（deb + AppImage）** |
| CI 打包 job | package.yml 只有 windows/android/ios | **缺 macos/linux 打包 job**（先让手动矩阵绿起来） |
| CI 测试矩阵 | 本轮新增 `native-ocr-desktop-matrix.yml`（手动触发） | 待手动跑一次验证 |
| 模型只装一份 | Windows 上 r2-model-dedupe 分支做了 strip + `ocr_native_model_bytes`；**本分支没有这些改动** | 照搬该分支：strip 入口是通用的（`MATHSCRAP_STRIP_DIST_MODELS=1`），需在 macos/linux 打包脚本设置；本任务按约束未动 |
| 便携形态 | Windows zip（exe + models/comer 旁置，走 exe 目录回退） | macOS 便携即整个 .app 打 zip（资源已内含）；Linux AppImage 本身就是便携；裸二进制 tar.gz 也可行（exe 目录回退已确认） |
| 图标 | `icons/icon.icns` 已在 bundle.icon | 无需改动 |
| 文档 | README 打包节本轮已说明 conf 文件定位 | 产物名/release-check 待打包入口落地时同步 |

## 三、脚手架改了什么（默认构建结果不变）

1. **`src-tauri/tauri.macos.conf.json` + `src-tauri/tauri.linux.conf.json`（提交 1bfad3f）**：
   与 `tauri.windows.conf.json` 逐字段同构的 `bundle.resources` 映射（同一组三个文件、同一 `models/comer` 目标路径）。
   为什么安全：
   - 平台 conf 按 cargo `TARGET` 只合并一个（tauri-utils 2.10.2 源码 + tauri-cli 源码确认），Windows/iOS/Android/Web 构建永远不读它们；
   - 源文件是入库文件，恒存在，不会触发 resources 缺失构建失败；
   - Tauri 配置不感知 cargo feature：**无 feature 的 macOS/Linux 构建也会把这三个模型装进包里**（未用副本，
     与 Windows 上裸 `pack:desktop` 的现状一致）——这是与 Windows 相同的既有模式，不是新引入的特例，已写进 README；
   - 目前仓库没有任何 macOS/Linux 打包入口，故「任何平台的默认构建结果」实际不受影响；这两个文件只在
     未来有人以 `--features native-ocr` 构建对应平台时才有意义（README 已注明）。
   - 任务书替代方案条款（「resources 强制文件存在会破坏构建就不加」）不适用：文件恒在，实测验证见下文。
2. **`.github/workflows/native-ocr-desktop-matrix.yml`（提交 3be5190）**：仅 `workflow_dispatch` 触发；
   ubuntu-latest + macos-latest 矩阵；comer-native `cargo test` → 前端 dist 构建 → src-tauri
   `cargo test --features native-ocr`（编译时即验证 ort 预编译档案在该 runner 可用，并跑 13-fixture parity
   集成测试）→ `comer-native --features ort` 的 13-fixture parity CLI。
   细节：仓库无根 Cargo.toml（各 crate 独立 workspace），**所有 cargo 命令一律 `--manifest-path`**——
   顺带发现既有 `rust-ocr-native-wip.yml` 的 desktop-parity job 从仓库根跑 `cargo test -p comer-native`，
   在无根 workspace 的仓库里这个命令不可能成功（该 workflow 从未实际跑过，未修，非本任务范围）；
   ubuntu 步骤装官方 webkit2gtk-4.1 依赖集。文件头明确标注「写入后从未执行」。
3. **README.md**：打包节新增双语段落，说明原生 OCR 在 Windows 默认启用、两个新 conf 文件的定位
   （只有对应平台打包入口 + native-ocr 构建时才有意义）与手动矩阵 workflow 的状态。
4. **明确不碰**：`scripts/strip-dist-models*`（本分支没有，属 r2-model-dedupe）、`package-windows.sh`、
   `tauri.windows.conf.json`、main 与其他分支/worktree、版本号、LICENSE/NOTICE。

## 四、本机验证（Windows，2026-11-29，全部如实）

| 验证 | 结果 |
| --- | --- |
| `cargo check --manifest-path src-tauri/Cargo.toml`（无 feature） | 通过（48.12 s 全量；仅既有 mcpserve unused-imports 告警） |
| `cargo check --manifest-path crates/comer-native/Cargo.toml`（默认 feature） | 通过（7.91 s；既有 7 个 bin 告警，与 r2 记录一致） |
| 新 conf 文件在场后强制 build.rs 重跑（touch tauri.conf.json → 重编 mathscrap） | 通过：tauri-build `read_from(Target::Windows)` 在两个新文件在场时正常合并 |
| `npx tauri build --no-bundle --debug`（CLI 级配置合并 + 前端构建 + 完整编译，不打 NSIS） | 通过（1m10s，exit 0；beforeBuildCommand 的 `npm run build && verify-packaged-dist` 一并通过；产物 `target/debug/mathscrap.exe`） |
| `npx tsc -b` | 通过 |
| `npm run lint` | 0 warnings / 0 errors（145 files） |
| `npm run test:pack` | pack-smoke ok 0.0.2 · i18n ok · 349 keys |
| `npx tsx --test src/ocr/comer/native.test.ts` | 7 passed / 0 failed |
| workflow YAML | `yaml.safe_load` 通过（与 package.yml 检查作业同款校验），triggers 仅 `workflow_dispatch` |
| 新 conf JSON 语法 | `JSON.parse` 通过（三份平台 conf 一并） |

附带实证：`tauri build --no-bundle` 后 `target/debug/models/comer/{encoder,decoder,vocab}` 三件套存在——
tauri-build 在 Windows 上确实把 resources 预拷到 target 目录；该行为与平台无关（tauri-build 源码），
即 macOS/Linux 的 `tauri dev`/cargo test 布局同理（未在对应平台执行，推断依据为源码）。

未运行（按任务约束）：`npm run pack:windows`、`cargo test --features native-ocr`（Windows 本机可跑但
需重新下载/编译 ort，第一二轮已有 13/13 记录，本轮无相关代码改动）、e2e、smoke 套件。

## 五、风险

1. **ort 预编译在 darwin/linux 的实际编译+运行未验证**（最大未知）：手动矩阵 workflow 一次绿即消除
   编译/链接/parity 层风险；运行时行为（真实 .app / deb 启动后的识别）还需装机级验证。
2. **Linux 发行版地板**：glibc ≥ 2.35 + libstdc++ ≥ 12（官方口径）。Debian 11 / Ubuntu 20.04 不支持；
   AppImage 若想覆盖更老系统需要另配 ORT_LIB_LOCATION 自编译 ORT（未来议题）。CI 用 ubuntu-latest（24.04）
   通过 ≠ 老 distro 通过。
3. **macOS 部署目标口径冲突**：官方文档 ≥ 10.15 vs 构建环境 13.3；旧 Intel Mac（10.15–13.2）未验证。
   首个 macOS 产物建议仅 aarch64（macos-latest 即 arm64），Intel 后置。
4. **macOS 签名/公证**：resources 会被 seal 进代码签名；未验证（仓库现状连 Windows 签名都未默认做，
   macOS ad-hoc 签名即可先跑）。
5. **universal-apple-darwin（x86_64+aarch64 合并）**：ort 没有 universal 档案；tauri CLI 的 universal 构建
   是两 target 各自编译再合并二进制，理论上每个 target 各自下载自己的 .a，可行，但未验证。
6. **无 feature 构建携带未用模型副本**（约 7.5 MB）：与 Windows 现状一致；r2-model-dedupe 的
   strip + `ocr_native_model_bytes` 方案是通用解，macos/linux 打包入口落地时应一并接入。
7. **ort 升级红线**：rc.11+ 有 glibc 2.38 回归（issue #523）；升级 ort 版本时 Linux 地板会变。

## 六、下一步最小可执行步骤

1. 在 GitHub Actions 页面手动触发 `native-ocr desktop matrix`（ubuntu + macos 两条腿）——验证编译、
   链接、13-fixture parity；绿了之后第 1 条风险消除。
2. 在 macOS runner（或任何 arm64 Mac）跑一次 `npx tauri build --bundles app --features native-ocr`：
   核对 `MathScrap.app/Contents/Resources/models/comer/` 三件套落位，启动 app 确认识别走原生
   （`ocr_native_available` 为 true、首次识别成功）。
3. 在 Linux runner 跑 `npx tauri build --bundles deb,appimage --features native-ocr`：
   核对 deb 内 `/usr/lib/MathScrap/models/comer/`、AppImage 挂载内同路径，安装/运行后同上验证。
4. 两平台实测通过后：写 `scripts/package-macos.sh`、`scripts/package-linux.sh`（照 package-windows.sh
   的形态，AppImage/deb 产物名 + SHA256SUMS），在 package.yml 加 job（或独立 workflow），把
   `--features native-ocr` 设为默认，并同步 README/release-check 产物名；模型去重若此时已合并
   r2-model-dedupe，在两个脚本里设 `MATHSCRAP_STRIP_DIST_MODELS=1`。
5. 默认启用后再考虑 universal macOS 与老 distro 的取舍。

## 提交清单

- `1bfad3f` ocr: scaffold the macos/linux bundle resource configs（两个 conf + README）
- `3be5190` ci: manual macos/linux matrix for the native ocr pipeline
- （本报告提交见 git log 末条）
