"""BlackRin — MiniMax / Wan VAE 卷积的 ROCm 加速补丁（等价于上游 PR #17906）

为什么放节点里
    上游 PR Comfy-Org/ComfyUI#17906「Speed up MiniMax and Wan VAE convs on ROCm」到 2026-11-30
    仍未合并（CodeRabbit 已 APPROVED、无人工 review）。直接改核心文件升级就丢，所以做成节点侧
    猴子补丁：核心保持官方原版，ComfyUI 升级后这里自动重挂；目标实现不存在/结构变了就安全跳过。

等价于上游 PR 的三处改动
    1. comfy/ldm/minimax/vae.py::_kitchen_ndhwc
       原实现硬写 `torch.version.hip is None`（ROCm 永远走不到 NDHWC + kitchen 融合 norm/pad），
       改成按 `fused_norm_served(device, dtype)` 判断 —— 与上游 PR 逐字一致。
    2. comfy/ldm/minimax/vae.py::_fp16_accum_conv
       ROCm 上启用 kitchen `fp16_conv3d`（内部 fp32 累积，不需要 fp16-accum 选项）；
       `1×1×1 + stride 1` 的 pointwise 卷积改走 `F.linear`（kitchen 拒收 pointwise，而 ComfyUI
       在 RDNA3+ 上关了 MIOpen，torch 的 conv3d 会退化成 slow_conv_dilated3d）。
    3. comfy/ops.py::Conv3d._conv_forward 的 `autopad="causal_zero"` 分支
       **单帧**（input.shape[2] == 1）+ padding_mode=zeros + 时间 padding=0 时降级成 `conv2d`。
       全局改动：MiniMax / Wan / CogVideoX 三个 VAE 的 causal 卷积都吃。

本机实测（RX 9070 XT / gfx1201 / torch 2.14.0+rocm10.1 / comfy-kitchen 0.2.41 / ComfyUI 0.46.0）
    图 VAE encode  512²          586 ms → 125 ms（4.70×）
    图 VAE encode 1024²         1595 ms → 334 ms（4.78×）
    视频 VAE encode 9×256×256    峰值显存 10.97 GiB → 3.72 GiB
    视频 VAE encode 17×480×832   原版崩 / 退 tiled → 4428 ms / 3.86 GiB
    端到端（图片一体化 #77，参考图短边 736，8 MP 出图）114.354 s → 36.5 s
    精度：图 latent cosine 0.99999970、视频 0.99999857，平均绝对误差 3~4e-4

    ⚠️ 真正的收益不是"快几毫秒"，而是**不触发 tiled 降级**：8 MP 级别原版会顶到显存墙、
    自动切分块编码，几十秒全耗在那。

开关
    BLACKRIN_VAE_CONV_ROCM=0  整体关闭（回到原实现）
    非 ROCm（无 torch.version.hip）自动不生效

与 conv3d_linear.py 的关系
    两者都包 comfy.ops 的 Conv3d._conv_forward，命中条件不重叠，互不影响：
    conv3d_linear 管「stride==kernel 的退化卷积」（要求 autopad is None），本模块只管
    「causal_zero + 单帧」；未命中的调用原样往下传。
"""

import inspect
import logging

import os

import torch
import torch.nn.functional as F

_RAW = os.environ.get("BLACKRIN_VAE_CONV_ROCM", "1").strip().strip('"').strip("'").lower()
_ENABLED = _RAW not in ("0", "false", "off", "no")
_IS_HIP = torch.version.hip is not None
_TAG = "[BlackRin VAE]"


def _has_src(fn, *needles):
    """确认目标实现还是"老版本"（含特征串），避免在上游已合并后重复包装。"""
    try:
        src = inspect.getsource(fn)
    except Exception:
        return True  # 拿不到源码就不拦，宁可重复包装也不静默失效
    return all(n in src for n in needles)


def _patch_minimax_vae():
    try:
        import comfy.ldm.minimax.vae as mv
    except Exception as exc:
        logging.warning("%s 载入 comfy.ldm.minimax.vae 失败，跳过：%s", _TAG, exc)
        return []

    try:
        from comfy.ldm.modules.diffusionmodules.model import fused_norm_served
    except Exception as exc:
        logging.warning("%s 找不到 fused_norm_served（ComfyUI 版本变了？），跳过 vae 部分：%s", _TAG, exc)
        return []

    import comfy.quant_ops as comfy_quant
    import comfy.ops as comfy_ops

    done = []

    # ---- 1) _kitchen_ndhwc：让 ROCm 也走 NDHWC + kitchen 融合 norm/pad ----
    orig_ndhwc = getattr(mv, "_kitchen_ndhwc", None)
    if orig_ndhwc is None:
        logging.warning("%s 找不到 _kitchen_ndhwc，跳过该处", _TAG)
    elif getattr(mv, "_blackrin_ndhwc_orig", None) is not None:
        done.append("_kitchen_ndhwc(已挂)")
    elif not _has_src(orig_ndhwc, "torch.version.hip is None"):
        logging.info("%s _kitchen_ndhwc 已是新实现（上游已合并？），跳过", _TAG)
    else:
        def _kitchen_ndhwc(x, _fused=fused_norm_served, _q=comfy_quant):
            ck = getattr(_q, "ck", None)
            return hasattr(ck, "group_norm_silu_pad3d") and _fused(x.device, x.dtype)

        mv._blackrin_ndhwc_orig = orig_ndhwc
        mv._kitchen_ndhwc = _kitchen_ndhwc
        done.append("_kitchen_ndhwc")

    # ---- 2) _fp16_accum_conv：ROCm 用 kitchen fp16 conv3d + pointwise 走 linear ----
    orig_conv = getattr(mv, "_fp16_accum_conv", None)
    if orig_conv is None:
        logging.warning("%s 找不到 _fp16_accum_conv，跳过该处", _TAG)
    elif getattr(mv, "_blackrin_accum_orig", None) is not None:
        done.append("_fp16_accum_conv(已挂)")
    elif not _has_src(orig_conv, "fp16_conv3d"):
        logging.info("%s _fp16_accum_conv 结构不认识（上游已改？），跳过", _TAG)
    else:
        def _fp16_accum_conv(conv, x, weight, bias, residual, _q=comfy_quant, _ops=comfy_ops):
            ck = _q.ck
            if not hasattr(ck, "fp16_conv3d") or not (
                _ops._fp16_linear_wanted(x) or (torch.version.hip and x.dtype == torch.float16)
            ):
                return None
            if torch.version.hip and tuple(weight.shape[2:]) == (1, 1, 1) and tuple(conv.stride) == (1, 1, 1):
                # kitchen 的 conv 不收 pointwise，而 ROCm 上 MIOpen 被关；NDHWC 的通道本身就是 GEMM 操作数
                out = F.linear(x.movedim(1, -1), weight.flatten(1), bias).movedim(-1, 1)
                return out if residual is None else out.add_(residual)
            return ck.fp16_conv3d(x, weight, bias, residual, conv.stride)

        mv._blackrin_accum_orig = orig_conv
        mv._fp16_accum_conv = _fp16_accum_conv
        done.append("_fp16_accum_conv")

    return done


def _wrap_causal(original):
    def _conv_forward(self, input, weight, bias, *args, **kwargs):
        autopad = kwargs.get("autopad", args[0] if args else None)
        if (
            autopad == "causal_zero"
            and isinstance(input, torch.Tensor)
            and input.dim() == 5
            and input.shape[2] == 1
        ):
            try:
                if getattr(self, "padding_mode", "zeros") == "zeros" and tuple(self.padding)[0] == 0:
                    w = weight[:, :, -input.shape[2]:, :, :].squeeze(2)
                    return F.conv2d(
                        input.squeeze(2), w, bias,
                        self.stride[1:], self.padding[1:], self.dilation[1:], self.groups,
                    ).unsqueeze(2)
            except Exception as exc:  # 量化/特殊 layout：安静退回原实现，绝不改变结果
                logging.debug("%s conv2d 捷径不可用，回退原卷积：%s", _TAG, exc)
        return original(self, input, weight, bias, *args, **kwargs)

    return _conv_forward


def _conv3d_targets():
    """与 conv3d_linear._targets 同样的收法：comfy.ops 各命名空间 + 运行期子类 + torch 本体。"""
    classes = {torch.nn.Conv3d}
    try:
        import comfy.ops as ops

        for owner_name in ("disable_weight_init", "manual_cast", "fp8_ops", "float32_ops"):
            owner = getattr(ops, owner_name, None)
            cls = getattr(owner, "Conv3d", None) if owner is not None else None
            if isinstance(cls, type):
                classes.add(cls)
    except Exception as exc:
        logging.warning("%s 读取 comfy.ops 失败，只补 torch.nn.Conv3d：%s", _TAG, exc)

    stack = list(classes)
    while stack:
        cls = stack.pop()
        for sub in cls.__subclasses__():
            if sub not in classes:
                classes.add(sub)
                stack.append(sub)
    return [c for c in classes if hasattr(c, "_conv_forward")]


def _patch_conv3d():
    patched = []
    for cls in _conv3d_targets():
        if getattr(cls, "_blackrin_causal_orig", None) is not None:
            patched.append(cls.__qualname__ + "(已挂)")
            continue
        original = cls.__dict__.get("_conv_forward")
        if original is None:  # 只继承、没自己实现：挂到本类上没有额外意义
            continue
        setattr(cls, "_blackrin_causal_orig", original)
        cls._conv_forward = _wrap_causal(original)
        patched.append(cls.__qualname__)
    return patched


def apply():
    """挂上三处补丁。可重复调用（幂等）。返回挂载结果，便于启动日志核对。"""
    if not _ENABLED:
        logging.info("%s 已被 BLACKRIN_VAE_CONV_ROCM=0 关闭", _TAG)
        return {"vae": [], "conv3d": []}
    if not _IS_HIP:
        logging.info("%s 非 ROCm 环境，不生效", _TAG)
        return {"vae": [], "conv3d": []}

    try:
        import comfy.quant_ops as _q

        if getattr(_q, "ck", None) is None:
            logging.warning("%s comfy-kitchen 未装：vae 融合路径不可用（conv2d 捷径仍会挂）", _TAG)
    except Exception:
        pass

    vae = _patch_minimax_vae()
    conv = _patch_conv3d()
    logging.info("%s 已挂：vae=%s | conv3d=%s", _TAG, ", ".join(vae) or "无", ", ".join(conv) or "无")
    return {"vae": vae, "conv3d": conv}
