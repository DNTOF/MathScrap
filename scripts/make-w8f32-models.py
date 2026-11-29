"""Rewrite a dynamic-INT8 CoMER ONNX graph to weight-only INT8 with float compute.

The shipped encoder/decoder were produced by onnxruntime dynamic quantization:
every MatMul/Conv became DynamicQuantizeLinear(x) -> MatMulInteger/ConvInteger
-> Cast -> Mul(x_scale * w_scale). The activation quantization step is where the
two runtimes (onnxruntime-web wasm vs native ORT) drift apart near decision
boundaries. This rewrite keeps the same uint8 weights (so the file stays about
the same size and no new weights are needed) but feeds them through
DequantizeLinear into a float MatMul/Conv, removing activation quantization.

Offline, deterministic, no network:
  python scripts/make-w8f32-models.py public/models/comer
"""
import sys, os
import onnx
from onnx import helper

def convert(src, dst):
    m = onnx.load(src)
    g = m.graph
    inits = {t.name: t for t in g.initializer}
    prod = {o: n for n in g.node for o in n.output}
    cons = {}
    for n in g.node:
        for i in n.input:
            cons.setdefault(i, []).append(n)
    drop = set()
    new_nodes = {}
    count = 0
    for n in list(g.node):
        if n.op_type not in ("MatMulInteger", "ConvInteger"):
            continue
        xq, wq, xzp, wzp = (list(n.input) + ["", "", "", ""])[:4]
        dql = prod.get(xq)
        assert dql is not None and dql.op_type == "DynamicQuantizeLinear", n.name
        assert wq in inits, wq
        x = dql.input[0]
        (cast,) = cons[n.output[0]]
        assert cast.op_type == "Cast"
        (mul,) = cons[cast.output[0]]
        assert mul.op_type == "Mul"
        scale_name = [i for i in mul.input if i != cast.output[0]][0]
        smul = prod.get(scale_name)
        assert smul is not None and smul.op_type == "Mul", scale_name
        ws = [i for i in smul.input if i in inits]
        assert len(ws) == 1, smul.input
        ws = ws[0]
        wf = f"{wq}_w8f32_{count}"
        dq_inputs = [wq, ws] + ([wzp] if wzp else [])
        attrs = {}
        if len(inits[ws].dims) == 1 and inits[ws].dims[0] > 1:
            # per-output-channel scale: axis 0 for Conv weights, last axis for MatMul weights
            attrs["axis"] = 0 if n.op_type == "ConvInteger" else len(inits[wq].dims) - 1
        dq = helper.make_node("DequantizeLinear", dq_inputs, [wf], name=n.name + "_w8f32_dq", **attrs)
        if n.op_type == "MatMulInteger":
            op = helper.make_node("MatMul", [x, wf], [mul.output[0]], name=n.name + "_w8f32")
        else:
            op = helper.make_node("Conv", [x, wf], [mul.output[0]], name=n.name + "_w8f32")
            op.attribute.extend(n.attribute)
        new_nodes[id(n)] = [dq, op]
        drop.update([id(cast), id(mul)])
        count += 1
    out = []
    for n in g.node:
        if id(n) in new_nodes:
            out.extend(new_nodes[id(n)])
        elif id(n) not in drop:
            out.append(n)
    # prune dead nodes (DynamicQuantizeLinear / scale Muls) iteratively
    outputs = {o.name for o in g.output}
    while True:
        used = {i for n in out for i in n.input} | outputs
        keep = [n for n in out if any(o in used for o in n.output if o)]
        if len(keep) == len(out):
            break
        out = keep
    del g.node[:]
    g.node.extend(out)
    used = {i for n in out for i in n.input}
    keep_init = [t for t in g.initializer if t.name in used]
    del g.initializer[:]
    g.initializer.extend(keep_init)
    onnx.checker.check_model(m)
    onnx.save(m, dst)
    print(f"{os.path.basename(src)} -> {os.path.basename(dst)}: {count} ops rewritten, {os.path.getsize(dst)} B")

if __name__ == "__main__":
    d = sys.argv[1] if len(sys.argv) > 1 else "public/models/comer"
    for name in ("encoder", "decoder"):
        convert(os.path.join(d, f"{name}_int8.onnx"), os.path.join(d, f"{name}_w8f32.onnx"))
