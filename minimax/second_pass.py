"""✨ BlackRin H3 二采一体化 (BlackRin_H3SecondPass)

把二采链上的 9 个节点并成一个：
    LTXVSeparateAVLatent → easy cleanGpuUsed → MinimaxH3LatentUpscaler3D →
    LTXVConcatAVLatent → MMH3TemporalSplitParamsV10 → RandomNoise →
    KSamplerSelect → ManualSigmas → MMH3SplitUpscale

★ 核心修复：91 的 chunk 与 103 的段界同频对齐
  上游 3D upscaler 的时间分块 chunk 是硬编码 32 token；而二采（103）的段界由
  (chunk_frames, temporal_overlap_frames) 决定：
      tc  = clip_tokens(snap_clip_frames(chunk_frames))   # 56 帧 → 17 token
      to  = clip_tokens(snap_overlap_frames(overlap))     #  5 帧 →  2 token
      hop = tc - to                                       # 15 token
  本节点令 91 的 chunk = hop（而非 32）：91 的切点 (15/30/45…) 永远落在
  103 的段界上 → 103 的 crossfade / dc_correct / 首帧锚才会盖在 91 的缝上。

Vendored code (MIT): https://github.com/lbh-123-ai/Comfyui_Minimax_h3_latent_Upscaler
  - nodes/minimax_h3_latent_upscaler_3d.py → h3_upscaler_core.py
  - nodes/MMH3_Split_Upscale.py             → h3_split_core.py
"""
from __future__ import annotations

import re

import torch
import gc

import comfy.model_management
import comfy.samplers
from comfy_extras.nodes_custom_sampler import Noise_RandomNoise
import comfy.nested_tensor
from comfy_api.latest import io

from .h3_upscaler_core import (
    VAE_DOWNSAMPLE,
    _make_norm_tensors,
    _resolve_device,
    load_model,
    scan_models,
)
from .h3_split_core import (
    anchor_conditioning,
    audio_range,
    build_guider,
    clip_tokens,
    compute_h3_segments_adaptive,
    crop_keyframes_to_tile,
    FRAME_RESCALE,
    POLISH_HALO,  # 2026-12-21 璃柚: 原缺此 import, seam_polish=auto/all 时 NameError
    frames_for_tokens,
    dc_correct,
    grade_pin,
    identity_keyframes,
    is_h3_av_latent,
    make_tile_progress,
    motion_keyframes,
    prepend_keyframes,
    reanchor_conditioning,
    sample_piece,
    snap_clip_frames,
    snap_overlap_frames,
    spatial_fade_mask,
    temporal_append,
    _should_polish,
)

def calibrate_bounds_to_audio(bounds, T, audio_len):
    """多段拼接 latent：每段 token 的 FRAME_PER_TOKEN 相位各自 reset，
    frames_for_tokens(T) 会累积漂移（20×107 token → 7276 帧 vs 实际 7240 帧），
    到尾段 audio_range(f0,f1) 的 a0 顶到 audio 长度 → chunk_a=0 → reshape 报错。
    用 audio latent 长度（= 总帧数 × FRAME_RESCALE）当标尺，把 f0/f1 等比校回。"""
    naive = frames_for_tokens(T)
    if audio_len <= 0 or naive <= 0:
        return bounds
    audio_frames = audio_len / FRAME_RESCALE
    if abs(audio_frames - naive) <= 2.0:
        return bounds
    if audio_frames < naive:
        print(f"[BlackRin 二采] 音频折算 {audio_frames:.0f} 帧 < token 序列 {naive} 帧（多段相位差），"
              f"不缩放段界、按 f 值走")
        return bounds
    k = audio_frames / naive
    return [(k0, int(round(f0 * k)), k1, int(round(f1 * k))) for (k0, f0, k1, f1) in bounds]

NODE_CATEGORY = "BlackRin/MiniMax H3"

# 时间分块参数（界面隐藏，固定值）
_CHUNK_FRAMES = 56
_OVERLAP_FRAMES = 5
_ANCHOR_STRENGTH = 0.999
_MOTION_ANCHOR_FRAMES = 0
_IDENTITY_ANCHOR_FRAMES = 0


def _upscale_video(video, width, height, model_name, align, device, precision,
                   force_unload, chunk_tokens):
    """91: Minimax H3 Latent Upscaler (3D) 的 execute 核心（target dimensions 模式）。"""
    if model_name.startswith("("):
        raise ValueError("Please place model files into the latent_upscale_models directory")

    src = video
    orig_dtype = src.dtype
    was_4d = (src.dim() == 4)

    dev = _resolve_device(device)
    compute_dtype = {"fp32": torch.float32, "fp16": torch.float16,
                     "bf16": torch.bfloat16}[precision]

    s = src.to(device=dev, dtype=compute_dtype, copy=True)
    if was_4d:
        s = s.unsqueeze(2)

    b, c, t, h_in, w_in = s.shape
    downsample = VAE_DOWNSAMPLE

    w_pixel_target = float(width)
    h_pixel_target = float(height)
    effective_scale = (w_pixel_target / (w_in * downsample)
                       + h_pixel_target / (h_in * downsample)) / 2.0

    alignment = max(1, int(align))
    w_pixel_aligned = round(w_pixel_target / alignment) * alignment
    h_pixel_aligned = round(h_pixel_target / alignment) * alignment
    w_pixel_final = round(w_pixel_aligned / downsample) * downsample
    h_pixel_final = round(h_pixel_aligned / downsample) * downsample
    w_out = max(1, int(w_pixel_final // downsample))
    h_out = max(1, int(h_pixel_final // downsample))

    if effective_scale < 1.0 and (w_out < w_in or h_out < h_in):
        raise ValueError("This model only supports upscaling (effective scale >= 1.0).")
    if w_out == w_in and h_out == h_in:
        return video

    print(f"[BlackRin 二采] 91 放大: latent {w_in}x{h_in} -> {w_out}x{h_out} | "
          f"pixels {w_out * downsample}x{h_out * downsample} | scale={effective_scale:.3f} | "
          f"chunk_tokens={chunk_tokens}")

    mdl = load_model(model_name, dev, precision)
    norm_mean, norm_std = _make_norm_tensors(dev, compute_dtype)

    with torch.inference_mode():
        s_norm = (s - norm_mean) / norm_std
        del s
        out = mdl(s_norm, scale=effective_scale, target_size=(t, h_out, w_out),
                  enable_chunking=True, chunk_tokens=chunk_tokens)
        del s_norm
        out = out * norm_std + norm_mean

    if was_4d:
        out = out.squeeze(2)

    out = out.to(device="cpu", dtype=orig_dtype, non_blocking=True)

    if dev.type == "cuda":
        if force_unload:
            mdl.to("cpu", non_blocking=True)
            print("[BlackRin 二采] 91 模型已卸载回 CPU，VRAM 释放")
        comfy.model_management.soft_empty_cache()
        import gc as _gc
        _gc.collect()

    return out


def _single_conditioning(cond):
    """多段模式：Adapter 的 positive 是「每段一份」的列表（list of list），
    二采只要单份（=旧 二采条件口的值：取第 1 段）。
    单段：正常 CONDITIONING = [[tensor, dict], ...] -> 原样返回。"""
    if cond and isinstance(cond[0], (list, tuple)) and cond[0] and isinstance(cond[0][0], (list, tuple)):
        return cond[0]
    return cond


class BlackRin_H3SecondPass(io.ComfyNode):
    """✨ BlackRin H3 二采一体化 — 91 放大 + 103 分段采样，chunk 同频对齐。"""

    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="BlackRin_H3SecondPass",
            display_name="✨ BlackRin H3 二采一体化",
            category=NODE_CATEGORY,
            description=(
                "二采一体化：AV latent 拆分 → 91 latent 放大 → 时间分块 → 103 MMH3 Split Upscale 采样 → AV latent。\n"
                "时间分块下拉：分块 = 91 的 chunk 自动 = 103 的 hop（同频对齐）；整块 = 91 整段放大 + 103 不分块。\n"
                "分块参数固定（56/5/0.999/0/0，已隐藏）；noise / sampler / sigmas 走连线。"
            ),
            inputs=[
                io.Model.Input("model", display_name="主模型"),
                io.Conditioning.Input("conditioning", display_name="正向条件"),
                io.Latent.Input("av_latent", display_name="AV 潜空间",
                                tooltip="一采后的全片 AV latent（嵌套 video+audio）"),
                io.Noise.Input("noise", display_name="噪声"),
                io.Sampler.Input("sampler", display_name="采样器"),
                io.Sigmas.Input("sigmas", display_name="Sigmas（步进）"),
                io.Int.Input("upscale_width", display_name="二采宽度", default=1920, min=64, max=8192, step=8),
                io.Int.Input("upscale_height", display_name="二采高度", default=1088, min=64, max=8192, step=8),
                io.Combo.Input("upscaler_model", display_name="放大模型", options=scan_models(),
                               tooltip="latent_upscale_models 里的权重（3D 用 *_3d_fp16）"),
                io.Int.Input("align", display_name="对齐粒度", default=32, min=1, max=512,
                             tooltip="输出宽高按此值对齐（推荐 32）"),
                io.Combo.Input("temporal_mode", display_name="时间分块", options=["分块", "整块"], default="分块",
                               tooltip="分块 = 91 按 hop 切 + 103 分段采样（省显存）；"
                                       "整块 = 91 整段放大 + 103 不分块一次过（2MP 必 OOM，1.0MP 可用）"),
                io.Float.Input("cfg", display_name="CFG", default=1.0, min=0.0, max=100.0, step=0.1, round=0.01),
                io.Combo.Input("seam_polish", display_name="缝抛光", options=["off", "auto", "all"], default="off",
                               tooltip="off = 关；auto = 探针测到缝质量差才补跑；all = 全部补跑"),
                io.Boolean.Input("color_match", display_name="颜色匹配", default=True,
                                 tooltip="段间两级颜色匹配（dc_correct）"),
                io.Boolean.Input("force_unload", display_name="强制卸载", default=True,
                                 tooltip="91 放大完把模型踢回 CPU，释放显存"),
                io.Combo.Input("device", display_name="设备", options=["cuda", "rocm", "cpu"], default="rocm"),
                io.Combo.Input("precision", display_name="精度", options=["fp32", "fp16", "bf16"], default="fp16"),
            ],
            outputs=[io.Latent.Output("latent", display_name="二采 latent")],
        )

    @classmethod
    def execute(cls, model, conditioning, av_latent, noise, sampler, sigmas,
                upscale_width, upscale_height, upscaler_model, align,
                temporal_mode, cfg, seam_polish, color_match, force_unload,
                device, precision):

        samples = av_latent["samples"]
        if not is_h3_av_latent(samples):
            raise ValueError("✨ BlackRin H3 二采一体化: 需要 H3 AV latent（嵌套 video+audio）")
        video, audio = samples.tensors[0], samples.tensors[1]
        if video.shape[0] != 1:
            raise ValueError("仅支持 Batch 1")
        B, C, T, H, W = video.shape

        if temporal_mode == "整块":
            split = False
            cl = ov = 0
            hop = T  # chunk_tokens >= T → 单块
            print("[BlackRin 二采] 时间分块: 整块（91 整段 + 103 不分块）")
        else:
            split = True
            cl = snap_clip_frames(_CHUNK_FRAMES)
            ov = snap_overlap_frames(_OVERLAP_FRAMES)
            tc = clip_tokens(cl)
            to = clip_tokens(ov) if ov > 0 else 0
            if to >= tc:
                to = max(0, tc - 1)
            hop = max(1, tc - to)
            print(f"[BlackRin 二采] 时间分块: chunk={_CHUNK_FRAMES}帧 overlap={_OVERLAP_FRAMES}帧 "
                  f"→ tc={tc} to={to} hop={hop} | 91 chunk_tokens={hop}（同频对齐 103 段界）")

        video2 = _upscale_video(video, int(upscale_width), int(upscale_height), upscaler_model,
                                int(align), device, precision, bool(force_unload), hop)

        lat2 = {"samples": comfy.nested_tensor.NestedTensor((video2, audio))}
        return cls._split_sampling(lat2, conditioning, model, noise, sampler, sigmas,
                                   float(cfg), seam_polish, bool(color_match),
                                   cl, ov, float(_ANCHOR_STRENGTH),
                                   _MOTION_ANCHOR_FRAMES, _IDENTITY_ANCHOR_FRAMES,
                                   split=split)

    @staticmethod
    def _split_sampling(latent, conditioning, model, noise, sampler, sigmas,
                        cfg, seam_polish, color_match,
                        cl, ov, anchor_strength, motion_n, identity_n,
                        split=True):
        conditioning = _single_conditioning(conditioning)
        samples = latent["samples"]
        if not is_h3_av_latent(samples):
            raise ValueError("期望 MiniMax H3 AV latent (嵌套 video+audio)")
        video, audio = samples.tensors[0], samples.tensors[1]
        if video.shape[0] != 1:
            raise ValueError("仅支持 Batch 1")
        B, C, T, H, W = video.shape

        if split:
            bounds, _ = compute_h3_segments_adaptive(T, cl, ov)
        else:
            bounds = [(0, 0, T, frames_for_tokens(T))]
            anchor_strength, motion_n, identity_n = 0.999, 0, 0
        bounds = calibrate_bounds_to_audio(bounds, T, audio.shape[-1])

        rows, cols, trows, tcols, row_ovl, col_ovl = [0], [0], [H], [W], [0], [0]
        seam_cap = 1.0
        nrows, ncols = 1, 1

        steps = max(int(sigmas.shape[-1]) - 1, 1)
        n_tiles = len(bounds) * nrows * ncols
        for_tile = make_tile_progress(model.model_patcher if hasattr(model, "model_patcher") else model,
                                      steps, n_tiles)

        source = video
        noise_v = noise.generate_noise({"samples": torch.zeros_like(video, dtype=torch.float32)})
        noise_a = noise.generate_noise({"samples": torch.zeros_like(audio, dtype=torch.float32)})

        acc_v = acc_a = None
        polish_queue = {}
        tile_idx = 0

        for i, (k0, f0, k1, f1) in enumerate(bounds):
            if i > 0:
                try:
                    comfy.model_management.soft_empty_cache()
                    gc.collect()
                    print(f"[探针] 段 {i} 前: soft_empty_cache + gc.collect 完成", flush=True)
                except Exception as _e:
                    print(f"[探针] 段 {i} 前 cleanup 失败: {_e}", flush=True)
            chunk_v = video[:, :, k0:k1].contiguous()
            a0, a1 = audio_range(f0, f1)
            a0 = max(0, min(a0, audio.shape[-1] - 1))
            a1 = min(a1, audio.shape[-1])
            if a1 <= a0:
                a1 = min(audio.shape[-1], a0 + 1)
            chunk_a = audio[:, :, :, a0:a1].contiguous()

            cond_i = reanchor_conditioning(conditioning, f0, f1, (H, W))
            if i > 0 and acc_v is not None:
                if motion_n > 0:
                    cond_i = prepend_keyframes(cond_i, motion_keyframes(acc_v, k0, f0, motion_n))
                if identity_n > 0:
                    cond_i = prepend_keyframes(cond_i, identity_keyframes(source, f0, f1, identity_n))
                if anchor_strength > 0.0:
                    cond_i = anchor_conditioning(cond_i, acc_v, f0, anchor_strength)
            elif identity_n > 0:
                cond_i = prepend_keyframes(cond_i, identity_keyframes(source, f0, f1, identity_n))

            chunk_out = chunk_v.clone()
            noise_vc = noise_v[:, :, k0:k1]
            noise_ac = noise_a[:, :, :, a0:a1]

            # ================= 空间内循环 =================
            for ri in range(nrows):
                for cj in range(ncols):
                    comfy.model_management.throw_exception_if_processing_interrupted()
                    r0, c0 = rows[ri], cols[cj]
                    tr, tc = trows[ri], tcols[cj]
                    ovh, ovw = row_ovl[ri], col_ovl[cj]

                    tile = chunk_out[:, :, :, r0:r0 + tr, c0:c0 + tc].clone()

                    m = spatial_fade_mask(tr, tc, ovh, ovw,
                                          done_top=(ri > 0), done_left=(cj > 0),
                                          fade_h=0, fade_w=0, seam_cap=seam_cap)
                    mv = m[None, None, None].to(chunk_out.device)
                    ma = torch.zeros((1, 32, 2, chunk_a.shape[-1]),
                                     device=chunk_a.device, dtype=torch.float32)
                    piece = {"samples": comfy.nested_tensor.NestedTensor((tile, chunk_a)),
                             "noise_mask": comfy.nested_tensor.NestedTensor((mv, ma))}
                    tile_noise = comfy.nested_tensor.NestedTensor((
                        noise_vc[:, :, :, r0:r0 + tr, c0:c0 + tc].contiguous(),
                        noise_ac.contiguous()))

                    cond_tile = crop_keyframes_to_tile(cond_i, H, W, r0, c0, tr, tc)
                    guider = build_guider(model, cond_tile, None, cfg)
                    out = sample_piece(piece, guider, tile_noise, noise.seed, sampler, sigmas,
                                       for_tile(tile_idx))
                    tile_v = (out.tensors[0] if out.is_nested else out).to(chunk_out.device)

                    region = chunk_out[:, :, :, r0:r0 + tr, c0:c0 + tc].clone()

                    if color_match:
                        tile_v, _ = dc_correct(tile_v, [
                            (tile_v[:, :, :, :, :ovw], region[:, :, :, :, :ovw])
                                if (cj > 0 and ovw > 0) else None,
                            (tile_v[:, :, :, :ovh, :], region[:, :, :, :ovh, :])
                                if (ri > 0 and ovh > 0) else None,
                            (tile_v, chunk_v[:, :, :, r0:r0 + tr, c0:c0 + tc])
                                if (ri == 0 and cj == 0) else None,
                        ])

                    if seam_polish != "off":
                        if cj > 0 and ovw > 0 and \
                                _should_polish(seam_polish, tile_v[:, :, :, :, :ovw], region[:, :, :, :, :ovw]):
                            polish_queue[(i, ri, cj, "W")] = (c0, ovw, (k0, k1))
                        if ri > 0 and ovh > 0 and \
                                _should_polish(seam_polish, tile_v[:, :, :, :ovh, :], region[:, :, :, :ovh, :]):
                            polish_queue[(i, ri, cj, "H")] = (r0, ovh, (k0, k1))

                    if cj > 0 and ovw > 0:
                        wts = torch.linspace(0.0, 1.0, ovw, device=region.device,
                                             dtype=region.dtype).view(1, 1, 1, 1, ovw)
                        region[:, :, :, :, :ovw] = (region[:, :, :, :, :ovw] * (1.0 - wts)
                                                    + tile_v[:, :, :, :, :ovw] * wts)
                    if ri > 0 and ovh > 0:
                        wts = torch.linspace(0.0, 1.0, ovh, device=region.device,
                                             dtype=region.dtype).view(1, 1, 1, ovh, 1)
                        region[:, :, :, :ovh, :] = (region[:, :, :, :ovh, :] * (1.0 - wts)
                                                    + tile_v[:, :, :, :ovh, :] * wts)
                    band = torch.zeros((1, 1, 1, tr, tc), dtype=torch.bool, device=region.device)
                    if cj > 0 and ovw > 0:
                        band[:, :, :, :, :ovw] = True
                    if ri > 0 and ovh > 0:
                        band[:, :, :, :ovh, :] = True
                    region = torch.where(band, region, tile_v)
                    chunk_out[:, :, :, r0:r0 + tr, c0:c0 + tc] = region

                    tile_idx += 1
                    comfy.model_management.soft_empty_cache()

            if color_match:
                chunk_out, dcg = grade_pin(chunk_out, chunk_v)
                if dcg is not None and dcg.abs().max().item() > 1e-4:
                    print(f"[H3] 🎯 chunk {i} 全局钉源 |dc|max={dcg.abs().max():.4f}")

            # ================= 修复版 polish 二道缝 =================
            chunk_polish = [(k, v) for k, v in polish_queue.items() if k[0] == i]
            if chunk_polish:
                print(f"[H3] 🔧 chunk {i}: polish {len(chunk_polish)} 条缝")
                pbar2 = comfy.utils.ProgressBar(steps * len(chunk_polish))
                for pi, (key, (s0, band_w, (tk0, tk1))) in enumerate(chunk_polish):
                    comfy.model_management.throw_exception_if_processing_interrupted()
                    axis = key[3]
                    t_len = tk1 - tk0
                    if axis == "W":
                        w0 = max(0, s0 - POLISH_HALO)
                        w1 = min(W, s0 + band_w + POLISH_HALO)
                        win = chunk_out[:, :, :, :, w0:w1].clone()
                        b0, b1 = s0 - w0, s0 - w0 + band_w
                        mv = torch.zeros((1, 1, t_len, H, w1 - w0), dtype=torch.float32, device=win.device)
                        mv[:, :, :, :, b0:b1] = 1.0
                        r0c, c0c, trc, tcc, ax = 0, w0, H, w1 - w0, 4
                        nsl = (slice(None), slice(None), slice(tk0, tk1), slice(None), slice(w0, w1))
                    else:
                        h0 = max(0, s0 - POLISH_HALO)
                        h1 = min(H, s0 + band_w + POLISH_HALO)
                        win = chunk_out[:, :, :, h0:h1, :].clone()
                        b0, b1 = s0 - h0, s0 - h0 + band_w
                        mv = torch.zeros((1, 1, t_len, h1 - h0, W), dtype=torch.float32, device=win.device)
                        mv[:, :, :, b0:b1, :] = 1.0
                        r0c, c0c, trc, tcc, ax = h0, 0, h1 - h0, W, 3
                        nsl = (slice(None), slice(None), slice(tk0, tk1), slice(h0, h1), slice(None))
                    ma = torch.zeros((1, 32, 2, chunk_a.shape[-1]),
                                     device=chunk_a.device, dtype=torch.float32)
                    piece = {"samples": comfy.nested_tensor.NestedTensor((win, chunk_a)),
                             "noise_mask": comfy.nested_tensor.NestedTensor((mv, ma))}
                    tn = comfy.nested_tensor.NestedTensor((noise_v[nsl].contiguous(), noise_ac.contiguous()))

                    cond_p = crop_keyframes_to_tile(cond_i, H, W, r0c, c0c, trc, tcc)
                    g = build_guider(model, cond_p, None, cfg)

                    def _cb(step, x0, x, ts, _pi=pi):
                        pbar2.update_absolute(_pi * steps + step + 1, steps * len(chunk_polish))

                    out = sample_piece(piece, g, tn, noise.seed, sampler, sigmas, callback=_cb)
                    pv = (out.tensors[0] if out.is_nested else out).to(chunk_out.device)

                    nlen = (w1 - w0) if ax == 4 else (h1 - h0)
                    alpha = torch.ones(nlen, dtype=torch.float32)
                    if b0 > 0:
                        alpha[:b0] = torch.linspace(0.0, 1.0, b0)
                    if nlen - b1 > 0:
                        alpha[b1:] = torch.linspace(1.0, 0.0, nlen - b1)
                    view = [1, 1, 1, 1, 1]
                    view[ax] = nlen
                    avv = alpha.view(view).to(chunk_out.device)
                    if ax == 4:
                        chunk_out[:, :, :, :, w0:w1] = avv * pv + (1.0 - avv) * win
                    else:
                        chunk_out[:, :, :, h0:h1, :] = avv * pv + (1.0 - avv) * win
                    comfy.model_management.soft_empty_cache()

            acc_v, acc_a = temporal_append(acc_v, acc_a, chunk_out, chunk_a, i, k0, f0, color_match)

        if hasattr(model, "clone_base_uuid"):
            comfy.model_management.unload_model_and_clones(model, unload_additional_models=False)
            comfy.model_management.soft_empty_cache()
        return io.NodeOutput({"samples": comfy.nested_tensor.NestedTensor((acc_v, acc_a))})

