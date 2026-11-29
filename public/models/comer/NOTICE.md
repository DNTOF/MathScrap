CoMER INT8 encoder and decoder (`encoder_int8.onnx`, `decoder_int8.onnx`) and `vocab.json`
are the handwritten-math weights distributed by [ink-on](https://github.com/kimseungdae/ink-on)
(Apache-2.0, Copyright 2025 kimseungdae). They are an INT8 export of
[CoMER](https://github.com/Green-Wood/CoMER) (ECCV 2022).

MathScrap does not train these files. The same two ONNX files are what a native
ONNX Runtime build should load.

`decoder_int8_compat.onnx` is the same decoder with its one `Trilu` (causal mask) replaced by
`ConstantOfShape`/`CumSum`/`Greater`, built by `scripts/make-compat-decoder.py`. Weights are unchanged.
The non-SIMD onnxruntime-web 1.18 fallback (WebKit before iOS / iPadOS 16.4) loads it because that
runtime has no `Trilu` kernel.

`encoder_w8f32.onnx` / `decoder_w8f32.onnx` are the same two INT8 files rewritten by
`scripts/make-w8f32-models.py`: every `DynamicQuantizeLinear` → `MatMulInteger`/`ConvInteger`
chain becomes `DequantizeLinear(weight)` → float `MatMul`/`Conv`. The uint8 weights are the same
bytes; only activation quantization is removed. The engine uses this pair for its low-confidence
re-decode (`src/ocr/comer/robust.ts`, `crates/comer-native/src/robust.rs`).