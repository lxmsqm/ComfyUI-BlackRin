#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""ComfyUI 单文件补丁：A + B 融合（外部注入，改核心文件）

A = 退化 Conv3d（stride==kernel_size、无 padding/dilation、groups==1）-> F.linear
    受益者：Qwen-VL 系视觉塔的 patch_embed（图片一体化喂参考图时最明显）
B = 上游未合并 PR #17906（Speed up MiniMax and Wan VAE convs on ROCm）三处：
    1) minimax/vae.py::_kitchen_ndhwc          ROCm 也走 NDHWC + kitchen 融合 norm/pad
    2) minimax/vae.py::_fp16_accum_conv        ROCm 用 kitchen fp16_conv3d；1x1x1 pointwise 走 F.linear
    3) comfy/ops.py::Conv3d._conv_forward      causal_zero + 单帧 -> conv2d

实测（RX 9070 XT / gfx1201 / ComfyUI 0.46.0，图片一体化 #77，736p，8MP 出图，同一台机器）
    无补丁 101.840 s | 只 A 62.191 s | 只 B 71.743 s | A+B 33.428 s（3.05x）
    VAE 编码段：38.1 s -> 7.2 s；视觉塔：约 -39 s

用法（Windows / Linux 通用，纯标准库）
    python comfy_vae_conv_patch.py check  [--comfy 路径]
    python comfy_vae_conv_patch.py apply  [--comfy 路径]
    python comfy_vae_conv_patch.py revert [--comfy 路径]

    --comfy 省略时依次取：环境变量 COMFYUI_DIR、本脚本同级 ../ComfyUI、D:\\Aiwork\\WindowsAI\\ComfyUI
    幂等：已经打过会提示 skip；遇到不认识的上下文（例如 ComfyUI 升到新版本改了这些函数）会**整份不写**并报错。
    开关：环境变量 BLACKRIN_CONV3D_LINEAR=0 可在运行时关掉 A（B 无开关，靠 revert）。
"""

import os
import sys

VAE_REL = os.path.join("comfy", "ldm", "minimax", "vae.py")
OPS_REL = os.path.join("comfy", "ops.py")


HUNKS = {
    VAE_REL: [
        ('from comfy.ldm.modules.attention import COMFY_KITCHEN_INT8_ATTENTION_IS_AVAILABLE, optimized_attention\n',
         'from comfy.ldm.modules.attention import COMFY_KITCHEN_INT8_ATTENTION_IS_AVAILABLE, optimized_attention\nfrom comfy.ldm.modules.diffusionmodules.model import fused_norm_served\n'),
        ('def _kitchen_ndhwc(x):\n    # NDHWC when the kitchen pad kernel can feed it and the conv consumes it natively:\n    # cuDNN does, MIOpen converts back and loses more than the fused pad saves\n    ck = getattr(comfy.quant_ops, "ck", None)\n    return (ck is not None and hasattr(ck, "group_norm_silu_pad3d") and torch.version.hip is None\n            and x.is_cuda and x.dtype in (torch.float16, torch.bfloat16))\n',
         'def _kitchen_ndhwc(x):\n    # NDHWC when the kitchen pad kernel can feed it and the conv consumes it natively\n    return hasattr(getattr(comfy.quant_ops, "ck", None), "group_norm_silu_pad3d") and fused_norm_served(x.device, x.dtype)\n'),
        ('def _fp16_accum_conv(conv, x, weight, bias, residual):\n    # kitchen fp16-accumulate conv, same opt-in as the fp16 GEMMs\n    ck = comfy.quant_ops.ck\n    if not hasattr(ck, "fp16_conv3d") or not comfy.ops._fp16_linear_wanted(x):\n        return None\n    return ck.fp16_conv3d(x, weight, bias, residual, conv.stride)\n',
         'def _fp16_accum_conv(conv, x, weight, bias, residual):\n    # kitchen fp16-accumulate conv, same opt-in as the fp16 GEMMs; the ROCm one accumulates in fp32 and needs none\n    ck = comfy.quant_ops.ck\n    if not hasattr(ck, "fp16_conv3d") or not (comfy.ops._fp16_linear_wanted(x) or (torch.version.hip and x.dtype == torch.float16)):\n        return None\n    if torch.version.hip and weight.shape[2:] == (1, 1, 1) and tuple(conv.stride) == (1, 1, 1):\n        # the kitchen conv declines pointwise convs and MIOpen is off; the NDHWC channels are a GEMM operand as they are\n        out = F.linear(x.movedim(1, -1), weight.flatten(1), bias).movedim(-1, 1)\n        return out if residual is None else out.add_(residual)\n    return ck.fp16_conv3d(x, weight, bias, residual, conv.stride)\n'),
    ],
    OPS_REL: [
        ('            if autopad == "causal_zero":\n                weight = weight[:, :, -input.shape[2]:, :, :]\n',
         '            if autopad == "causal_zero":\n                weight = weight[:, :, -input.shape[2]:, :, :]\n                if input.shape[2] == 1 and torch.version.hip and self.padding_mode == "zeros" and self.padding[0] == 0:\n                    # one frame against one temporal tap is a 2D conv, and ROCm\'s conv2d is several times faster than its conv3d\n                    return torch.nn.functional.conv2d(input.squeeze(2), weight.squeeze(2), bias, self.stride[1:], self.padding[1:], self.dilation[1:], self.groups).unsqueeze(2)\n'),
    ],
}

# A 的整块实现，追加在 comfy/ops.py 末尾（自包含，含开关与异常兜底）
A_BLOCK = '\n# ---------------------------------------------------------------------------\n# [external patch A] 2026-11-30  conv3d_linear equivalent injected directly into\n# comfy.ops (external injection, NOT from the custom node package).\n# Degenerate Conv3d (stride == kernel_size, no padding/dilation, groups == 1)\n#   -> F.linear, mathematically identical.\n# Toggle: BLACKRIN_CONV3D_LINEAR=0\n# ---------------------------------------------------------------------------\ndef _ext_conv3d_linear_apply():\n    import os as _os\n    _raw = (_os.environ.get("BLACKRIN_CONV3D_LINEAR", "1") or "1").strip().strip(\'"\').strip("\'").lower()\n    if _raw in ("0", "false", "off", "no"):\n        logging.info("[ext-patch-A] disabled by BLACKRIN_CONV3D_LINEAR=0")\n        return\n\n    import torch.nn.functional as _F\n\n    def _is_degenerate(module, x, autopad):\n        if autopad is not None:\n            return False\n        if not isinstance(x, torch.Tensor) or x.dim() != 5:\n            return False\n        try:\n            return (\n                module.groups == 1\n                and tuple(module.padding) == (0, 0, 0)\n                and tuple(module.dilation) == (1, 1, 1)\n                and tuple(module.stride) == tuple(module.kernel_size)\n            )\n        except Exception:\n            return False\n\n    def _wrap(original):\n        def _conv_forward(self, input, weight, bias, *args, **kwargs):\n            autopad = kwargs.get("autopad", args[0] if args else None)\n            if _is_degenerate(self, input, autopad):\n                try:\n                    n = input.shape[0]\n                    out_ch = weight.shape[0]\n                    flat = input.reshape(n, -1)\n                    w = weight.reshape(out_ch, -1)\n                    if flat.dtype != w.dtype:\n                        flat = flat.to(w.dtype)\n                    if bias is not None and bias.dtype != w.dtype:\n                        bias = bias.to(w.dtype)\n                    return _F.linear(flat, w, bias).reshape(n, out_ch, 1, 1, 1)\n                except Exception as exc:\n                    logging.debug("[ext-patch-A] matmul path unavailable, fallback: %s", exc)\n            return original(self, input, weight, bias, *args, **kwargs)\n\n        return _conv_forward\n\n    classes = {torch.nn.Conv3d}\n    for _owner_name in ("disable_weight_init", "manual_cast", "fp8_ops", "float32_ops"):\n        _owner = globals().get(_owner_name)\n        _cls = getattr(_owner, "Conv3d", None) if _owner is not None else None\n        if isinstance(_cls, type):\n            classes.add(_cls)\n    _stack = list(classes)\n    while _stack:\n        _c = _stack.pop()\n        for _sub in _c.__subclasses__():\n            if _sub not in classes:\n                classes.add(_sub)\n                _stack.append(_sub)\n\n    patched = []\n    for _cls in classes:\n        if not hasattr(_cls, "_conv_forward"):\n            continue\n        if "_ext_conv3d_original" in _cls.__dict__:\n            continue\n        _orig = _cls.__dict__.get("_conv_forward")\n        if _orig is None:\n            continue\n        _cls._ext_conv3d_original = _orig\n        _cls._conv_forward = _wrap(_orig)\n        patched.append(_cls.__qualname__)\n    logging.info("[ext-patch-A] conv3d_linear injected on: %s", ", ".join(patched) or "none")\n\n\ntry:\n    _ext_conv3d_linear_apply()\nexcept Exception as _exc:  # never break ComfyUI startup\n    logging.warning("[ext-patch-A] failed, skipped: %s", _exc)\n'

A_MARK = "# [external patch A]"


def _resolve(comfy):
    if comfy:
        return os.path.abspath(comfy)
    env = os.environ.get("COMFYUI_DIR")
    if env:
        return os.path.abspath(env)
    here = os.path.dirname(os.path.abspath(__file__))
    for cand in (os.path.join(here, "..", "ComfyUI"),
                 r"D:\\Aiwork\\WindowsAI\\ComfyUI"):
        if os.path.isfile(os.path.join(cand, "main.py")):
            return os.path.abspath(cand)
    sys.exit("找不到 ComfyUI 目录，请用 --comfy 指定")


def _read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def _write(path, text):
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(text)


def _plan(comfy):
    """返回 [(path, action, text_new)]；action in {apply, skip}；apply 前先全部校验通过。"""
    jobs = []
    for rel, hunks in HUNKS.items():
        path = os.path.join(comfy, rel)
        if not os.path.isfile(path):
            sys.exit("缺文件: %s" % path)
        text = _read(path)
        new = text
        pending = 0
        for old, rep in hunks:
            if rep and rep in new:
                continue                      # 已经打过这段
            if old not in new:
                sys.exit("上下文对不上（ComfyUI 版本变了？）：%s\n--- 找不到 ---\n%s" % (rel, old[:200]))
            if new.count(old) != 1:
                sys.exit("上下文不唯一（出现 %d 次）：%s" % (new.count(old), rel))
            new = new.replace(old, rep, 1)
            pending += 1
        if rel == OPS_REL and A_MARK not in new:
            if not new.endswith("\n"):
                new += "\n"
            new += A_BLOCK
            pending += 1
        jobs.append((path, "apply" if pending else "skip", new, pending))
    return jobs


def cmd_check(comfy):
    for rel in list(HUNKS) + []:
        pass
    ok = True
    for path, action, _text, pending in _plan(comfy):
        rel = os.path.relpath(path, comfy)
        if action == "skip":
            print("[already] %s" % rel)
        else:
            print("[pending] %s (%d 处)" % (rel, pending))
            ok = False
    print("=> %s" % ("已是完整补丁状态" if ok else "尚未打（可执行 apply）"))


def cmd_apply(comfy):
    jobs = _plan(comfy)          # 先整体校验，任何一处不匹配都不会写
    for path, action, text, pending in jobs:
        rel = os.path.relpath(path, comfy)
        if action == "skip":
            print("[skip]  %s 已是补丁状态" % rel)
            continue
        _write(path, text)
        print("[apply] %s 改了 %d 处" % (rel, pending))
    print("完成。**重启 ComfyUI 生效**")


def cmd_revert(comfy):
    for rel, hunks in HUNKS.items():
        path = os.path.join(comfy, rel)
        text = _read(path)
        n = 0
        for old, rep in hunks:
            if rep and rep in text:
                text = text.replace(rep, old, 1)
                n += 1
        if rel == OPS_REL and A_MARK in text:
            idx = text.find(A_BLOCK)
            if idx < 0:
                # 块内容有细微差异时退化为按标记截断
                idx = text.find(A_MARK)
                while idx > 0 and text[idx - 1] != "\n":
                    idx -= 1
                text = text[:idx]
            else:
                text = text[:idx]
            n += 1
        _write(path, text)
        print("[revert] %s 还原 %d 处" % (rel, n))
    print("完成。**重启 ComfyUI 生效**")


def resolve_comfy_dir(comfy=None):
    """定位 ComfyUI 根目录：显式参数 > ComfyUI 运行时 folder_paths.base_path > 常见路径。"""
    if comfy:
        return os.path.abspath(comfy)
    try:
        import folder_paths  # ComfyUI 里才有

        base = getattr(folder_paths, "base_path", None)
        if base and os.path.isfile(os.path.join(base, "main.py")):
            return os.path.abspath(base)
    except Exception:
        pass
    env = os.environ.get("COMFYUI_DIR")
    if env and os.path.isfile(os.path.join(env, "main.py")):
        return os.path.abspath(env)
    here = os.path.dirname(os.path.abspath(__file__))
    for cand in (os.path.join(here, "..", "ComfyUI"), r"D:\\Aiwork\\WindowsAI\\ComfyUI"):
        if os.path.isfile(os.path.join(cand, "main.py")):
            return os.path.abspath(cand)
    return None


def auto_install(comfy=None):
    """节点加载时调用：没打就现打。打完本次启动仍是旧代码，需重启一次才生效。"""
    import logging

    tag = "[BlackRin VAE patch]"
    # 每次启动记一行状态，方便事后核对"这跑是什么配置"
    try:
        import time as _t
        try:
            import torch as _torch

            _cudnn = bool(_torch.backends.cudnn.enabled)
        except Exception:
            _cudnn = "?"
        _line = "%s cudnn_enabled(MIOpen)=%s COMFYUI_ENABLE_MIOPEN=%r BLACKRIN_VAE_PATCH=%r\n" % (
            _t.strftime("%Y-%m-%d %H:%M:%S"), _cudnn,
            os.environ.get("COMFYUI_ENABLE_MIOPEN"), os.environ.get("BLACKRIN_VAE_PATCH"))
        with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "_patch_state.log"), "a", encoding="utf-8") as _f:
            _f.write(_line)
    except Exception:
        pass
    _sw = (os.environ.get("BLACKRIN_VAE_PATCH", "1") or "1").strip().strip('"').strip("'").lower()
    if _sw in ("0", "false", "off", "no"):
        logging.info("%s 已被 BLACKRIN_VAE_PATCH=%s 关闭，本次不检查也不打补丁", tag, _sw)
        return "disabled"
    root = resolve_comfy_dir(comfy)
    if root is None:
        logging.warning("%s 找不到 ComfyUI 目录，跳过自动打补丁", tag)
        return None
    try:
        jobs = _plan(root)
    except SystemExit as exc:
        logging.warning("%s 补丁未应用（%s）—— 多半是 ComfyUI 版本变了，需要人工看", tag, exc)
        return None
    pending = [(os.path.relpath(p, root), n) for p, act, _t, n in jobs if act == "apply"]
    if not pending:
        logging.info("%s 已是补丁状态（无需处理）", tag)
        return "already"
    for path, act, text, n in jobs:
        if act == "apply":
            _write(path, text)
    logging.warning("%s 已自动打上补丁：%s —— **请重启 ComfyUI 一次才生效**",
                    tag, ", ".join("%s(%d处)" % (rel, n) for rel, n in pending))
    return "patched"


def main(argv):
    cmd = argv[1] if len(argv) > 1 else "check"
    comfy = None
    if "--comfy" in argv:
        comfy = argv[argv.index("--comfy") + 1]
    comfy = _resolve(comfy)
    print("ComfyUI = %s" % comfy)
    {"check": cmd_check, "apply": cmd_apply, "revert": cmd_revert,
     "auto": lambda c: print("auto_install ->", auto_install(c))}.get(cmd, cmd_check)(comfy)


if __name__ == "__main__":
    main(sys.argv)
