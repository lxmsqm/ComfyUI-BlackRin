"""参考视频人脸自动打码（2026-12-22 琉璃柚）

用 OpenCV 的 YuNet（models/face_detection_yunet_2023mar.onnx）逐帧检人脸 → EMA 平滑 bbox →
像素化（块马赛克，INTER_NEAREST 块状）。

只作用于「参考视频」的 frames（VAE 编码与 Qwen 2fps 采样共用同一份 frames）：把原片人脸抹掉，
让 H3 只能从参考图（<Picture 1>）拿人脸身份，避免原片人脸污染。

依赖：cv2（ComfyUI venv 已有）+ 一个 0.2MB 的 onnx（随节点包 models/ 一起）。
"""
from __future__ import annotations

import logging
import os

import numpy as np
import torch

_MODEL_PATH = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "models",
    "face_detection_yunet_2023mar.onnx",
)

_detector = None
_detector_size = None
_detector_failed = False

_SCORE_MIN = 0.55      # YuNet 置信度门槛
_EXPAND = 0.18         # bbox 外扩比例（防漏边）
_EMA = 0.55            # bbox 平滑系数（越大越吃新框）
_HOLD = 8              # 漏检时沿用上一框最多帧数（遮挡/侧脸）
_BLOCKS = 14           # 马赛克块数（脸宽分 14 格）


def _get_detector(w: int, h: int):
    global _detector, _detector_size, _detector_failed
    if _detector_failed:
        return None
    try:
        import cv2
    except Exception as exc:  # noqa: BLE001
        _detector_failed = True
        logging.warning("BlackRin 人脸打码：cv2 不可用（%s），跳过", exc)
        return None
    if _detector is None:
        if not os.path.exists(_MODEL_PATH):
            _detector_failed = True
            logging.warning("BlackRin 人脸打码：找不到检测器 %s，跳过", _MODEL_PATH)
            return None
        try:
            _detector = cv2.FaceDetectorYN.create(
                _MODEL_PATH, "", (int(w), int(h)),
                score_threshold=_SCORE_MIN, nms_threshold=0.3, top_k=50,
            )
        except Exception as exc:  # noqa: BLE001
            _detector_failed = True
            logging.warning("BlackRin 人脸打码：YuNet 初始化失败（%s），跳过", exc)
            return None
    if _detector_size != (int(w), int(h)):
        _detector.setInputSize((int(w), int(h)))
        _detector_size = (int(w), int(h))
    return _detector


def _mosaic_rect(img: np.ndarray, box) -> None:
    """img: uint8 HxWx3（RGB 原位改）；box = (x, y, w, h) 像素。"""
    import cv2

    h, w = img.shape[:2]
    x0 = max(0, int(round(box[0]))); y0 = max(0, int(round(box[1])))
    x1 = min(w, int(round(box[0] + box[2]))); y1 = min(h, int(round(box[1] + box[3])))
    if x1 - x0 < 4 or y1 - y0 < 4:
        return
    sw = max(1, (x1 - x0) // _BLOCKS); sh = max(1, (y1 - y0) // _BLOCKS)
    small = cv2.resize(img[y0:y1, x0:x1], (sw, sh), interpolation=cv2.INTER_AREA)
    img[y0:y1, x0:x1] = cv2.resize(small, (x1 - x0, y1 - y0), interpolation=cv2.INTER_NEAREST)


def apply_face_mosaic(frames):
    """frames: torch [T, H, W, C] float 0..1。返回同形状新张量（原张量不动）。

    逐帧检测 + EMA 平滑 + 漏检 hold；每帧只码面积最大的那张脸（视频里通常就一个主角）。
    """
    if frames is None or not hasattr(frames, "ndim") or frames.ndim != 4 or frames.shape[0] == 0:
        return frames
    t, h, w = int(frames.shape[0]), int(frames.shape[1]), int(frames.shape[2])
    det = _get_detector(w, h)
    if det is None:
        return frames

    src = frames.detach().to("cpu")
    if float(src.abs().max()) > 1.5:      # 0..255 的帧 → 先归一
        src = src / 255.0
    out = src.clone()
    prev = None
    miss = 0
    n_det = 0
    for i in range(t):
        f = out[i]
        rgb = (f[..., :3].clamp(0, 1).float().numpy() * 255.0).astype(np.uint8)
        bgr = np.ascontiguousarray(rgb[:, :, ::-1])
        try:
            _, faces = det.detect(bgr)
        except Exception as exc:  # noqa: BLE001
            logging.warning("BlackRin 人脸打码：第 %d 帧检测异常（%s）", i, exc)
            break
        box = None
        if faces is not None and len(faces):
            best = max(faces, key=lambda r: float(r[2]) * float(r[3]))
            box = [float(best[0]), float(best[1]), float(best[2]), float(best[3])]
        if box is not None:
            n_det += 1
            miss = 0
            if prev is not None:
                box = [_EMA * box[k] + (1.0 - _EMA) * prev[k] for k in range(4)]
            prev = box
        else:
            miss += 1
            box = prev if (prev is not None and miss <= _HOLD) else None
            if box is None:
                prev = None
        if box is not None:
            x, y, bw, bh = box
            ex, ey = bw * _EXPAND, bh * _EXPAND
            _mosaic_rect(rgb, (x - ex, y - ey, bw + 2 * ex, bh + 2 * ey))
            out[i, :, :, :3] = torch.from_numpy(rgb.astype(np.float32) / 255.0).to(out.dtype)
    logging.info("BlackRin 人脸打码：%d 帧，检到脸 %d 帧（含 hold 的打码帧已写回）", t, n_det)
    return out
