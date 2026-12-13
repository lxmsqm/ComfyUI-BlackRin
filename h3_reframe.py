"""H3 24fps 补帧修复节点（取真帧 / 只换重复帧 / 帧差报告）。

源出：社区分享包 ComfyUI-StrideImage（MIT）。
为减少第三方包数量，原样并入 BlackRin：
  - 节点注册名（NODE_CLASS_MAPPINGS 的 key）、显示名、输入名、分类全部与原版一致，
    因此旧工作流 json 里写的「取真帧 / 只换重复帧 / 帧差报告」可直接加载。
  - 逻辑未做任何修改，只在文件头补了这段来源说明。

依赖：仅 torch（ComfyUI 自带）。RIFE 推理不在本文件内，
      仍由 ComfyUI-Frame-Interpolation 的 RIFE VFI 节点完成。
"""

import torch

# ----------------------------------------------------------------------------
# MiniMax H3 24fps 管线用的小工具节点。
# 全部在 IMAGE 批（内存里的 tensor）上操作，不读写磁盘。
# ----------------------------------------------------------------------------


def _luma_down(images: torch.Tensor, target_w: int = 256) -> torch.Tensor:
    """[N,H,W,3] float 0..1 -> [N,h,w] 亮度，降采样。只用来算帧间差。"""
    step = max(1, images.shape[2] // target_w)
    x = images[:, ::step, ::step, :]
    r, g, b = x[..., 0], x[..., 1], x[..., 2]
    return 0.299 * r + 0.587 * g + 0.114 * b


def _diffs(images: torch.Tensor) -> torch.Tensor:
    """相邻两帧的平均亮度差，换算成 8 bit 灰度级（0..255），跟脚本口径一致。"""
    g = _luma_down(images)
    return (g[:-1] - g[1:]).abs().mean(dim=(1, 2)) * 255.0


def _stats(d: torch.Tensor) -> str:
    if d.numel() < 4:
        return "帧数太少，无法统计"
    even = float(d[0::2].mean())
    odd = float(d[1::2].mean())
    return (f"均差={float(d.mean()):.2f} 静止帧={100 * float((d < 1.5).float().mean()):.1f}% "
            f"奇偶比={odd / max(even, 1e-3):.2f}")


class StrideImageBatch:
    """从一段 IMAGE 批里每隔 N 帧取一帧。纯切片，不落盘。"""

    DESCRIPTION = ("H3 解码出来的 24fps 里，一半是 VAE 复制出来的重复帧。"
                   "把步长设成 2，就得到真正的 12fps 原画，喂给 RIFE 插帧用。")

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "图像": ("IMAGE",),
                "步长": ("INT", {"default": 2, "min": 1, "max": 16,
                                 "tooltip": "每隔几帧取一帧。2 = 只取偶数位（真原画）。"}),
                "起始": ("INT", {"default": 0, "min": 0, "max": 15,
                                 "tooltip": "从第几帧开始取。"}),
            }
        }

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("图像",)
    FUNCTION = "run"
    CATEGORY = "MiniMax/补帧"

    def run(self, 图像, 步长, 起始):
        return (图像[起始::步长],)


class SwapDuplicateFrames:
    """只把复制帧换掉，真有位移的帧一根手指都不碰。

    原序列：解码出来的 24fps（偶数位是真帧，奇数位常是复制帧）
    插帧结果：同一批真帧经 RIFE 全量 2× 后的 24fps

    节点逐对算亮度差，只把"前后两帧几乎一样"的那个奇数位换成插帧结果，
    其余原样放行，所以大位移的帧不会被扭曲、不会出鬼影。
    """

    DESCRIPTION = ("判定全在内存里做：降采样取亮度 → 算逐对差 → 只挑复制帧 → 合并。"
                   "阈值 1.5 的口径是 8 bit 灰度级平均差，和命令行脚本完全一致。")

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "原序列": ("IMAGE", {"tooltip": "VAEDecode 直接出来的 24fps 序列（含复制帧）。"}),
                "插帧结果": ("IMAGE", {"tooltip": "RIFE 2× 之后的完整 24fps 序列，用来当替补。"}),
                "模式": (["自动判断", "只换重复帧", "按比例替换"], {"default": "自动判断",
                                                  "tooltip": "自动判断 = 先看全片差值分布，慢镜头用高阈值、有快动作的用低阈值；"
                                                             "只换重复帧 = 只用固定阈值；按比例替换 = 跟全片中位差比。"}),
                "阈值": ("FLOAT", {"default": 1.5, "min": 0.0, "max": 50.0, "step": 0.1,
                                   "tooltip": "严格阈值：这一对的平均亮度差低于该值才替换。"
                                              "1.5 是实测的彻底复制帧上限。"}),
                "慢镜头阈值": ("FLOAT", {"default": 2.5, "min": 0.0, "max": 50.0, "step": 0.1,
                                     "tooltip": "自动判断模式下，若全片 95% 的偶数位差值都低于这个数，"
                                                "说明整条是慢镜头，就把阈值放宽到它（2.5 能覆盖“只补了一半”的复制帧）。"}),
                "比例": ("FLOAT", {"default": 0.85, "min": 0.0, "max": 1.0, "step": 0.01,
                                   "tooltip": "按比例替换模式：差值低于 全片中位数×该比例 就替换。"
                                              "0.85≈换 28%，0.80≈换 26%。"}),
                "输出日志": ("BOOLEAN", {"default": True, "tooltip": "在后台控制台打印换了多少帧、前后奇偶比。"}),
                "原地合并": ("BOOLEAN", {"default": True,
                                     "tooltip": "直接在插帧结果上改，省掉一份整片的拷贝（省约 3.9 GB 内存）。"
                                                "关掉则另开一张新图合并，旧显卡驱动出问题时可以退回。"}),
            }
        }

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("图像",)
    FUNCTION = "run"
    CATEGORY = "MiniMax/补帧"

    def run(self, 原序列, 插帧结果, 模式, 阈值, 慢镜头阈值, 比例, 输出日志, 原地合并):

        n = int(原序列.shape[0])
        d = _diffs(原序列)
        替换前 = _stats(d)

        替换表 = torch.zeros(n, dtype=torch.bool)
        选用阈值 = 阈值
        if 模式 == "按比例替换":
            参考值 = float(d.median())
            for k in range(n // 2):
                i = 2 * k + 1
                if i < n:
                    替换表[i] = bool(d[i - 1] < 比例 * 参考值)
        else:
            if 模式 == "自动判断":
                e = d[0::2].float()
                try:
                    p95 = float(torch.quantile(e, 0.95))
                except Exception:
                    p95 = float(e.max())
                选用阈值 = 慢镜头阈值 if p95 <= 慢镜头阈值 else 阈值
            for k in range(n // 2):
                i = 2 * k + 1
                if i < n:
                    替换表[i] = bool(d[i - 1] < 选用阈值)

        m = int(插帧结果.shape[0])
        if m < n:
            替换表[m:] = False
            插帧结果 = torch.cat([插帧结果, 原序列[m:]], dim=0)

        if 原地合并:
            # 直接在插帧结果上改：留下的帧逐帧写回去，只有 15 MB 级别的拷贝，
            # 不再分配一整份 3.9 GB 的输出张量。
            输出 = 插帧结果[:n]
            for i in (~替换表).nonzero().flatten().tolist():
                输出[i] = 原序列[i]
        else:
            输出 = torch.where(替换表.view(-1, 1, 1, 1), 插帧结果[:n], 原序列)

        if 输出日志:
            替换后 = _stats(_diffs(输出))
            print(f"[只换重复帧] 模式={模式} 阈值={阈值} 慢镜头阈值={慢镜头阈值} 本次选用={选用阈值} 比例={比例} "
                  f"换掉 {int(替换表.sum())}/{n} 帧（{100 * float(替换表.float().mean()):.1f}%）")
            print(f"[只换重复帧] 替换前 {替换前}")
            print(f"[只换重复帧] 替换后 {替换后}")
        return (输出,)


class FrameDiffReport:
    """把帧差诊断打进日志，画面原样往下传。"""

    DESCRIPTION = "输出帧数、均差、静止帧占比、奇偶比、精确重复帧占比、jerk，用来判断到底卡不卡。"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"图像": ("IMAGE",)}}

    RETURN_TYPES = ("IMAGE", "STRING")
    RETURN_NAMES = ("图像", "报告")
    FUNCTION = "run"
    CATEGORY = "MiniMax/补帧"
    OUTPUT_NODE = True

    def run(self, 图像):
        d = _diffs(图像)
        精确重复 = float((d < 0.3).float().mean()) * 100
        报告 = (f"帧数={int(图像.shape[0])} {_stats(d)} 精确重复={精确重复:.1f}% "
                f"最大差={float(d.max()):.2f} "
                f"抖动={float((d[1:] - d[:-1]).abs().mean() / max(float(d.mean()), 1e-3)):.2f}")
        print(f"[帧差报告] {报告}")
        return (图像, 报告)


NODE_CLASS_MAPPINGS = {
    "取真帧": StrideImageBatch,
    "只换重复帧": SwapDuplicateFrames,
    "帧差报告": FrameDiffReport,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "取真帧": "取真帧（每隔 N 帧）",
    "只换重复帧": "只换重复帧（RIFE·内存版）",
    "帧差报告": "帧差报告",
}
