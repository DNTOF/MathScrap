# 第七轮（README 重写 + 边缘整理）收尾笔记

分支 `wip/readme-edge`（基于 `wip/r3-integration` 的 da80cb0）。只本地提交，不发布。

## 改了什么

1. **PURE-RUST-FINAL.md 哈希自指修正**（b1053df）：不再写会过期的分支 tip 哈希，
   最终提交以 `git log --oneline wip/r3-integration` 为准；其余分支 HEAD 是冻结历史，保留哈希。
2. **README 重写**（9520596，中英双语沿用既有约定，无徽章/无截图——截图仅放占位说明）：
   - 新增：原生 Rust OCR 现状（静态 ORT、CPU 推理、DirectML 系 4 DLL 延迟导入 + dml_probe、
     模型随包内置无运行时下载、失败静默回退、classifyInk parity、macOS/Linux 脚手架现状）；
     安装（Win10 1803+ / VC++ MSVCP140 说明、轮 6 实测包体引用 PURE-RUST-FINAL.md）；
     从源码构建（Node 22 CI 口径、Rust 1.90.0 由 rust-toolchain.toml 固定、wasm-pack、
     MSVC、feature flags）；完整测试命令表；项目结构树；路线图与已知限制（照抄 PURE-RUST-FINAL.md）；
     贡献指引链接 CONTRIBUTING.md。
   - 保留既有已核实内容：纸面/坐标系/语言/对数/手写/AI 与 MCP 各节事实原样沿用并更新
     （模型表补 compat decoder 行）。
   - 命令、路径、feature 名逐条对照 package.json / Cargo.toml / workflows / vite.config.ts 核实。
3. **报告归档**（eb44cd1）：11 份轮次报告 `git mv` 进 `docs/dev-notes/`（历史 100% 保留），
   PURE-RUST-FINAL.md 留根目录；workflow 注释、check-exe-imports.mjs、check-windows-package.mjs、
   parity-extended.ts 及报告互引全部指向新路径。
4. **README 勘误**（ee85379、25273ee）：
   - "提交作者是 DNT_OF" 不再成立（main 历史含多种身份），改为以 `git log` 为准；
   - crates/comer-native/README.md 顶部补"现状"注记（管线已默认启用、后处理已移植），
     历史日志正文按轮次保留；
   - "test:ocr-resources 会核对 sha256 pins" 是错的（它是布局一致性检查），改为如实点名
     ocr-real-smoke 哈希门与 verify-packaged-dist.mjs。

## 没改什么及原因

- **OCR 核心行为零改动**：crates/comer-native 的推理/解码/预处理/gate、ort_engine.rs、
  src-tauri/src/ocr_native.rs 均未触碰（任务红线）。
- **没有删除任何依赖**：逐一 grep 确认 package.json 全部 dependencies/devDependencies 都有
  引用（含 `cn`、`plotly.js-dist-min`、`onnxruntime-web-nosimd`），不需要 lockfile 变更。
- **没有删除任何脚本**：全部脚本都能找到入口（package.json、workflows、其他脚本或文档）；
  `scripts/plot-cases.ts` 初看零引用，实为 `smoke.ts` 与 `e2e-plots.ts` 的 import（无扩展名导入），
  保留。
- **Rust 依赖未做无用清理**：需要 cargo-udeps/nightly 工具链，超出本轮"低风险"范围，留待后续。
- **scripts/ 命名**：已全部 kebab-case，无不一致。
- **错别字扫描**：README/docs/CONTRIBUTING 常见重复字与明显笔误未发现（除上述作者表述勘误）。
- **未重新打包**：本轮改动不触及打包配置（package-windows.sh、tauri.*.conf.json、build.rs 均未动），
  NSIS/zip 沿用轮 6 产物与记录。

## 测试汇总（最终 HEAD，2026-11-29 本机，全部实跑）

| 测试 | 退出码 |
| --- | --- |
| `npx tsc -b` | 0 |
| `npm run lint`（153 files） | 0 |
| `npx tsx --test src/ocr/comer/native.test.ts src/ocr/comer/decode.test.ts` | 0（25 passed） |
| `cargo test --manifest-path crates/comer-native/Cargo.toml` | 0 |
| `cargo test --manifest-path src-tauri/Cargo.toml`（默认 features） | 0 |
| `cargo test --manifest-path src-tauri/Cargo.toml --features native-ocr` | 0 |
| `npm run smoke:ocr` | 0 |
| `node scripts/check-windows-package.mjs` | 0 |
| `node scripts/check-exe-imports.mjs`（docs 移动后复核） | 0 |
