# Vendored from Comfyui_Minimax_h3_latent_Upscaler (MIT) - github.com/lbh-123-ai/Comfyui_Minimax_h3_latent_Upscaler
# 原文件: nodes/MMH3_Split_Upscale.py  (时间分块/空间分块/二采采样的函数库)
# 只保留函数与辅助类；MMH3SplitUpscale 节点类由 minimax/second_pass.py 接管。
"""MMH3 Split Upscale - 完整最终版 (含 seam_denoise 缝邻域降噪上限)
预防: 冻结预填重叠带 + 三重时间锚 + cross-fade
校正: 空间/时间两级颜色匹配 + 首块源参考 + 每 chunk 全局钉源
抗分叉: seam_denoise 缝邻域降噪上限 (高降噪+快运动防切割残影)
修复: 每瓦片独立 Guider + 裁剪 keyframes; 修复版 probe 门控 polish
简化: overlap/fade 百分比参数。
"""

import math
import torch
import comfy.model_management
import comfy.sample
import comfy.samplers
import comfy.utils
import comfy.nested_tensor
import latent_preview
from comfy_api.latest import io

try:
    from comfy.ldm.minimax.model import FRAME_PER_TOKEN, FRAME_RESCALE
except Exception:
    FRAME_PER_TOKEN = (1, 4, 4, 4, 4)
    FRAME_RESCALE = 5.0 / 3.0

H3_TEMPORAL_PARAM = io.Custom("H3_TEMPORAL_PARAM_V10")
H3_SPATIAL_PARAM = io.Custom("H3_SPATIAL_PARAM_V10")

VAE_DOWNSAMPLE = 16
ALIGN = 2
MAX_IDENTITY_ANCHORS = 6
POLISH_HALO = 16
DC_MATCH_CLAMP = 0.05
SEAM_CORR_GATE, SEAM_DC_GATE = 0.85, 0.6
COLOR_CLAMP = 0.05

# ---------------------------------------------------------------------------
# 帧/token 映射
# ---------------------------------------------------------------------------
def frames_for_tokens(n): return sum(FRAME_PER_TOKEN[i % 5] for i in range(n))

def tokens_for_frames(f):
    n, acc = 0, 0
    while acc < f:
        acc += FRAME_PER_TOKEN[n % 5]; n += 1
    return n

def audio_range(f0, f1): return round(f0 * FRAME_RESCALE), round(f1 * FRAME_RESCALE)

def clip_tokens(n): return (n - 5) // 17 * 5 + 2 if n >= 5 else 1

def snap_clip_frames(v): return 5 + 17 * max(1, round((v - 5) / 17)) if v >= 5 else max(1, int(v))

def snap_overlap_frames(v): return 0 if v <= 0 else 5 + 17 * max(0, round((v - 5) / 17))

def token_start_at_or_before(f):
    k = 0
    while frames_for_tokens(k + 1) <= f:
        k += 1
    return k

def steps_for_frames(n):
    k, covered = 0, 0
    while covered < n:
        covered += FRAME_PER_TOKEN[k % 5]; k += 1
    return k if covered == n else None

def compute_h3_segments_adaptive(tv, chunk_frames, overlap_frames):
    tc = clip_tokens(chunk_frames)
    to = clip_tokens(overlap_frames) if overlap_frames > 0 else 0
    if to >= tc:
        to = max(0, tc - 1)
    if tc >= tv:
        return [(0, 0, tv, frames_for_tokens(tv))], frames_for_tokens(tv)
    hop = max(1, tc - to)
    bounds, prev_k0, i = [], -1, 0
    while True:
        k0 = i * hop
        if k0 + tc >= tv:
            k1 = tv
            k0 = max(k0, tv - tc)
            if prev_k0 >= 0 and k0 <= prev_k0:
                k0 = prev_k0 + 1
            if k0 >= tv:
                break
            bounds.append((k0, frames_for_tokens(k0), k1, frames_for_tokens(k1)))
            break
        bounds.append((k0, frames_for_tokens(k0), k0 + tc, frames_for_tokens(k0 + tc)))
        prev_k0 = k0
        i += 1
    return bounds, frames_for_tokens(tv)

def is_h3_av_latent(samples):
    return (samples is not None and samples.is_nested and len(samples.tensors) == 2
            and samples.tensors[0].ndim == 5 and samples.tensors[0].shape[1] == 24
            and samples.tensors[1].ndim == 4 and samples.tensors[1].shape[1] == 32)

def px_to_lat(px):
    return max(ALIGN, (round(px / VAE_DOWNSAMPLE) // ALIGN) * ALIGN)

def snap_align(v):
    return max(0, int(round(v / ALIGN)) * ALIGN)

# ---------------------------------------------------------------------------
# keyframe 链路
# ---------------------------------------------------------------------------
def trim_keyframe(kf, f0, f1):
    idx = kf["resolved_frame_index"]
    latent, audio_latent = kf.get("latent"), kf.get("audio_latent")
    if latent is None and audio_latent is None:
        return None if (idx < f0 or idx >= f1) else {"resolved_frame_index": idx - f0}
    out = {}
    if latent is not None:
        t_start = t_end = None
        pos = idx
        for k in range(latent.shape[2]):
            span = FRAME_PER_TOKEN[k % 5]
            if f0 <= pos and pos + span <= f1:
                if t_start is None: t_start = k
                t_end = k + 1
            pos += span
        if t_start is None: return None
        out["latent"] = latent[:, :, t_start:t_end].contiguous()
        out["resolved_frame_index"] = idx + frames_for_tokens(t_start) - f0
    if audio_latent is not None:
        rt = audio_latent.shape[-1]
        a_start = max(0, math.ceil((f0 - idx) * FRAME_RESCALE))
        a_end = min(rt, math.floor((f1 - idx) * FRAME_RESCALE))  # 2026-12-21 璃柚: 与 a_start 同单位(帧x5/3), 原为除法致音频窗欠裁
        if a_end > a_start:
            out["audio_latent"] = audio_latent[..., a_start:a_end].contiguous()
            if "resolved_frame_index" not in out:
                out["resolved_frame_index"] = max(0, idx - f0)
    # 二采重编码要用的原图/VAE 必须跟着走，否则 reanchor 只能对一采 latent 插值
    for _extra in ("source_image", "video_vae"):
        if _extra in kf:
            out[_extra] = kf[_extra]
    return out if ("latent" in out or "audio_latent" in out) else None

# 二采 keyframe 重编码缓存：(source_image.data_ptr, shape, spatial) -> (source_image, latent)
_KEYFRAME_REENCODE_CACHE = {}

def _reencode_keyframe_latent(kf, spatial):
    """按二采目标 latent 尺寸重新编码 keyframe 原图，替代对一采 latent 的 bilinear 插值。

    一采画布（0.5MP 9:16 → 544×960）把首帧 encode 成 60×34 latent；二采直接
    interpolate 到 86×48 只是放大一块已降采样的 latent，首帧肉眼发糊。
    conditioning.py 早就把 pre-encode 的 source_image + video_vae 挂在 keyframe 上，
    这里按目标尺寸重编码原图取回细节。返回 None = 不可重编码，调用方继续走插值兜底。
    """
    src = kf.get("source_image")
    vae = kf.get("video_vae")
    if src is None or vae is None:
        return None
    key = (src.data_ptr(), tuple(src.shape), tuple(spatial))
    hit = _KEYFRAME_REENCODE_CACHE.get(key)
    if hit is not None and hit[0] is src:
        return hit[1]
    from .core import resize_image
    pixel_w = spatial[1] * VAE_DOWNSAMPLE
    pixel_h = spatial[0] * VAE_DOWNSAMPLE
    image = resize_image(src, pixel_w, pixel_h, "center")
    latent = vae.encode(image)
    if latent.shape[3] != spatial[0] or latent.shape[4] != spatial[1]:
        return None
    print(f"[BlackRin 二采] keyframe 重编码 {pixel_w}x{pixel_h} -> latent {tuple(spatial)}（替代 bilinear）", flush=True)
    _KEYFRAME_REENCODE_CACHE[key] = (src, latent)
    return latent

def reanchor_conditioning(cond, f0, f1, spatial):
    out = []
    for tensor, d in cond:
        nd = dict(d)
        kfs = nd.get("minimax_keyframes")
        if kfs:
            trimmed = [kf for kf in (trim_keyframe(kf, f0, f1) for kf in kfs) if kf is not None]
            if trimmed:
                if spatial is not None:
                    for kf in trimmed:
                        lt = kf.get("latent")
                        if lt is not None and (lt.shape[3] != spatial[0] or lt.shape[4] != spatial[1]):
                            re_latent = _reencode_keyframe_latent(kf, spatial)
                            if re_latent is not None:
                                kf["latent"] = re_latent.to(device=lt.device, dtype=lt.dtype)
                                continue
                            B, C, T, H, W = lt.shape
                            kf["latent"] = torch.nn.functional.interpolate(
                                lt.view(B * T, C, H, W), size=spatial, mode="bilinear",
                                align_corners=False).view(B, C, T, spatial[0], spatial[1])
                nd["minimax_keyframes"] = trimmed
            else:
                nd.pop("minimax_keyframes", None)
        out.append([tensor, nd])
    return out

def prepend_keyframes(cond, kfs):
    if not kfs:
        return cond
    out = []
    for tensor, d in cond:
        nd = dict(d)
        nd["minimax_keyframes"] = kfs + (nd.get("minimax_keyframes") or [])
        out.append([tensor, nd])
    return out

def motion_keyframes(prev_video, prev_tokens, f0, n_frames):
    n = next((g for g in (56, 39, 22, 5) if g <= n_frames), 0)
    steps = steps_for_frames(n) if n else None
    if not steps or steps > prev_tokens or (prev_tokens - steps) % 5 != 0:
        return []
    start = prev_tokens - steps
    return [{"resolved_frame_index": frames_for_tokens(start + k) - f0,
             "latent": prev_video[:, :, start + k:start + k + 1].contiguous()}
            for k in range(steps)]

def identity_keyframes(source, f0, f1, spacing):
    kfs, p = [], f0 + spacing
    while p < f1:
        k = token_start_at_or_before(p)
        kfs.append({"resolved_frame_index": frames_for_tokens(k) - f0,
                    "latent": source[:, :, k:k + 1].contiguous()})
        p += spacing
    if len(kfs) > MAX_IDENTITY_ANCHORS:
        kfs = [kfs[i * len(kfs) // MAX_IDENTITY_ANCHORS] for i in range(MAX_IDENTITY_ANCHORS)]
    return kfs

def anchor_conditioning(cond, prev_video, f0, strength):
    t = tokens_for_frames(f0)
    if t >= prev_video.shape[2]:
        # 2026-12-20 璃柚: 跨段漂移 clamp——累积恰好齐段首时取末帧当锚，不再 raise
        t = max(0, prev_video.shape[2] - 1)
    anchor_kf = {"resolved_frame_index": 0, "latent": prev_video[:, :, t:t + 1].contiguous()}
    aug = max(0.0, min(1.0, float(strength)))
    out = []
    for tensor, d in cond:
        nd = dict(d)
        kfs = nd.get("minimax_keyframes")
        if kfs:
            kept = [kf for kf in kfs if kf.get("resolved_frame_index") != 0 or "latent" not in kf]
            nd["minimax_keyframes"] = [anchor_kf] + kept
        else:
            nd["minimax_keyframes"] = [anchor_kf]
        nd["minimax_visual_cond_noise_aug"] = aug
        out.append([tensor, nd])
    return out

def crop_keyframes_to_tile(cond, src_h, src_w, r0, c0, tr, tc):
    out = []
    for tensor, d in cond:
        nd = dict(d)
        kfs = nd.get("minimax_keyframes")
        if kfs:
            cropped = []
            for kf in kfs:
                nkf = dict(kf)
                lt = kf.get("latent")
                if lt is not None:
                    if lt.shape[3] == src_h and lt.shape[4] == src_w:
                        nkf["latent"] = lt[:, :, :, r0:r0 + tr, c0:c0 + tc].contiguous()
                    else:
                        lt_r = torch.nn.functional.interpolate(
                            lt.to(torch.float32), size=(src_h, src_w),
                            mode="bilinear", align_corners=False)
                        nkf["latent"] = lt_r[:, :, :, r0:r0 + tr, c0:c0 + tc].contiguous()
                cropped.append(nkf)
            nd["minimax_keyframes"] = cropped
        out.append([tensor, nd])
    return out

# ---------------------------------------------------------------------------
# 空间网格
# ---------------------------------------------------------------------------
def _grid_1d(size, tile, ol, min_tile):
    if size <= tile:
        return [0], [size], [0]
    sh = tile - ol
    n = math.ceil((size - ol) / sh)
    if (n - 1) * sh + tile < size:
        n += 1
    rows = [i * sh for i in range(n)]
    trows = [min(tile, size - r) for r in rows]
    if min_tile > 0 and n >= 2:
        edge = size - rows[-1]
        if edge < min_tile:
            new_last = size - min_tile
            if rows[-2] < new_last < rows[-2] + trows[-2]:
                rows[-1] = new_last
                trows[-1] = size - new_last
    ovl = [0] * n
    for i in range(1, n):
        ovl[i] = max(0, rows[i - 1] + trows[i - 1] - rows[i])
    return rows, trows, ovl

def compute_spatial_grid(h, w, th, tw, ol_h, ol_w, min_th=0, min_tw=0):
    rows, trows, row_ovl = _grid_1d(h, th, ol_h, min_th)
    cols, tcols, col_ovl = _grid_1d(w, tw, ol_w, min_tw)
    return rows, cols, trows, tcols, row_ovl, col_ovl

def spatial_fade_mask(tile_h, tile_w, ovh, ovw, done_top, done_left,
                      fade_h=0, fade_w=0, seam_cap=1.0):
    """1=自由重采样, 0=冻结。
    重叠带 = 冻结段(缝侧) + 渐变段(0->seam_cap);
    seam_cap<1 时重叠带后再加一段等宽渐变 (cap->1), 让缝邻域以中等降噪
    "续写"冻结条内容, 高降噪下防止运动物体被切断。seam_cap=1.0 = 经典行为。"""
    mask = torch.ones(tile_h, tile_w, dtype=torch.float32)

    def profile(n, ov, fade):
        p = torch.ones(n, dtype=torch.float32)
        f = min(fade, ov)
        frozen = ov - f
        p[:frozen] = 0.0
        if f > 0:
            p[frozen:ov] = torch.linspace(0.0, seam_cap, f)
        ramp = min(ov, n - ov)
        if ramp > 0 and seam_cap < 1.0:
            start = seam_cap if f > 0 else 0.0
            p[ov:ov + ramp] = torch.linspace(start, 1.0, ramp)
        return p

    if done_left and ovw > 0:
        mask = torch.minimum(mask, profile(tile_w, ovw, fade_w)[None, :])
    if done_top and ovh > 0:
        mask = torch.minimum(mask, profile(tile_h, ovh, fade_h)[:, None])
    return mask

# ---------------------------------------------------------------------------
# 校正 + 门控
# ---------------------------------------------------------------------------
def dc_correct(new, refs, clamp=COLOR_CLAMP, min_samples=256):
    pairs = [p for p in refs if p is not None and p[0] is not None
             and p[0].numel() >= min_samples]
    if not pairs:
        return new, None
    pa = torch.cat([a.float().permute(0, 2, 3, 4, 1).reshape(-1, a.shape[1]) for a, _ in pairs])
    pb = torch.cat([b.float().permute(0, 2, 3, 4, 1).reshape(-1, b.shape[1]) for _, b in pairs])
    dc = (pa - pb).median(dim=0).values.clamp(-clamp, clamp)
    return new - dc.view(1, -1, 1, 1, 1).to(new.device, new.dtype), dc

def grade_pin(chunk, ref, clamp=COLOR_CLAMP):
    a = chunk.float().permute(0, 2, 3, 4, 1).reshape(-1, chunk.shape[1])
    b = ref.float().permute(0, 2, 3, 4, 1).reshape(-1, ref.shape[1])
    dc = (a - b).median(dim=0).values.clamp(-clamp, clamp)
    return chunk - dc.view(1, -1, 1, 1, 1).to(chunk.device, chunk.dtype), dc

def seam_metrics(sub, region):
    if sub.numel() < 4096:
        return None, None
    sp = sub.float().permute(0, 2, 3, 4, 1).reshape(-1, sub.shape[1])
    rp = region.float().permute(0, 2, 3, 4, 1).reshape(-1, region.shape[1])
    dc = (sp - rp).median(dim=0).values.clamp(-DC_MATCH_CLAMP, DC_MATCH_CLAMP)
    a = sp - sp.mean(dim=0)
    b = rp - rp.mean(dim=0)
    corr = ((a * b).mean(dim=0) / (a.std(dim=0) * b.std(dim=0) + 1e-6)).median()
    return dc, float(corr)

def _should_polish(mode, sub, region):
    if mode == "all":
        return True
    dc, corr = seam_metrics(sub, region)
    if dc is None:
        return False
    return ((corr is not None and corr < SEAM_CORR_GATE)
            or dc.abs().max().item() > SEAM_DC_GATE * DC_MATCH_CLAMP)

# ---------------------------------------------------------------------------
# 时间缝合
# ---------------------------------------------------------------------------
def _crossfade(a, b, dim):
    n = a.shape[dim]
    w = torch.linspace(0.0, 1.0, n, device=a.device, dtype=a.dtype)
    shape = [1] * a.ndim
    shape[dim] = n
    return a + (b - a) * w.view(shape)

def temporal_append(acc_v, acc_a, chunk_v, chunk_a, index, k0, f0, color_match=True):
    if acc_v is None:
        return chunk_v, chunk_a
    gi, agi = k0, round(f0 * FRAME_RESCALE)
    total_v = max(acc_v.shape[2], gi + chunk_v.shape[2])
    total_a = max(acc_a.shape[-1], agi + chunk_a.shape[-1])
    rv = torch.zeros((1, acc_v.shape[1], total_v, acc_v.shape[3], acc_v.shape[4]),
                     device=acc_v.device, dtype=acc_v.dtype)
    ra = torch.zeros((1, 32, 2, total_a), device=acc_a.device, dtype=acc_a.dtype)
    rv[:, :, :acc_v.shape[2]] = acc_v
    ra[:, :, :, :acc_a.shape[-1]] = acc_a
    v, a = chunk_v, chunk_a
    if index > 0:
        ov = min(acc_v.shape[2] - gi, v.shape[2])
        if ov > 0:
            if color_match:
                v, dc = dc_correct(v, [(v[:, :, :ov], rv[:, :, gi:gi + ov])])
                if dc is not None:
                    print(f"[H3] 🎨 chunk {index} 时间颜色匹配 |dc|max={dc.abs().max():.4f}")
            rv[:, :, gi:gi + ov] = _crossfade(rv[:, :, gi:gi + ov], v[:, :, :ov], dim=2)
            v = v[:, :, ov:]
        gi += ov
        ova = min(acc_a.shape[-1] - agi, a.shape[-1])
        if ova > 0:
            ra[:, :, :, agi:agi + ova] = _crossfade(ra[:, :, :, agi:agi + ova], a[:, :, :, :ova], dim=3)
            a = a[:, :, :, ova:]
        agi += ova
    if v.shape[2] > 0:
        rv[:, :, gi:gi + v.shape[2]] = v
    if a.shape[-1] > 0:
        ra[:, :, :, agi:agi + a.shape[-1]] = a
    return rv, ra

# ---------------------------------------------------------------------------
# 采样
# ---------------------------------------------------------------------------
def build_guider(model, cond, negative, cfg):
    guider = comfy.samplers.CFGGuider(model)
    if negative is not None:
        guider.set_conds(cond, negative)
        guider.set_cfg(cfg)
    else:
        guider.inner_set_conds({"positive": cond})
    return guider

def sample_piece(piece, guider, noise_tensor, seed, sampler, sigmas, callback=None):
    latent = dict(piece)
    latent_image = latent["samples"]
    latent_image = comfy.sample.fix_empty_latent_channels(
        model=guider.model_patcher.model, latent_image=latent_image)
    latent["samples"] = latent_image
    if callback is None:
        x0_output = {}
        callback = latent_preview.prepare_callback(guider.model_patcher, sigmas.shape[-1] - 1, x0_output)
    samples = guider.sample(noise_tensor, latent_image, sampler, sigmas,
                            denoise_mask=latent.get("noise_mask"), callback=callback,
                            disable_pbar=not comfy.utils.PROGRESS_BAR_ENABLED, seed=seed)
    return samples.to(comfy.model_management.intermediate_device())

def make_tile_progress(model_patcher, steps, n_tiles):
    previewer = latent_preview.get_previewer(model_patcher.load_device, model_patcher.model.latent_format)
    total = steps * n_tiles
    pbar = comfy.utils.ProgressBar(total)
    def for_tile(idx):
        def callback(step, x0, x, total_steps):
            preview = None
            if previewer is not None and x0 is not None:
                px0 = x0.tensors[0] if getattr(x0, "is_nested", False) else x0
                try:
                    preview = previewer.decode_latent_to_preview_image("JPEG", px0)
                except Exception:
                    preview = None
            pbar.update_absolute(idx * steps + step + 1, total, preview)
        return callback
    return for_tile

# ---------------------------------------------------------------------------
# 参数节点
# ---------------------------------------------------------------------------
class H3TemporalSplitParams(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="MMH3TemporalSplitParamsV10", display_name="MMH3 Temporal Split Params",
            category="latent/upscale/minimax",
            description="H3 原生网格时间分块 (5+17m 帧) + 三重锚。",
            inputs=[
                io.Int.Input("chunk_frames", default=73, min=5, max=100000, step=1),
                io.Int.Input("temporal_overlap_frames", default=22, min=0, max=100000, step=1),
                io.Float.Input("anchor_strength", default=0.999, min=0.0, max=1.0, step=0.001),
                io.Combo.Input("motion_anchor_frames", options=["0", "5", "22", "39"], default="22"),
                io.Int.Input("identity_anchor_frames", default=24, min=0, max=240, step=1),
            ],
            outputs=[H3_TEMPORAL_PARAM.Output("temporal_split_param")],
        )

    @classmethod
    def execute(cls, chunk_frames, temporal_overlap_frames, anchor_strength,
                motion_anchor_frames, identity_anchor_frames) -> io.NodeOutput:
        chunk = snap_clip_frames(int(chunk_frames))
        overlap = snap_overlap_frames(int(temporal_overlap_frames))
        if overlap >= chunk:
            overlap = snap_overlap_frames(chunk - 17)
        return io.NodeOutput({"p": (chunk, overlap, float(anchor_strength),
                                    int(motion_anchor_frames), int(identity_anchor_frames))})


class H3SpatialSplitParams(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="MMH3SpatialSplitParamsV10", display_name="MMH3 Spatial Split Params",
            category="latent/upscale/minimax",
            description="简化空间分块: 百分比重叠/渐变 + 缝邻域降噪上限。",
            inputs=[
                io.Int.Input("tile_width", default=512, min=64, max=16384, step=32),
                io.Int.Input("tile_height", default=512, min=64, max=16384, step=32),
                io.Float.Input("overlap_ratio", default=0.25, min=0.0, max=0.90, step=0.05),
                io.Float.Input("fade_ratio", default=0.50, min=0.0, max=1.0, step=0.05),
                io.Int.Input("min_tile_size", default=256, min=0, max=16384, step=32),
                io.Float.Input("seam_denoise", default=1.0, min=0.1, max=1.0, step=0.05,
                               tooltip="缝邻域降噪上限: <1 时高降噪下缝附近以中等降噪续写邻居内容, "
                                       "防止快运动物体在缝处被切断; 建议 0.5~0.8; 1.0=关。"),
            ],
            outputs=[
                H3_SPATIAL_PARAM.Output("spatial_split_param"),
                io.String.Output("grid_preview"),
            ],
        )

    @classmethod
    def execute(cls, tile_width, tile_height, overlap_ratio, fade_ratio,
                min_tile_size, seam_denoise) -> io.NodeOutput:
        tw, th = px_to_lat(tile_width), px_to_lat(tile_height)
        ol_w = min(tw - ALIGN, snap_align(tw * overlap_ratio))
        ol_h = min(th - ALIGN, snap_align(th * overlap_ratio))
        fw = min(ol_w, int(round(ol_w * fade_ratio)))
        fh = min(ol_h, int(round(ol_h * fade_ratio)))
        mt = min(px_to_lat(min_tile_size), th, tw) if min_tile_size > 0 else 0
        param = {"tw": tw, "th": th, "ol_w": ol_w, "ol_h": ol_h,
                 "fw": fw, "fh": fh, "mt": mt, "cap": float(seam_denoise)}
        preview = (f"Tile: {tile_width}x{tile_height}px -> {tw}x{th}lat | "
                   f"Overlap: {overlap_ratio:.0%} -> {ol_w}x{ol_h}lat | "
                   f"Fade: {fade_ratio:.0%} -> {fw}x{fh}lat | SeamDenoise: {seam_denoise:.2f}")
        print(f"[H3] 📊 {preview}")
        return io.NodeOutput(param, preview)
