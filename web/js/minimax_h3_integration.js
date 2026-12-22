import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";

const OPTIMIZER_DONE_SOUND_URL = new URL("../audio/done.mp3", import.meta.url).href;

const NODE = "BlackRin_MiniMaxH3Integration";
// 图片一体化也并入本文件：三个节点共用同一套面板，靠 isImageNode() 分流差异
const NODE_IMAGE = "BlackRin_H3ImageIntegration";
const PANEL_NODES = [NODE, NODE_IMAGE];
const isPanelNode = name => PANEL_NODES.includes(name);
/** 图片一体化：单一提示词、无时间条/分段/音频，槽位是纯 ref_image_1..16 */
const isImageNode = node => node?.comfyClass === NODE_IMAGE;
const RH_NODE_IDS = [
    NODE,
    NODE_IMAGE,
    "BlackRin_MiniMaxH3Adapter",
    "BlackRin_H3ImageAdapter",
];
const OPTIMIZER_ROUTE = "/blackrin/minimax-h3/prompt-optimizer";
const WIDTH = 880; /* W4 横版：左素材栏 45%（302–560px 夹取）+ 右写作区 */
// 面板宽度可调：默认 500，拖节点右边缘改变，存进工作流状态
const clampWidth = value => Math.max(380, Math.min(1400, Math.round(Number(value) || WIDTH)));
const INITIAL_NODE_HEIGHT = 640; /* W4 横版固定初始高度；旧公式 WIDTH*2*0.9 已不适用 */
const MAX_RESTORED_NODE_HEIGHT = INITIAL_NODE_HEIGHT * 1.5;
const MIN_NODE_HEIGHT = 0;
const ASPECTS = {
    adaptive: null,
    "16:9": 16 / 9, "9:16": 9 / 16, "3:2": 3 / 2, "2:3": 2 / 3, "4:3": 4 / 3,
    "3:4": 3 / 4, "1:1": 1, "21:9": 21 / 9,
};
const IMAGE_SLOTS_VIDEO = ["first_frame", "last_frame", ...Array.from({ length: 9 }, (_, i) => `ref_image_${i + 1}`)];
const IMAGE_SLOTS_IMAGE = Array.from({ length: 16 }, (_, i) => `ref_image_${i + 1}`);
const imageSlotsOf = node => (isImageNode(node) ? IMAGE_SLOTS_IMAGE : IMAGE_SLOTS_VIDEO);
// 模块级并集：只用于「遍历所有可能的槽位」（mediaSlots / 槽位类型校验）
const imageSlots = [...new Set([...IMAGE_SLOTS_VIDEO, ...IMAGE_SLOTS_IMAGE])];
const videoSlots = Array.from({ length: 3 }, (_, i) => `ref_video_${i + 1}`);
const audioSlots = ["hybrid_audio", ...Array.from({ length: 3 }, (_, i) => `ref_audio_${i + 1}`)];
const mediaSlots = [...imageSlots, ...videoSlots, ...audioSlots];
const typeOrder = { video: 0, image: 1, audio: 2 };
const autoOptimizerHandlers = new Set();
const workflowStateHandlers = new Set();
let autoOptimizerQueueInstalled = false;
let workflowStateMonitorInstalled = false;
let workflowRunning = false;

function installWorkflowStateMonitor() {
    if (workflowStateMonitorInstalled) return;
    const update = running => {
        workflowRunning = running;
        for (const handler of [...workflowStateHandlers]) {
            try { handler(running); } catch {}
        }
    };
    api.addEventListener("execution_start", () => update(true));
    api.addEventListener("executing", event => { if (event?.detail == null) update(false); });
    for (const name of ["execution_success", "execution_error", "execution_interrupted"]) {
        api.addEventListener(name, () => update(false));
    }
    workflowStateMonitorInstalled = true;
}

function installAutoOptimizerQueueHook() {
    if (autoOptimizerQueueInstalled || typeof app.queuePrompt !== "function") return;
    const originalQueuePrompt = app.queuePrompt;
    app.queuePrompt = async function(...args) {
        for (const handler of [...autoOptimizerHandlers]) {
            try { await handler(); } catch (error) { console.warn("MiniMax H3 automatic prompt optimization skipped:", error); }
        }
        return originalQueuePrompt.apply(this, args);
    };
    autoOptimizerQueueInstalled = true;
}

const livePromptEditors = new Set();
let promptKeyShieldInstalled = false;

function promptEditorFromEvent(event) {
    const path = event?.composedPath?.() || [];
    for (const item of path) {
        if (item?.classList?.contains?.("ghh3-prompt") && livePromptEditors.has(item)) return item;
    }
    const active = document.activeElement;
    if (active && livePromptEditors.has(active)) return active;
    const closest = active?.closest?.(".ghh3-prompt");
    if (closest && livePromptEditors.has(closest)) return closest;
    // If focus intentionally moved to another form control (for example by
    // Tab), do not pull it back into the prompt. The RH workaround is only
    // needed when the canvas/body stole focus from an active prompt editor.
    if (active && active !== document.body && active !== document.documentElement) {
        const editable = active.matches?.("input,textarea,select,button,[contenteditable='true']")
            || active.closest?.("input,textarea,select,button,[contenteditable='true']");
        if (editable) return null;
    }
    for (const editor of livePromptEditors) {
        if (editor.dataset.ghh3Editing === "1") return editor;
    }
    return null;
}

function markPromptEditor(editor, editing) {
    if (!editor) return;
    if (editing) editor.dataset.ghh3Editing = "1";
    else delete editor.dataset.ghh3Editing;
}

function applyStolenPromptKey(editor, event) {
    if (!editor || editor.contentEditable === "false" || event.isComposing) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (typeof editor.setRangeText !== "function") return;
    const start = editor.selectionStart ?? 0;
    const end = editor.selectionEnd ?? start;
    if (event.key === "Backspace") {
        editor.setRangeText("", start === end ? Math.max(0, start - 1) : start, end, "end");
    } else if (event.key === "Delete") {
        editor.setRangeText("", start, start === end ? end + 1 : end, "end");
    } else if (event.key === "Enter") {
        editor.setRangeText("\n", start, end, "end");
    } else if (event.key.length === 1) {
        editor.setRangeText(event.key, start, end, "end");
    } else {
        return;
    }
    editor.dispatchEvent(new Event("input", { bubbles: true }));
}

function patchLiteGraphPromptProcessKey() {
    const proto = globalThis.LGraphCanvas?.prototype;
    if (!proto || proto.__ghh3PromptKeyPatched || typeof proto.processKey !== "function") return;
    proto.__ghh3PromptKeyPatched = true;
    const original = proto.processKey;
    proto.processKey = function processKeyGhh3PromptShield(event) {
        if (promptEditorFromEvent(event)) return;
        return original.apply(this, arguments);
    };
}

function installPromptKeyShield() {
    patchLiteGraphPromptProcessKey();
    if (promptKeyShieldInstalled || typeof window === "undefined") return;
    promptKeyShieldInstalled = true;
    const swallowStolenFocusKeys = event => {
        const editor = promptEditorFromEvent(event);
        if (!editor) return;
        const onEditor = event.target === editor || editor.contains(event.target);
        if (onEditor) return;
        // RH binds Backspace to ClearWorkflow and only ignores INPUT/TEXTAREA,
        // not contenteditable. If the canvas stole focus after a rebuild, keep
        // those shortcuts off and put the keystroke back into the prompt.
        if (editor.contentEditable !== "false") editor.focus({ preventScroll: true });
        const key = String(event.key || "").toLowerCase();
        if ((event.ctrlKey || event.metaKey) && !event.altKey && (key === "z" || key === "y")) return;
        event.stopImmediatePropagation();
        event.preventDefault();
        if (event.type === "keydown") applyStolenPromptKey(editor, event);
    };
    window.addEventListener("keydown", swallowStolenFocusKeys, true);
    window.addEventListener("keyup", swallowStolenFocusKeys, true);
    document.addEventListener("pointerdown", event => {
        const path = event.composedPath?.() || [];
        for (const editor of livePromptEditors) {
            markPromptEditor(editor, path.includes(editor) || editor.contains(event.target));
        }
    }, true);
}

function registerPromptEditor(editor) {
    if (!editor) return;
    livePromptEditors.add(editor);
    installPromptKeyShield();
}

function unregisterPromptEditor(editor) {
    if (!editor) return;
    livePromptEditors.delete(editor);
    delete editor.dataset.ghh3Editing;
}

const DOM_TRANSLATIONS = {
    "Audio": "音频",
    "First and last frames": "首尾帧",
    "Reference audio": "参考音频",
    "+ Add media": "＋ 添加素材",
    "T2VA · Text-to-video": "T2VA · 文生视频",
    "Text-to-video": "文生视频",
    "First/last frames / Text-to-video": "首尾帧 / 文生视频",
    "All-purpose reference": "全能参考",
    "Prompt:\nClick an uploaded asset to insert its tag, e.g. <picture 1>, <video 1>, or <audio 2>;\nDouble-click a video to insert its audio tag; mute a video at the top-right to exclude its audio from references": "提示词：\n单击已上传的素材插入标签，如：<picture 1>、<video 1>、<audio 2>；\n双击缩略图可更换该素材；右键视频缩略图插入视频中的音频标签；视频右上角静音后音频将不传入参考",
    "Media": "素材",
    "Size": "尺寸",
    "Models": "模型",
    "Model selection": "模型选择",
    "Aspect ratio": "宽高比",
    "First-stage megapixels": "一采百万像素",
    "Megapixels": "百万像素",
    "Ref short edge": "参考图短边",
    "Image VAE": "图像 VAE",
    "Main model": "主模型",
    "Text encoder": "文本编码器",
    "Video VAE": "视频 VAE",
    "Audio VAE": "音频 VAE",
    "Grp": "组",
    "Advanced options": "高级选项",
    "Audio mode": "音频模式",
    "Audio denoise strength": "音频去噪强度",
    "Source audio as reference": "源音频作为参考",
    "Reference image model": "参考图模型选择",
    "Reference image zoom": "参考素材放大",
    "Video reference encode": "视频参考编码",
    "Off (full Video VAE)": "关闭（全量 Video VAE）",
    "Face mosaic in reference video": "参考视频人脸打码",
    "Choose media": "选择素材",
    "Search…": "搜索…",
    "All": "全部",
    "Image": "图片",
    "Video": "视频",
    "Audio": "音频",
    "Upload new file…": "上传新文件…",
    "Loading…": "加载中…",
    "Up": "上一级",
    "Trimming…": "裁剪中…",
    "Start = playhead": "开始=当前帧",
    "End = playhead": "结束=当前帧",
    "Face mosaic": "人脸打码",
    "Mosaic": "打码",
    "TAEH3 (built-in)": "TAEH3（内置）",
    "match": "匹配",
    "max": "最大值",
    "must not be below the first-stage megapixels": "不能低于一采百万像素",
    "Upscale stage": "开启二采",
    "Upscale megapixels": "二采百万像素",
    "Upscale size": "二采尺寸",
    "Prompt groups": "提示词组",
    "Click to copy this label into the prompt": "点击复制该标签，可直接写进提示词",
    "Copied": "已复制",
    "Uploading": "上传中",
    "Added": "已添加",
    "Only image files are supported here": "这里只支持图片文件",
    "Remove": "移除",
    "Close": "关闭",
    "Continuity ON: pins the previous segment's tail at this segment's head": "接续开：把上一段的结尾钉进本段开头（剧情连续）",
    "Continuity OFF: fresh start (for scene cuts) — no pin": "接续关：本段全新开始（适合场景硬切），不钉入上一段",
    "Upscale conditioning source": "二采条件来源",
    "Upscale: merged script": "合并剧本（慢）",
    "Upscale: first segment": "首段条件（快）",
    "-> upscale cond: slow, no drift": "→ 二采条件口：慢·不漂移",
    "-> upscale cond: fast, may drift": "→ 二采条件口：快·可能漂移",
    "Merged script: re-encodes all groups' prompts for the upscale pass; slower, no text drift": "合并剧本：把所有组提示词合并后重新编码给二采用；慢，无文字漂移",
    "First segment: reuses group 1's conditioning for the upscale pass; faster, may drift slightly": "首段条件：复用第 1 段条件给二采用；快，可能轻微漂移",
    "Over H3 training limit (362 frames ≈ 15s at 24fps); quality may degrade": "超出 H3 训练上限（362 帧 ≈ 24fps 下 15 秒），画质可能下降",
    "drag block edge to set duration": "拖动格子右缘单独调该段时长",
    "Drag to set duration": "拖动调整时长",
    "+ Add group": "＋ 添加提示词组",
    "Prompt group": "提示词组",
    "off (first-stage size)": "关闭（同一采尺寸）",
    "follows the reference image": "跟随参考图比例",
    "Reference video policy": "参考视频策略",
    "Force FPS": "强制帧率",
    "match": "匹配",
    "1.2x": "1.2倍",
    "1.5x": "1.5倍",
    "2x": "2倍",
    "max": "最大值",
    "First frame": "首帧",
    "Last frame": "尾帧",
    "First frame empty means text-to-video": "首帧留空为文生视频",
    "Last frame empty means text-to-video": "尾帧留空为文生视频",
    "First and last frames empty means text-to-video": "首尾帧留空为文生视频",
    "Reference audio": "参考音频",
    "Optional": "可选",
    "Add media": "添加素材",
    "Reference media": "参考素材",
    "Images x9 · Videos x3 (mp4/mov) · Audios x3 (mp3/wav/flac...)": "支持图像x9 · 视频x3(mp4/mov) · 音频x3 (mp3/wav/flac...)",
    "Up to 9 images": "最多9张图像",
    "Up to 3 videos": "最多3个视频",
    "Up to 3 audios": "最多3个音频",
    "Optimize": "优化", "LLM Prompt Optimization Configuration": "LLM提示词优化配置",
    "Provider": "平台", "API key": "API Key", "Read visual references": "读取视觉素材",
    "Unload model after optimization": "优化完成后卸载模型",
    "Only works for local / LAN API addresses (llama-swap, Ollama, LM Studio…); cloud platforms are ignored":
        "仅对本地 / 局域网 API 地址生效（llama-swap、Ollama、LM Studio 等）；云端平台一律忽略",
    "Save": "保存", "Cancel": "取消", "Custom": "自定义",
    "API URL": "API 地址", "Model": "模型", "Protocol": "协议",
    "Prompt is connected to an upstream node; the internal prompt is disabled!": "提示词已连接上游节点，内部提示词已禁用！",
    "Optimize prompt": "优化提示词", "Optimizing click to cancel": "优化中 点击取消",
    "Optimizing": "优化中", "Restore before optimization": "恢复优化前", "Configure API": "配置API",
    "Prompt optimizer API is not configured. Open settings now?": "尚未配置提示词优化 API，是否立即打开设置？",
    "Confirm": "确定",
    "Maximum output tokens": "最大输出 Tokens",
    "Automatic optimization before run": "运行前自动优化提示词",
    "Grab frame": "\u6293\u53d6\u5e27\u505a\u53c2\u8003\u56fe",
    "Grab this frame": "\u6293\u53d6\u6b64\u5e27",
    "Frame": "\u5e27",
    "Scrub the video, then grab the current frame as a reference image": "\u62d6\u52a8\u9009\u5e27\uff0c\u628a\u5f53\u524d\u753b\u9762\u6293\u6210\u53c2\u8003\u56fe",
    "No free ref_image slot": "\u6ca1\u6709\u7a7a\u95f2\u7684 ref_image \u69fd\u4f4d\u4e86",
    "Trim audio": "裁剪音频",
    "Trim video": "裁剪视频",
  "Trim video / resolution": "裁剪 / 分辨率",
    "Video clip range": "视频取用区间",
    "Upload fps": "上传帧率",
    "Upload resolution": "上传分辨率",
    "Original size": "原始大小",
    "Compressing…": "压缩中…",
    "Compress failed": "压缩失败",
    "Audio trim": "音频截取",
    "Start": "开始",
    "End": "结束",
    "Selected duration": "选取时长",
    "Play selection": "播放选区",
    "Pause preview": "暂停预览",
    "Sync target duration": "同步目标时长",
    "Saving": "保存中",
    "Audio decoding failed": "音频解码失败",
    "Audio trim failed": "音频裁剪失败",
};

Object.assign(DOM_TRANSLATIONS, {
    "Audio redraw strength": "\u97f3\u9891\u91cd\u7ed8\u5f3a\u5ea6",
    "native": "\u81ea\u52a8\u751f\u6210",
    "reference_only": "\u4ec5\u53c2\u8003\u97f3\u9891",
    "lock_source": "\u539f\u58f0\u8f93\u51fa",
    "remix_source": "\u91cd\u6df7\u6e90\u97f3\u9891",
    "Mute video": "\u4e0d\u53c2\u8003\u97f3\u9891",
    "Unmute video": "\u53c2\u8003\u97f3\u9891",
    "Drive audio ordinal": "\u9a71\u52a8\u97f3\u9891\u5e8f\u53f7",
    "Drive audio": "\u9a71\u52a8\u97f3\u9891",
    "None": "\u65e0",
});

function currentLocale() {
    const candidates = [
        app?.ui?.settings?.getSettingValue?.("Comfy.Locale"),
        app?.ui?.settings?.getSettingValue?.("Comfy.Language"),
        document.documentElement?.lang,
        document.body?.dataset?.locale,
        document.body?.dataset?.language,
        localStorage.getItem("Comfy.Settings.Language"),
        localStorage.getItem("Comfy.Settings.language"),
        localStorage.getItem("language"),
        localStorage.getItem("locale"),
        navigator.language,
    ];
    return candidates.find(value => typeof value === "string" && value.trim())?.toLowerCase() || "en";
}

function isChineseLocale() { return /^(zh|cn|中文)/i.test(currentLocale()); }
function t(text) { return isChineseLocale() ? (DOM_TRANSLATIONS[text] || text) : text; }
function aspectInternalValue(value) {
    const aliases = {
        "自适应": "adaptive",
        "按视频宽高比": "adaptive",
        "按视频宽高": "adaptive",
        "16:9 (Widescreen)": "16:9",
        "9:16 (Portrait)": "9:16",
        "21:9 (Ultrawide)": "21:9",
    };
    return aliases[value] || value;
}
function aspectDisplayValue(value) {
    const internal = aspectInternalValue(value);
    if (isChineseLocale() && internal === "adaptive") return "按视频宽高比";
    return internal;
}

const ASPECT_INTERNAL_VALUES = [
    "adaptive", "16:9", "9:16", "3:2", "2:3", "4:3", "3:4", "1:1", "21:9",
];
const ASPECT_DISPLAY_VALUES = {
    adaptive: "按视频宽高比",
    "16:9": "16:9",
    "9:16": "9:16",
    "3:2": "3:2",
    "2:3": "2:3",
    "4:3": "4:3",
    "3:4": "3:4",
    "1:1": "1:1",
    "21:9": "21:9",
};
function aspectOptionLabel(value) {
    const internal = aspectInternalValue(value);
    return isChineseLocale() ? (ASPECT_DISPLAY_VALUES[internal] || internal) : internal;
}
function normalizeAspectWidget(node) {
    const control = widget(node, "aspect");
    if (!control) return;
    const normalized = aspectInternalValue(control.value);
    if (!ASPECT_INTERNAL_VALUES.includes(normalized)) return;
    if (control.value !== normalized) control.value = normalized;
    control._ghH3AspectInternalValue = normalized;
}
function installAspectDisplay(node) {
    const control = widget(node, "aspect");
    if (!control || control._ghH3AspectDisplayWrapped || typeof control.draw !== "function") return;
    const originalDraw = control.draw;
    control.draw = function(ctx, nodeRef, width, y, height) {
        const savedValue = this.value;
        const savedValues = this.options?.values;
        const internalValues = ASPECT_INTERNAL_VALUES.slice();
        try {
            if (this.options && Array.isArray(savedValues)) {
                this.options.values = internalValues.map(aspectOptionLabel);
                this.value = aspectOptionLabel(savedValue);
            }
            return originalDraw.call(this, ctx, nodeRef, width, y, height);
        } finally {
            this.value = savedValue;
            if (this.options && Array.isArray(savedValues)) this.options.values = savedValues;
        }
    };
    control._ghH3AspectDisplayWrapped = true;
}
function drawAspectDisplayOverlay(node, ctx) {
    if (!isChineseLocale()) return;
    const control = widget(node, "aspect");
    if (!control || control.value !== "adaptive" || control === node.__ghH3ActiveWidget) return;
    // W4：宽高比控件已折进左栏并隐藏，画布上不再画「按视频宽高比」覆盖层
    if (control.hidden) return;
    const y = Number(control.y);
    const height = Number(control.height) || 30;
    const width = Number(node.size?.[0]) || 0;
    if (!Number.isFinite(y) || width <= 80) return;
    const left = 34;
    const right = width - 34;
    ctx.save();
    ctx.fillStyle = node.bgcolor || "#252a34";
    ctx.fillRect(left, y + 2, Math.max(0, right - left), Math.max(0, height - 4));
    ctx.fillStyle = "#e4e8ed";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `${Math.max(12, Math.round(height * 0.55))}px Arial,sans-serif`;
    ctx.fillText("按视频宽高比", (left + right) / 2, y + height / 2);
    ctx.restore();
}

function round32(v) { return Math.max(32, Math.floor(v / 32 + 0.5) * 32); }
function canvas(aspect, mp, adaptiveRatio = 16 / 9) {
    const area = Math.max(0.2, Number(mp) || 0.5) * 1024 * 1024;
    const ratio = ASPECTS[aspectInternalValue(aspect)] ?? adaptiveRatio;
    const width = round32(Math.sqrt(area * ratio));
    const height = ratio === 1 ? width : round32(Math.sqrt(area / ratio));
    return `${width}x${height}`;
}
function widget(node, name) { return node.widgets?.find(w => w.name === name); }
function setWidget(node, name, value) {
    const w = widget(node, name); if (!w) return;
    // Zero is a valid value for integer/float controls such as the optional
    // primary-audio ordinal. Only actual empty values should become (none).
    const next = value === null || value === undefined || value === "" ? "(none)" : value;
    if (w.value === next) return;
    w.value = next;
    w.callback?.call(w, w.value);
}
function setPromptWidget(node, value) {
    const w = widget(node, "prompt"); if (!w) return;
    const next = value ?? "";
    if (w.value === next) return;
    w.value = next;
    w.callback?.call(w, w.value);
}
function cleanPrompt(value) { return value && value !== "(none)" ? value : ""; }
function hasOwn(object, key) { return Object.prototype.hasOwnProperty.call(object, key); }
function setMediaWidget(node, name, value) {
    const w = widget(node, name); if (!w) return;
    // Media slots are optional STRING inputs. Keep unused slots truly empty;
    // the old Combo sentinel "(none)" is not a valid uploaded filename.
    const next = value === null || value === undefined || value === "" || value === "(none)" ? "" : value;
    if (w.value === next) return;
    w.value = next;
    w.callback?.call(w, w.value);
}
function normalizeIntWidget(node, name, fallback, minimum, maximum) {
    const w = widget(node, name); if (!w) return fallback;
    const parsed = Number(w.value);
    const value = Number.isFinite(parsed)
        ? Math.max(minimum, Math.min(maximum, Math.trunc(parsed)))
        : fallback;
    if (w.value !== value) {
        w.value = value;
        w.callback?.call(w, value);
    }
    return value;
}
function normalizeFloatWidget(node, name, fallback, minimum, maximum) {
    const w = widget(node, name); if (!w) return fallback;
    const parsed = Number(w.value);
    const value = Number.isFinite(parsed)
        ? Math.max(minimum, Math.min(maximum, parsed))
        : fallback;
    if (w.value !== value) {
        w.value = value;
        w.callback?.call(w, value);
    }
    return value;
}
function sanitizeHiddenInputs(node) {
    normalizeIntWidget(node, "drive_audio_ordinal", 1, 0, 6);
    // This slot held the strict_prompt_tags boolean before it was replaced by
    // the ref_image_scale float. An older graph replays True/False here, which
    // coerces to 1/0 and clamps to 1.0 — the intended default either way.
    normalizeFloatWidget(node, "ref_image_scale", 1.0, 1.0, 5.0);
    const task = widget(node, "task_type");
    if (task && !["auto", "t2va", "i2va", "l2va", "fl2va", "ref2va", "hybrid"].includes(task.value)) {
        task.value = "auto";
    }
}
function hideWidget(w) {
    if (!w) return;
    w.hidden = true; w.options = w.options || {}; w.options.hidden = true;
    w.computeSize = () => [0, -4]; w.serialize = true;
}
function showWidget(w) {
    if (!w) return;
    w.hidden = false; w.options = w.options || {}; w.options.hidden = false;
    delete w.computeSize;
}
function make(tag, css = {}, text = "") {
    const el = document.createElement(tag); Object.assign(el.style, css);
    if (text) el.textContent = text; return el;
}
function kindOf(file) {
    if (file.type?.startsWith("image/") || /\.(png|jpe?g|webp|bmp|gif)$/i.test(file.name)) return "image";
    if (file.type?.startsWith("video/") || /\.(mp4|mov|webm|mkv|avi)$/i.test(file.name)) return "video";
    if (file.type?.startsWith("audio/") || /\.(mp3|wav|flac|m4a|aac|ogg|oga|opus|wma|aif|aiff|alac|amr|caf|ac3|mp2)$/i.test(file.name)) return "audio";
    return null;
}
function fileUrl(name) {
    if (!name || name === "(none)") return "";
    const parts = String(name).replaceAll("\\", "/").split("/").filter(Boolean);
    const filename = parts.pop() || "";
    const params = new URLSearchParams({ filename, type: "input", subfolder: parts.join("/") });
    const path = `/view?${params.toString()}`;
    return typeof api.apiURL === "function" ? api.apiURL(path) : path;
}
async function uploadFile(file) {
    const body = new FormData(); body.append("image", file, file.name); body.append("type", "input");
    const response = await api.fetchApi("/upload/image", { method: "POST", body });
    if (!response.ok) {
        if (response.status === 413) throw new Error(isChineseLocale()
            ? `上传失败：文件超过 ComfyUI 上传上限（默认 100MB）——启动加 --max-upload-size 2048`
            : `Upload failed (413): file exceeds ComfyUI's upload limit (default 100MB) — start with --max-upload-size 2048`);
        throw new Error(`Upload failed: ${response.status}`);
    }
    const result = await response.json();
    return [result.subfolder, result.name].filter(Boolean).join("/");
}

function createPanel(node) {
    console.log("[BlackRin H3] 面板 v3（分组双通道持久化）已加载");
    if (typeof node.addDOMWidget !== "function") return false;
    // The node itself has a fixed 500px width. Do not cap the panel with
    // max-width:100%: while a workflow/tab is being restored, ComfyUI can
    // briefly report a narrower DOM-widget wrapper. That transient width was
    // retained after the node returned to 500px, leaving the panel compressed
    // until a browser refresh or node rebuild.
    // 宽度跟随节点实际宽度（拖右边缘可调），不再钉死 476
    const root = make("div", { position: "relative", width: "100%", boxSizing: "border-box", color: "#d7e3ef", fontFamily: "Arial,sans-serif", fontSize: "12px", userSelect: "none", padding: "3px 0 2px", overflow: "visible", background: "#1d2731" });
    Object.assign(root.style, {
        display: "grid",
        // 显式分配（W4 两栏）：左素材栏随节点宽度 45%（夹在 302–560px——
        // 用户主要靠它预览素材，越宽卡片越大），右写作区吃掉剩余宽度。
        // 单行 minmax(0,1fr)：左右两栏各自内部纵向 flex，行高不互相挤。
        // 窄节点（<790px）由 syncDomWidgetWidth 挂 .ghh3-narrow 切成上下堆叠。
        gridTemplateRows: "minmax(0, 1fr)",
        gridTemplateColumns: "clamp(302px, 45%, 560px) minmax(0, 1fr)",
        alignItems: "stretch",
        height: "100%",
        minHeight: "0",
        overflow: "visible",
    });
    const style = make("style");
    style.textContent = `
      .ghh3-modes{display:grid;grid-template-columns:1fr 1fr;border:1px solid #2d4255;border-radius:9px;overflow:hidden;margin:3px 0 6px}
      .ghh3-mode{height:30px;border:0;background:#14202c;color:#d9e5ef;font-size:13px;cursor:pointer}.ghh3-mode.active{background:#0aa4d6;color:#06131b;font-weight:600}
      .ghh3-box{border:1px solid #334a5d;border-radius:8px;padding:7px;margin:0 0 6px;background:#111c27}.ghh3-title{font-size:12px;color:#edf5fb;margin-bottom:3px}.ghh3-hint{font-size:10px;color:#8697a7;line-height:1.3}.ghh3-hint.ghh3-warn{color:#e0715a}
      .ghh3-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(88px,1fr));gap:5px}.ghh3-drop{aspect-ratio:1;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;color:#08b4ed;cursor:pointer;border:1px dashed #2c5368;border-radius:6px;background:#101b26;padding:4px;box-sizing:border-box}.ghh3-drop:hover{border-color:#0aa4d6;background:#142633}.ghh3-reference-empty{grid-column:1/-1;width:100%;aspect-ratio:5.2/1;align-items:flex-start;justify-content:center;text-align:left;padding:18px 24px}.ghh3-reference-empty .ghh3-drop-icon{font-size:14px;margin:0 7px 0 0}.ghh3-reference-empty .ghh3-drop-title{font-size:12px}.ghh3-reference-empty .ghh3-drop-subtitle{font-size:9px;margin-top:8px}.ghh3-drop-icon{font-size:14px;line-height:1.2;margin:0;color:#08b4ed;font-family:Arial,sans-serif}.ghh3-drop-title{font-size:10px;line-height:1.2;color:#d9e8f2}.ghh3-drop-title-row{display:flex;align-items:center;justify-content:center;gap:5px;line-height:1.2}.ghh3-optional{color:#416d86;font-size:.82em;line-height:1.2;position:relative;top:-1px}.ghh3-audio-drop .ghh3-optional{top:-2px}.ghh3-drop-subtitle{font-size:8px;line-height:1.25;color:#8697a7;margin-top:3px}.ghh3-limit{grid-column:1/-1;color:#d47d8b;font-size:9px;padding:2px 3px 0;text-align:left}
      .ghh3-keygrid{display:grid;grid-template-columns:1fr 1fr;gap:5px}.ghh3-keygrid .ghh3-drop{aspect-ratio:16/9}.ghh3-keygrid .ghh3-drop:not(.ghh3-audio-drop) .ghh3-drop-subtitle{font-size:7px;color:#667887}.ghh3-keygrid .ghh3-audio-card,.ghh3-keygrid .ghh3-audio-drop{grid-column:1/-1;width:100%;height:34px;aspect-ratio:auto;margin-top:3px}
      .ghh3-card.br-aspect-anchor{border:2px solid #ff9f1c!important;box-shadow:0 0 0 1px rgba(255,159,28,.45),0 0 10px rgba(255,159,28,.22) inset!important}.ghh3-card.br-aspect-anchor::after{content:"定比例";position:absolute;left:2px;top:2px;z-index:7;padding:0 4px;border-radius:3px;background:#ff9f1c;color:#2a1400;font:bold 8px/12px Arial,sans-serif;pointer-events:none;letter-spacing:.5px}.ghh3-card.br-aspect-anchor .ghh3-card-name{color:#ffd7a1}.ghh3-card{min-width:0;aspect-ratio:1;border:1px solid #30485c;border-radius:6px;background:#1a2938;overflow:hidden;position:relative;cursor:pointer;touch-action:none}.ghh3-card.ghh3-reorder-source{opacity:.68;cursor:grabbing}.ghh3-card.ghh3-reorder-target{border-color:#18bdd3;box-shadow:0 0 0 2px rgba(24,189,211,.48) inset}.ghh3-reorder-indicator{display:none;position:absolute;left:50%;top:50%;z-index:8;transform:translate(-50%,-50%);width:24px;height:24px;border-radius:50%;align-items:center;justify-content:center;background:rgba(11,27,35,.72);color:#d8f4f6;font:18px/24px Arial,sans-serif;pointer-events:none;box-shadow:0 0 0 1px rgba(117,209,218,.6)}.ghh3-card.ghh3-reorder-source .ghh3-reorder-indicator{display:flex}.ghh3-card img,.ghh3-card video{display:block;width:100%;height:100%;object-fit:cover;background:#071018}.ghh3-card:hover img,.ghh3-card:hover video{object-fit:contain}.ghh3-card-name{position:absolute;left:0;right:0;bottom:0;padding:2px 15px 2px 3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:#fff;background:rgba(10,20,30,.6);font-size:7px;line-height:1.15}.ghh3-remove{position:absolute;right:1px;bottom:0;border:0;background:transparent;color:#d3e0ea;cursor:pointer;font-size:11px;z-index:3}.ghh3-media-controls{position:absolute;left:3px;right:3px;bottom:12px;z-index:4;height:14px;display:flex;align-items:center;color:rgba(255,255,255,.6);font:8px/1 Arial,sans-serif;pointer-events:none}.ghh3-media-toggle{width:14px;height:14px;padding:0;border:0;background:rgba(34,52,65,.52)!important;border-radius:50%;cursor:pointer;opacity:1;display:flex;align-items:center;justify-content:center;pointer-events:auto}.ghh3-media-toggle svg{display:block;width:10px;height:10px;overflow:visible}.ghh3-media-time{margin-left:auto}.ghh3-audio-drop{grid-column:1/-1;width:100%;height:34px;min-height:34px;aspect-ratio:auto;margin-top:0;font-size:9px}.ghh3-audio-card{grid-column:1/-1;width:100%;height:34px;aspect-ratio:auto;margin-top:0}.ghh3-prompt{display:block;width:100%;height:100%;min-height:0;resize:none;overflow:auto;box-sizing:border-box;border:0;border-radius:6px;background:#1d2731;color:#e1e9ef;padding:7px 7px calc(7px + 14 * 1.4em);font:12px/1.4 Arial,sans-serif;outline:none;user-select:text;scrollbar-width:thin;scrollbar-color:#1f3540 transparent}.ghh3-prompt::placeholder{color:#52616d;opacity:1}.ghh3-prompt::-webkit-scrollbar{width:5px}.ghh3-prompt::-webkit-scrollbar-track{background:transparent}.ghh3-prompt::-webkit-scrollbar-thumb{background:#1f3540;border-radius:3px}.ghh3-prompt::-webkit-scrollbar-thumb:hover{background:#294955}.ghh3-advanced{position:absolute;left:0;right:0;top:auto;bottom:0;z-index:50;display:flex;flex-direction:column-reverse;height:auto;min-height:0;margin:0;padding:0 0 2px;box-sizing:border-box;user-select:none;overflow:visible;background:var(--ghh3-node-bg,#1d2731)!important;border:0;border-radius:0;box-shadow:none}.ghh3-advanced>summary{background:var(--ghh3-node-bg,#1d2731)!important;padding-left:16px;padding-right:16px}.ghh3-advanced .ghh3-advanced-body{background:var(--ghh3-node-bg,#1d2731)!important;padding-left:16px;padding-right:16px}.ghh3-advanced[open]{background:var(--ghh3-node-bg,#1d2731)!important;border:0;border-radius:0;box-sizing:border-box;box-shadow:none}.ghh3-size{color:#0db5e8;font-size:12px;padding:2px 0 4px}
      .ghh3-size{display:flex;justify-content:space-between;align-items:center;color:#0db5e8;font-size:12px;padding:2px 3px 5px}.ghh3-task{white-space:nowrap}.ghh3-dimensions{white-space:nowrap;text-align:right}.ghh3-advanced-row{display:grid;grid-template-columns:minmax(0,1fr) 220px;align-items:center;gap:8px;min-height:30px}.ghh3-advanced-row>label{text-align:left;color:#aebdca}.ghh3-control{width:220px;justify-self:end;box-sizing:border-box;background:#182633;color:#dbe8f1;border:1px solid #354b5d;border-radius:4px;padding:5px}.ghh3-number{width:220px;height:30px;display:grid;grid-template-columns:26px minmax(0,1fr) 26px;align-items:stretch;justify-self:end}.ghh3-number button{border:1px solid #354b5d;background:#182633;color:#c7d8e4;font-size:10px;padding:0;cursor:pointer}.ghh3-number button:first-child{border-radius:4px 0 0 4px}.ghh3-number button:last-child{border-radius:0 4px 4px 0}.ghh3-number input{width:100%;min-width:0;border:1px solid #354b5d;border-left:0;border-right:0;border-radius:0;background:#182633;color:#dbe8f1;padding:5px;box-sizing:border-box}.ghh3-number input::-webkit-inner-spin-button,.ghh3-number input::-webkit-outer-spin-button{appearance:none;margin:0}.ghh3-toggle{position:relative;display:inline-flex;width:38px;height:22px;justify-self:end;cursor:pointer}.ghh3-toggle input{opacity:0;width:0;height:0}.ghh3-toggle span{position:absolute;inset:0;border-radius:12px;background:#39434d;border:1px solid #52616d;transition:.15s}.ghh3-toggle span:before{content:"";position:absolute;width:16px;height:16px;left:2px;top:2px;border-radius:50%;background:#c3cbd1;transition:.15s}.ghh3-toggle input:checked+span{background:#0aa4d6;border-color:#0aa4d6}.ghh3-toggle input:checked+span:before{transform:translateX(16px);background:#fff}
      .ghh3-drop-title-row .ghh3-drop-icon{display:inline-flex;align-items:center;justify-content:center;height:1.2em;font-size:10px;line-height:1;margin:0}
      .ghh3-audio-drop .ghh3-drop-icon{font-size:14px;line-height:1;height:1.2em}
      .ghh3-drop-title-row .ghh3-optional{position:static;display:inline-flex;align-items:center;height:1.2em;line-height:1.2}
      .ghh3-keygrid .ghh3-drop:not(.ghh3-audio-drop) .ghh3-drop-icon,.ghh3-keygrid .ghh3-drop:not(.ghh3-audio-drop) .ghh3-optional{transform:translateY(-1px)}
       .ghh3-prompt-wrap{position:relative;display:grid;grid-template-rows:22px minmax(0,1fr);width:100%;height:100%;min-height:0;background:#1d2731;border-radius:6px;overflow:hidden}.ghh3-prompt-wrap .ghh3-prompt{grid-row:2;border-radius:0 0 6px 6px}.ghh3-prompt-wrap.external .ghh3-prompt{opacity:.42;cursor:not-allowed}.ghh3-prompt-tools{grid-row:1;display:flex;align-items:center;justify-content:flex-end;gap:3px;padding:2px 5px;box-sizing:border-box;background:#1d2731;z-index:4}.ghh3-prompt-elapsed{display:none;margin-right:auto;color:#617684;font:9px/17px Arial,sans-serif}.ghh3-prompt-elapsed.visible{display:inline-block}.ghh3-optimizer-model{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:right;color:rgba(96,116,130,.6);font:8px/17px Arial,sans-serif;margin-left:auto;margin-right:17px}.ghh3-prompt-tool{height:17px;min-width:17px;padding:0 3px;border:0;border-radius:3px;background:#1d2731;color:#6f8291;font:11px/17px Arial,sans-serif;cursor:pointer;opacity:.72;flex:0 0 auto}.ghh3-optimize-tool{font-size:13px}.ghh3-prompt-tool:hover{color:#9aabb8;background:#24323e}.ghh3-prompt-tool:disabled{opacity:.25;cursor:not-allowed}.ghh3-prompt-reset{display:none;font-size:12px;line-height:15px}.ghh3-prompt-reset.visible{display:inline-block}.ghh3-prompt-loading{color:#0aa4d6!important;opacity:1!important;animation:ghh3-spin 1.6s linear infinite}@keyframes ghh3-spin{to{transform:rotate(360deg)}}.ghh3-tool-tip{position:fixed;z-index:10100;padding:4px 7px;border-radius:4px;background:#111a22;color:#cbd7df;border:1px solid #344753;font:10px/1.2 Arial,sans-serif;pointer-events:none;white-space:nowrap}.ghh3-opt-check{justify-self:end;width:auto!important}.ghh3-opt-hint{margin:-2px 0 6px;color:#6b7f8f;font:10px/1.4 Arial,sans-serif}
       .ghh3-prompt-wrap{grid-template-columns:minmax(0,1fr)}.ghh3-prompt-wrap .ghh3-prompt-rich{position:absolute;grid-row:auto;left:0;right:0;top:22px;bottom:0;width:100%;height:auto;min-height:0;max-height:none;z-index:2;overflow-x:hidden;overflow-y:auto;background:#1d2731;color:#e1e9ef;-webkit-text-fill-color:currentColor;caret-color:#e1e9ef;line-height:2.35;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;padding:7px 7px calc(7px + 14 * 1.4em)}.ghh3-prompt-rich.ghh3-prompt-empty:before{content:attr(data-placeholder);position:absolute;left:7px;right:7px;top:7px;color:#52616d;white-space:pre-wrap;pointer-events:none}.ghh3-prompt-highlight{display:none}.ghh3-prompt-rich mark{padding:0;color:#27d9e5;-webkit-text-fill-color:#27d9e5;background:transparent;font:inherit}.ghh3-prompt-section{padding:0;color:#168b99;-webkit-text-fill-color:#168b99;background:transparent;font:inherit}.ghh3-prompt-tag{display:inline-block;box-sizing:border-box;padding:1px 5px;margin:0 2px;border-radius:5px;background:#3b3b3b;color:#cdcdcd;-webkit-text-fill-color:#cdcdcd;font-size:.86em;line-height:1.35;vertical-align:middle;white-space:nowrap}.ghh3-prompt-tag-video{background:#493f59}.ghh3-prompt-tag-picture{background:#31515a}.ghh3-prompt-media-token{display:inline-flex;align-items:center;vertical-align:middle;white-space:nowrap}.ghh3-prompt-media-preview{position:static;flex:0 0 26px;width:26px;height:26px;margin-left:.5em;margin-right:4px;box-sizing:border-box;border:1px solid rgba(91,124,143,.72);border-radius:5px;background:#14222d;object-fit:cover;color:#77a5b7;display:inline-flex;align-items:center;justify-content:center;font:14px/26px Arial,sans-serif;overflow:hidden;vertical-align:middle;user-select:none}.ghh3-prompt-media-preview.ghh3-prompt-audio-preview{border-radius:50%}.ghh3-prompt-media-preview.ghh3-prompt-audio-preview:before{content:"♫";font-size:13px}.ghh3-prompt-wrap.external .ghh3-prompt-rich{opacity:.42}
        .ghh3-opt-overlay{position:fixed;inset:0;z-index:10050;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.58);font:12px Arial,sans-serif}.ghh3-opt-dialog{width:min(470px,calc(100vw - 30px));background:#17222c;color:#d7e3ec;border:1px solid #344958;border-radius:9px;box-shadow:0 18px 50px rgba(0,0,0,.5);padding:14px}.ghh3-opt-title{font-size:12px;margin-bottom:12px;white-space:nowrap}.ghh3-opt-row{display:grid;grid-template-columns:140px minmax(0,1fr);align-items:center;gap:8px;min-height:38px;margin:0}.ghh3-opt-row>span{white-space:nowrap}.ghh3-opt-row input,.ghh3-opt-row select{width:100%;box-sizing:border-box;background:#1d2b36;color:#dce7ee;border:1px solid #3a4d5b;border-radius:4px;padding:6px;font:inherit}.ghh3-opt-hidden{display:none!important}.ghh3-opt-model-row{position:relative;display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:7px;min-width:0}.ghh3-opt-model-native{display:none}.ghh3-opt-model-picker{width:100%;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left;background:#1d2b36;color:#dce7ee;border:1px solid #3a4d5b;border-radius:4px;padding:6px 24px 6px 7px;cursor:pointer;position:relative;font:inherit}.ghh3-opt-model-picker:after{content:"⌄";position:absolute;right:7px}.ghh3-opt-model-menu{display:none;position:absolute;left:0;top:calc(100% + 4px);z-index:10070;box-sizing:border-box;width:max-content;min-width:100%;max-width:calc(100vw - 30px);padding:5px;background:#17222c;border:1px solid #3a4d5b;border-radius:5px;box-shadow:0 8px 22px rgba(0,0,0,.45)}.ghh3-opt-model-menu.open{display:block}.ghh3-opt-model-search{display:block;width:100%;min-width:100%;margin-bottom:5px;font:inherit}.ghh3-opt-model-results{max-height:285px;overflow:auto}.ghh3-opt-model-option{display:block;width:max-content;min-width:100%;border:0;background:transparent;color:#dce7ee;text-align:left;padding:6px;border-radius:3px;white-space:nowrap;cursor:pointer;font:inherit}.ghh3-opt-model-option:hover,.ghh3-opt-model-option.selected{background:#274252}.ghh3-opt-model-empty{padding:7px;color:#8294a2;font-size:12px}.ghh3-opt-refresh{display:flex;align-items:center;justify-content:center;width:30px;height:30px;margin:0;background:#1d2b36;color:#cbd8e0;border:1px solid #3a4d5b;border-radius:4px;padding:0;cursor:pointer;font-size:16px;line-height:1;white-space:nowrap;transition:background .12s,color .12s,border-color .12s}.ghh3-opt-refresh:hover{background:#263b49;border-color:#4c6879;color:#e4f1f5}.ghh3-opt-refresh:active{background:#17535a;border-color:#2a7c85;color:#fff}.ghh3-opt-refresh.loading{background:#17535a;border-color:#2a7c85;color:#42d8e5;cursor:wait}.ghh3-opt-refresh.loading svg{animation:ghh3-spin 1.2s linear infinite}.ghh3-opt-refresh:disabled{opacity:.85}.ghh3-opt-checks{margin:0}.ghh3-opt-actions{display:flex;justify-content:flex-end;gap:7px;margin-top:28px}.ghh3-opt-actions button{border:1px solid #3a4d5b;border-radius:4px;background:#1d2b36;color:#cbd8e0;padding:5px 12px;cursor:pointer}.ghh3-opt-actions button:last-child{background:#17535a;border-color:#26717a;color:#e0f2f2}.ghh3-opt-custom{display:none}.ghh3-opt-dialog.custom .ghh3-opt-custom{display:grid}
        .ghh3-video-trim-preview{margin-bottom:10px}
.ghh3-video-trim-track{position:relative;height:34px;margin:6px 0 4px;border:1px solid #324b5b;border-radius:6px;background:#0d1720;touch-action:none}
.ghh3-video-trim-selection{position:absolute;top:0;bottom:0;background:rgba(10,164,214,.24);border-left:1px solid #0aa4d6;border-right:1px solid #0aa4d6;pointer-events:none}
.ghh3-video-trim-handle{position:absolute;top:-2px;bottom:-2px;width:9px;margin-left:-4px;border-radius:4px;background:#0aa4d6;cursor:ew-resize;touch-action:none}
.ghh3-video-trim-handle:after{content:"";position:absolute;left:3px;top:9px;bottom:9px;width:2px;background:rgba(6,19,27,.7)}
.ghh3-video-trim-inputs{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-top:6px}
.ghh3-video-trim-inputs label{display:inline-flex;align-items:center;gap:5px;color:#9db0be}
.ghh3-video-trim-inputs input{width:92px;box-sizing:border-box;background:#1d2b36;color:#dce7ee;border:1px solid #3a4d5b;border-radius:4px;padding:4px 6px;font:12px Arial,sans-serif}
        .ghh3-audio-trim-button,.ghh3-video-trim-button,.ghh3-sound{position:absolute;z-index:6;width:14px;height:14px;padding:0;border:0;border-radius:50%;background:rgba(34,52,65,.52)!important;color:#fff;font:9px/14px Arial,sans-serif;cursor:pointer;opacity:0;pointer-events:none;transition:opacity .12s ease}.ghh3-audio-trim-button{right:3px;top:3px}.ghh3-audio-card .ghh3-audio-trim-button{right:40px;top:4px}.ghh3-video-trim-button{left:3px;top:3px}.ghh3-sound{right:2px;top:2px}.ghh3-card:hover .ghh3-audio-trim-button,.ghh3-card:hover .ghh3-video-trim-button,.ghh3-card:hover .ghh3-sound,.ghh3-audio-trim-button:focus-visible,.ghh3-video-trim-button:focus-visible,.ghh3-sound:focus-visible{opacity:1;pointer-events:auto}.ghh3-audio-trim-button:hover,.ghh3-video-trim-button:hover,.ghh3-sound:hover{color:#fff;background:rgba(45,75,88,.66)!important}/* BlackRinRemake grab-button-pos v1 */.ghh3-video-grab-button{position:absolute;z-index:6;width:15px;height:15px;padding:0;border:0;border-radius:50%;background:rgba(20,110,132,.72)!important;color:#c6f4fd;font:10px/15px Arial,sans-serif;cursor:pointer;opacity:0;pointer-events:none;transition:opacity .12s ease;left:3px;top:21px;box-shadow:0 0 0 1px rgba(45,190,215,.55) inset}.ghh3-card:hover .ghh3-video-grab-button,.ghh3-video-grab-button:focus-visible{opacity:1;pointer-events:auto}.ghh3-video-grab-button:hover{background:rgba(32,165,192,.9)!important;color:#fff}/* BlackRinRemake frame-grab v1 */.ghh3-frame-grab{grid-column:1/-1;display:flex;flex-direction:column;gap:4px;padding:6px;border:1px solid #18bdd3;border-radius:6px;background:#0d1b28;margin:2px 0}.ghh3-frame-grab video{width:100%;max-height:220px;border-radius:4px;background:#071018;display:block}.ghh3-frame-grab-row{display:flex;align-items:center;gap:6px}.ghh3-frame-grab-row input[type=range]{flex:1;accent-color:#18bdd3}.ghh3-frame-grab-time{font:9px/14px Consolas,monospace;color:#8ea3b2;white-space:nowrap}.ghh3-frame-grab-btn{flex:none;border:1px solid #18bdd3;border-radius:4px;background:rgba(24,189,211,.14);color:#9fdceb;font:9px/16px Arial,sans-serif;padding:1px 8px;cursor:pointer;white-space:nowrap}.ghh3-frame-grab-btn:hover{background:rgba(24,189,211,.3)}.ghh3-frame-grab-btn:disabled{opacity:.45;cursor:default}.ghh3-frame-grab-close{flex:none;border:0;background:transparent;color:#5c788c;font:10px/16px Arial,sans-serif;cursor:pointer}.ghh3-frame-grab-close:hover{color:#fff}.ghh3-frame-grab-btn.ghh3-grabbing{opacity:.55;pointer-events:none}.ghh3-trim-range-badge{position:absolute;left:2px;bottom:0;z-index:5;padding:0 4px;border-radius:3px 3px 0 0;background:rgba(10,164,214,.82);color:#04141c;font:8px/12px Arial,sans-serif;pointer-events:none}
        .ghh3-trim-overlay{position:fixed;inset:0;z-index:10200;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.64);font:12px Arial,sans-serif}.ghh3-trim-dialog{width:min(720px,calc(100vw - 30px));box-sizing:border-box;padding:15px;background:#17222c;color:#d7e3ec;border:1px solid #365161;border-radius:9px;box-shadow:0 18px 52px rgba(0,0,0,.55)}.ghh3-trim-title{font-size:13px;margin-bottom:12px}.ghh3-trim-wave-wrap{position:relative;width:100%;height:190px;overflow:hidden;border:1px solid #324b5b;border-radius:6px;background:#0d1720;cursor:crosshair;touch-action:none}.ghh3-trim-wave-wrap.ghh3-trim-panning{cursor:grabbing}.ghh3-trim-wave{display:block;width:100%;height:100%}.ghh3-trim-loading{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#7f94a3;background:#0d1720}.ghh3-trim-times{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;margin-top:10px}.ghh3-trim-time{position:relative;padding:7px 9px;border-radius:5px;background:#1d2b36;color:#9fb0bc}.ghh3-trim-time strong{display:block;margin-top:3px;color:#e2edf3;font-size:13px;font-weight:500}.ghh3-trim-sync{position:absolute;right:6px;top:5px;border:1px solid #466474;border-radius:4px;background:#223744;color:#b8d2dc;padding:2px 7px;font:12px/16px Arial,sans-serif;cursor:pointer;box-shadow:inset 0 1px rgba(255,255,255,.04)}.ghh3-trim-sync:hover{background:#2a4a58;border-color:#5b8091;color:#d9f0f4}.ghh3-trim-controls{display:flex;align-items:center;gap:8px;margin-top:12px}.ghh3-trim-preview{display:flex;align-items:center;justify-content:center;width:30px;height:28px;border:1px solid #3a5363;border-radius:4px;background:#1d2b36;color:#dce7ee;padding:0;cursor:pointer}.ghh3-trim-preview svg{width:12px;height:12px}.ghh3-trim-hint{color:#778b99;font-size:10px}.ghh3-trim-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:14px}.ghh3-trim-actions button{border:1px solid #3a5363;border-radius:4px;background:#1d2b36;color:#dce7ee;padding:6px 14px;cursor:pointer}.ghh3-trim-actions button:last-child{background:#17535a;border-color:#26717a;color:#e8f6f6}.ghh3-trim-actions button:disabled,.ghh3-trim-preview:disabled{opacity:.45;cursor:not-allowed}
      /* ===== BlackRinRemake w4-layout v1 ===== */
      /* 左配置栏 */
      .ghh3-rail{background:#131b24;border-right:1px solid rgba(51,74,93,.6);padding:10px 10px 12px;display:flex;flex-direction:column;gap:12px;min-width:0;overflow-y:auto;overflow-x:hidden}
      .ghh3-rail::-webkit-scrollbar{width:5px}.ghh3-rail::-webkit-scrollbar-thumb{background:#1f3540;border-radius:3px}
      .ghh3-rail-hd{display:flex;align-items:center;gap:7px;min-width:0}
      .ghh3-rail-hd .t{font-size:9.5px;letter-spacing:.14em;text-transform:uppercase;color:#7d93a2;white-space:nowrap}
      .ghh3-rail-hd .ln{flex:1;height:1px;background:linear-gradient(90deg,#2a3c4c,transparent)}
      .ghh3-rail-hd .cnt{font-family:Consolas,monospace;font-size:9px;color:#5f7385;white-space:nowrap}
      .ghh3-rail-sec{display:flex;flex-direction:column;gap:8px;min-width:0}
      .ghh3-rail-size{display:grid;grid-template-columns:1.15fr .85fr .85fr;gap:7px}
      .ghh3-rail .ghh3-advanced-row{grid-template-columns:minmax(0,1fr);gap:3px;min-height:0;align-items:stretch}
      .ghh3-rail .ghh3-advanced-row>label{font-size:9px;color:#7d93a2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .ghh3-rail .ghh3-control{width:100%;min-width:0;padding:4px 5px;font-size:10.5px}
      .ghh3-rail .ghh3-number{width:100%;min-width:0;grid-template-columns:20px minmax(0,1fr) 20px}
      .ghh3-rail .ghh3-number input{padding:4px 3px;font-size:10.5px}
      .ghh3-rail-wide{grid-column:1/-1}
      .ghh3-rail-wide .ghh3-number{max-width:172px}
      /* 高级选项在左栏里是普通分节，不再是贴底浮层（inline padding 用 !important 压过） */
      .ghh3-rail>.ghh3-advanced{position:static;flex-direction:column;flex:none;margin:0;border:1px solid rgba(51,74,93,.55);border-radius:6px}
      .ghh3-rail>.ghh3-advanced>summary{padding:6px 10px!important;font-size:11px}
      /* W4/文档：高级选项体内是三列小字段网格（p4-advbd 1fr 1fr 1fr） */
      .ghh3-rail>.ghh3-advanced .ghh3-advanced-body{padding:6px 10px 9px!important;display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;align-content:start}
      /* 模型开关 */
      .ghh3-models-grid{display:flex;flex-direction:column;gap:6px}
      .ghh3-models-sw{display:flex;align-items:center;gap:8px;height:30px;padding:0 9px;border:1px solid #354b5d;border-radius:7px;background:#101b26;cursor:pointer;min-width:0;box-sizing:border-box}
      .ghh3-models-sw:hover{border-color:#40607a}
      .ghh3-models-sw .t{font-size:11px;color:#c9d8e4;white-space:nowrap}
      .ghh3-models-sw .cur{margin-left:auto;font-family:Consolas,monospace;font-size:9px;color:#7d93a2;max-width:132px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .ghh3-models-sw.on{border-color:#0aa4d6;background:rgba(10,164,214,.13)}
      .ghh3-models-sw.on .cur{color:#9fd8ef}
      .ghh3-models-sw .m-sw{width:28px;height:15px;border-radius:8px;background:#39434d;position:relative;flex:none;transition:background .15s}
      .ghh3-models-sw .m-sw:after{content:"";position:absolute;left:2px;top:2px;width:11px;height:11px;border-radius:50%;background:#c3cbd1;transition:left .15s,background .15s}
      .ghh3-models-sw.on .m-sw{background:#0aa4d6}
      .ghh3-models-sw.on .m-sw:after{left:15px;background:#fff}
      /* 模型小窗（浮层挂 root 下，绝对定位由 placeModelPop 钳位） */
      .ghh3-mpop{position:absolute;z-index:60;width:280px;background:#17222c;border:1px solid #365161;border-radius:9px;box-shadow:0 18px 52px rgba(0,0,0,.62);padding:11px 12px 12px;display:none;box-sizing:border-box}
      .ghh3-mpop.open{display:block}
      .ghh3-mpop .ttl{display:flex;align-items:center;gap:6px;font-size:11px;color:#edf5fb;margin-bottom:9px;white-space:nowrap}
      .ghh3-mpop .ttl .x{margin-left:auto;cursor:pointer;color:#7d93a2;padding:0 3px}
      .ghh3-mpop .ttl .x:hover{color:#e6e7ea}
      .ghh3-mpop .ghh3-advanced-row{grid-template-columns:minmax(0,1fr);gap:3px;min-height:0}
      .ghh3-mpop .ghh3-advanced-row+.ghh3-advanced-row{margin-top:8px}
      .ghh3-mpop .ghh3-advanced-row>label{font-size:9px;color:#7d93a2}
      .ghh3-mpop .ghh3-control{width:100%;min-width:0;padding:5px 6px;font-size:10.5px}
      /* 右写作区 */
      .ghh3-right{display:flex;flex-direction:column;min-width:0;padding:10px 12px;gap:9px}
      .ghh3-strip{display:flex;align-items:center;gap:8px;min-width:0;flex:none}
      .ghh3-strip .ghh3-modes{margin:0;flex:none;width:300px}
      .ghh3-strip .ghh3-mode{height:26px;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .ghh3-strip .ghh3-size{margin-left:auto;padding:0;gap:5px;min-width:0}
      .ghh3-strip .ghh3-task,.ghh3-strip .ghh3-dimensions{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:10px;background:#14222d;border:1px solid #2b4152;font-size:9.5px;white-space:nowrap}
      .ghh3-strip .ghh3-task{color:#8fa5b5;max-width:190px;overflow:hidden;text-overflow:ellipsis}
      .ghh3-strip .ghh3-dimensions{color:#0db5e8;font-family:Consolas,monospace;font-size:10.5px}
      /* 提示词卡：组芯片行 = 卡片头 */
      .ghh3-ecard{flex:1;min-height:0;display:flex;flex-direction:column;border:1px solid #26394a;border-radius:8px;background:#1d2731;overflow:hidden;min-width:0}
      .ghh3-ecard>.ghh3-prompt-wrap{flex:1;min-height:0;height:auto;border-radius:0}
      .ghh3-ecard-head{display:flex;align-items:center;gap:5px;min-width:0;flex:none;height:32px;padding:0 7px;background:#1a2530;border-bottom:1px solid #26394a;box-sizing:border-box}
      .ghh3-echips{display:flex;align-items:center;gap:5px;min-width:0;flex:1;overflow-x:auto;overflow-y:hidden;scrollbar-width:thin;scrollbar-color:#2c4557 transparent;padding:0}
      .ghh3-echips::-webkit-scrollbar{display:block;height:4px}
      .ghh3-echips::-webkit-scrollbar-track{background:transparent}
      .ghh3-echips::-webkit-scrollbar-thumb{background:#2c4557;border-radius:2px}
      .ghh3-echip{display:inline-flex;align-items:center;gap:4px;height:22px;padding:0 6px;border-radius:5px;flex:none;border:1px solid #334a5d;background:#15222d;cursor:pointer;font-size:10.5px;color:#c8d8e4;white-space:nowrap;box-sizing:border-box;user-select:none}
      .ghh3-echip:hover{border-color:#18bdd3}
      .ghh3-echip.on{border-color:#0aa4d6;background:linear-gradient(90deg,#1a3546,#132531);color:#eaf4fa;box-shadow:0 0 0 1px rgba(10,164,214,.4)}
      .ghh3-echip .idx{width:14px;height:14px;border-radius:50%;background:#22384a;color:#9fd8ef;font:600 8.5px/14px Arial,sans-serif;text-align:center;flex:none}
      .ghh3-echip.on .idx{background:#0aa4d6;color:#06131b}
      .ghh3-echip .sec{font-family:Consolas,monospace;font-size:8.5px;color:#7d93a2}
      .ghh3-echip.on .sec{color:#9fd8ef}
      .ghh3-echip-dur{width:30px;padding:0 2px;border:1px solid transparent;border-radius:3px;background:transparent;color:#9fd8ef;font:10px/18px Consolas,monospace;text-align:center;pointer-events:auto}
      .ghh3-echip-dur:hover,.ghh3-echip-dur:focus{border-color:#354b5d;background:#0d1820;outline:none}
      .ghh3-ecops{display:flex;align-items:center;gap:2px;flex:none}
      .ghh3-ecops button{border:0;background:transparent;font:11px/1 Arial,sans-serif;cursor:pointer;padding:2px 3px;border-radius:3px}
      .ghh3-ecops button:hover{background:rgba(90,167,214,.14)}
      .ghh3-ebadge{margin-left:auto;display:inline-flex;align-items:center;height:18px;padding:0 7px;border-radius:4px;background:rgba(10,164,214,.16);color:#8fd7ea;font-size:9.5px;white-space:nowrap;flex:none}
      /* 窄节点：左栏转横排置顶，右写作区吃满 */
      .ghh3-narrow{grid-template-columns:minmax(0,1fr)!important;grid-template-rows:auto minmax(0,1fr)!important}
      .ghh3-narrow>.ghh3-rail{flex-direction:row;flex-wrap:wrap;border-right:0;border-bottom:1px solid rgba(51,74,93,.6);overflow:visible;padding:8px 10px}
      .ghh3-narrow>.ghh3-rail>.ghh3-rail-sec{flex:1 1 44%;min-width:190px}
      .ghh3-narrow>.ghh3-rail>.ghh3-advanced{flex:1 1 100%}
      .ghh3-narrow>.ghh3-rail>.ghh3-rail-sec.ghh3-rail-media{flex:1 1 100%;max-height:132px;overflow-y:auto}
      .ghh3-narrow>.ghh3-right{padding:8px 10px}
      .ghh3-narrow .ghh3-strip{flex-wrap:wrap}
      .ghh3-narrow .ghh3-strip .ghh3-size{margin-left:0}
      /* 写作区矮于 340px 时收缩编辑器底部预留（默认 14 行预留 ≈242px 会把
         bottom:0 顶穿；矮容器里缩到 3em，编辑器才够得着最末行） */
      .ghh3-prompt-wrap{container-type:size}
      @container (max-height: 340px){.ghh3-prompt-wrap .ghh3-prompt-rich{padding-bottom:calc(7px + 3em)}}
    `;
    root.appendChild(style);
    const size = make("div"); size.className = "ghh3-size";
    const taskStatus = make("span", {}, t("T2VA · Text-to-video")); taskStatus.className = "ghh3-task";
    const dimensions = make("span", {}, canvas(widget(node, "aspect")?.value, widget(node, "megapixels")?.value)); dimensions.className = "ghh3-dimensions";
    size.append(taskStatus, dimensions);
    const modes = make("div"); modes.className = "ghh3-modes";
    const modeText = make("button", {}, t(isImageNode(node) ? "文生图" : "First/last frames / Text-to-video")); modeText.className = "ghh3-mode";
    const modeRef = make("button", {}, t(isImageNode(node) ? "图生图 / 参考" : "All-purpose reference")); modeRef.className = "ghh3-mode"; modes.append(modeText, modeRef);
    // 图片节点只有「参考 / 图生图」一种用法，模式切换条不显示
    if (isImageNode(node)) modes.style.display = "none";
    /* BlackRinRemake w4-layout v1 */
    // 两栏骨架：左配置栏（素材→尺寸→模型开关→高级选项）+ 右写作区（读数条→提示词卡）。
    // 各区块仍在原处创建，这里只决定挂到哪个容器；renderGroups/render 走各自的引用。
    const rail = make("div"); rail.className = "ghh3-rail";
    const railMediaSec = make("div"); railMediaSec.className = "ghh3-rail-sec ghh3-rail-media";
    const railSizeSec = make("div"); railSizeSec.className = "ghh3-rail-sec";
    const railModelsSec = make("div"); railModelsSec.className = "ghh3-rail-sec";
    const rightCol = make("div"); rightCol.className = "ghh3-right";
    const eCard = make("div"); eCard.className = "ghh3-ecard";
    const strip = make("div"); strip.className = "ghh3-strip";
    // syncDomWidgetWidth 每 400ms 要摸这些引用做窄屏切换/控件回同步，先声明后赋值
    let railMediaCount = null, railAspectSel = null, railMpInput = null;
    let modelSwatchEl = null, modelPopEl = null, modelSummaryEl = null;
    const modelSelectSync = [];   // {sel, name}：外部改 widget 值时回同步小窗下拉
    strip.append(modes, size);   // 模式在左，读数 pill 靠 margin-left:auto 顶到最右
    rightCol.append(strip, eCard);
    rail.append(railModelsSec, railMediaSec, railSizeSec);   // 2026-12-22 璃柚：模型选择常驻最上面（素材之前），不再用小窗
    root.append(rail, rightCol);

    let layoutLock = false;
    let userHeight = INITIAL_NODE_HEIGHT;
    let restoringState = true;
    let restoreEpoch = 0;
    const stateKey = "gh_h3_state";
    const savedState = (() => {
        try { return JSON.parse(node.properties?.[stateKey] || "{}"); } catch { return {}; }
    })();
    node.properties = node.properties || {};
    const stateWidget = widget(node, "gh_state_json");
    if (stateWidget?.value) {
        try { Object.assign(savedState, JSON.parse(stateWidget.value)); } catch {}
    }
    let optimizerSettings = savedState.optimizer || null;
    let optimizerCache = savedState.optimizerCache || null;
    let optimizerBefore = savedState.optimizerBefore ?? null;
    const optimizerBeforeByMode = savedState.optimizerBeforeByMode && typeof savedState.optimizerBeforeByMode === "object"
        ? { text_keyframes: savedState.optimizerBeforeByMode.text_keyframes ?? null, all_reference: savedState.optimizerBeforeByMode.all_reference ?? null }
        : {
            text_keyframes: (savedState.mode || "text_keyframes") === "text_keyframes" ? optimizerBefore : null,
            all_reference: savedState.mode === "all_reference" ? optimizerBefore : null,
        };
    // optimizerSettings 里混着两类字段：用户真正选过的设置（应随工作流保存）
    // 和后端每次 /config 派生出来的清单（模型列表、服务列表、规则名列表）。
    // 后者一旦被序列化就会过期——用户删掉一条规则，工作流里那份旧快照仍然
    // 把名字喂给下拉，于是删了还在。这里只存用户设置，派生数据每次打开重新取。
    const OPTIMIZER_PERSISTED_KEYS = [
        "mode", "provider", "assistant_service", "rule", "api_url", "api_key",
        "model", "protocol", "read_media", "unload_after",
        "max_tokens", "auto_optimize", "api_keys", "provider_models",
    ];
    const persistedOptimizer = () => {
        if (!optimizerSettings || typeof optimizerSettings !== "object") return null;
        const out = {};
        for (const key of OPTIMIZER_PERSISTED_KEYS) {
            if (optimizerSettings[key] !== undefined) out[key] = optimizerSettings[key];
        }
        return out;
    };
    const serializedState = () => {
        promptByMode[state.mode] = prompt.value;
        return JSON.stringify({
            mode: state.mode,
            media: [...media.entries()],
            vacantMediaSlots: [...vacantMediaSlots.entries()],
            prompt: prompt.value,
            prompts: { ...promptByMode },
            height: userHeight,
            panelWidth: clampWidth(savedState.panelWidth),
            advanced: !!advanced?.open,
            modelsOpen: !!modelPopEl?.classList.contains("open"),
            layout: "w4",
            audioModeByMode: { ...audioModeByMode },
            audioModeAutoByMode: { ...audioModeAutoByMode },
            optimizer: persistedOptimizer(),
            optimizerCache,
            optimizerBefore,
            optimizerBeforeByMode: { ...optimizerBeforeByMode },
            trigger_words: collectTriggerWords(),
        });
    };
    const persistState = () => {
        // During workflow restoration ComfyUI briefly exposes default widget
        // values before onConfigure has restored this panel's per-mode state.
        // Never let that transient state overwrite the serialized workflow.
        if (restoringState) return;
        const value = serializedState();
        if (node.properties[stateKey] === value && (!stateWidget || stateWidget.value === value)) return;
        node.properties[stateKey] = value;
        if (stateWidget) stateWidget.value = value;
    };
    const domWidget = node.addDOMWidget("gh_h3_panel", "gh_h3_panel", root, { serialize: false, hideOnZoom: false });
    domWidget.options = domWidget.options || {}; domWidget.options.serialize = false;
    domWidget.options.getMinHeight = () => MIN_NODE_HEIGHT;
    domWidget.options.getHeight = () => "100%";
    // 面板宽度可调：拖节点右边缘改变宽度，宽度记进工作流（最小 380，最大 1400）
    domWidget.options.minNodeSize = null;
    /* BlackRinRemake width-sync v1 */
    // 恢复工作流后面板宽度会卡在旧值（DOM widget 的 width 不会跟着 node.size 走），
    // 这里每次布局/渲染都把它同步成节点真实宽度。
    const syncDomWidgetWidth = () => {
        const targetW = Math.max(1, Math.round(Number(node.size?.[0]) || 0));
        if (targetW && domWidget.width !== targetW) domWidget.width = targetW;
        /* BlackRinRemake w4-layout v1 */
        // 窄节点左栏转横排置顶；顺带把左栏控件与 widget 值对齐
        // （导入 JSON / 程序化写入都会绕过 DOM 控件直改 widget）。
        // 阈值 790：左栏 clamp 下限 302 + 右侧模式条自身固定 386px +
        // 两侧内边距，节点再窄就会把"模式按钮/时长帧数"挤出容器
        // （实测 620/640/700 分别溢出 96/116/38px，880 才归零）。
        if (targetW) root.classList.toggle("ghh3-narrow", targetW < 790);
        const aspectWidget = widget(node, "aspect");
        if (railAspectSel && aspectWidget && railAspectSel.value !== String(aspectWidget.value ?? "")) {
            railAspectSel.value = String(aspectWidget.value ?? "");
        }
        const mpWidget = widget(node, "megapixels");
        if (railMpInput && mpWidget && document.activeElement !== railMpInput) {
            railMpInput.value = String(mpWidget.value ?? "");
        }
        for (const item of modelSelectSync) {
            const w = widget(node, item.name);
            if (w && item.sel.value !== String(w.value ?? "")) item.sel.value = String(w.value ?? "");
        }
        if (modelSummaryEl) {
            const summary = String(widget(node, "unet_name")?.value || widget(node, "clip_name")?.value || "") || "—";
            if (modelSummaryEl.textContent !== summary) modelSummaryEl.textContent = summary;
        }
        if (modelPopEl && modelPopEl.classList.contains("open")) placeModelPop();
    };
    syncDomWidgetWidth();
    /* BlackRinRemake width-sync v2 */
    // DOM widget 挂载瞬间 ComfyUI 会把 widget.width 改回“按当时画布缩放算出的值”
    // （画布缩到 42% 时就变成 213，面板于是被压成窄条）。加一层轻量守护，
    // 保证面板宽度始终等于节点真实宽度；节点删除时自动停掉。
    const widthGuard = setInterval(syncDomWidgetWidth, 400);
    /* W4：ComfyUI 节点 body 自带 4px 顶 + 12px 底的浅色 padding，面板下方会露出一条
       节点底色横带（浅色节点上尤其扎眼）——底衬归零，让面板贴到节点底 */
    {
        const nodeBodyEl = root.closest(".bg-node");
        if (nodeBodyEl) nodeBodyEl.style.paddingBottom = "0px";
    }
    const previousOnRemoved = node.onRemoved;
    node.onRemoved = function(...args) {
        clearInterval(widthGuard);
        modelPopEl?.remove();   // 2026-12-22 璃柚：浮层挂在 document.body，删节点时要带走
        return previousOnRemoved?.apply(this, args);
    };
    const baseComputeSize = node.computeSize.bind(node);
    node.computeSize = function(out) {
        const measured = baseComputeSize(out);
        measured[0] = clampWidth(savedState.panelWidth);
        return measured;
    };
    const promptWidget = widget(node, "prompt"); hideWidget(widget(node, "main_mode")); hideWidget(promptWidget);
    for (const name of [
        ...mediaSlots, "task_type", "audio_mode", "audio_denoise_strength",
        "drive_audio_ordinal",
        "ref_image_size", "ref_image_scale", "ref_video_vae_name", "gh_state_json",
        // W4：四个模型 + 宽高比 + 一采折进左栏（模型开关小窗 / 尺寸栏），原生行全部收起
        "unet_name", "clip_name", "video_vae_name", "audio_vae_name", "vae_name", "aspect", "megapixels", "ref_short_edge",
                "upscale_megapixels",
    ]) hideWidget(widget(node, name));
    // Old graphs may contain the literal string "(none)" in this hidden Int
    // input. Clean it before ComfyUI serializes/submits the prompt.
    sanitizeHiddenInputs(node);
    const prompt = make("div"); prompt.className = "ghh3-prompt ghh3-prompt-rich"; prompt.contentEditable = "true"; prompt.spellcheck = false;
    prompt.tabIndex = 0;
    prompt.setAttribute("role", "textbox");
    prompt.setAttribute("aria-multiline", "true");
    prompt.style.userSelect = "text";
    prompt.style.pointerEvents = "auto";
    registerPromptEditor(prompt);
    let promptPlainText = cleanPrompt(promptWidget?.value);
    let promptReadOnly = false;
    let promptComposing = false;
    let pendingPromptSnapshot = null;
    const promptHistory = {
        text_keyframes: { undo: [], redo: [] },
        all_reference: { undo: [], redo: [] },
    };
    const ignoredPromptNode = node => node?.classList?.contains("ghh3-prompt-media-preview") || node?.classList?.contains("ghh3-prompt-caret-sentinel");
    const domText = node => {
        if (!node) return "";
        if (node.nodeType === Node.TEXT_NODE) return node.data;
        if (node.nodeType !== Node.ELEMENT_NODE) return "";
        if (ignoredPromptNode(node)) return "";
        if (node.tagName === "BR") return "\n";
        return [...node.childNodes].map(domText).join("");
    };
    const editorText = () => {
        const value = domText(prompt).replace(/\r/g, "");
        // Chromium may retain a lone BR after deleting all content. It is an
        // editing caret container, not an intentional prompt character.
        return /^\n*$/.test(value) ? "" : value;
    };
    const textOffsetTo = (targetNode, targetOffset) => {
        let result = "";
        let found = false;
        const visit = node => {
            if (found || !node) return;
            if (node === targetNode) {
                if (node.nodeType === Node.TEXT_NODE) result += node.data.slice(0, targetOffset);
                else if (node.nodeType === Node.ELEMENT_NODE) {
                    for (let index = 0; index < Math.min(targetOffset, node.childNodes.length); index++) result += domText(node.childNodes[index]);
                }
                found = true;
                return;
            }
            if (node.nodeType === Node.TEXT_NODE) { result += node.data; return; }
            if (node.nodeType !== Node.ELEMENT_NODE || ignoredPromptNode(node)) return;
            if (node.tagName === "BR") { result += "\n"; return; }
            for (const child of node.childNodes) { visit(child); if (found) break; }
        };
        visit(prompt);
        return result.length;
    };
    const selectionOffsets = () => {
        const selection = window.getSelection();
        if (!selection?.rangeCount || !prompt.contains(selection.anchorNode)) return [promptPlainText.length, promptPlainText.length];
        const anchor = textOffsetTo(selection.anchorNode, selection.anchorOffset);
        const focus = textOffsetTo(selection.focusNode, selection.focusOffset);
        return [Math.min(anchor, focus), Math.max(anchor, focus)];
    };
    const promptSnapshot = () => {
        const [start, end] = selectionOffsets();
        return { text: editorText(), start, end };
    };
    const pushPromptUndo = snapshot => {
        if (!snapshot) return;
        const history = promptHistory[state.mode];
        const last = history.undo[history.undo.length - 1];
        if (!last || last.text !== snapshot.text || last.start !== snapshot.start || last.end !== snapshot.end) {
            history.undo.push(snapshot);
            if (history.undo.length > 300) history.undo.shift();
        }
        history.redo.length = 0;
    };
    const restorePromptSnapshot = snapshot => {
        if (!snapshot) return;
        promptPlainText = snapshot.text;
        renderPromptHighlights();
        prompt.focus();
        setEditorSelection(snapshot.start, snapshot.end);
        promptByMode[state.mode] = prompt.value;
        setPromptWidget(node, prompt.value);
        persistState();
    };
    const stepPromptHistory = redo => {
        const history = promptHistory[state.mode];
        const source = redo ? history.redo : history.undo;
        const target = source.pop();
        if (!target) return;
        const current = promptSnapshot();
        (redo ? history.undo : history.redo).push(current);
        restorePromptSnapshot(target);
    };
    const setEditorSelection = (start, end = start) => {
        const selection = window.getSelection(); if (!selection) return;
        const locate = target => {
            let remaining = Math.max(0, target);
            let location = null;
            const visit = node => {
                if (location || ignoredPromptNode(node)) return;
                if (node.nodeType === Node.TEXT_NODE) {
                    if (remaining <= node.data.length) location = [node, remaining];
                    else remaining -= node.data.length;
                    return;
                }
                if (node.nodeType !== Node.ELEMENT_NODE) return;
                if (node.tagName === "BR") {
                    const parent = node.parentNode, index = [...parent.childNodes].indexOf(node);
                    if (remaining === 0) location = [parent, index];
                    else if (remaining === 1) location = [parent, index + 1];
                    else remaining -= 1;
                    return;
                }
                for (const child of node.childNodes) { visit(child); if (location) return; }
            };
            visit(prompt);
            if (location) return location;
            return [prompt, prompt.childNodes.length];
        };
        const [startNode, startOffset] = locate(start), [endNode, endOffset] = locate(end);
        const range = document.createRange(); range.setStart(startNode, startOffset); range.setEnd(endNode, endOffset);
        selection.removeAllRanges(); selection.addRange(range);
    };
    Object.defineProperties(prompt, {
        value: {
            configurable: true,
            get: () => promptPlainText,
            set: value => { promptPlainText = String(value ?? ""); },
        },
        selectionStart: { configurable: true, get: () => selectionOffsets()[0] },
        selectionEnd: { configurable: true, get: () => selectionOffsets()[1] },
        readOnly: {
            configurable: true,
            get: () => promptReadOnly,
            set: value => { promptReadOnly = !!value; prompt.contentEditable = promptReadOnly ? "false" : "true"; },
        },
        placeholder: {
            configurable: true,
            get: () => prompt.dataset.placeholder || "",
            set: value => { prompt.dataset.placeholder = String(value ?? ""); },
        },
    });
    prompt.setRangeText = (replacement, start, end, selectionMode = "end") => {
        const next = promptPlainText.slice(0, start) + replacement + promptPlainText.slice(end);
        promptPlainText = next;
        renderPromptHighlights();
        const caret = selectionMode === "select" ? [start, start + replacement.length] : [start + replacement.length, start + replacement.length];
        prompt.focus(); setEditorSelection(caret[0], caret[1]);
    };
    prompt.value = promptPlainText;
    prompt.placeholder = t("Prompt:\nClick an uploaded asset to insert its tag, e.g. <picture 1>, <video 1>, or <audio 2>;\nDouble-click a video to insert its audio tag; mute a video at the top-right to exclude its audio from references");
    const legacyPrompt = cleanPrompt(savedState.prompt) || prompt.value;
    const savedPrompts = savedState.prompts && typeof savedState.prompts === "object" ? savedState.prompts : null;
    const savedMode = isImageNode(node) ? "all_reference" : (savedState.mode || widget(node, "main_mode")?.value || "text_keyframes");
    const promptByMode = {
        text_keyframes: savedPrompts && hasOwn(savedPrompts, "text_keyframes")
            ? cleanPrompt(savedPrompts.text_keyframes)
            : (savedMode === "text_keyframes" ? legacyPrompt : ""),
        all_reference: savedPrompts && hasOwn(savedPrompts, "all_reference")
            ? cleanPrompt(savedPrompts.all_reference)
            : (savedMode === "all_reference" ? legacyPrompt : ""),
    };
    let optimizing = false;
    let optimizerRequestId = null;
    let optimizerAbort = null;
    let optimizerTimer = null;
    let optimizerCompleteAudio = null;
    const promptWrap = make("div"); promptWrap.className = "ghh3-prompt-wrap";
    const promptHighlight = make("div"); promptHighlight.className = "ghh3-prompt-highlight";
    const promptHighlightContent = make("div"); promptHighlightContent.className = "ghh3-prompt-highlight-content"; promptHighlight.append(promptHighlightContent);
    const promptVideoThumbnailCache = new Map();
    let resolvePromptMedia = () => null;
    const promptTools = make("div"); promptTools.className = "ghh3-prompt-tools";
    const resetPrompt = make("button", {}, "↻"); resetPrompt.className = "ghh3-prompt-tool ghh3-prompt-reset";
    const elapsedPrompt = make("span"); elapsedPrompt.className = "ghh3-prompt-elapsed";
    const optimizerModelName = make("span"); optimizerModelName.className = "ghh3-optimizer-model";
    const optimizePrompt = make("button", {}, "✦"); optimizePrompt.className = "ghh3-prompt-tool ghh3-optimize-tool";
    const optimizerGear = make("button", {}, "⚙"); optimizerGear.className = "ghh3-prompt-tool";
    promptTools.append(elapsedPrompt, optimizerModelName, resetPrompt, optimizePrompt, optimizerGear); promptWrap.append(promptTools, promptHighlight, prompt);
    const syncPromptHighlightGeometry = () => {
        promptHighlightContent.style.width = `${prompt.clientWidth}px`;
    };
    const requestPromptVideoThumbnail = name => {
        if (!name) return null;
        const cached = promptVideoThumbnailCache.get(name);
        if (typeof cached === "string") return cached;
        if (cached) return null;
        const pending = new Promise(resolve => {
            const video = document.createElement("video");
            video.muted = true; video.playsInline = true; video.preload = "auto"; video.crossOrigin = "anonymous";
            const finish = value => { video.removeAttribute("src"); video.load(); resolve(value); };
            const capture = () => {
                try {
                    const canvas = document.createElement("canvas"); canvas.width = 64; canvas.height = 64;
                    const context = canvas.getContext("2d");
                    const sourceRatio = video.videoWidth / Math.max(1, video.videoHeight);
                    let sx = 0, sy = 0, sw = video.videoWidth, sh = video.videoHeight;
                    if (sourceRatio > 1) { sw = video.videoHeight; sx = (video.videoWidth - sw) / 2; }
                    else { sh = video.videoWidth; sy = (video.videoHeight - sh) / 2; }
                    context.drawImage(video, sx, sy, sw, sh, 0, 0, 64, 64);
                    finish(canvas.toDataURL("image/jpeg", .68));
                } catch { finish(""); }
            };
            video.onloadeddata = () => {
                if (video.duration > .04 && video.currentTime < .01) {
                    video.onseeked = capture;
                    try { video.currentTime = Math.min(.05, video.duration / 2); } catch { capture(); }
                } else capture();
            };
            video.onerror = () => finish("");
            video.src = fileUrl(name);
        });
        promptVideoThumbnailCache.set(name, pending);
        pending.then(value => {
            promptVideoThumbnailCache.set(name, value || "");
            renderPromptHighlights();
        });
        return null;
    };
    const promptMediaMatches = source => {
        const pattern = /<\s*(Picture|Image|Video|Audio|图片|图像|图|视频|音频)\s*#?\s*(\d+)\s*>|(?<![\w<])(Picture|Image|Video|Audio)\s*#?\s*(\d+)\b(?!\s*>)|(图片|图像|图|视频|音频)\s*#?\s*(\d+)/gi;
        const matches = [];
        let item;
        while ((item = pattern.exec(source))) {
            const label = item[1] || item[3] || item[5] || "";
            const rawType = label.toLowerCase();
            const type = ["picture", "image", "图片", "图像", "图"].includes(rawType) ? "picture"
                : ["video", "视频"].includes(rawType) ? "video"
                : "audio";
            const ordinal = Number(item[2] || item[4] || item[6]);
            // H3 media ordinals start at 1. Excluding zero also prevents time
            // phrases such as “视频0.00秒” from decorating “视频0” as a tag.
            if (ordinal >= 1) matches.push({ index: item.index, raw: item[0], type, ordinal });
            if (!item[0].length) pattern.lastIndex++;
        }
        return matches;
    };
    const promptTagMatches = source => {
        const mediaMatches = promptMediaMatches(source);
        const overlapsMedia = (start, end) => mediaMatches.some(item =>
            start < item.index + item.raw.length && end > item.index
        );
        const matches = [];
        const collect = pattern => {
            let item;
            while ((item = pattern.exec(source))) {
                const start = item.index, end = start + item[0].length;
                if (!overlapsMedia(start, end)) matches.push({ index: start, end, raw: item[0], kind: "tag" });
                if (!item[0].length) pattern.lastIndex++;
            }
        };
        // Non-media H3 tags must retain their explicit angle/square brackets.
        // This covers subjects, shots, scenes, dialogue/language markers and
        // official compound task tags without styling ordinary prose.
        collect(/<\/?[A-Za-z\u4e00-\u9fff][^<>\r\n]{0,80}>/g);
        collect(/\[[A-Za-z\u4e00-\u9fff][^\[\]\r\n]{0,80}\]/g);
        collect(/(?<![A-Za-z0-9_])\(S(?:[1-9]|1\d|20)\)(?![A-Za-z0-9_])/gi);
        return matches.sort((a, b) => a.index - b.index || b.end - a.end);
    };
    const promptDecorations = source => {
        const decorations = promptMediaMatches(source).map(item => ({
            ...item, end: item.index + item.raw.length, kind: "media",
        }));
        decorations.push(...promptTagMatches(source));
        const sectionPattern = /^(?:subject_definitions|integrated_multimodal_description|summary|retention_analysis|detailed_description|overall_soundscape|non_diegetic_music)\s*[:：]/gim;
        let section;
        while ((section = sectionPattern.exec(source))) {
            decorations.push({ index: section.index, end: section.index + section[0].length, raw: section[0], kind: "section" });
            if (!section[0].length) sectionPattern.lastIndex++;
        }
        const dialoguePattern = /<d>\s*\[[^\]\r\n]+\]([\s\S]*?)<\/d>/gi;
        let item;
        while ((item = dialoguePattern.exec(source))) {
            const body = item[1] || "";
            const index = item.index + item[0].indexOf(body);
            if (body) decorations.push({ index, end: index + body.length, raw: body, kind: "dialogue" });
            if (!item[0].length) dialoguePattern.lastIndex++;
        }
        const priority = { media: 4, tag: 3, section: 2, dialogue: 1 };
        return decorations.sort((a, b) => a.index - b.index || priority[b.kind] - priority[a.kind] || b.end - a.end);
    };
    const renderPromptHighlights = () => {
        const source = String(prompt.value || "");
        const keepFocus = document.activeElement === prompt || prompt.dataset.ghh3Editing === "1";
        const restoreSelection = keepFocus ? selectionOffsets() : null;
        prompt.replaceChildren();
        const appendPlain = text => {
            const parts = text.split("\n");
            parts.forEach((part, index) => {
                if (part) prompt.append(document.createTextNode(part));
                if (index < parts.length - 1) prompt.append(document.createElement("br"));
            });
        };
        let cursor = 0;
        for (const decoration of promptDecorations(source)) {
            if (decoration.index < cursor) continue;
            if (decoration.index > cursor) appendPlain(source.slice(cursor, decoration.index));
            if (decoration.kind === "dialogue") {
                const mark = make("mark"); mark.textContent = decoration.raw; prompt.append(mark);
                cursor = decoration.end;
                continue;
            }
            if (decoration.kind === "section") {
                const section = make("span"); section.className = "ghh3-prompt-section"; section.textContent = decoration.raw;
                prompt.append(section);
                cursor = decoration.end;
                continue;
            }
            if (decoration.kind === "tag") {
                const tag = make("span"); tag.className = "ghh3-prompt-tag"; tag.textContent = decoration.raw;
                prompt.append(tag);
                cursor = decoration.end;
                continue;
            }
            const { type, ordinal } = decoration;
            const token = make("span"); token.className = "ghh3-prompt-media-token";
            const mediaEntry = resolvePromptMedia(type, ordinal);
            token.dataset.ghh3MediaSignature = `${type}:${ordinal}:${mediaEntry?.name || ""}`;
            if (mediaEntry) {
                let preview;
                if (type === "audio") {
                    preview = make("span"); preview.className = "ghh3-prompt-media-preview ghh3-prompt-audio-preview";
                } else {
                    preview = make("img"); preview.className = "ghh3-prompt-media-preview";
                    if (type === "video") {
                        const thumbnail = requestPromptVideoThumbnail(mediaEntry?.name);
                        if (thumbnail) preview.src = thumbnail;
                    } else if (mediaEntry?.name) preview.src = fileUrl(mediaEntry.name);
                }
                preview.contentEditable = "false";
                token.appendChild(preview);
            }
            const tag = make("span");
            tag.className = `ghh3-prompt-tag ghh3-prompt-tag-${type}`;
            tag.textContent = decoration.raw;
            token.appendChild(tag);
            prompt.appendChild(token);
            cursor = decoration.end;
        }
        if (cursor < source.length) appendPlain(source.slice(cursor));
        // A contenteditable ending in one BR has inconsistent caret behaviour
        // across Chromium builds: some place the caret visually before it and
        // swallow the first Enter.  A non-data trailing BR gives the native
        // caret a stable empty line without becoming part of the prompt text.
        if (source.endsWith("\n")) {
            const sentinel = document.createElement("br");
            sentinel.className = "ghh3-prompt-caret-sentinel";
            sentinel.setAttribute("aria-hidden", "true");
            prompt.appendChild(sentinel);
        }
        prompt.classList.toggle("ghh3-prompt-empty", !source);
        if (restoreSelection) {
            if (document.activeElement !== prompt) prompt.focus({ preventScroll: true });
            setEditorSelection(restoreSelection[0], restoreSelection[1]);
        }
    };
    const promptDecorationsOutOfSync = source => {
        const expectedMedia = promptMediaMatches(source).map(item => {
            const entry = resolvePromptMedia(item.type, item.ordinal);
            return { raw: item.raw, signature: `${item.type}:${item.ordinal}:${entry?.name || ""}` };
        });
        const renderedMedia = [...prompt.querySelectorAll(".ghh3-prompt-media-token")].map(item => ({
            raw: domText(item),
            signature: item.dataset.ghh3MediaSignature || "",
        }));
        if (expectedMedia.length !== renderedMedia.length || expectedMedia.some((item, index) =>
            item.raw !== renderedMedia[index]?.raw || item.signature !== renderedMedia[index]?.signature
        )) return true;
        const expectedTags = promptTagMatches(source).map(item => item.raw);
        const renderedTags = [...prompt.querySelectorAll(".ghh3-prompt-tag")]
            .filter(item => !item.closest(".ghh3-prompt-media-token"))
            .map(item => domText(item));
        if (expectedTags.length !== renderedTags.length || expectedTags.some((item, index) => item !== renderedTags[index])) return true;
        const expectedSections = [...source.matchAll(/^(?:subject_definitions|integrated_multimodal_description|summary|retention_analysis|detailed_description|overall_soundscape|non_diegetic_music)\s*[:：]/gim)].map(item => item[0]);
        const renderedSections = [...prompt.querySelectorAll(".ghh3-prompt-section")].map(item => domText(item));
        if (expectedSections.length !== renderedSections.length || expectedSections.some((item, index) => item !== renderedSections[index])) return true;
        const expectedDialogue = [...source.matchAll(/<d>\s*\[[^\]\r\n]+\]([\s\S]*?)<\/d>/gi)].map(item => item[1] || "");
        const renderedDialogue = [...prompt.querySelectorAll("mark")].map(item => domText(item));
        return expectedDialogue.length !== renderedDialogue.length || expectedDialogue.some((item, index) => item !== renderedDialogue[index]);
    };
    const promptHighlightResizeObserver = new ResizeObserver(() => {
        syncPromptHighlightGeometry();
    });
    promptHighlightResizeObserver.observe(prompt);
    renderPromptHighlights();
    if (optimizerBefore != null) resetPrompt.classList.add("visible");
    const configuredOptimizerName = () => {
        if (!optimizerSettings) return "";
        const rawName = String(optimizerSettings.model || "").trim().split("/").pop();
        const name = rawName
            .replace(/^gpt(?=[-_.\d])/i, "GPT")
            .replace(/^grok(?=[-_.\d])/i, "Grok")
            .replace(/^gemini(?=[-_.\d])/i, "Gemini")
            .replace(/^qwen(?=[-_.\d])/i, "Qwen")
            .replace(/^claude(?=[-_.\d])/i, "Claude")
            .replace(/^deepseek(?=[-_.\d])/i, "DeepSeek")
            .replace(/^doubao(?=[-_.\d])/i, "Doubao")
            .replace(/^minimax(?=[-_.\d])/i, "MiniMax");
        const providerName = ({
            openai: "OpenAI", gemini: "Google Gemini",
            openrouter: "OpenRouter", dashscope: "阿里云百炼", siliconflow: "SiliconFlow",
            assistant: "提示词小助手", custom: "API",
        })[optimizerSettings.provider] || "API";
        return name ? `${providerName}: ${name}` : "";
    };
    const refreshOptimizerName = () => {
        const text = configuredOptimizerName();
        optimizerModelName.textContent = text;
        optimizerModelName.removeAttribute("title");
    };
    refreshOptimizerName();
    let wheelBoundaryDirection = 0;
    let wheelBoundaryUntil = 0;
    let wheelBoundaryReleased = false;
    const advanced = make("details"); advanced.className = "ghh3-advanced";
    const advancedSummary = make("summary", { cursor: "pointer", color: "#a9bac8", padding: "7px 16px 8px", minHeight: "20px", lineHeight: "20px", boxSizing: "border-box" }, t("Advanced options"));
    advanced.appendChild(advancedSummary);
    const advancedBody = make("div", { display: "grid", gap: "5px", padding: "5px 16px 8px" }); advancedBody.className = "ghh3-advanced-body";
    advanced.appendChild(advancedBody);
    // 图片节点没有音频/驱动/参考缩放/二采这些设置项，整块「高级选项」不显示
    if (isImageNode(node)) advanced.style.display = "none";
function nodeColorToCss(value) {
        if (typeof value === "string" && value.trim()) return value.trim();
        if (Array.isArray(value) && value.length >= 3) {
            const values = value.slice(0, 4).map(Number);
            if (values.slice(0, 3).every(Number.isFinite)) {
                const normalized = values.slice(0, 3).every(v => v >= 0 && v <= 1);
                const rgb = values.slice(0, 3).map(v => Math.max(0, Math.min(255, Math.round(normalized ? v * 255 : v))));
                const alpha = Number.isFinite(values[3]) ? Math.max(0, Math.min(1, values[3])) : 1;
                return `rgba(${rgb.join(",")},${alpha})`;
            }
        }
        if (Number.isFinite(value)) {
            const hex = Math.max(0, Math.min(0xffffff, Math.trunc(value))).toString(16).padStart(6, "0");
            return `#${hex}`;
        }
        return "";
    }
    function advancedBackgroundColor() {
        // W4：高级选项已是左栏静态分节，浅色节点上跟节点色会把灰字洗到看不清——固定深色
        return "#141f2a";
    }
    function syncAdvancedBackground(force = false) {
        const color = advancedBackgroundColor();
        if (!force && color === root.dataset.ghh3NodeBg) return;
        root.dataset.ghh3NodeBg = color;
        root.style.setProperty("--ghh3-node-bg", color);
        advanced.style.setProperty("background-color", color, "important");
        advancedSummary.style.setProperty("background-color", color, "important");
        advancedBody.style.setProperty("background-color", color, "important");
    }
    syncAdvancedBackground(true);
    const advancedLabels = new Map();
    const advancedRows = new Map();
    const panelSyncControls = [];
    const addAdvanced = (name, label, control) => { const row = make("div"); row.className = "ghh3-advanced-row"; const labelEl = make("label", {}, label); labelEl.dataset.ghh3Translation = label; row.appendChild(labelEl); row.appendChild(control); advancedBody.appendChild(row); advancedLabels.set(name, labelEl); advancedRows.set(name, row); };
    const localizedSelects = [];
    let upscalePreviewSync = null;
    const select = (name, values) => {
        const s = document.createElement("select"); s.className = "ghh3-control";
        const syncOptions = () => {
            const current = s.value || widget(node, name)?.value || values[0];
            s.replaceChildren(...values.map(v => new Option(t(v), v)));
            s.value = values.includes(current) ? current : values[0];
        };
        syncOptions();
        s.onchange = () => setWidget(node, name, s.value);
        s._ghH3SyncOptions = syncOptions;
        panelSyncControls.push(() => { const v = widget(node, name)?.value; if (values.includes(v)) s.value = v; });
        localizedSelects.push(s);
        return s;
    };
    const number = (name, step, min, max) => { const wrap = make("div"); wrap.className = "ghh3-number"; const left = make("button", {}, "◀"); const n = document.createElement("input"); n.type = "number"; n.step = step; n.min = min; n.max = max; const raw = Number(widget(node, name)?.value); n.value = Number.isFinite(raw) ? raw : min; const right = make("button", {}, "▶"); const update = value => { const numeric = Number(value); const next = Math.max(Number(min), Math.min(Number(max), Number.isFinite(numeric) ? numeric : Number(min))); n.value = Number.isInteger(next) ? next : next.toFixed(2).replace(/0+$/, "").replace(/\.$/, ""); setWidget(node, name, next); }; left.onclick = () => update(Number(n.value || min) - Number(step)); right.onclick = () => update(Number(n.value || min) + Number(step)); n.onchange = () => update(n.value); n.oninput = () => { if (n.value !== "" && Number.isFinite(Number(n.value))) update(n.value); }; n.onkeydown = (e) => { if (e.key === "Enter") { update(n.value); n.blur(); } }; panelSyncControls.push(() => { const v = Number(widget(node, name)?.value); if (Number.isFinite(v)) n.value = Number.isInteger(v) ? v : v.toFixed(2).replace(/0+$/, "").replace(/\.$/, ""); }); wrap.append(left, n, right); return wrap; };
    const check = (name) => { const label = make("label"); label.className = "ghh3-toggle"; const c = document.createElement("input"); c.type = "checkbox"; c.checked = !!widget(node, name)?.value; const track = make("span"); c.onchange = () => setWidget(node, name, c.checked); label.append(c, track); return label; };
    addAdvanced("audio_mode", t("Audio mode"), select("audio_mode", ["native", "lock_source", "reference_only", "remix_source"]));
    const audioStrengthControl = number("audio_denoise_strength", "0.05", "0", "1");
    addAdvanced("audio_denoise_strength", t("Audio redraw strength"), audioStrengthControl);
    const driveAudioOrdinalControl = document.createElement("select");
    driveAudioOrdinalControl.className = "ghh3-control";
    addAdvanced("drive_audio_ordinal", t("Drive audio"), driveAudioOrdinalControl);
    addAdvanced("ref_image_size", t("Reference image model"), select("ref_image_size", ["match", "max"]));
    addAdvanced("ref_image_scale", t("Reference image zoom"), number("ref_image_scale", "0.1", "1.0", "5.0"));
    // Second-stage sizing. The aspect always follows the first stage, so only
    // the target budget is exposed; the upscale node downstream reads the
    // emitted width/height. Disabling the second pass is done by bypassing
    // that branch, not by a switch here.
    // 范围对齐后端 schema：upscale_megapixels = 0.9–16（原来写 0.1–10，
    // 既能设出后端不接受的 0.1，又够不到 16，恢复时却按 16 钳制）
    const upscaleMpControl = number("upscale_megapixels", "0.1", "0.9", "16");
    addAdvanced("upscale_megapixels", t("Upscale megapixels"), upscaleMpControl);
    addAdvanced("upscale_size_preview", t("Upscale size"), (() => {
        const out = make("span", {}, "");
        out.className = "ghh3-hint";
        const sync = () => {
            const mp = Number(widget(node, "upscale_megapixels")?.value || 2);
            const aspect = widget(node, "aspect")?.value || "16:9";
            // Mirrors the node's own ASPECTS table. "adaptive" is derived from
            // the reference image, which the frontend cannot see, so it is
            // reported as such rather than guessed at.
            const ratios = {
                "16:9": 16 / 9, "9:16": 9 / 16, "3:2": 3 / 2, "2:3": 2 / 3,
                "4:3": 4 / 3, "3:4": 3 / 4, "1:1": 1, "21:9": 21 / 9,
            };
            const r = ratios[aspect] || (aspect === "adaptive" ? null : 16 / 9);
            // Mirrors the node's guard: the second stage only ever enlarges.
            const first = Number(widget(node, "megapixels")?.value || 0);
            if (mp < first) {
                out.textContent = t("must not be below the first-stage megapixels");
                out.classList.add("ghh3-warn");
                return;
            }
            out.classList.remove("ghh3-warn");
            if (r === null) { out.textContent = t("follows the reference image"); return; }
            const area = Math.max(0.05, mp) * 1024 * 1024;
            const rd = v => Math.max(32, Math.round(v / 32) * 32);
            out.textContent = `${rd(Math.sqrt(area * r))} x ${rd(Math.sqrt(area / r))}`;
        };
        sync();
        out._ghH3Sync = sync;
        upscalePreviewSync = sync;
        return out;
    })());
    /* BlackRinRemake w4-rail v1 */
    // ===== 左配置栏内容：MEDIA(上) → 尺寸(宽高比/一采/二采) → 模型开关(弹小窗) =====
    const railHead = (title, cnt) => {
        const hd = make("div"); hd.className = "ghh3-rail-hd";
        const tEl = make("span", {}, title); tEl.className = "t";
        const ln = make("span"); ln.className = "ln";
        const c = make("span", {}, cnt); c.className = "cnt";
        hd.append(tEl, ln, c);
        return hd;
    };
    // 标签在上的紧凑字段行（复用 ghh3-advanced-row 结构，进左栏后由 CSS 转竖排）
    const railField = (key, control) => {
        const row = make("div"); row.className = "ghh3-advanced-row";
        const lab = make("label", {}, t(key)); lab.dataset.ghh3Translation = key;
        lab.title = t(key);   // 窄列里标签会被省略号截断，悬停给全称
        row.append(lab, control);
        advancedLabels.set(lab, lab);
        return row;
    };
    // MEDIA 节头（计数由 render() 每次重建素材框时刷新）
    const railMediaHd = railHead(t("Media"), "");
    railMediaCount = railMediaHd.querySelector(".cnt");
    railMediaSec.appendChild(railMediaHd);
    // 尺寸节：宽高比下拉 + 一采步进器；「二采/二采尺寸」两行从高级选项搬进这一栏
    const railSizeHd = railHead(t("Size"), "");
    const railSizeGrid = make("div"); railSizeGrid.className = "ghh3-rail-size";
    const aspectSel = document.createElement("select");
    aspectSel.className = "ghh3-control";
    aspectSel.replaceChildren(...ASPECT_INTERNAL_VALUES.map(v => new Option(aspectOptionLabel(v), v)));
    {
        const aspectWidget = widget(node, "aspect");
        aspectSel.value = ASPECT_INTERNAL_VALUES.includes(aspectInternalValue(aspectWidget?.value))
            ? aspectInternalValue(aspectWidget.value) : "adaptive";
        aspectSel.onchange = () => {
            const aspectWidget = widget(node, "aspect");
            if (!aspectWidget) return;
            aspectWidget.value = aspectSel.value;
            aspectWidget._ghH3AspectInternalValue = aspectSel.value;
            aspectWidget.callback?.call(aspectWidget, aspectSel.value);
        };
    }
    railAspectSel = aspectSel;
    // 图片节点没有二采：百万像素范围跟后端 schema（0.9–16），标签也不带「一采」
    const railMpCtl = isImageNode(node) ? number("megapixels", "0.1", "0.9", "16.0") : number("megapixels", "0.1", "0.1", "2.0");
    railMpInput = railMpCtl.querySelector("input");
    const upscaleRow = advancedRows.get("upscale_megapixels");
    const upscalePreviewRow = advancedRows.get("upscale_size_preview");
    railSizeGrid.append(
        railField("Aspect ratio", aspectSel),
        railField(isImageNode(node) ? "Megapixels" : "First-stage megapixels", railMpCtl),
    );
    // 图片节点专属第三列：参考图短边（原生行已隐藏，这里镜像 widget）
    if (isImageNode(node)) {
        const rsW = widget(node, "ref_short_edge");
        const rsSel = document.createElement("select");
        rsSel.className = "ghh3-control";
        const rsValues = Array.isArray(rsW?.options?.values) ? rsW.options.values.map(String) : ["1024", "736", "480"];
        rsSel.replaceChildren(...rsValues.map(v => new Option(v, v)));
        if (rsW && rsValues.includes(String(rsW.value))) rsSel.value = String(rsW.value);
        rsSel.onchange = () => setWidget(node, "ref_short_edge", rsSel.value);
        railSizeGrid.appendChild(railField("Ref short edge", rsSel));
    }
    // 这两行原来在高级选项里、且被 updateAdvancedVisibility 的白名单一直藏着；
    // 搬进尺寸栏后从 map 里摘掉，免得白名单再把它们藏回去。
    // W4/文档：二采与宽高比、一采同排三列；只有「二采尺寸」读数行占满整行。
    if (upscaleRow) railSizeGrid.appendChild(upscaleRow);
    if (upscalePreviewRow) { upscalePreviewRow.classList.add("ghh3-rail-wide"); railSizeGrid.appendChild(upscalePreviewRow); }
    advancedRows.delete("upscale_megapixels");
    advancedRows.delete("upscale_size_preview");
    if (isImageNode(node)) {
        // 图片节点没有二采概念（整块高级选项都不显示），这两行也收掉
        if (upscaleRow) upscaleRow.style.display = "none";
        if (upscalePreviewRow) upscalePreviewRow.style.display = "none";
    }
    railSizeSec.append(railSizeHd, railSizeGrid);
    // （图片节点没有视频/音频 VAE，列表跟着节点走）
    const modelFields = isImageNode(node)
        ? [["unet_name", "Main model"], ["clip_name", "Text encoder"], ["vae_name", "Image VAE"]]
        : [["unet_name", "Main model"], ["clip_name", "Text encoder"], ["video_vae_name", "Video VAE"], ["audio_vae_name", "Audio VAE"], ["ref_video_vae_name", "Video reference encode"]];
    const modelsHd = railHead(t("Models"), String(modelFields.length));
    const modelSw = make("div"); modelSw.className = "ghh3-models-sw"; modelSwatchEl = modelSw;
    {
        const track = make("span"); track.className = "m-sw";
        const label = make("span", {}, t("Models")); label.className = "t";
        modelSummaryEl = make("span"); modelSummaryEl.className = "cur";
        modelSw.append(track, label, modelSummaryEl);
    }
    modelPopEl = make("div"); modelPopEl.className = "ghh3-mpop"; modelPopEl.style.position = "fixed"; modelPopEl.style.zIndex = "10060";
    {
        const ttl = make("div"); ttl.className = "ttl";
        ttl.append(document.createTextNode(`⚙ ${t("Model selection")} · ${modelFields.length}`));
        const x = make("span", {}, "✕"); x.className = "x";
        ttl.appendChild(x);
        modelPopEl.appendChild(ttl);
        for (const [name, key] of modelFields) {
            const modelWidget = widget(node, name);
            const sel = document.createElement("select");
            sel.className = "ghh3-control";
            const values = Array.isArray(modelWidget?.options?.values) ? modelWidget.options.values.map(String) : [];
            sel.replaceChildren(...values.map(v => new Option(
                (name === "ref_video_vae_name" && v === "(关闭)") ? t("Off (full Video VAE)") : (name === "ref_video_vae_name" && v === "TAEH3") ? t("TAEH3 (built-in)") : v, v)));
            if (modelWidget && values.length) {
                const raw = String(modelWidget.value ?? "");
                let next = values.includes(raw) ? raw : values[0];
                // 2026-12-22 璃柚：老工作流里这槽存过文件名（taeh3_full.safetensors / 旧布尔）→ 收敛到合法项
                if (!values.includes(raw) && name === "ref_video_vae_name" && raw.toLowerCase().includes("taeh3")) next = "TAEH3";
                sel.value = next;
                if (next !== raw) setWidget(node, name, next);
            }
            sel.onchange = () => {
                setWidget(node, name, sel.value);
                const summary = String(widget(node, "unet_name")?.value || widget(node, "clip_name")?.value || "") || "—";
                modelSummaryEl.textContent = summary;
            };
            modelSelectSync.push({ sel, name });
            modelPopEl.appendChild(railField(key, sel));
        }
    }
    const placeModelPop = () => {
        if (!modelPopEl || !modelSwatchEl) return;
        // 2026-12-22 璃柚：浮层挂 document.body + position:fixed（挂 root 会被节点容器裁掉），
        // 用视口坐标定位：优先开在开关左侧（向节点外），左边放不下就贴右侧，再不行贴下方；全程夹在视口内。
        const popW = modelPopEl.offsetWidth || 280;
        const popH = modelPopEl.offsetHeight || 300;
        const r = modelSwatchEl.getBoundingClientRect();
        const vw = window.innerWidth, vh = window.innerHeight;
        let left = r.left - popW - 8;
        if (left < 4) left = r.right + 8;
        if (left + popW > vw - 4) left = Math.max(4, vw - popW - 4);
        let top = r.top - 10;
        if (top + popH > vh - 4) top = Math.max(4, vh - popH - 4);
        top = Math.max(4, top);
        modelPopEl.style.left = left + "px";
        modelPopEl.style.top = top + "px";
    };
    modelSw.onclick = () => {
        const open = !modelPopEl.classList.contains("open");
        modelPopEl.classList.toggle("open", open);
        modelSw.classList.toggle("on", open);
        if (open) placeModelPop();
        persistState();
    };
    modelPopEl.querySelector(".x").onclick = () => {
        modelPopEl.classList.remove("open");
        modelSw.classList.remove("on");
        persistState();
    };
    railModelsSec.append(modelsHd, modelSw);
    document.body.appendChild(modelPopEl);   // 2026-12-22 璃柚：挂 body（position:fixed）否则被节点容器裁掉
    {
        const summary = String(widget(node, "unet_name")?.value || widget(node, "clip_name")?.value || "") || "—";
        modelSummaryEl.textContent = summary;
        if (savedState.modelsOpen) {
            modelPopEl.classList.add("open");
            modelSw.classList.add("on");
            requestAnimationFrame(placeModelPop);
        }
    }
    const audioModeWidget = widget(node, "audio_mode");
    const audioModeByMode = savedState.audioModeByMode && typeof savedState.audioModeByMode === "object"
        ? { ...savedState.audioModeByMode } : {};
    const audioModeAutoByMode = savedState.audioModeAutoByMode && typeof savedState.audioModeAutoByMode === "object"
        ? { ...savedState.audioModeAutoByMode } : {};
    for (const mode of ["text_keyframes", "all_reference"]) {
        if (audioModeByMode[mode] != null && audioModeAutoByMode[mode] == null) {
            audioModeAutoByMode[mode] = false;
        }
    }
    let audioStrengthManual = false;
    const driveAudioEntries = () => {
        const videos = [...media.entries()]
            .filter(([slot, entry]) => entry?.kind === "video" && !entry.muted)
            .sort((a, b) => a[0].localeCompare(b[0]));
        const audios = [...media.entries()]
            .filter(([slot, entry]) => entry?.kind === "audio" && slot !== "hybrid_audio")
            .sort((a, b) => a[0].localeCompare(b[0]));
        return [
            ...videos.map(([slot, entry], index) => ({ ordinal: index + 1, name: entry.name, slot, entry })),
            ...audios.map(([slot, entry], index) => ({ ordinal: videos.length + index + 1, name: entry.name, slot, entry })),
        ];
    };
    const captureDriveAudioSelection = () => {
        const ordinal = Number(widget(node, "drive_audio_ordinal")?.value || 0);
        const selected = ordinal > 0 ? driveAudioEntries().find(item => item.ordinal === ordinal) : null;
        return {
            ordinal,
            entry: selected?.entry || null,
            slot: selected?.slot || null,
        };
    };
    const restoreDriveAudioSelection = (selection, preserveReplacementSlot = false) => {
        const entries = driveAudioEntries();
        const selected = selection?.ordinal > 0
            ? entries.find(item => item.entry === selection.entry)
                || (preserveReplacementSlot ? entries.find(item => item.slot === selection.slot) : null)
            : null;
        const ordinal = selected?.ordinal || 0;
        setWidget(node, "drive_audio_ordinal", ordinal);
        driveAudioOrdinalControl.value = String(ordinal);
        return ordinal;
    };
    const allReferenceAudioCount = () => driveAudioEntries().length;
    const selectFirstDriveAudioForOriginalMode = () => {
        if (state.mode !== "all_reference") return 0;
        if ((widget(node, "audio_mode")?.value || "native") !== "lock_source") return 0;
        const current = Number(widget(node, "drive_audio_ordinal")?.value || 0);
        if (current > 0) return current;
        const first = driveAudioEntries()[0];
        if (!first) return 0;
        setWidget(node, "drive_audio_ordinal", first.ordinal);
        driveAudioOrdinalControl.value = String(first.ordinal);
        return first.ordinal;
    };
    const hasModeAudio = () => state.mode === "text_keyframes"
        ? media.has("hybrid_audio")
        : allReferenceAudioCount() > 0 && Number(widget(node, "drive_audio_ordinal")?.value || 0) > 0;
    const syncAudioModeDefault = () => {
        const mode = state.mode;
        if (audioModeAutoByMode[mode] !== false) {
            if (mode === "all_reference") {
                const count = allReferenceAudioCount();
                audioModeByMode[mode] = count === 0
                    ? "native"
                    : count === 1 ? "lock_source" : "reference_only";
                const driveOrdinal = count === 0 ? 0 : 1;
                setWidget(node, "drive_audio_ordinal", driveOrdinal);
                driveAudioOrdinalControl.value = String(driveOrdinal);
            } else {
                audioModeByMode[mode] = hasModeAudio() ? "lock_source" : "native";
            }
        }
        setWidget(node, "audio_mode", audioModeByMode[mode] || "native");
        const control = advancedRows.get("audio_mode")?.querySelector("select");
        if (control) control.value = widget(node, "audio_mode")?.value;
        // Original-audio output requires a drive track. If the mode was
        // entered manually or automatically while "None" was selected, use
        // Audio 1 as the initial choice without locking the selector; users
        // can still choose any other available drive audio afterwards.
        selectFirstDriveAudioForOriginalMode();
        if (!audioStrengthManual) {
            const modeValue = widget(node, "audio_mode")?.value || "native";
            const strength = modeValue === "lock_source" ? 0 : 1;
            setWidget(node, "audio_denoise_strength", strength);
            const input = audioStrengthControl.querySelector("input");
            if (input) input.value = strength;
        }
    };
    const syncAudioModeAfterMediaChange = (slot, previousAudioCount = null) => {
        const affectsAudio = state.mode === "text_keyframes"
            ? slot === "hybrid_audio"
            : slot?.startsWith("ref_audio_") || slot?.startsWith("ref_video_");
        if (!affectsAudio) return;
        if (
            state.mode === "all_reference"
            && previousAudioCount != null
            && previousAudioCount === allReferenceAudioCount()
        ) return;
        const before = Number(previousAudioCount ?? 0);
        const after = state.mode === "text_keyframes"
            ? (media.has("hybrid_audio") ? 1 : 0)
            : allReferenceAudioCount();
        if (after === 0) {
            audioModeAutoByMode[state.mode] = true;
            audioModeByMode[state.mode] = "native";
            syncAudioModeDefault();
            return;
        }
        // Only the first transition from no reference audio to audio present
        // gets the automatic original-audio selection. Subsequent uploads,
        // replacements, and workflow redraws preserve the user's choice.
        if (before === 0 && after > 0) {
            audioModeAutoByMode[state.mode] = true;
            syncAudioModeDefault();
        }
    };
    const updateAdvancedVisibility = (preserveAudioSettings = false) => {
        if (state.mode === "all_reference") {
            const count = allReferenceAudioCount();
            const current = Number(widget(node, "drive_audio_ordinal")?.value || 0);
            const entries = driveAudioEntries();
            const next = count === 0 || current === 0 ? 0 : entries.some(entry => entry.ordinal === current) ? current : 1;
            setWidget(node, "drive_audio_ordinal", next);
            driveAudioOrdinalControl.replaceChildren(
                new Option(t("None"), "0"),
                ...entries.slice(0, 6).map(entry => new Option(`<audio ${entry.ordinal}>${entry.name}`, String(entry.ordinal))),
            );
            driveAudioOrdinalControl.value = String(next);
        }
        const visible = state.mode === "text_keyframes"
            ? ["audio_mode", "audio_denoise_strength", "ref_image_size", "ref_image_scale"]
            : ["audio_mode", "audio_denoise_strength", "ref_image_size", "ref_image_scale", "drive_audio_ordinal"];
        for (const [name, row] of advancedRows) {
            const isVisible = visible.includes(name);
            row.hidden = !isVisible;
            row.style.display = isVisible ? "grid" : "none";
        }
        if (!preserveAudioSettings) syncAudioModeDefault();
    };
    advancedRows.get("audio_mode")?.querySelector("select")?.addEventListener("change", event => {
        audioModeByMode[state.mode] = event.target.value;
        audioModeAutoByMode[state.mode] = false;
        audioStrengthManual = false;
        syncAudioModeDefault();
    });
    audioStrengthControl.querySelector("input")?.addEventListener("input", () => { audioStrengthManual = true; });
    driveAudioOrdinalControl.addEventListener("change", () => {
        setWidget(node, "drive_audio_ordinal", Number(driveAudioOrdinalControl.value || 0));
        if (state.mode === "all_reference" && Number(driveAudioOrdinalControl.value || 0) === 0) {
            audioModeAutoByMode[state.mode] = true;
            audioModeByMode[state.mode] = "native";
            setWidget(node, "audio_mode", "native");
            const control = advancedRows.get("audio_mode")?.querySelector("select");
            if (control) control.value = "native";
            return;
        }
        if (audioModeAutoByMode[state.mode] !== false) syncAudioModeDefault();
    });
    function applyLocale() {
        taskStatus.textContent = `${resolvedTaskType()} · ${taskLabel(resolvedTaskType())}`;
        modeText.textContent = t(isImageNode(node) ? "文生图" : "First/last frames / Text-to-video");
        modeRef.textContent = t(isImageNode(node) ? "图生图 / 参考" : "All-purpose reference");
        prompt.placeholder = t("Prompt:\nClick an uploaded asset to insert its tag, e.g. <picture 1>, <video 1>, or <audio 2>;\nDouble-click a video to insert its audio tag; mute a video at the top-right to exclude its audio from references");
        advancedSummary.textContent = t("Advanced options");
        for (const label of advancedLabels.values()) label.textContent = t(label.dataset.ghh3Translation);
        localizedSelects.forEach(control => control._ghH3SyncOptions?.());
        updateAdvancedVisibility();
        render();
    }
    // Read locale at node initialization. A storage event can still refresh
    // the UI after a real settings change, but no periodic polling is needed.
    window.addEventListener("storage", applyLocale);
    advanced.addEventListener("toggle", () => { persistState(); });
    // W4：编辑器进提示词卡（eCard），高级选项进左配置栏
    eCard.appendChild(promptWrap);
    rail.appendChild(advanced);
    // ===== 多段提示词组时间条（分组写提示词，配合 ✨ BlackRin 多段采样）=====
    // 点击组 → 上方主提示词编辑框切换为该组内容（走原优化器/标签/媒体标记）；
    // 拖动格子右缘单独调整该段时长。≥2 组才进多段模式。
    const segmentsWidget = widget(node, "segments_json");
    hideWidget(segmentsWidget);
    /* BlackRinRemake segments-authority v1 */
    // 组数据的权威来源：挑"提示词非空"的那个候选。properties.br_segments_json 是随工作流
    // 序列化的旧快照，经常是 [{"prompt":"","duration":5}] 这样的空组；一旦无条件优先于
    // segments_json 控件，就会把页面上的提示词覆盖成空，后端随即报「第 1 组提示词是空的」。
    const parseGroupsJson = (raw) => {
        try { const parsed = JSON.parse(raw || "[]"); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
    };
    const groupsWithText = (list) => (Array.isArray(list) ? list : [])
        .reduce((count, group) => count + (String((group && group.prompt) || "").trim() ? 1 : 0), 0);
    let brGroups = (() => {
        const fromProps = parseGroupsJson(node.properties?.br_segments_json);
        const fromWidget = parseGroupsJson(segmentsWidget?.value);
        if (fromWidget.length && groupsWithText(fromWidget) >= groupsWithText(fromProps)) return fromWidget;
        return fromProps;
    })();
    if (!brGroups.length) brGroups = [{ prompt: prompt.value || "", duration: Number(widget(node, "duration_seconds")?.value) || 5, cont: false }];
    let brActive = 0;
    const timelineWrap = make("div");
    // 恢复旧版：分组是独立卡片（44px 整宽行），不再挤进 e-card 头
    timelineWrap.style.cssText = "min-width:0;flex:none;border:1px solid #2d4255;border-radius:8px;padding:6px;background:#111c27";
    const tlStyle = make("style");
    tlStyle.textContent = ".ghh3-tl-frames::-webkit-inner-spin-button,.ghh3-tl-frames::-webkit-outer-spin-button{appearance:none;margin:0}.ghh3-tl-frames{-moz-appearance:textfield;appearance:textfield}";
    timelineWrap.appendChild(tlStyle);
    const tlBar = make("div"); tlBar.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;gap:5px;margin-bottom:5px;min-width:0";
    const tlTitle = make("span", {}, t("Prompt groups")); tlTitle.style.cssText = "font-size:12px;color:#edf5fb;margin-right:auto";
    // 二采条件来源：合并剧本（慢）= 重新编码全部组；首段条件（快）= 复用第 1 组。
    // 只有 1 组时两者等价，控件自动回"首段"并禁用（见 syncUpscaleMode）。
    const upscaleModeSel = make("select");
    upscaleModeSel.title = t("Upscale conditioning source");
    upscaleModeSel.style.cssText = "width:auto;padding:2px 4px;border:1px solid #354b5d;border-radius:4px;background:#101b26;color:#9fd8ef;font:10px/1.4 Arial,sans-serif";
    upscaleModeSel.innerHTML =
        '<option value="merge" title="' + t("Merged script: re-encodes all groups' prompts for the upscale pass; slower, no text drift") + '">' + t("Upscale: merged script") + '</option>' +
        '<option value="first" title="' + t("First segment: reuses group 1's conditioning for the upscale pass; faster, may drift slightly") + '">' + t("Upscale: first segment") + '</option>';
    upscaleModeSel.value = savedState.upscale_mode === "first" ? "first" : "merge";
    // 快/慢切换的是「二采条件」输出口里装什么：这行小字跟着切换点明去向
    const upscaleHint = make("span");
    upscaleHint.style.cssText = "font-size:9px;color:#667887";
    const refreshUpscaleHint = () => {
        upscaleHint.textContent = t(savedState.upscale_mode === "first"
            ? "-> upscale cond: fast, may drift"
            : "-> upscale cond: slow, no drift");
    };
    const syncUpscaleMode = () => {
        // 二采条件固定用「首段条件」：实测不漂移、还省一次长文本编码。
        // 「合并剧本」已废弃，下拉从工具栏移除；这里强制回写一次，
        // 老工作流里残留的 "merge" 值也会被就地改掉。
        savedState.upscale_mode = "first";
        upscaleModeSel.value = "first";
        refreshUpscaleHint();
    };
    upscaleModeSel.onchange = () => {
        savedState.upscale_mode = upscaleModeSel.value;
        persistState();
        refreshUpscaleHint();
    };
    // ===== 分段包（segments JSON）导入 / 导出 =====
    // 与后端 segments_json 完全同一格式：[{prompt, duration, cont}]。
    // 额外字段（id / src_frames / gen_frames / shots / notes ...）原样保留：
    // 后端 _parse_prompt_groups 只读 prompt、duration、cont，其余自动忽略。
    const segmentsNotice = make("span", {}, "");
    segmentsNotice.style.cssText = "font-size:9px;color:#7d93a2;margin-left:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:240px";
    let segmentsNoticeTimer = 0;
    const notifySegments = (text, bad = false) => {
        segmentsNotice.textContent = text || "";
        segmentsNotice.title = text || "";
        segmentsNotice.style.color = bad ? "#e0715a" : "#7fd6a8";
        if (segmentsNoticeTimer) clearTimeout(segmentsNoticeTimer);
        segmentsNoticeTimer = setTimeout(() => { segmentsNotice.textContent = ""; segmentsNotice.title = ""; }, 8000);
    };
    const parseSegmentsJson = text => {
        const raw = String(text || "").trim();
        if (!raw || !(raw.startsWith("[") || raw.startsWith("{"))) return { ok: false, silent: true };
        let data;
        try {
            data = JSON.parse(raw);
        } catch (error) {
            return { ok: false, reason: (isChineseLocale() ? "JSON 解析失败：" : "JSON parse failed: ") + (error?.message || error) };
        }
        // 两种形态：顶层数组（旧）= 只有分组；顶层对象（新）= 分组 + 素材 + 节点参数
        const settings = !Array.isArray(data) && data && typeof data === "object" ? data : null;
        const list = Array.isArray(data) ? data : (Array.isArray(data?.segments) ? data.segments : null);
        if (!list || !list.length) {
            return { ok: false, reason: isChineseLocale() ? "需要 JSON 数组，或 {\"segments\":[...]}" : "Expected a JSON array or {\"segments\":[...]}" };
        }
        const groups = [];
        const bad = [];
        list.forEach((item, index) => {
            if (!item || typeof item !== "object") { bad.push(index + 1); return; }
            const duration = Number(item.duration);
            const promptText = typeof item.prompt === "string" ? item.prompt : "";
            if (!promptText.trim() || !Number.isFinite(duration) || duration <= 0) { bad.push(index + 1); return; }
            const group = { prompt: promptText, duration: Math.min(30, Math.max(1, Math.round(duration * 100) / 100)) };
            if (item.cont === false) group.cont = false;
            // 分模式数据：老数据没有这两个字段，回落到 prompt / optimizer_before
            if (item.modePrompts && typeof item.modePrompts === "object") {
                group.modePrompts = {
                    text_keyframes: typeof item.modePrompts.text_keyframes === "string" ? item.modePrompts.text_keyframes : promptText,
                    all_reference: typeof item.modePrompts.all_reference === "string" ? item.modePrompts.all_reference : promptText,
                };
            }
            if (item.modeBefore && typeof item.modeBefore === "object") {
                group.modeBefore = {
                    text_keyframes: item.modeBefore.text_keyframes ?? null,
                    all_reference: item.modeBefore.all_reference ?? null,
                };
            }
            for (const [key, value] of Object.entries(item)) {
                if (key === "prompt" || key === "duration" || key === "cont") continue;
                group[key] = value;
            }
            groups.push(group);
        });
        if (bad.length) {
            return { ok: false, reason: isChineseLocale()
                ? "第 " + bad.join("、") + " 组缺少 prompt 或 duration，已取消导入"
                : "Groups " + bad.join(",") + " miss prompt or duration; import cancelled" };
        }
        return { ok: true, groups, settings };
    };
    const MEDIA_SLOT_KIND = slot => (slot.startsWith("ref_image_") || slot === "first_frame" || slot === "last_frame")
        ? "image"
        : slot.startsWith("ref_video_") ? "video" : "audio";
    const freeSlotFor = kind => (kind === "image" ? imageSlotsOf(node).filter(name => name.startsWith("ref_image_"))
        : kind === "video" ? videoSlots
        : audioSlots.filter(name => name.startsWith("ref_audio_"))).find(name => !media.has(name));
    const fileExistsInInput = async fileName => {
        try {
            const url = api.apiURL("/view?filename=" + encodeURIComponent(fileName) + "&type=input&subfolder=");
            const response = await fetch(url, { method: "GET" });
            if (response.ok) { try { response.body?.cancel?.(); } catch {} return true; }
            return false;
        } catch { return false; }
    };
    const mountMedia = async (entries, notes) => {
        if (!Array.isArray(entries)) return;
        const mounted = [];
        for (const raw of entries) {
            if (!raw || typeof raw !== "object") continue;
            const fileName = String(raw.file || raw.name || "").split(/[\\/]/).pop().trim();
            if (!fileName) continue;
            const kind = raw.kind || MEDIA_SLOT_KIND(String(raw.slot || "ref_image_1"));
            const slot = String(raw.slot || "") || freeSlotFor(kind);
            if (!slot) { notes.push((isChineseLocale() ? "没有空的 " : "no free ") + kind + (isChineseLocale() ? " 槽位：" : " slot for ") + fileName); continue; }
            if (MEDIA_SLOT_KIND(slot) !== kind) { notes.push((isChineseLocale() ? "槽位 " : "slot ") + slot + (isChineseLocale() ? " 不是 " : " is not ") + kind); continue; }
            if (media.has(slot)) { notes.push(slot + (isChineseLocale() ? " 已有素材，跳过 " : " occupied; skipped ") + fileName); continue; }
            if (!(await fileExistsInInput(fileName))) {
                notes.push((isChineseLocale() ? "缺文件 " : "missing file ") + fileName + (isChineseLocale() ? "（不在 input 目录，请拖进素材框）" : " (not in input dir; drop it manually)"));
                continue;
            }
            const entry = { name: fileName, kind };
            if (raw.muted) entry.muted = true;
            if (Number.isFinite(Number(raw.trimStart))) entry.trimStart = Number(raw.trimStart);
            if (Number.isFinite(Number(raw.trimEnd))) entry.trimEnd = Number(raw.trimEnd);
            media.set(slot, entry);
            setMediaWidget(node, slot, fileName);
            mounted.push(fileName);
        }
        if (mounted.length) {
            persistState();
            render();
            notes.push((isChineseLocale() ? "已挂素材 " : "mounted ") + mounted.length);
        }
    };
    const syncAdvancedInput = name => {
        const row = advancedRows?.get?.(name);
        const control = widget(node, name);
        if (!row || !control) return;
        const input = row.querySelector("input, select");
        if (input) input.value = control.value;
    };
    const applyNodeSettings = (settings, notes) => {
        if (!settings || typeof settings !== "object") return;
        const mode = String(settings.mode || "");
        if (mode === "all_reference" || mode === "text_keyframes") {
            if (state.mode !== mode) switchMode(mode);
        }
        const applyNumber = (name, value, min, max) => {
            const numeric = Number(value);
            if (!Number.isFinite(numeric)) return;
            const control = widget(node, name);
            if (!control) return;
            const next = Math.min(max, Math.max(min, numeric));
            if (Number(control.value) === next) return;
            setWidget(node, name, next);
            syncAdvancedInput(name);
            notes.push(name + "=" + next);
        };
        applyNumber("megapixels", settings.megapixels, 0.1, 2);
        applyNumber("upscale_megapixels", settings.upscale_megapixels, 0.9, 16);
        if (settings.aspect) {
            const aspectControl = widget(node, "aspect");
            const wanted = aspectInternalValue(String(settings.aspect));
            if (aspectControl && ASPECT_INTERNAL_VALUES.includes(wanted) && aspectControl.value !== wanted) {
                aspectControl.value = wanted;
                notes.push("aspect=" + wanted);
            }
        }
        if (settings.audio_mode) {
            const audioControl = widget(node, "audio_mode");
            const wanted = String(settings.audio_mode);
            if (audioControl && ["native", "lock_source", "reference_only", "remix_source"].includes(wanted) && audioControl.value !== wanted) {
                audioControl.value = wanted;
                syncAdvancedInput("audio_mode");
                notes.push("audio_mode=" + wanted);
            }
        }
        try { upscalePreviewSync?.(); } catch {}
        try { refreshTaskType?.(); } catch {}
        try { refreshAdaptiveRatio?.(); } catch {}
        try { dimensions.textContent = canvas(widget(node, "aspect")?.value, widget(node, "megapixels")?.value); } catch {}
        node.setDirtyCanvas?.(true, true);
    };
    const applySegments = (groups, action = "replace") => {
        const prepared = groups.map(group => ({ ...group }));
        if (action === "append") brGroups.push(...prepared);
        else brGroups.splice(0, brGroups.length, ...prepared);
        brActive = action === "append" ? brGroups.length - prepared.length : 0;
        loadGroupIntoEditor(brGroups[brActive]?.prompt || "");
        saveGroups();
        renderGroups();
        if (typeof refreshStripLayout === "function") refreshStripLayout();
        const frames = prepared.map(group => groupFrames(group));
        const under = frames.filter(count => count < 124).length;
        const over = frames.filter(count => count > 362).length;
        let message = (isChineseLocale() ? "已导入 " : "Imported ") + prepared.length
            + (isChineseLocale() ? " 段 · 帧数 " : " groups · frames ") + frames.join("/");
        if (under) message += isChineseLocale() ? " · " + under + " 段低于训练下限 124 帧" : " · " + under + " under 124 frames";
        if (over) message += isChineseLocale() ? " · " + over + " 段超过 362 帧" : " · " + over + " over 362 frames";
        notifySegments(message, under > 0 || over > 0);
        return message;
    };
    const importSegmentsText = async (text, action = "replace") => {
        const parsed = parseSegmentsJson(text);
        if (!parsed.ok) {
            if (!parsed.silent) notifySegments(parsed.reason, true);
            return parsed;
        }
        const notes = [];
        applyNodeSettings(parsed.settings, notes);
        if (parsed.settings?.media) await mountMedia(parsed.settings.media, notes);
        const message = applySegments(parsed.groups, action);
        if (notes.length) notifySegments(message + " · " + notes.join(" · "), true);
        return parsed;
    };
    const exportSegments = () => {
        const payload = brGroups.map(group => ({ ...group }));
        const text = JSON.stringify(payload, null, 2);
        try {
            const blob = new Blob([text], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const link = document.createElement("a");
            link.href = url;
            link.download = "segments.json";
            document.body.appendChild(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(url), 2000);
            notifySegments((isChineseLocale() ? "已导出 " : "Exported ") + payload.length + (isChineseLocale() ? " 段 → segments.json" : " groups → segments.json"));
        } catch (error) {
            console.log("[BlackRin H3] 导出失败", error, text);
            notifySegments(isChineseLocale() ? "导出失败，JSON 已打印到控制台" : "Export failed; JSON printed to console", true);
        }
    };
    const segmentsButtonStyle = "height:18px;padding:0 6px;border:1px solid #354b5d;border-radius:4px;background:#101b26;color:#9fd8ef;font-size:9px;cursor:pointer;flex:none;white-space:nowrap";
    const segmentsFileInput = make("input");
    segmentsFileInput.type = "file";
    segmentsFileInput.accept = ".json,application/json";
    segmentsFileInput.style.cssText = "display:none";
    segmentsFileInput.onchange = async () => {
        const file = segmentsFileInput.files?.[0];
        segmentsFileInput.value = "";
        if (!file) return;
        try {
            await importSegmentsText(await file.text(), "replace");
        } catch (error) {
            notifySegments(String(error?.message || error), true);
        }
    };
    const tlImport = make("button", {}, isChineseLocale() ? "导入 JSON" : "Import JSON");
    tlImport.style.cssText = segmentsButtonStyle;
    tlImport.title = isChineseLocale()
        ? "选 segments.json 自动建组并填入每段提示词；也可以直接把 JSON 粘进下面的提示词框"
        : "Pick segments.json to build groups; pasting the JSON into the prompt box also works";
    tlImport.onclick = () => segmentsFileInput.click();
    const tlExport = make("button", {}, isChineseLocale() ? "导出 JSON" : "Export JSON");
    tlExport.style.cssText = segmentsButtonStyle;
    tlExport.title = isChineseLocale() ? "把当前所有分组导出成 segments.json（含你在界面上改过的提示词）" : "Export current groups as segments.json";
    tlExport.onclick = () => exportSegments();
    const tlHint = make("span", {}, t("drag block edge to set duration")); tlHint.style.cssText = "font-size:9px;color:#667887";

    const tlAdd = make("button", {}, t("+ Add group")); tlAdd.style.cssText = "border:1px dashed #2c5368;border-radius:6px;background:#101b26;color:#08b4ed;font-size:11px;padding:3px 10px;cursor:pointer";
    // 恢复旧版：分组卡 = 工具行（标题/提示/＋加组/导入/导出/通知）＋ 44px 整宽组行一列
    const tlStrip = make("div"); tlStrip.style.cssText = "display:flex;flex-direction:column;gap:2px;min-width:0;padding:0";
    tlBar.append(tlTitle, tlHint, tlAdd, tlImport, tlExport, segmentsNotice);
    timelineWrap.append(tlBar, tlStrip);
    // 图片节点没有分段概念，整条分组时间条不显示
    if (isImageNode(node)) timelineWrap.style.display = "none";
    const alignFrames = n => { n = Math.max(5, Math.round(n)); return n + (((5 - n) % 17) + 17) % 17; };
    const groupFrames = g => alignFrames((Number(g.duration) || 5) * 24);
    const syncDurationWidget = () => {
        const control = widget(node, "duration_seconds");
        if (!control) return;
        const total = brGroups.reduce((sum, group) => sum + (Number(group && group.duration) || 0), 0);
        if (!Number.isFinite(total) || total <= 0) return;
        const next = Math.round(Math.max(2, Math.min(30, total)) * 100) / 100;
        if (Number(control.value) !== next) {
            control.value = next;
            try { control.callback?.(next); } catch {}
            node.setDirtyCanvas?.(true, true);
            persistState();
        }
    };
    const saveGroups = () => {
        // 主编辑框就是"当前组"的编辑器，落盘前先把它对齐进激活组，
        // 避免 state.prompts 与 segments_json 分叉（分叉正是"刷新后提示词变旧/消失"的根）。
        if (!restoringState && brGroups.length >= 1 && brActive >= 0 && brActive < brGroups.length) {
            const liveText = cleanPrompt(prompt.value);
            const activeGroup = brGroups[brActive];
            if (typeof activeGroup.prompt === "string" && activeGroup.prompt !== liveText) {
                activeGroup.prompt = liveText;
                activeGroup.modePrompts = activeGroup.modePrompts || {};
                activeGroup.modePrompts[state.mode] = liveText;
            }
        }
        // 全组提示词都为空时不落盘（写空串）：后端靠 segments_json 非空来判定多段，
        // 存一个空组只会让它抛「第 1 组提示词是空的」，而页面上字其实在 prompt 控件里。
        // 落盘前把「当前模式下的文本」同步进 modePrompts，保证 prompt 永远等于当前模式的值
        brGroups.forEach(group => {
            if (!group) return;
            group.modePrompts = group.modePrompts || {};
            if (typeof group.prompt === "string") group.modePrompts[state.mode] = group.prompt;
            group.modeBefore = group.modeBefore || {};
            if (group.optimizer_before !== undefined) group.modeBefore[state.mode] = group.optimizer_before ?? null;
        });
        let hasText = brGroups.some(group => String((group && group.prompt) || "").trim());
        if (!hasText) {
            // 兜底：组里全空、但隐藏 prompt 控件里有字（导入 JSON / 程序化写入 / 旧工作流恢复）
            // 就把控件里的文本种回激活组，否则这里会写空串，刷新后提示词就没了。
            const widgetText = String(widget(node, "prompt")?.value || "");
            if (widgetText.trim() && brGroups.length >= 1) {
                const idx = Math.min(Math.max(brActive, 0), brGroups.length - 1);
                brGroups[idx].prompt = widgetText;
                brGroups[idx].modePrompts = brGroups[idx].modePrompts || {};
                brGroups[idx].modePrompts[state.mode] = widgetText;
                hasText = true;
            }
        }
        const value = brGroups.length >= 1 && hasText ? JSON.stringify(brGroups) : "";
        if (segmentsWidget && segmentsWidget.value !== value) segmentsWidget.value = value;
        // 分组时长之和必须同步回隐藏的 duration_seconds：
        // 单组且提示词为空时 segments_json 只能写成空串（后端不允许空提示词组），
        // 这时视频长度只剩 duration_seconds 说了算——不同步就是「填 15 秒、跑出来 5 秒」。
        syncDurationWidget();
        // widget 值在刷新恢复时可能丢，properties 必然随工作流序列化
        node.properties.br_segments_json = value;
    };
    // 程序化写入（优化器/重置/媒体重映射）统一同步进激活组
    const syncGroupPrompt = (value) => {
        if (brActive < 0 || brActive >= brGroups.length) return;
        if ((brGroups[brActive].prompt || "") === (value || "")) return;
        brGroups[brActive].prompt = value || "";
        saveGroups();
    };
    const loadGroupIntoEditor = (text) => {
        const clean = cleanPrompt(text || "");
        prompt.value = clean;            // 兼容 value 管线
        prompt.textContent = clean;      // 直写编辑器 DOM，确保内容真正切换
        promptPlainText = clean;
        promptByMode[state.mode] = clean;
        setPromptWidget(node, clean);
        renderPromptHighlights();
    };
    // W4：帧范围提示收进徽标与芯片 tooltip，改时长只需重算徽标
    const refreshStripLayout = () => {
        let startFrame = 1;
        brGroups.forEach((group, index) => {
            const el = tlStrip.children[index];
            if (!el) return;
            const frames = groupFrames(group);
            const info = el.querySelector(".ghh3-tl-info");
            if (info) {
                info.textContent = `${startFrame}-${startFrame + frames - 1} ${isChineseLocale() ? "帧" : "fr"}`;
                const over = frames > 362;
                info.style.color = over ? "#e0715a" : "#7d93a2";
                info.title = over ? t("Over H3 training limit (362 frames ≈ 15s at 24fps); quality may degrade") : "";
            }
            startFrame += frames;
        });
    };
    // 恢复旧版：每组一整行 44px——左 名称+时长直改 / 中 帧范围 / 右 接续+删除
    const renderGroups = () => {
        syncUpscaleMode();
        tlStrip.replaceChildren();
        let startFrame = 1;
        brGroups.forEach((group, index) => {
            const frames = groupFrames(group);
            const active = index === brActive;
            const block = make("div");
            const accent = active ? "#0aa4d6" : "#334a5d";
            block.style.cssText = "position:relative;width:100%;box-sizing:border-box;height:44px;"
                + `border-radius:7px;border:1px solid ${accent};`
                + `background:linear-gradient(90deg,${active ? "#1a3546" : "#182633"} 0%,${active ? "#132531" : "#131f2a"} 100%);`
                + "color:#dce7ee;display:grid;grid-template-columns:158px minmax(0,1fr) 64px;"
                + "align-items:center;gap:9px;padding:0 6px;cursor:pointer;overflow:hidden;user-select:none;"
                + (active ? "box-shadow:0 0 0 1px rgba(10,164,214,.35)" : "");
            const left = make("div");
            left.style.cssText = "display:flex;align-items:center;gap:5px;min-width:0";
            const name = make("span", {}, `${t("Prompt group")} ${index + 1}`);
            name.style.cssText = "font-size:11px;font-weight:600;white-space:nowrap";
            const durationInput = make("input");
            durationInput.type = "number";
            durationInput.min = "1";
            durationInput.max = "30";
            durationInput.step = "0.5";
            durationInput.value = (Number(group.duration) || 5).toFixed(1);
            durationInput.title = t("Seconds for this group");
            durationInput.className = "ghh3-tl-frames";
            durationInput.style.cssText = "width:48px;padding:1px 2px;border:1px solid #354b5d;border-radius:4px;"
                + "background:#0d1820;color:#9fd8ef;font:10px/1.4 Arial,sans-serif;text-align:center;pointer-events:auto";
            durationInput.onclick = (event) => event.stopPropagation();
            durationInput.onchange = () => {
                group.duration = Math.min(30, Math.max(1, Math.round((Number(durationInput.value) || 5) * 10) / 10));
                durationInput.value = (Number(group.duration) || 5).toFixed(1);
                saveGroups(); refreshStripLayout();
            };
            left.append(name, durationInput);
            block.append(left);
            const mid = make("div");
            mid.style.cssText = "position:relative;height:100%;min-width:0";
            const info = make("div", {}, `${startFrame}-${startFrame + frames - 1} ${isChineseLocale() ? "帧" : "fr"}`);
            info.className = "ghh3-tl-info";
            info.style.cssText = `position:absolute;left:2px;top:2px;font-size:9px;${frames > 362 ? "color:#e0715a;" : "color:#7d93a2;"}pointer-events:none;z-index:3`;
            if (frames > 362) info.title = t("Over H3 training limit (362 frames ≈ 15s at 24fps); quality may degrade");
            mid.append(info);
            block.append(mid);
            const ops = make("div");
            ops.style.cssText = "display:flex;align-items:center;justify-content:flex-end;gap:3px";
            if (index > 0) {
                const contOn = group.cont !== false;
                const contBtn = make("button", {}, contOn ? "⇄" : "✂");
                contBtn.style.cssText = `border:0;background:transparent;color:${contOn ? "#5aa7d6" : "#c47f2e"};font:11px/1 Arial,sans-serif;cursor:pointer;padding:2px 3px;border-radius:3px`;
                contBtn.title = contOn
                    ? t("Continuity ON: pins the previous segment's tail at this segment's head")
                    : t("Continuity OFF: fresh start (for scene cuts) — no pin");
                contBtn.onclick = (event) => {
                    event.stopPropagation();
                    group.cont = contOn ? false : true;
                    saveGroups(); renderGroups();
                };
                ops.appendChild(contBtn);
            }
            if (brGroups.length > 1) {
                const remove = make("button", {}, "✕");
                remove.style.cssText = "border:0;background:transparent;color:#6f8494;font-size:11px;line-height:1;cursor:pointer;padding:2px 3px;border-radius:3px";
                remove.onmouseenter = () => { remove.style.color = "#e0715a"; remove.style.background = "rgba(224,113,90,.12)"; };
                remove.onmouseleave = () => { remove.style.color = "#6f8494"; remove.style.background = "transparent"; };
                remove.onclick = (event) => {
                    event.stopPropagation();
                    brGroups.splice(index, 1);
                    if (!brGroups.length) brGroups.push({ prompt: "", duration: 5 });
                    if (brActive >= brGroups.length) brActive = brGroups.length - 1;
                    if (brActive >= 0 && brActive < brGroups.length) loadGroupIntoEditor(brGroups[brActive].prompt);
                    saveGroups(); renderGroups();
                };
                ops.appendChild(remove);
            }
            block.append(ops);
            block.onclick = () => {
                if (brActive === index) return;
                // 切走前：编辑器当前内容（含粘贴）存回当前激活组
                if (brActive >= 0 && brActive < brGroups.length) {
                    brGroups[brActive].prompt = prompt.textContent ?? "";
                }
                brActive = index;
                loadGroupIntoEditor(brGroups[index].prompt);
                resetPrompt.classList.toggle("visible", !!brGroups[index].optimizer_before);
                saveGroups(); renderGroups();
            };
            tlStrip.appendChild(block);
            startFrame += frames;
        });
        // 刷新网页 / 加载工作流后也要同步一次「恢复优化前」按钮。
        // 注意两个来源都要看：分组模式看 brGroups[].optimizer_before，
        // 单提示词/参考模式看 optimizerBefore（= optimizerBeforeByMode[当前模式]）。
        // 只看分组的话，参考模式下没有分组就会被误判成"没有快照"而把按钮藏起来。
        resetPrompt.classList.toggle(
            "visible",
            !!(brGroups[brActive] && brGroups[brActive].optimizer_before) || optimizerBefore != null
        );
    };
    tlAdd.onclick = () => {
        const baseDuration = brGroups.length
            ? Number(brGroups[brGroups.length - 1].duration) || 5
            : 5;
        // 新分组默认不接续：实测接续段每步慢约 29%（keyframe cond 行打穿稀疏注意力），
        // 而不接续的段间拼接肉眼也看不出跳脸。需要时在分组右侧手动打开。
        const group = { prompt: "", duration: baseDuration, cont: false };
        brGroups.push(group);
        brActive = brGroups.length - 1;
        loadGroupIntoEditor(group.prompt);
        saveGroups(); renderGroups();
    };
    // 时长完全由分组管理，全局"时长(秒)"永久隐藏（schema 保留仅为旧工作流兼容）
    hideWidget(widget(node, "duration_seconds"));

    // 主提示词编辑框直接编辑当前选中组（复用原优化器/标签/媒体标记流程）。
    // 面板自身的 input 处理器先同步隐藏 prompt 控件，这里读控件值即为最新文本。
    // 旧实现在这里读 prompt.textContent 写进 group.prompt：这个监听比
    // commitPromptEditorInput 先跑，读到的是**上一拍**的文本（慢半拍），
    // 删字删空时会把旧文本又写回去。统一由 commitPromptEditorInput 同步分组。
    // 恢复旧版：分组卡是独立行，位于模式/尺寸条与提示词卡之间
    eCard.parentNode.insertBefore(timelineWrap, eCard);
    renderGroups();
    const commitPromptEditorInput = () => {
        const keepFocus = document.activeElement === prompt || prompt.dataset.ghh3Editing === "1";
        promptPlainText = editorText();
        // Keep native contenteditable editing intact for ordinary keystrokes.
        // Rebuild only when a media/dialogue decoration actually changed.
        if (promptDecorationsOutOfSync(promptPlainText)) renderPromptHighlights();
        if (keepFocus && document.activeElement !== prompt) prompt.focus({ preventScroll: true });
        prompt.classList.toggle("ghh3-prompt-empty", !promptPlainText);
        if (pendingPromptSnapshot) {
            pushPromptUndo(pendingPromptSnapshot);
            pendingPromptSnapshot = null;
        }
        promptByMode[state.mode] = prompt.value; setPromptWidget(node, prompt.value); persistState();
        if (brGroups.length >= 1 && brActive >= 0 && brActive < brGroups.length) {
            const group = brGroups[brActive];
            const live = cleanPrompt(prompt.value);
            const snapshot = (group.modePrompts || {})[state.mode];
            if ((group.prompt || "") !== live || snapshot !== live) {
                group.prompt = live;
                group.modePrompts = { ...(group.modePrompts || {}), [state.mode]: live };
                saveGroups();
            }
        }
    };
    prompt.addEventListener("compositionstart", () => { pendingPromptSnapshot ||= promptSnapshot(); promptComposing = true; });
    prompt.addEventListener("compositionend", () => { promptComposing = false; commitPromptEditorInput(); });
    prompt.addEventListener("input", () => { if (!promptComposing) commitPromptEditorInput(); });
    prompt.addEventListener("beforeinput", event => {
        if (prompt.readOnly) return;
        if (["historyUndo", "historyRedo"].includes(event.inputType)) {
            // Ctrl+Z/Y is handled by the editor's private text history. Block
            // the browser's delayed native history event so it cannot bubble
            // into LiteGraph/ComfyUI and refresh the whole canvas.
            event.preventDefault(); event.stopImmediatePropagation();
            return;
        }
        pendingPromptSnapshot ||= promptSnapshot();
        if (!["insertParagraph", "insertLineBreak"].includes(event.inputType)) return;
        event.preventDefault();
        // Chromium can report an explicit paragraph insertion just before its
        // delayed compositionend event.  Do not discard that first Enter;
        // first capture the already committed DOM text, then add the newline.
        const [start, end] = selectionOffsets();
        promptPlainText = editorText();
        prompt.setRangeText("\n", start, end, "end");
        pushPromptUndo(pendingPromptSnapshot); pendingPromptSnapshot = null;
        promptByMode[state.mode] = prompt.value; setPromptWidget(node, prompt.value); persistState();
    });
    const isPromptHistoryKey = event => {
        const editing = document.activeElement === prompt || prompt.dataset.ghh3Editing === "1";
        if (!editing || prompt.readOnly || !(event.ctrlKey || event.metaKey) || event.altKey) return;
        const key = String(event.key || "").toLowerCase();
        return key === "z" || key === "y";
    };
    const capturePromptHistoryKeys = event => {
        if (!isPromptHistoryKey(event)) return;
        event.preventDefault(); event.stopImmediatePropagation();
        const key = String(event.key || "").toLowerCase();
        stepPromptHistory(key === "y" || (key === "z" && event.shiftKey));
    };
    const releasePromptHistoryKeys = event => {
        if (!isPromptHistoryKey(event)) return;
        event.preventDefault(); event.stopImmediatePropagation();
    };
    window.addEventListener("keydown", capturePromptHistoryKeys, true);
    window.addEventListener("keyup", releasePromptHistoryKeys, true);
    installWorkflowStateMonitor();
    function delayedTooltip(button, getText) {
        let timer = null; let tip = null;
        const clear = () => { clearTimeout(timer); timer = null; tip?.remove(); tip = null; };
        button.addEventListener("mouseenter", () => {
            timer = setTimeout(() => {
                tip = make("div", {}, getText()); tip.className = "ghh3-tool-tip"; document.body.append(tip);
                const rect = button.getBoundingClientRect();
                const centeredLeft = rect.left + rect.width / 2 - tip.offsetWidth / 2;
                tip.style.left = `${Math.max(4, Math.min(window.innerWidth - tip.offsetWidth - 4, centeredLeft))}px`;
                tip.style.top = `${Math.max(4, rect.top - tip.offsetHeight - 5)}px`;
            }, 1000);
        });
        button.addEventListener("mouseleave", clear); button.addEventListener("pointerdown", clear);
    }
    delayedTooltip(optimizePrompt, () => t(optimizing ? "Optimizing click to cancel" : "Optimize prompt"));
    delayedTooltip(resetPrompt, () => t("Restore before optimization"));
    delayedTooltip(optimizerGear, () => t("Configure API"));
    const stopPromptKeyBubble = event => event.stopPropagation();
    prompt.addEventListener("keydown", stopPromptKeyBubble);
    prompt.addEventListener("keyup", stopPromptKeyBubble);
    prompt.addEventListener("keypress", stopPromptKeyBubble);
    prompt.addEventListener("focus", () => markPromptEditor(prompt, true));
    prompt.addEventListener("pointerdown", e => {
        markPromptEditor(prompt, true);
        if (e.button === 1) return;
        e.stopPropagation();
        if (prompt.readOnly) return;
        queueMicrotask(() => {
            if (document.activeElement !== prompt) prompt.focus({ preventScroll: true });
            app.canvas?.canvas?.blur?.();
        });
    });
    const promptCanConsumeWheel = event => {
        const inPrompt = event.composedPath?.().includes(prompt) || event.target === prompt;
        if (!inPrompt || prompt.scrollHeight <= prompt.clientHeight) return false;
        const atTop = prompt.scrollTop <= 0;
        const atBottom = prompt.scrollTop + prompt.clientHeight >= prompt.scrollHeight - 1;
        return (event.deltaY < 0 && !atTop) || (event.deltaY > 0 && !atBottom);
    };
    const capturePromptWheel = event => {
        if (promptCanConsumeWheel(event)) {
            wheelBoundaryDirection = 0;
            wheelBoundaryUntil = 0;
            wheelBoundaryReleased = false;
            event.preventDefault();
            event.stopImmediatePropagation();
            prompt.scrollTop += event.deltaY;
            return;
        }
        const inPrompt = event.composedPath?.().includes(prompt) || event.target === prompt;
        if (!inPrompt || prompt.scrollHeight <= prompt.clientHeight || !event.deltaY) return;
        const direction = event.deltaY < 0 ? -1 : 1;
        const now = performance.now();
        if (wheelBoundaryDirection !== direction) {
            wheelBoundaryDirection = direction;
            wheelBoundaryUntil = now + 1000;
            wheelBoundaryReleased = false;
        }
        if (!wheelBoundaryReleased && now < wheelBoundaryUntil) {
            event.preventDefault();
            event.stopImmediatePropagation();
            return;
        }
        if (!wheelBoundaryReleased) wheelBoundaryReleased = true;
    };
    window.addEventListener("wheel", capturePromptWheel, { capture: true, passive: false });
    root.addEventListener("wheel", event => {
        // Forward the native delta unchanged when the prompt cannot consume
        // the event, including when it is at the top or bottom edge.
        if (promptCanConsumeWheel(event)) return;
        if (event.defaultPrevented) return;
        const canvas = app.canvas;
        if (canvas?.processMouseWheel) {
            event.preventDefault();
            canvas.processMouseWheel(event);
        }
    }, { capture: true, passive: false });
    let middlePan = null;
    const moveMiddlePan = event => {
        if (!middlePan) return;
        const canvas = app.canvas;
        const scale = Number(canvas?.ds?.scale) || 1;
        const dx = (event.clientX - middlePan.x) / scale;
        const dy = (event.clientY - middlePan.y) / scale;
        middlePan.x = event.clientX;
        middlePan.y = event.clientY;
        if (canvas?.ds?.offset) {
            canvas.ds.offset[0] += dx;
            canvas.ds.offset[1] += dy;
            canvas.setDirty?.(true, true);
            node.setDirtyCanvas(true, true);
        }
        event.preventDefault();
        event.stopImmediatePropagation();
    };
    const stopMiddlePan = event => {
        if (!middlePan || (event.type !== "blur" && event.button !== 1)) return;
        middlePan = null;
        document.body.style.removeProperty("cursor");
        window.removeEventListener("pointermove", moveMiddlePan, true);
        window.removeEventListener("pointerup", stopMiddlePan, true);
        window.removeEventListener("blur", stopMiddlePan, true);
        event.preventDefault?.();
        event.stopImmediatePropagation?.();
    };
    prompt.addEventListener("pointerdown", event => {
        if (event.button !== 1) return;
        middlePan = { x: event.clientX, y: event.clientY };
        document.body.style.cursor = "grabbing";
        window.addEventListener("pointermove", moveMiddlePan, true);
        window.addEventListener("pointerup", stopMiddlePan, true);
        window.addEventListener("blur", stopMiddlePan, true);
        event.preventDefault();
        event.stopImmediatePropagation();
    }, true);
    function syncLayout(height = userHeight, writeNode = false) {
        if (layoutLock) return;
        layoutLock = true;
        syncDomWidgetWidth();
        try {
            const numericHeight = Number(height);
            const nextHeight = Number.isFinite(numericHeight)
                ? Math.max(0, Math.ceil(numericHeight))
                : userHeight;
            userHeight = nextHeight;
            const nextWidth = clampWidth(savedState.panelWidth);
            if (writeNode && (node.size?.[0] !== nextWidth || node.size?.[1] !== nextHeight)) {
                node.setSize([nextWidth, nextHeight]);
            }
            root.style.height = "100%";
            // The rich editor is absolutely bounded by promptWrap. Keeping an
            // inline 100% height here would add the 22px toolbar once again and
            // lets Nodes 2.0 include text content in the widget's measured size.
            prompt.style.removeProperty("height");
            node.setDirtyCanvas(true, true);
        } finally {
            layoutLock = false;
        }
    }
    const previousOnResize = node.onResize;
    node.onResize = function(...args) {
        const nextHeight = Number(this.size?.[1]);
        const nextWidth = Number(this.size?.[0]);
        // 宽度可调：记住用户拖到的宽度（限制在 380~1400），不再强行改回 500
        if (Number.isFinite(nextWidth) && nextWidth !== clampWidth(savedState.panelWidth)) {
            savedState.panelWidth = clampWidth(nextWidth);
        }
        // 面板内容（读数条 + 提示词卡）的最小高度；低于它 DOM 会溢出节点边框
        if (Number.isFinite(nextHeight) && nextHeight < 480) this.size[1] = 480;
        previousOnResize?.apply(this, args);
        syncDomWidgetWidth();
        if (layoutLock || !Number.isFinite(nextHeight)) return;
        syncLayout(nextHeight, false);
        persistState();
    };

    const mode = widget(node, "main_mode"), aspect = widget(node, "aspect"), mp = widget(node, "megapixels");
    const durationWidget = widget(node, "duration_seconds");
    if (durationWidget) {
        durationWidget.options = durationWidget.options || {};
        durationWidget.options.precision = 0;
        durationWidget.options.step = 1;
        try {
            Object.defineProperty(durationWidget.options, "step2", {
                value: 1, writable: true, configurable: true,
            });
        } catch {
            durationWidget.options.step2 = 1;
        }
        durationWidget.options.round = 1;
        const oldDurationCallback = durationWidget.callback;
        durationWidget.callback = function(value) {
            oldDurationCallback?.call(this, value);
            this.value = Math.max(2, Math.min(30, Math.round(Number(value) || 2)));
            node.setDirtyCanvas(true, true);
        };
    }
    const state = { mode: savedMode }; const media = new Map(savedState.media || []);
    // A removed upload leaves its prompt ordinal reserved. This keeps, for
    // example, <Picture 1> empty instead of making Picture 2 take its preview.
    // Vacancies are UI-only and are never written to the actual media widgets.
    const vacantMediaSlots = new Map(savedState.vacantMediaSlots || []);
    for (const slot of media.keys()) vacantMediaSlots.delete(slot);
    const vacantMediaEntries = new Map();
    const mediaEntryForOrder = slot => {
        const entry = media.get(slot);
        if (entry) return entry;
        const vacancy = vacantMediaSlots.get(slot);
        if (!vacancy) return null;
        if (!vacantMediaEntries.has(slot)) {
            vacantMediaEntries.set(slot, { ...vacancy, vacant: true, slot });
        }
        return vacantMediaEntries.get(slot);
    };
    let adaptiveRatio = 16 / 9;
    function firstVisualEntry() {
        const slots = state.mode === "text_keyframes"
            ? (isImageNode(node) ? [] : ["first_frame", "last_frame"])
            : [...videoSlots, ...imageSlotsOf(node).slice(isImageNode(node) ? 0 : 2)];
        return slots.map(slot => media.get(slot)).find(entry =>
            entry && (entry.kind === "image" || entry.kind === "video")
        ) || null;
    }
    function refreshAdaptiveRatio() {
        if (aspectInternalValue(aspect?.value) !== "adaptive") {
            adaptiveRatio = 16 / 9;
            refreshSize?.();
            return;
        }
        const entry = firstVisualEntry();
        if (!entry) {
            adaptiveRatio = 16 / 9;
            refreshSize?.();
            return;
        }
        const url = fileUrl(entry.name);
        if (entry.kind === "image") {
            const image = new Image();
            image.onload = () => { if (image.naturalWidth && image.naturalHeight) { adaptiveRatio = image.naturalWidth / image.naturalHeight; refreshSize?.(); } };
            image.crossOrigin = "anonymous";
            image.src = url;
        } else {
            const video = document.createElement("video");
            video.onloadedmetadata = () => { if (video.videoWidth && video.videoHeight) { adaptiveRatio = video.videoWidth / video.videoHeight; refreshSize?.(); } };
            video.src = url;
        }
    }
    prompt.value = cleanPrompt(promptByMode[state.mode]);
    renderPromptHighlights();
    setPromptWidget(node, prompt.value);
    let uploadNotice = "";
    function syncMediaWidgets() {
        for (const name of mediaSlots) {
            const w = widget(node, name);
            if (!w) continue;
            const next = media.get(name)?.name || "";
            if (w.value !== next) w.value = next;
        }
    }
    if (stateWidget) {
        stateWidget.serialize = true;
        stateWidget.options = stateWidget.options || {};
        stateWidget.options.serialize = true;
        stateWidget.serializeValue = () => {
            persistState();
            return stateWidget.value;
        };
    }
    for (const name of mediaSlots) {
        const value = widget(node, name)?.value;
        if (!media.has(name) && value && value !== "(none)") media.set(name, { name: value, kind: kindOf({ name: value, type: "" }) });
    }
    syncMediaWidgets();
    function nextSlot(kind) {
        const imageList = isImageNode(node) ? imageSlotsOf(node) : imageSlotsOf(node).slice(2);
        const slots = kind === "image" ? imageList : kind === "video" ? videoSlots : audioSlots.slice(1);
        return slots.find(s => !media.has(s));
    }
    function resolvedTaskType() {
        // 图片节点：文生图恒为 T2I；图生图模式下有图就是 REF2I
        if (isImageNode(node)) {
            return [...media.keys()].some(slot => imageSlotsOf(node).includes(slot)) ? "REF2I" : "T2I";
        }
        const first = media.has("first_frame");
        const last = media.has("last_frame");
        const refs = [...media.entries()].some(([slot]) => !["first_frame", "last_frame", "hybrid_audio"].includes(slot));
        const hybridAudio = media.has("hybrid_audio");
        if (state.mode === "all_reference") return refs ? "Ref2VA" : "T2VA";
        // Keyframe mode ignores all-reference slots. Old serialized graphs
        // may still contain ref_* entries after switching modes, so they must
        // not turn a plain I2VA/FL2VA/L2VA state into Hybrid in the UI.
        if (state.mode === "text_keyframes") {
            if (hybridAudio && (first || last)) return "Hybrid";
            if (first && last) return "FL2VA";
            if (first) return "I2VA";
            if (last) return "L2VA";
            return "T2VA";
        }
        if (refs) return (first || last) ? "Hybrid" : "Ref2VA";
        if (hybridAudio && (first || last)) return "Hybrid";
        if (first && last) return "FL2VA";
        if (first) return "I2VA";
        if (last) return "L2VA";
        return "T2VA";
    }
    const taskLabels = { I2VA: "First frame", FL2VA: "First and last frames", L2VA: "Last frame", T2VA: "Text-to-video", Ref2VA: "All-purpose reference" };
    function taskLabel(task) {
        if (task !== "Hybrid") return t(taskLabels[task] || task);
        if (state.mode === "text_keyframes") {
            const first = media.has("first_frame");
            const last = media.has("last_frame");
            if (first && last) return t("First and last frames") + " + " + t("Audio");
            if (first) return t("First frame") + " + " + t("Audio");
            if (last) return t("Last frame") + " + " + t("Audio");
        }
        return t("Reference media") + " + " + t("Audio");
    }
    function repairLegacyReferenceTags() {
        if (state.mode !== "all_reference" || !prompt.value) return;
        const activeCounts = { image: 0, video: 0, audio: 0 };
        for (const [slot, entry] of media) {
            if (["first_frame", "last_frame", "hybrid_audio"].includes(slot)) continue;
            if (entry?.kind in activeCounts) activeCounts[entry.kind] += 1;
        }
        let value = prompt.value;
        for (const [kind, label] of [["image", "Picture"], ["video", "Video"], ["audio", "Audio"]]) {
            // Deleted slots deliberately reserve their old prompt ordinal.
            // Legacy single-item repair must not collapse those vacancies.
            if ([...vacantMediaSlots.values()].some(entry => entry?.kind === kind)) continue;
            if (activeCounts[kind] !== 1) continue;
            const one = new RegExp(`<${label}\\s+1>`, "i");
            if (one.test(value)) continue;
            value = value.replace(new RegExp(`<${label}\\s+\\d+>`, "i"), `<${label} 1>`);
        }
        if (value !== prompt.value) {
            prompt.value = value;
            renderPromptHighlights();
            promptByMode[state.mode] = value;
            setPromptWidget(node, value);
            syncGroupPrompt(value);
            persistState();
        }
    }
    function refreshTaskType() { const task = resolvedTaskType(); taskStatus.textContent = `${task} · ${taskLabel(task)}`; dimensions.textContent = canvas(aspectInternalValue(aspect?.value), mp?.value, adaptiveRatio); setWidget(node, "task_type", "auto"); }
    function normalizePromptTagFormat() {
        const task = resolvedTaskType();
        const bare = task === "FL2VA";
        const normalized = (prompt.value || "").replace(
            /<\s*(Picture|Image|Video|Audio)\s*#?\s*(\d+)\s*>|(?<![\w<])(Picture|Image|Video|Audio)\s*#?\s*(\d+)\b(?!\s*>)/gi,
            (_match, bracketType, bracketOrdinal, bareType, bareOrdinal) => {
                const type = (bracketType || bareType).toLowerCase();
                const ordinal = bracketOrdinal || bareOrdinal;
                const officialType = type === "image" ? "Picture" : type[0].toUpperCase() + type.slice(1);
                return bare ? `${officialType} ${ordinal}` : `<${officialType} ${ordinal}>`;
            },
        );
        if (normalized !== prompt.value) {
            prompt.value = normalized;
            renderPromptHighlights();
            promptByMode[state.mode] = normalized;
            setPromptWidget(node, normalized);
            syncGroupPrompt(normalized);
            persistState();
        }
    }
    function labelFor(slot, kind) {
        if (slot === "first_frame") return t("First frame");
        if (slot === "last_frame") return t("Last frame");
        if (kind === "audio" && slot !== "hybrid_audio") return `audio ${audioOrdinalFor(slot)}`;
        const prefix = kind === "video" ? "video" : kind === "image" ? "picture" : "audio";
        // Frame uploads are kept in state when switching modes, but they are
        // not reference media in Ref2VA. Exclude them from reference ordinals
        // so a single reference picture is always <picture 1>.
        const list = mediaSlots.map(s => [s, mediaEntryForOrder(s)]).filter(([s, e]) => {
            if (!e) return false;
            if (e.kind !== kind) return false;
            if (state.mode === "all_reference" && (s === "first_frame" || s === "last_frame")) return false;
            if (state.mode === "all_reference" && s === "hybrid_audio") return false;
            return true;
        }).sort((a,b) => a[0].localeCompare(b[0]));
        return `${prefix} ${list.findIndex(([s]) => s === slot) + 1}`;
    }
    function audioOrdinalFor(slot) {
        const orderedEntries = mediaSlots.map(s => [s, mediaEntryForOrder(s)]);
        const videos = orderedEntries.filter(([s, e]) => e?.kind === "video" && !e.muted).sort((a, b) => a[0].localeCompare(b[0]));
        const videoIndex = videos.findIndex(([s]) => s === slot);
        if (videoIndex >= 0) return videoIndex + 1;
        const audios = orderedEntries.filter(([s, e]) => e?.kind === "audio" && s !== "hybrid_audio").sort((a, b) => a[0].localeCompare(b[0]));
        const audioIndex = audios.findIndex(([s]) => s === slot);
        return audioIndex >= 0 ? videos.length + audioIndex + 1 : 0;
    }
    resolvePromptMedia = (kind, ordinal) => {
        if (!Number.isFinite(ordinal) || ordinal < 1) return null;
        if (kind === "picture" && state.mode === "text_keyframes") {
            const keyframes = ["first_frame", "last_frame"]
                .map(mediaEntryForOrder).filter(entry => entry?.kind === "image");
            const selected = keyframes[ordinal - 1];
            return selected?.vacant ? null : selected || null;
        }
        if (kind === "audio") {
            if (state.mode === "text_keyframes") {
                const selected = ordinal === 1 ? mediaEntryForOrder("hybrid_audio") : null;
                return selected?.vacant ? null : selected || null;
            }
            const orderedEntries = mediaSlots.map(slot => [slot, mediaEntryForOrder(slot)]);
            const videoAudio = orderedEntries
                .filter(([slot, entry]) => slot.startsWith("ref_video_") && entry?.kind === "video" && !entry.muted)
                .sort((a, b) => a[0].localeCompare(b[0]));
            const audioFiles = orderedEntries
                .filter(([slot, entry]) => slot.startsWith("ref_audio_") && entry?.kind === "audio")
                .sort((a, b) => a[0].localeCompare(b[0]));
            const selected = [...videoAudio, ...audioFiles][ordinal - 1]?.[1];
            return selected?.vacant ? null : selected || null;
        }
        const targetKind = kind === "picture" ? "image" : kind;
        const entries = mediaSlots.map(slot => [slot, mediaEntryForOrder(slot)]).filter(([slot, entry]) => {
            if (entry?.kind !== targetKind) return false;
            if (state.mode === "all_reference" && ["first_frame", "last_frame", "hybrid_audio"].includes(slot)) return false;
            return state.mode !== "text_keyframes" || ["first_frame", "last_frame", "hybrid_audio"].includes(slot);
        }).sort((a, b) => a[0].localeCompare(b[0]));
        const selected = entries[ordinal - 1]?.[1];
        return selected?.vacant ? null : selected || null;
    };
    const refreshPromptMediaPreviews = (...changedEntries) => {
        // Media changes are discrete user actions, so refresh the rich prompt
        // only here instead of observing or polling the media map. Drop stale
        // video frame data URLs when a clip is removed or replaced.
        for (const entry of changedEntries) {
            if (entry?.kind === "video" && entry.name) promptVideoThumbnailCache.delete(entry.name);
        }
        renderPromptHighlights();
    };
    function insertTag(kind, slot) {
        const raw = labelFor(slot, kind);
        const task = resolvedTaskType();
        let tag;
        if (slot === "first_frame" || slot === "last_frame") {
            const hasBothKeyframes = media.has("first_frame") && media.has("last_frame");
            const ordinal = (task === "FL2VA" || (task === "Hybrid" && hasBothKeyframes))
                ? (slot === "first_frame" ? 1 : 2)
                : 1;
            tag = task === "FL2VA" ? `Picture ${ordinal}` : `<Picture ${ordinal}>`;
        } else {
            tag = raw.startsWith("picture ") ? `<Picture ${raw.slice(8)}>`
                : raw.startsWith("video ") ? `<Video ${raw.slice(6)}>`
                : raw.startsWith("audio ") ? `<Audio ${raw.slice(6)}>`
                : `<${raw}>`;
        }
        const a = document.activeElement === prompt ? prompt.selectionStart : prompt.value.length;
        const b = document.activeElement === prompt ? prompt.selectionEnd : a;
        prompt.setRangeText(tag, a, b, "end");
        renderPromptHighlights();
        promptByMode[state.mode] = prompt.value;
        setPromptWidget(node, prompt.value);
        persistState();
    }
    function insertVideoAudioTag(slot) {
        const ordinal = audioOrdinalFor(slot);
        if (media.get(slot)?.muted || !ordinal) return;
        const a = document.activeElement === prompt ? prompt.selectionStart : prompt.value.length;
        const b = document.activeElement === prompt ? prompt.selectionEnd : a;
        prompt.setRangeText(`<Audio ${ordinal}>`, a, b, "end"); renderPromptHighlights(); promptByMode[state.mode] = prompt.value; setPromptWidget(node, prompt.value); persistState();
    }
    // 下拉里只保留两项：小助手（用本机配置的服务列表）和自己填的服务商。
    // 原先把 OpenAI/Gemini/RunningHub… 这些硬编码厂商也塞进来，和「服务列表」概念重叠，
    // 且实际都用不上——统一收成「提示词小助手 + 自定义」。
    const optimizerProviders = {
        assistant: { label: "提示词小助手", url: "", model: "", protocol: "openai" },
        custom: { label: t("自定义 / 服务商"), url: "", model: "", protocol: "openai" },
    };
    // 已下架的内置厂商：只用于把旧工作流迁到 custom，不再出现在下拉里
    const LEGACY_PROVIDERS = {
        runninghub: { url: "https://www.runninghub.cn/openapi/v2", model: "openai/gpt-5.6-sol", protocol: "openai" },
        runninghub_overseas: { url: "https://www.runninghub.ai/openapi/v2", model: "openai/gpt-5.6-sol", protocol: "openai" },
        openai: { url: "https://api.openai.com/v1", model: "gpt-4.1-mini", protocol: "openai" },
        gemini: { url: "https://generativelanguage.googleapis.com/v1beta", model: "gemini-2.5-flash", protocol: "gemini" },
        openrouter: { url: "https://openrouter.ai/api/v1", model: "google/gemini-2.5-flash", protocol: "openai" },
        dashscope: { url: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-vl-max", protocol: "openai" },
        siliconflow: { url: "https://api.siliconflow.cn/v1", model: "Qwen/Qwen2.5-VL-72B-Instruct", protocol: "openai" },
    };
    /** 旧工作流里存的是已下架的厂商 key：搬到 custom 下，地址/模型/key 全部保留，不丢配置 */
    const migrateRemovedProviders = settings => {
        if (!settings) return settings;
        const legacy = LEGACY_PROVIDERS[String(settings.provider || "").toLowerCase()];
        if (!legacy) return settings;
        const oldProvider = String(settings.provider).toLowerCase();
        const apiKeys = { ...(settings.api_keys || {}) };
        const providerModels = { ...(settings.provider_models || {}) };
        const oldKey = apiKeys[oldProvider] || settings.api_key || "";
        const oldModel = providerModels[oldProvider] || legacy.model || settings.model || "";
        apiKeys.custom = apiKeys.custom || oldKey;
        providerModels.custom = providerModels.custom || oldModel;
        return {
            ...settings,
            provider: "custom",
            api_url: settings.api_url || legacy.url,
            model: oldModel,
            protocol: legacy.protocol,
            api_key: oldKey,
            api_keys: apiKeys,
            provider_models: providerModels,
            has_api_key: !!apiKeys.custom,
        };
    };
    const migrateProviderApiKeys = settings => {
        if (!settings) return settings;
        const provider = String(settings.provider || "assistant").toLowerCase();
        const apiKeys = settings.api_keys && typeof settings.api_keys === "object"
            ? { ...settings.api_keys }
            : {};
        const legacyKey = String(settings.api_key || "");
        // Legacy workflows had one shared key. Assign it only to the provider
        // that was selected when the workflow was saved; never copy a CN key
        // into the overseas account or vice versa.
        if (legacyKey && !apiKeys[provider]) apiKeys[provider] = legacyKey;
        const activeKey = String(apiKeys[provider] || "");
        const providerModels = settings.provider_models && typeof settings.provider_models === "object"
            ? { ...settings.provider_models }
            : {};
        // Older workflows only stored the currently active model. Migrate it
        // to the selected provider without copying that choice to the other
        // RunningHub region.
        const legacyModel = String(settings.model || "");
        if (legacyModel && !providerModels[provider]) providerModels[provider] = legacyModel;
        const activeModel = String(providerModels[provider] || legacyModel || optimizerProviders[provider]?.model || "");
        return {
            ...settings,
            api_keys: apiKeys,
            api_key: activeKey,
            has_api_key: !!activeKey,
            provider_models: providerModels,
            model: activeModel,
        };
    };
    const migrateLegacyOptimizerDefault = settings => {
        settings = migrateRemovedProviders(settings);
        settings = migrateProviderApiKeys(settings);
        if (!settings) return settings;
        const provider = String(settings.provider || "").toLowerCase();
        const model = String(settings.model || "").toLowerCase();
        const apiUrl = String(settings.api_url || "").replace(/\/$/, "").toLowerCase();
        const hasKey = !!settings.has_api_key || !!settings.api_key;
        const legacyDefault = provider === "openai"
            && model === "gpt-4.1-mini"
            && (!apiUrl || apiUrl === "https://api.openai.com/v1")
            && !hasKey;
        if (!legacyDefault) return settings;
        // 新用户默认走「提示词小助手」（RunningHub 已从下拉移除）
        return migrateProviderApiKeys({
            ...settings,
            mode: "api",
            provider: "assistant",
            api_url: "",
            model: "",
            protocol: "openai",
            api_key: "",
            has_api_key: false,
        });
    };
    async function fetchOptimizerJson(path, options = {}, retryEmpty = true) {
        const response = await api.fetchApi(path, options);
        const text = await response.text();
        if (!text.trim() && retryEmpty) {
            await new Promise(resolve => setTimeout(resolve, 120));
            const separator = path.includes("?") ? "&" : "?";
            return fetchOptimizerJson(`${path}${separator}_=${Date.now()}`, options, false);
        }
        let data;
        try { data = text ? JSON.parse(text) : {}; }
        catch { throw new Error(`模型列表接口返回了无效数据 (HTTP ${response.status})`); }
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        return data;
    }
    // 后端每次 /config 都会重新算出这些清单（模型、服务、规则名）。它们是
    // 派生数据，绝不能以存档里的旧值为准——否则用户删掉的规则、换掉的服务
    // 会一直留在下拉里。这里无条件用后端的值覆盖，只有请求失败才退回旧值。
    const OPTIMIZER_DERIVED_KEYS = [
        "assistant_services",
        "assistant_rules", "has_api_key",
    ];
    async function loadOptimizerSettings() {
        if (optimizerSettings) {
            try {
                const defaults = await fetchOptimizerJson(`${OPTIMIZER_ROUTE}/config`, { cache: "no-store" });
                const merged = { ...defaults, ...optimizerSettings };
                for (const key of OPTIMIZER_DERIVED_KEYS) {
                    if (defaults[key] !== undefined) merged[key] = defaults[key];
                }
                // 用户选过但已经消失的规则名（例如删掉了那条规则）要清空，
                // 否则下拉会显示一个不存在的选项。
                const rules = Array.isArray(merged.assistant_rules) ? merged.assistant_rules : [];
                if (merged.rule && !rules.includes(merged.rule)) merged.rule = "";
                optimizerSettings = merged;
            } catch (error) {
                console.warn("MiniMax H3 prompt optimizer settings refresh failed; using saved settings:", error);
                optimizerSettings = {
                    ...optimizerSettings,
                    assistant_rules: optimizerSettings.assistant_rules || [],
                    assistant_services: optimizerSettings.assistant_services || [],
                };
            }
            optimizerSettings = migrateLegacyOptimizerDefault(optimizerSettings);
            refreshOptimizerName();
            return optimizerSettings;
        }
        let defaults;
        try { defaults = await fetchOptimizerJson(`${OPTIMIZER_ROUTE}/config`, { cache: "no-store" }); }
        catch (error) { throw new Error(`${t("Unable to load prompt optimizer settings")}: ${error.message}`); }
        optimizerSettings = migrateLegacyOptimizerDefault(defaults);
        refreshOptimizerName();
        return optimizerSettings;
    }
    // 最大输出 tokens 的硬边界，与后端 prompt_optimizer.MAX_TOKENS_* 保持一致。
    const OPTIMIZER_MAX_TOKENS = { min: 512, max: 32768, fallback: 8192 };
    function clampMaxTokens(value) {
        const number = Number.parseInt(value, 10);
        if (!Number.isFinite(number)) return OPTIMIZER_MAX_TOKENS.fallback;
        return Math.max(OPTIMIZER_MAX_TOKENS.min, Math.min(OPTIMIZER_MAX_TOKENS.max, number));
    }
    function openOptimizerSettings() {
        loadOptimizerSettings().then(current => {
            // 防重复：连点齿轮/连开两个节点时，先清掉已经开着的配置弹窗，
            // 否则会叠出好几层，保存时关掉的还是最上面那层。
            document.querySelectorAll(".ghh3-opt-overlay").forEach(el => el.remove());
            const overlay = make("div"); overlay.className = "ghh3-opt-overlay";
            const dialog = make("div"); dialog.className = "ghh3-opt-dialog"; overlay.append(dialog);
            const title = make("div", {}, t("LLM Prompt Optimization Configuration")); title.className = "ghh3-opt-title"; dialog.append(title);
            const row = (label, control, custom = false) => { const wrap = make("label"); wrap.className = `ghh3-opt-row${custom ? " ghh3-opt-custom" : ""}`; wrap.append(make("span", {}, t(label)), control); dialog.append(wrap); return control; };
            const provider = row("Provider", make("select"));
            for (const [value, preset] of Object.entries(optimizerProviders)) provider.append(new Option(preset.label, value));
            provider.value = current.provider || "assistant";
            const providerApiKeys = { ...(current.api_keys || {}) };
            if (current.api_key && !providerApiKeys[current.provider || "assistant"]) providerApiKeys[current.provider || "assistant"] = current.api_key;
            const providerModels = { ...(current.provider_models || {}) };
            if (current.model && !providerModels[current.provider || "assistant"]) providerModels[current.provider || "assistant"] = current.model;
            // API Key 输入框已移除：手填的 key 会随工作流序列化，分享工作流等于把 key 送出去。
            // 需要 key 的服务统一在「提示词小助手」的服务列表里配（全局、不进工作流）。
            const key = { value: providerApiKeys[provider.value] || "" };
            const readMedia = make("input"); readMedia.type = "checkbox"; readMedia.checked = current.read_media !== false; readMedia.className = "ghh3-opt-check";
            const url = row("API URL", make("input"), true);
            const customModelGroup = make("div"); customModelGroup.className = "ghh3-opt-model-row";
            const model = make("input"); model.placeholder = t("Model ID, or click refresh to fetch"); customModelGroup.append(model);
            const refreshIcon = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path fill="currentColor" d="M17.65 6.35A7.95 7.95 0 0 0 12 4V1L7 6l5 5V7a5 5 0 0 1 4.9 4H20a8 8 0 0 0-2.35-4.65ZM12 17a5 5 0 0 1-4.9-4H4a8 8 0 0 0 8 7v3l5-5-5-5v4Z"/></svg>';
            const refreshCustomModels = make("button"); refreshCustomModels.type = "button"; refreshCustomModels.className = "ghh3-opt-refresh"; refreshCustomModels.innerHTML = refreshIcon; refreshCustomModels.title = "从自定义 API 拉取模型列表"; refreshCustomModels.setAttribute("aria-label", "从自定义 API 拉取模型列表"); customModelGroup.append(refreshCustomModels);
            const customModelMenu = make("div"); customModelMenu.className = "ghh3-opt-model-menu";
            const customModelSearch = make("input"); customModelSearch.type = "search"; customModelSearch.placeholder = t("Search models"); customModelSearch.className = "ghh3-opt-model-search";
            const customModelResults = make("div"); customModelResults.className = "ghh3-opt-model-results";
            customModelMenu.append(customModelSearch, customModelResults); customModelGroup.append(customModelMenu);
            row("Model", customModelGroup, true);
            let customModels = [];
            const renderCustomModels = () => {
                const keyword = customModelSearch.value.trim().toLowerCase();
                const filtered = keyword ? customModels.filter(value => value.toLowerCase().includes(keyword)) : customModels;
                customModelResults.replaceChildren();
                if (!filtered.length) {
                    const empty = make("div", {}, t(customModels.length ? "No matching models" : "No models fetched yet")); empty.className = "ghh3-opt-model-empty"; customModelResults.append(empty); return;
                }
                for (const value of filtered) {
                    const option = make("button", {}, value); option.type = "button"; option.className = "ghh3-opt-model-option";
                    option.classList.toggle("selected", value === model.value);
                    option.onclick = () => { model.value = value; customModelMenu.classList.remove("open"); };
                    customModelResults.append(option);
                }
            };
            customModelSearch.addEventListener("input", renderCustomModels);
            const protocol = row("Protocol", make("select"), true); protocol.append(
                new Option("OpenAI Chat Completions", "openai"),
                new Option("OpenAI Responses", "responses"),
                new Option("Gemini GenerateContent", "gemini"),
            );
            const assistantServices = [...(current.assistant_services || [])];
            const assistantService = row("服务", make("select"));
            assistantService.append(new Option(assistantServices.length ? "请选择服务" : "（未找到小助手服务）", ""));
            for (const service of assistantServices) assistantService.append(new Option(service.name, service.name));
            assistantService.value = assistantServices.some(item => item.name === current.assistant_service) ? current.assistant_service : (assistantServices[0]?.name || "");
            const assistantModel = row("Model", make("select"));
            const fillAssistantModels = () => {
                const service = assistantServices.find(item => item.name === assistantService.value);
                const models = service?.models || [];
                assistantModel.replaceChildren(...models.map(value => new Option(value, value)));
                if (models.some(value => value === current.model)) assistantModel.value = current.model;
            };
            fillAssistantModels();
            assistantService.addEventListener("change", fillAssistantModels);
            // loadOptimizerSettings 已保证 assistant_rules 是后端实时值。
            const assistantRules = [...(current.assistant_rules || [])];
            const ruleSelect = row("优化规则", make("select"));
            ruleSelect.append(new Option("默认（节点内置）", ""));
            for (const name of assistantRules) ruleSelect.append(new Option(name, name));
            ruleSelect.value = assistantRules.includes(current.rule) ? current.rule : "";
            const maxTokens = row("Maximum output tokens", make("input"));
            maxTokens.type = "number"; maxTokens.min = "512"; maxTokens.max = "32768"; maxTokens.step = "512";
            maxTokens.title = "单次优化的输出上限；推理型模型会先思考再回答，留够预算才不会空手而归";
            maxTokens.value = String(clampMaxTokens(current.max_tokens));
            const normalizeMaxTokens = () => {
                maxTokens.value = String(clampMaxTokens(maxTokens.value));
            };
            maxTokens.addEventListener("change", normalizeMaxTokens);
            const checkboxRows = make("div"); checkboxRows.className = "ghh3-opt-checks";
            const checkboxRow = (label, control) => { const wrap = make("label"); wrap.className = "ghh3-opt-row"; wrap.append(make("span", {}, t(label)), control); checkboxRows.append(wrap); };
            checkboxRow("Read visual references", readMedia);
            const unloadAfter = make("input"); unloadAfter.type = "checkbox"; unloadAfter.checked = current.unload_after === true; unloadAfter.className = "ghh3-opt-check";
            unloadAfter.title = t("Only works for local / LAN API addresses (llama-swap, Ollama, LM Studio…); cloud platforms are ignored");
            checkboxRow("Unload model after optimization", unloadAfter);
            const autoOptimize = make("input"); autoOptimize.type = "checkbox"; autoOptimize.checked = !!current.auto_optimize; autoOptimize.className = "ghh3-opt-check"; checkboxRow("Automatic optimization before run", autoOptimize);
            dialog.append(checkboxRows);
            const unloadHint = make("div"); unloadHint.className = "ghh3-opt-hint";
            unloadHint.textContent = t("Only works for local / LAN API addresses (llama-swap, Ollama, LM Studio…); cloud platforms are ignored");
            dialog.append(unloadHint);
            dialog.addEventListener("pointerdown", event => {
                if (!customModelGroup.contains(event.target)) customModelMenu.classList.remove("open");
            });
            const withRefreshState = async (button, action) => {
                if (button.disabled) return;
                button.disabled = true; button.classList.add("loading");
                try { await action(); }
                finally { button.classList.remove("loading"); button.disabled = false; }
            };
            refreshCustomModels.onclick = () => withRefreshState(refreshCustomModels, async () => {
                const fetched = await fetchOptimizerJson(`${OPTIMIZER_ROUTE}/custom-models`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ api_url: url.value.trim(), protocol: protocol.value }),
                    cache: "no-store",
                });
                if (fetched.error) throw new Error(fetched.error);
                customModels = [...(fetched.models || [])];
                customModelMenu.classList.add("open");
                customModelSearch.value = "";
                renderCustomModels();
                requestAnimationFrame(() => customModelSearch.focus());
            }).catch(error => alert(error.message));
            const sync = () => {
                const custom = provider.value === "custom";
                const assistant = provider.value === "assistant";
                dialog.classList.toggle("custom", custom);
                assistantService.closest("label")?.classList.toggle("ghh3-opt-hidden", !assistant);
                assistantModel.closest("label")?.classList.toggle("ghh3-opt-hidden", !assistant);
                model.closest("label")?.classList.toggle("ghh3-opt-hidden", !custom);
                url.closest("label")?.classList.toggle("ghh3-opt-hidden", !custom);
                protocol.closest("label")?.classList.toggle("ghh3-opt-hidden", !custom);
                const preset = optimizerProviders[provider.value];
                // 只有预设真的带地址时才覆盖输入框：切到「提示词小助手」（url 为空）
                // 不能把 custom 里已经填好的 URL/Model 清掉，否则切回来就空了。
                if (!custom && preset && preset.url) { url.value = preset.url; model.value = preset.model; protocol.value = preset.protocol; }
            };
            url.value = current.api_url || ""; model.value = current.model || ""; protocol.value = current.protocol || "openai";
            provider.addEventListener("change", () => {
                const previousProvider = provider.dataset.previousValue || current.provider || "assistant";
                providerApiKeys[previousProvider] = key.value;
                key.value = providerApiKeys[provider.value] || "";
                provider.dataset.previousValue = provider.value;
                sync();
            }); sync();
            provider.dataset.previousValue = provider.value;
            const actions = make("div"); actions.className = "ghh3-opt-actions";
            const cancel = make("button", {}, t("Cancel")); const save = make("button", {}, t("Save")); actions.append(cancel, save); dialog.append(actions);
            const close = () => overlay.remove(); cancel.onclick = close; overlay.addEventListener("pointerdown", event => { if (event.target === overlay) close(); });
            save.onclick = async () => {
                const preset = optimizerProviders[provider.value];
                const assistant = provider.value === "assistant";
                const selectedModel = assistant ? assistantModel.value : model.value;
                providerApiKeys[provider.value] = key.value;
                providerModels[provider.value] = selectedModel;
                normalizeMaxTokens();
                const body = { provider: provider.value, assistant_service: assistant ? assistantService.value : "", rule: ruleSelect.value, api_url: provider.value === "custom" ? url.value : preset?.url || url.value, model: selectedModel, protocol: provider.value === "custom" ? protocol.value : preset?.protocol || protocol.value, read_media: readMedia.checked, unload_after: unloadAfter.checked, max_tokens: Number(maxTokens.value), auto_optimize: autoOptimize.checked, api_keys: { ...providerApiKeys }, provider_models: { ...providerModels } };
                body.api_key = key.value;
                body.has_api_key = !!key.value;
                optimizerSettings = body; refreshOptimizerName(); persistState(); close();
            };
            document.body.append(overlay);
        }).catch(error => alert(error.message));
    }
    function showOptimizerConfigPrompt() {
        const overlay = make("div"); overlay.className = "ghh3-opt-overlay";
        const dialog = make("div"); dialog.className = "ghh3-opt-dialog"; overlay.append(dialog);
        dialog.append(make("div", {}, t("Prompt optimizer API is not configured. Open settings now?")));
        const actions = make("div"); actions.className = "ghh3-opt-actions";
        const cancel = make("button", {}, t("Cancel")); const confirm = make("button", {}, t("Confirm")); actions.append(cancel, confirm); dialog.append(actions);
        const close = () => overlay.remove(); cancel.onclick = close; confirm.onclick = () => { close(); openOptimizerSettings(); };
        document.body.append(overlay);
    }
    function lowImageData(url) {
        return new Promise((resolve, reject) => {
            const image = new Image(); image.crossOrigin = "anonymous";
            image.onload = () => {
                const scale = Math.min(1, 512 / Math.max(image.naturalWidth, image.naturalHeight));
                const canvasEl = document.createElement("canvas"); canvasEl.width = Math.max(1, Math.round(image.naturalWidth * scale)); canvasEl.height = Math.max(1, Math.round(image.naturalHeight * scale));
                canvasEl.getContext("2d", { alpha: false }).drawImage(image, 0, 0, canvasEl.width, canvasEl.height);
                resolve(canvasEl.toDataURL("image/jpeg", .42));
            };
            image.onerror = () => reject(new Error("Unable to read reference image")); image.src = url;
        });
    }
    function lowVideoFrames(url) {
        return new Promise((resolve, reject) => {
            const video = document.createElement("video"); video.crossOrigin = "anonymous"; video.muted = true; video.preload = "metadata";
            video.onloadedmetadata = async () => {
                try {
                    const duration = Number.isFinite(video.duration) ? video.duration : 0;
                    const times = duration > 0 ? [0, duration / 2, Math.max(0, duration - .04)] : [0];
                    const frames = [];
                    for (const time of times) {
                        const target = Math.min(time, Math.max(0, duration - .001));
                        if (video.readyState < 2 || Math.abs(video.currentTime - target) > .002) {
                            await new Promise((done, fail) => {
                                const timeout = setTimeout(() => fail(new Error("Video frame seek timed out")), 10000);
                                video.onseeked = () => { clearTimeout(timeout); done(); };
                                video.currentTime = target;
                            });
                        }
                        const scale = Math.min(1, 512 / Math.max(video.videoWidth, video.videoHeight));
                        const canvasEl = document.createElement("canvas"); canvasEl.width = Math.max(1, Math.round(video.videoWidth * scale)); canvasEl.height = Math.max(1, Math.round(video.videoHeight * scale));
                        canvasEl.getContext("2d", { alpha: false }).drawImage(video, 0, 0, canvasEl.width, canvasEl.height);
                        frames.push(canvasEl.toDataURL("image/jpeg", .42));
                    }
                    resolve(frames);
                } catch (error) { reject(error); }
            };
            video.onerror = () => reject(new Error("Unable to read reference video")); video.src = url;
        });
    }
    function optimizerMediaSpecs() {
        const specs = [];
        if (state.mode === "text_keyframes") {
            const task = resolvedTaskType();
            const frames = ["first_frame", "last_frame"].filter(slot => media.has(slot));
            frames.forEach((slot, index) => specs.push({ slot, kind: "image", label: task === "FL2VA" ? `picture ${index + 1}` : `<picture ${index + 1}>` }));
            if (media.has("hybrid_audio")) specs.push({ slot: "hybrid_audio", kind: "audio", label: "<audio 1>" });
            return specs;
        }
        const images = [...media.entries()].filter(([slot, entry]) => slot.startsWith("ref_image_") && entry?.kind === "image").sort((a,b) => a[0].localeCompare(b[0]));
        const videos = [...media.entries()].filter(([slot, entry]) => slot.startsWith("ref_video_") && entry?.kind === "video").sort((a,b) => a[0].localeCompare(b[0]));
        const audios = [...media.entries()].filter(([slot, entry]) => slot.startsWith("ref_audio_") && entry?.kind === "audio").sort((a,b) => a[0].localeCompare(b[0]));
        images.forEach(([slot], index) => specs.push({ slot, kind: "image", label: `<picture ${index + 1}>` }));
        videos.forEach(([slot], index) => specs.push({ slot, kind: "video", label: `<video ${index + 1}>` }));
        let audioOrdinal = 1;
        videos.forEach(([slot, entry]) => { if (!entry.muted) specs.push({ slot, kind: "audio", label: `<audio ${audioOrdinal++}>`, labelOnly: true }); });
        audios.forEach(([slot]) => specs.push({ slot, kind: "audio", label: `<audio ${audioOrdinal++}>` }));
        return specs;
    }
    async function optimizerMediaPayload(specs) {
        const payload = [];
        for (const spec of specs) {
            const entry = media.get(spec.slot);
            if (!entry) continue;
            const item = { kind: spec.kind, label: spec.label, labelOnly: !!spec.labelOnly };
            if (optimizerSettings?.read_media !== false && spec.kind === "image") {
                item.images = [await lowImageData(fileUrl(entry.name))];
            }
            else if (optimizerSettings?.read_media !== false && spec.kind === "video" && !spec.labelOnly) {
                item.images = await lowVideoFrames(fileUrl(entry.name));
            }
            payload.push(item);
        }
        return payload;
    }
    function optimizerContextSignature(specs, mode = state.mode, task = resolvedTaskType(), duration = Number(durationWidget?.value || 5), context = optimizerTaskContext(specs, mode)) {
        return JSON.stringify({
            group: brActive,
            task, duration, mode, context,
            media: specs.map(spec => [spec.slot, spec.kind, spec.label, media.get(spec.slot)?.name || "", !!media.get(spec.slot)?.muted]),
            settings: optimizerSettings && [optimizerSettings.provider, optimizerSettings.assistant_service, optimizerSettings.rule, optimizerSettings.api_url, optimizerSettings.model, optimizerSettings.protocol, optimizerSettings.read_media, optimizerSettings.unload_after, optimizerSettings.max_tokens],
        });
    }
    function optimizerTaskContext(specs, mode = state.mode, audioMode = widget(node, "audio_mode")?.value || "native") {
        const keyframes = specs
            .filter(spec => spec.slot === "first_frame" || spec.slot === "last_frame")
            .map(spec => ({
                label: spec.label,
                role: spec.slot === "first_frame" ? "exact_first_frame" : "exact_last_frame",
            }));
        return {
            main_mode: mode,
            keyframes,
            audio_mode: audioMode,
        };
    }
    function applyOptimizedPrompt(value, before, targetMode = state.mode) {
        promptByMode[targetMode] = value;
        optimizerBeforeByMode[targetMode] = before;
        if (state.mode === targetMode) {
            optimizerBefore = before;
            prompt.value = value; renderPromptHighlights(); setPromptWidget(node, value);
            syncGroupPrompt(value);
            if (brGroups.length >= 1 && brActive >= 0 && brActive < brGroups.length) {
                const g = brGroups[brActive];
                g.modePrompts = g.modePrompts || {};
                g.modePrompts[targetMode] = value;
                g.modeBefore = g.modeBefore || {};
                g.modeBefore[targetMode] = before ?? null;
                g.optimizer_before = before ?? null;
                // 必须立刻落盘：只写内存不 saveGroups() 的话 segments_json 里没有这份快照，
                // 刷新网页后「恢复优化前」就失效了。
                saveGroups();
            }
            resetPrompt.classList.add("visible");
        }
        persistState();
    }
    function playOptimizerCompleteSound() {
        try {
            optimizerCompleteAudio?.pause();
            optimizerCompleteAudio = new Audio(OPTIMIZER_DONE_SOUND_URL);
            optimizerCompleteAudio.volume = 0.6;
            optimizerCompleteAudio.play().catch(() => {});
        } catch {}
    }
    optimizerGear.onclick = openOptimizerSettings;
    resetPrompt.onclick = () => {
        // 分组模式：只还原激活组自己的优化前文本，绝不跨组/跨上下文。
        // 注意：该组没有快照时要往下落到「按模式存的快照」，不能直接 return——
        // 参考模式（all_reference）的优化结果存的是 optimizerBeforeByMode，
        // 分组那一份可能是 null，直接 return 会表现为「点了没反应」。
        if (brGroups.length >= 1 && brActive >= 0 && brActive < brGroups.length) {
            const g = brGroups[brActive];
            const own = (g.modeBefore && g.modeBefore[state.mode] !== undefined)
                ? g.modeBefore[state.mode]
                : g.optimizer_before;
            if (own != null) {
                prompt.value = cleanPrompt(own); renderPromptHighlights(); setPromptWidget(node, prompt.value);
                promptByMode[state.mode] = prompt.value;
                brGroups[brActive].prompt = prompt.value;
                if (g.modeBefore) g.modeBefore[state.mode] = null;
                g.optimizer_before = null;
                // 恢复的文本也写回该模式那一份
                if (g.modePrompts) g.modePrompts[state.mode] = prompt.value;
                saveGroups();
                optimizerBeforeByMode[state.mode] = null; optimizerBefore = null;
                resetPrompt.classList.remove("visible"); persistState();
                return;
            }
        }
        if (optimizerBefore == null) return;
        if (optimizerCache?.originalPrompt === optimizerBefore) optimizerCache.result = prompt.value;
        prompt.value = optimizerBefore; renderPromptHighlights(); promptByMode[state.mode] = prompt.value; setPromptWidget(node, prompt.value); syncGroupPrompt(optimizerBefore);
        optimizerBeforeByMode[state.mode] = null;
        optimizerBefore = null; resetPrompt.classList.remove("visible"); persistState();
    };
    async function cancelOptimization() {
        if (!optimizing) return;
        const requestId = optimizerRequestId;
        optimizerAbort?.abort();
        if (requestId) {
            api.fetchApi(`${OPTIMIZER_ROUTE}/cancel`, { method: "POST", body: new Blob([JSON.stringify({ request_id: requestId })], { type: "application/json" }) }).catch(() => {});
        }
    }
    function resemblesOfficialPrompt(value, task = resolvedTaskType()) {
        const text = String(value || "").toLowerCase();
        const fields = task === "Ref2VA" || task === "Hybrid"
            ? ["subject_definitions:", "summary:", "retention_analysis:", "detailed_description:", "overall_soundscape:", "non_diegetic_music:"]
            : ["integrated_multimodal_description:", "overall_soundscape:", "non_diegetic_music:"];
        return fields.every(field => text.includes(field.toLowerCase())) && /\[shot\s*1\]/i.test(text);
    }
    async function waitWithAbort(milliseconds, signal) {
        await new Promise((resolve, reject) => {
            let timer;
            const aborted = () => { clearTimeout(timer); reject(new DOMException("Aborted", "AbortError")); };
            if (signal?.aborted) return aborted();
            timer = setTimeout(() => { signal?.removeEventListener("abort", aborted); resolve(); }, milliseconds);
            signal?.addEventListener("abort", aborted, { once: true });
        });
    }
    async function runPromptOptimization({ automatic = false } = {}) {
        if (optimizing || node.graph !== app.graph || (node.mode != null && node.mode !== 0)) return false;
        const optimizationMode = state.mode;
        const before = prompt.value;
        const task = resolvedTaskType();
        const duration = Number(durationWidget?.value || 5);
        const audioMode = widget(node, "audio_mode")?.value || "native";
        if (automatic && resemblesOfficialPrompt(before, task)) return false;
        const specs = optimizerMediaSpecs();
        const taskContext = optimizerTaskContext(specs, optimizationMode, audioMode);
        try {
            await loadOptimizerSettings();
            if (automatic && !optimizerSettings?.auto_optimize) return false;
            if (optimizerSettings?.provider !== "assistant" && !optimizerSettings?.has_api_key) {
                if (!automatic) showOptimizerConfigPrompt();
                return false;
            }
            const contextSignature = optimizerContextSignature(specs, optimizationMode, task, duration, taskContext);
            if (optimizerCache?.contextSignature === contextSignature && optimizerCache?.result && (before === optimizerCache.originalPrompt || before === optimizerCache.result)) { applyOptimizedPrompt(optimizerCache.result, optimizerCache.originalPrompt, optimizationMode); return true; }
            optimizing = true; optimizerRequestId = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`; optimizerAbort = new AbortController();
            optimizePrompt.classList.add("ghh3-prompt-loading"); elapsedPrompt.classList.add("visible");
            const started = performance.now();
            const refreshElapsed = () => { elapsedPrompt.textContent = `${t("Optimizing")}：${Math.floor((performance.now() - started) / 1000)} s`; };
            refreshElapsed(); optimizerTimer = setInterval(refreshElapsed, 1000);
            const mediaPayload = await optimizerMediaPayload(specs);
            const timeout = setTimeout(() => {
                const requestId = optimizerRequestId;
                optimizerAbort?.abort();
                if (requestId) api.fetchApi(`${OPTIMIZER_ROUTE}/cancel`, { method: "POST", body: new Blob([JSON.stringify({ request_id: requestId })], { type: "application/json" }) }).catch(() => {});
            }, 200000);
            let response;
            let data;
            try {
                const requestBody = { request_id: optimizerRequestId, prompt: before, task, duration, media: mediaPayload, context: taskContext, config: optimizerSettings };
                // RunningHub must use the single-request endpoint. Its hosted
                // reverse proxy may route separate /start and /status calls to
                // different workers, while the in-process async job registry
                // only exists in the worker that received /start. The direct
                // endpoint keeps the RH polling loop on one request and matches
                // the stable pre-async behavior.
                response = await api.fetchApi(`${OPTIMIZER_ROUTE}/optimize`, { method: "POST", signal: optimizerAbort.signal, body: new Blob([JSON.stringify(requestBody)], { type: "application/json" }) });
                const text = await response.text();
                try { data = JSON.parse(text); }
                catch { throw new Error(/^\s*(?:<!doctype\s+html|<html)/i.test(text) ? "云端网关返回了网页而不是节点数据" : "提示词优化接口返回了无效数据"); }
                if (!response.ok) throw new Error(data.error || "Prompt optimization failed");
            } finally { clearTimeout(timeout); }
            optimizerCache = { contextSignature, originalPrompt: before, result: data.prompt }; applyOptimizedPrompt(data.prompt, before, optimizationMode); playOptimizerCompleteSound();
            return true;
        } catch (error) {
            if (!automatic && error.name !== "AbortError") alert(error.message);
            return false;
        }
        finally {
            clearInterval(optimizerTimer); optimizerTimer = null; optimizerAbort = null; optimizerRequestId = null; optimizing = false;
            elapsedPrompt.classList.remove("visible"); elapsedPrompt.textContent = ""; optimizePrompt.classList.remove("ghh3-prompt-loading");
        }
    }
    optimizePrompt.onclick = async () => {
        if (optimizing) { await cancelOptimization(); return; }
        await runPromptOptimization();
    };
    const autoOptimizeBeforeQueue = () => runPromptOptimization({ automatic: true });
    autoOptimizerHandlers.add(autoOptimizeBeforeQueue);
    installAutoOptimizerQueueHook();
    // undefined = pointer is outside a paste target; null = the generic
    // "add media" target, where accept() chooses the next compatible slot.
    let hoverPasteSlot;
    let activeMedia = null;
    let closeActiveTrimEditor = null;
    const decodedAudioCache = new Map();
    const formatMediaTime = value => String(Math.max(0, Math.floor(Number(value) || 0))).padStart(2, "0");
    const formatAudioMediaTime = value => String(Math.max(0, Math.round(Number(value) || 0))).padStart(2, "0");
    const stopActiveMedia = () => { if (!activeMedia) return; activeMedia.media.pause(); activeMedia.media.currentTime = activeMedia.resetTime ?? 0; activeMedia.setPlaying(false); activeMedia.onStop?.(); activeMedia = null; };
    const mediaIcon = playing => playing ? '<svg viewBox="0 0 12 12"><path d="M3 2v8M9 2v8" fill="none" stroke="rgba(255,255,255,.6)" stroke-width="1.5"/></svg>' : '<svg viewBox="0 0 12 12"><path d="M2.5 1.5 10 6l-7.5 4.5Z" fill="rgba(255,255,255,.6)" stroke="rgba(255,255,255,.6)" stroke-width="1"/></svg>';
    const formatTrimTime = value => {
        const seconds = Math.max(0, Number(value) || 0);
        const minutes = Math.floor(seconds / 60);
        return `${String(minutes).padStart(2, "0")}:${(seconds - minutes * 60).toFixed(3).padStart(6, "0")}`;
    };
    async function decodeAudioFile(name) {
        if (decodedAudioCache.has(name)) return decodedAudioCache.get(name);
        const pending = (async () => {
            const response = await fetch(fileUrl(name));
            if (!response.ok) throw new Error(`${t("Audio decoding failed")}: ${response.status}`);
            const bytes = await response.arrayBuffer();
            const AudioContextClass = window.AudioContext || window.webkitAudioContext;
            if (!AudioContextClass) throw new Error(t("Audio decoding failed"));
            const context = new AudioContextClass();
            try { return await context.decodeAudioData(bytes.slice(0)); }
            finally { await context.close().catch(() => {}); }
        })();
        decodedAudioCache.set(name, pending);
        try { return await pending; }
        catch (error) { decodedAudioCache.delete(name); throw error; }
    }
    /** 视频取用区间：只把源视频的某一段喂给模型（起止秒，24fps 自动换算帧数）。 */
    async function openVideoTrimEditor(slot, entry) {
        closeActiveTrimEditor?.();
        stopActiveMedia();
        const overlay = make("div"); overlay.className = "ghh3-trim-overlay";
        const dialog = make("div"); dialog.className = "ghh3-trim-dialog";
        dialog.appendChild(make("div", {}, t("Video clip range"))).className = "ghh3-trim-title";
        const previewWrap = make("div"); previewWrap.className = "ghh3-video-trim-preview";
        const video = make("video"); video.src = fileUrl(entry.name); video.controls = true; video.preload = "metadata";
        video.style.cssText = "width:100%;max-height:230px;background:#0d1720;border-radius:6px";
        previewWrap.appendChild(video); dialog.appendChild(previewWrap);
        const track = make("div"); track.className = "ghh3-video-trim-track";
        const selection = make("div"); selection.className = "ghh3-video-trim-selection";
        const handleStart = make("div"); handleStart.className = "ghh3-video-trim-handle";
        const handleEnd = make("div"); handleEnd.className = "ghh3-video-trim-handle";
        track.append(selection, handleStart, handleEnd); dialog.appendChild(track);
        const times = make("div"); times.className = "ghh3-trim-times";
        const timeBox = label => { const box = make("div", {}, t(label)); box.className = "ghh3-trim-time"; const value = make("strong", {}, "--"); box.appendChild(value); times.appendChild(box); return { box, value }; };
        const startBox = timeBox("Start"), endBox = timeBox("End"), lengthBox = timeBox("Selected duration");
        const syncDuration = make("button", {}, t("Sync target duration")); syncDuration.className = "ghh3-trim-sync"; lengthBox.box.appendChild(syncDuration);
        dialog.appendChild(times);
        const inputs = make("div"); inputs.className = "ghh3-video-trim-inputs";
        const startInput = make("input"); startInput.type = "number"; startInput.min = "0"; startInput.step = "0.1";
        const endInput = make("input"); endInput.type = "number"; endInput.min = "0"; endInput.step = "0.1";
        const inputRow = (label, input) => { const row = make("label"); row.append(make("span", {}, t(label)), input); inputs.appendChild(row); return input; };
        inputRow("Start", startInput); inputRow("End", endInput);
        // 2026-12-22 璃柚：把播放器当前时间一键设为 开始/结束（选任意中段更顺手）
        const markStartBtn = make("button", {}, t("Start = playhead")); markStartBtn.type = "button"; markStartBtn.className = "ghh3-trim-sync";
        const markEndBtn = make("button", {}, t("End = playhead")); markEndBtn.type = "button"; markEndBtn.className = "ghh3-trim-sync";
        inputs.append(markStartBtn, markEndBtn);
        // 2026-12-22 璃柚：上传帧率下拉已删（实测 12fps 丢细节、质量差）→ 一律 24fps（后端也不再读 refFps）
        /* BlackRinRemake video-scale v1 */
        // 上传分辨率：源文件只在解码阶段吃内存与时间（编码前已按画布预算缩放），
        // 所以压缩副本不影响画质，只让解码更轻。留空=原始分辨率。
        const heightSelect = make("select");
        [[0, t("Original size")], [720, "720p"], [480, "480p"]].forEach(([value, text]) => {
            const option = make("option", null, text);
            option.value = String(value);
            heightSelect.appendChild(option);
        });
        heightSelect.style.cssText = "width:92px;box-sizing:border-box;background:#1d2b36;color:#dce7ee;border:1px solid #3a4d5b;border-radius:4px;padding:4px 6px;font:12px Arial,sans-serif";
        const heightRow = make("label"); heightRow.append(make("span", {}, t("Upload resolution")), heightSelect);
        inputs.appendChild(heightRow);
        heightSelect.value = String(Number(entry.refHeight) || 0);
        const heightHint = make("span"); heightHint.style.cssText = "color:#7f97a6;font-size:10px"; inputs.appendChild(heightHint);
        const paintHeightHint = () => {
            const target = Number(heightSelect.value) || 0;
            heightHint.textContent = target
                ? (isChineseLocale() ? `保存时生成 ${target}p 副本，源文件保留` : `Saves a ${target}p copy, source kept`)
                : (isChineseLocale() ? "保持原始分辨率" : "Keep the original resolution");
        };
        heightSelect.onchange = paintHeightHint;
        paintHeightHint();
        // 2026-12-22 璃柚：参考视频人脸打码（按视频独立）—— 存 entry.faceMosaic，后端按槽位读
        const faceMosaicBox = make("input"); faceMosaicBox.type = "checkbox"; faceMosaicBox.checked = !!entry.faceMosaic;
        const faceMosaicRow = make("label");
        faceMosaicRow.style.cssText = "display:inline-flex;align-items:center;gap:4px;white-space:nowrap;color:#cbd8e4;font-size:11px";
        faceMosaicRow.append(faceMosaicBox, make("span", {}, t("Face mosaic")));
        inputs.appendChild(faceMosaicRow);
        /* /BlackRinRemake video-scale v1 */
        const framesHint = make("span"); framesHint.style.cssText = "color:#7f97a6;font-size:10px"; inputs.appendChild(framesHint);
        dialog.appendChild(inputs);
        const multiHint = typeof brGroups !== "undefined" && brGroups.length >= 2
            ? (isChineseLocale()
                ? `　多段模式（当前 ${brGroups.length} 组）：这里的起点是整条时间轴的起点，各组按顺序各取自己那一段做参考。`
                : `  Multi-segment (${brGroups.length} groups): this start is the timeline origin; each group takes its own slice in order.`)
            : "";
        const hint = make("div", {}, (isChineseLocale()
            ? "拖动下方两个把手选择要用到的那一段；播放器可用来确认内容。参考视频自带的音轨会跟着同区间一起切（参考视频按 24fps 送编码）。"
            : "Drag the handles to pick the segment; the player confirms content. The clip's own audio follows the same range. Reference video always goes to the encoder at 24 fps.") + multiHint);
        hint.className = "ghh3-trim-hint"; dialog.appendChild(hint);
        const actions = make("div"); actions.className = "ghh3-trim-actions";
        const cancel = make("button", {}, t("Cancel"));
        const save = make("button", {}, t("Save")); save.disabled = true;
        actions.append(cancel, save); dialog.appendChild(actions); overlay.appendChild(dialog); document.body.appendChild(overlay);
        const close = () => { video.pause(); video.removeAttribute("src"); video.load(); closeActiveTrimEditor = null; overlay.remove(); };
        closeActiveTrimEditor = close;
        cancel.onclick = close;
        overlay.addEventListener("pointerdown", event => { if (event.target === overlay) close(); });

        let duration = 0;
        let start = 0;
        let end = 0;
        const minSelection = 0.1;
        const clampRange = (nextStart, nextEnd) => {
            const lo = Math.max(0, Math.min(duration, nextStart));
            const hi = Math.max(lo + minSelection, Math.min(duration, nextEnd));
            start = Math.min(lo, Math.max(0, duration - minSelection));
            end = Math.min(duration, Math.max(start + minSelection, hi));
        };
        const paint = () => {
            if (!duration) return;
            selection.style.left = `${(start / duration) * 100}%`;
            selection.style.width = `${((end - start) / duration) * 100}%`;
            handleStart.style.left = `${(start / duration) * 100}%`;
            handleEnd.style.left = `${(end / duration) * 100}%`;
            startBox.value.textContent = `${formatAudioMediaTime(start)}s`;
            endBox.value.textContent = `${formatAudioMediaTime(end)}s`;
            lengthBox.value.textContent = `${formatAudioMediaTime(end - start)}s`;
            const uploaded = Math.max(5, Math.round((end - start) * 24));
            framesHint.textContent = isChineseLocale()
                ? `上传 ${uploaded} 帧（24fps）`
                : `${uploaded} frames uploaded @24fps`;
            if (document.activeElement !== startInput) startInput.value = start.toFixed(2);
            if (document.activeElement !== endInput) endInput.value = end.toFixed(2);
        };
        const applyDrag = (which, event) => {
            if (!duration) return;
            const rect = track.getBoundingClientRect();
            const ratio = rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0;
            const value = Math.max(0, Math.min(duration, ratio * duration));
            if (which === "start") clampRange(value, end);
            else clampRange(start, value);
            paint();
        };
        const bindHandle = (handle, which) => {
            handle.onpointerdown = event => {
                event.stopPropagation(); event.preventDefault();
                handle.setPointerCapture(event.pointerId);
                const move = moveEvent => applyDrag(which, moveEvent);
                const up = () => {
                    handle.removeEventListener("pointermove", move);
                    handle.removeEventListener("pointerup", up);
                };
                handle.addEventListener("pointermove", move);
                handle.addEventListener("pointerup", up);
                applyDrag(which, event);
            };
        };
        bindHandle(handleStart, "start");
        bindHandle(handleEnd, "end");
        startInput.onchange = () => { clampRange(Number(startInput.value) || 0, end); paint(); };
        endInput.onchange = () => { clampRange(start, Number(endInput.value) || 0); paint(); };
        markStartBtn.onclick = () => { clampRange(Math.max(0, Math.min(Number(video.currentTime) || 0, end - minSelection)), end); paint(); };
        markEndBtn.onclick = () => { clampRange(start, Math.max(start + minSelection, Number(video.currentTime) || 0)); paint(); };
        syncDuration.onclick = () => {
            const target = Math.max(0, Number(durationWidget?.value) || 5);
            if (duration <= target) clampRange(0, duration);
            else clampRange(Math.min(start, duration - target), Math.min(duration, Math.min(start, duration - target) + target));
            paint();
        };
        save.onclick = async () => {
            /* BlackRinRemake video-scale v1 */
            const targetHeight = Number(heightSelect.value) || 0;
            const sourceName = entry.refSourceName || entry.name;
            if (targetHeight && Number(entry.refHeight) !== targetHeight) {
                save.disabled = true; cancel.disabled = true;
                const savedLabel = save.textContent;
                save.textContent = t("Compressing…");
                try {
                    const response = await fetch("/blackrin/minimax-h3/video/compress", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ name: sourceName, height: targetHeight }),
                    });
                    const data = await response.json().catch(() => ({}));
                    if (!response.ok || !data?.name) throw new Error(data?.error || `HTTP ${response.status}`);
                    if (data.skipped) {
                        // 源视频短边已经 ≤ 目标值：重编码只掉画质、不省解码，原地不动
                        uploadNotice = isChineseLocale()
                            ? `源视频已是 ${data.width}x${data.height}，短边不超过 ${targetHeight}p，无需压缩`
                            : `Source is already ${data.width}x${data.height}; ${targetHeight}p compression skipped`;
                    } else {
                        entry.name = data.name;
                        entry.refSourceName = sourceName;
                        entry.refHeight = targetHeight;
                    }
                } catch (error) {
                    uploadNotice = `${t("Compress failed")}: ${error?.message || error}`;
                    save.disabled = false; cancel.disabled = false; save.textContent = savedLabel;
                    close();
                    render();
                    return;
                }
                save.textContent = savedLabel;
                save.disabled = false; cancel.disabled = false;
            } else if (!targetHeight && entry.refHeight) {
                if (entry.refSourceName) entry.name = entry.refSourceName;
                delete entry.refHeight; delete entry.refSourceName;
            }
            /* /BlackRinRemake video-scale v1 */
            // 文件名可能已经换成压缩副本：隐藏输入槽必须同步，否则执行时仍读源文件
            setMediaWidget(node, slot, entry.name);
            const trimmed = end - start > minSelection && (start > 0.001 || end < duration - 0.001);
            entry.originalDuration = duration;
            delete entry.refFps;   // 2026-12-22 璃柚：帧率档位已删，一律 24fps（清掉老工作流残留值）
            if (faceMosaicBox.checked) entry.faceMosaic = true; else delete entry.faceMosaic;
            if (trimmed) {
                // 2026-12-22 璃柚：选了子区间 → 物理剪一份副本（解码只解剪后那段，省 decode）。
                // 失败就退回原来的「非破坏裁剪」（只存 trimStart/trimEnd）。
                let trimmedOk = false;
                save.disabled = true; cancel.disabled = true;
                const savedLabel = save.textContent; save.textContent = t("Trimming…");
                try {
                    const resp = await fetch("/blackrin/minimax-h3/video/trim", {
                        method: "POST", headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ name: entry.name, start, end }),
                    });
                    const data = await resp.json().catch(() => ({}));
                    if (!resp.ok || !data?.name) throw new Error(data?.error || `HTTP ${resp.status}`);
                    entry.refTrimFrom = entry.name;
                    entry.name = data.name;
                    entry.trimStart = 0; entry.trimEnd = null;
                    trimmedOk = true;
                } catch (error) {
                    console.warn("[MiniMax H3 Integration] trim copy failed:", error);
                }
                save.textContent = savedLabel; save.disabled = false; cancel.disabled = false;
                if (!trimmedOk) { entry.trimStart = start; entry.trimEnd = end; }
            } else {
                entry.trimStart = 0; entry.trimEnd = null;
            }
            setMediaWidget(node, slot, entry.name);
            media.set(slot, entry);
            persistState();
            close();
            render();
        };
        video.onloadedmetadata = () => {
            duration = Number.isFinite(video.duration) ? video.duration : 0;
            if (duration <= 0) { framesHint.textContent = "无法读取视频时长"; return; }
            const savedStart = Number(entry.trimStart) || 0;
            const savedEnd = Number(entry.trimEnd);
            // 没存过选区就默认用整条视频：参考素材不该被节点时长悄悄截短。
            if (savedEnd > savedStart) clampRange(savedStart, savedEnd);
            else clampRange(0, duration);
            save.disabled = false;
            paint();
        };
    }

    async function openAudioTrimEditor(slot, entry) {
        closeActiveTrimEditor?.();
        stopActiveMedia();
        const sourceName = entry.originalName || entry.name;
        const overlay = make("div"); overlay.className = "ghh3-trim-overlay";
        const dialog = make("div"); dialog.className = "ghh3-trim-dialog";
        dialog.appendChild(make("div", {}, t("Audio trim"))).className = "ghh3-trim-title";
        const waveWrap = make("div"); waveWrap.className = "ghh3-trim-wave-wrap";
        const wave = make("canvas"); wave.className = "ghh3-trim-wave";
        const loading = make("div", {}, "…"); loading.className = "ghh3-trim-loading";
        waveWrap.append(wave, loading); dialog.appendChild(waveWrap);
        const times = make("div"); times.className = "ghh3-trim-times";
        const timeBox = label => { const box = make("div", {}, t(label)); box.className = "ghh3-trim-time"; const value = make("strong", {}, "--"); box.appendChild(value); times.appendChild(box); return { box, value }; };
        const startTime = timeBox("Start"), endTime = timeBox("End"), durationTime = timeBox("Selected duration");
        const startValue = startTime.value, endValue = endTime.value, durationValue = durationTime.value;
        const syncDuration = make("button", {}, t("Sync target duration")); syncDuration.className = "ghh3-trim-sync"; durationTime.box.appendChild(syncDuration);
        dialog.appendChild(times);
        const controls = make("div"); controls.className = "ghh3-trim-controls";
        const preview = make("button"); preview.className = "ghh3-trim-preview"; preview.disabled = true;
        controls.append(preview, make("span", {}, isChineseLocale() ? "滚轮缩放；中键拖动视图；点击选区播放/停止，选区内按住左键拖动选区位置" : "Wheel to zoom; middle-drag to pan; click selection to play/stop; hold left mouse inside selection to move it"));
        controls.lastChild.className = "ghh3-trim-hint"; dialog.appendChild(controls);
        const actions = make("div"); actions.className = "ghh3-trim-actions";
        const cancel = make("button", {}, t("Cancel"));
        const save = make("button", {}, t("Save")); save.disabled = true;
        actions.append(cancel, save); dialog.appendChild(actions); overlay.appendChild(dialog); document.body.appendChild(overlay);

        let buffer = null;
        let start = 0;
        let end = 0;
        let dragging = null;
        let dragOriginX = 0;
        let dragStart = 0;
        let dragEnd = 0;
        let pointerDownX = 0;
        let selectionMoved = false;
        let panOriginX = 0;
        let panViewStart = 0;
        let viewStart = 0;
        let viewEnd = 0;
        let previewAudio = null;
        let previewPlaying = false;
        let playheadFrame = 0;
        const minSelection = 0.05;
        const previewIcon = playing => playing
            ? '<svg viewBox="0 0 12 12"><rect x="2.5" y="2.5" width="7" height="7" rx=".6" fill="#dce7ee"/></svg>'
            : '<svg viewBox="0 0 12 12"><path d="M2.5 1.5 10 6l-7.5 4.5Z" fill="#dce7ee"/></svg>';
        preview.innerHTML = previewIcon(false);
        const stopPreview = (reset = true) => {
            if (!previewAudio) return;
            previewAudio.pause();
            if (reset) previewAudio.currentTime = start;
            previewPlaying = false;
            cancelAnimationFrame(playheadFrame); playheadFrame = 0;
            preview.innerHTML = previewIcon(false);
            drawWaveform();
        };
        const close = () => {
            stopPreview(false);
            previewAudio?.removeAttribute("src");
            overlay.remove();
            if (closeActiveTrimEditor === close) closeActiveTrimEditor = null;
        };
        closeActiveTrimEditor = close;
        cancel.onclick = close;
        overlay.onclick = event => { if (event.target === overlay) close(); };
        dialog.onclick = event => event.stopPropagation();

        const resizeCanvas = () => {
            const rect = wave.getBoundingClientRect();
            const ratio = Math.max(1, window.devicePixelRatio || 1);
            const width = Math.max(1, Math.round(rect.width * ratio));
            const height = Math.max(1, Math.round(rect.height * ratio));
            if (wave.width !== width || wave.height !== height) { wave.width = width; wave.height = height; }
            return { width, height, ratio };
        };
        const drawWaveform = () => {
            if (!buffer) return;
            const { width, height, ratio } = resizeCanvas();
            const context = wave.getContext("2d");
            context.clearRect(0, 0, width, height);
            context.fillStyle = "#0d1720"; context.fillRect(0, 0, width, height);
            const scaleHeight = 24 * ratio;
            const waveformHeight = Math.max(1, height - scaleHeight);
            const center = waveformHeight / 2;
            const channels = Array.from({ length: buffer.numberOfChannels }, (_, channel) => buffer.getChannelData(channel));
            const visibleDuration = Math.max(.001, viewEnd - viewStart);
            const firstSample = Math.max(0, Math.floor(viewStart * buffer.sampleRate));
            const lastSample = Math.min(buffer.length, Math.ceil(viewEnd * buffer.sampleRate));
            const visibleSamples = Math.max(1, lastSample - firstSample);
            const samplesPerPixel = Math.max(1, Math.floor(visibleSamples / width));
            context.strokeStyle = "#587080"; context.lineWidth = Math.max(1, ratio);
            context.beginPath();
            for (let x = 0; x < width; x++) {
                const from = firstSample + x * visibleSamples / width;
                const to = Math.min(lastSample, firstSample + (x + 1) * visibleSamples / width);
                let peak = 0;
                const stride = Math.max(1, Math.floor((to - from) / 32));
                for (let sample = Math.floor(from); sample < to; sample += stride) {
                    for (const data of channels) peak = Math.max(peak, Math.abs(data[sample] || 0));
                }
                const amplitude = Math.max(1, peak * (waveformHeight * .42));
                context.moveTo(x + .5, center - amplitude); context.lineTo(x + .5, center + amplitude);
            }
            context.stroke();
            const timeToX = seconds => (seconds - viewStart) / visibleDuration * width;
            const startX = timeToX(start), endX = timeToX(end);
            const clippedStartX = Math.max(0, Math.min(width, startX));
            const clippedEndX = Math.max(0, Math.min(width, endX));
            context.fillStyle = "rgba(4,10,15,.62)"; context.fillRect(0, 0, clippedStartX, waveformHeight); context.fillRect(clippedEndX, 0, width - clippedEndX, waveformHeight);
            context.fillStyle = "rgba(10,164,214,.16)"; context.fillRect(clippedStartX, 0, Math.max(0, clippedEndX - clippedStartX), waveformHeight);
            context.strokeStyle = "#27d9e5"; context.lineWidth = Math.max(2, 2 * ratio);
            for (const x of [startX, endX]) { if (x < 0 || x > width) continue; context.beginPath(); context.moveTo(x, 0); context.lineTo(x, waveformHeight); context.stroke(); }
            context.fillStyle = "#27d9e5";
            const handleWidth = 5 * ratio, handleHeight = 24 * ratio;
            if (startX >= 0 && startX <= width) context.fillRect(startX - handleWidth / 2, center - handleHeight / 2, handleWidth, handleHeight);
            if (endX >= 0 && endX <= width) context.fillRect(endX - handleWidth / 2, center - handleHeight / 2, handleWidth, handleHeight);
            const targetTickSeconds = visibleDuration / 7;
            const tickCandidates = [.01, .02, .05, .1, .2, .5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600];
            const tickStep = tickCandidates.find(value => value >= targetTickSeconds) || Math.ceil(targetTickSeconds / 3600) * 3600;
            const firstTick = Math.ceil(viewStart / tickStep) * tickStep;
            const formatTick = seconds => {
                if (tickStep < 1) return `${seconds.toFixed(tickStep < .1 ? 2 : 1)}s`;
                if (seconds < 60) return `${Math.round(seconds)}s`;
                const minutes = Math.floor(seconds / 60), remaining = Math.round(seconds % 60);
                return remaining ? `${minutes}:${String(remaining).padStart(2, "0")}` : `${minutes}m`;
            };
            context.fillStyle = "#0b141c"; context.fillRect(0, waveformHeight, width, scaleHeight);
            context.strokeStyle = "#435865"; context.lineWidth = Math.max(1, ratio);
            context.beginPath(); context.moveTo(0, waveformHeight + .5 * ratio); context.lineTo(width, waveformHeight + .5 * ratio); context.stroke();
            context.fillStyle = "#8095a3"; context.font = `${9 * ratio}px Arial,sans-serif`; context.textBaseline = "top";
            for (let seconds = firstTick; seconds <= viewEnd + tickStep * .001; seconds += tickStep) {
                const x = timeToX(seconds);
                if (x < 0 || x > width) continue;
                context.strokeStyle = "#536b79"; context.beginPath(); context.moveTo(x, waveformHeight); context.lineTo(x, waveformHeight + 5 * ratio); context.stroke();
                const label = formatTick(seconds);
                const labelWidth = context.measureText(label).width;
                const labelX = Math.max(2 * ratio, Math.min(width - labelWidth - 2 * ratio, x - labelWidth / 2));
                context.fillText(label, labelX, waveformHeight + 7 * ratio);
            }
            if (previewPlaying && previewAudio) {
                const playheadX = timeToX(previewAudio.currentTime);
                if (playheadX >= 0 && playheadX <= width) {
                    context.strokeStyle = "#fff"; context.lineWidth = Math.max(1, ratio);
                    context.beginPath(); context.moveTo(playheadX, 0); context.lineTo(playheadX, waveformHeight); context.stroke();
                }
            }
        };
        const updateTimes = () => {
            startValue.textContent = formatTrimTime(start);
            endValue.textContent = formatTrimTime(end);
            durationValue.textContent = `${(end - start).toFixed(3)} s`;
            drawWaveform();
        };
        const pointerSeconds = event => {
            const rect = waveWrap.getBoundingClientRect();
            return Math.max(0, Math.min(buffer.duration, viewStart + (event.clientX - rect.left) / rect.width * (viewEnd - viewStart)));
        };
        const startPreview = async () => {
            if (!previewAudio || end <= start) return;
            previewAudio.currentTime = start;
            try {
                await previewAudio.play();
                previewPlaying = true; preview.innerHTML = previewIcon(true);
                const animatePlayhead = () => {
                    if (!previewPlaying || !previewAudio) return;
                    if (previewAudio.currentTime >= end) { stopPreview(); return; }
                    const span = viewEnd - viewStart;
                    if (previewAudio.currentTime < viewStart || previewAudio.currentTime > viewEnd) {
                        viewStart = Math.max(0, Math.min(buffer.duration - span, previewAudio.currentTime - span * .08));
                        viewEnd = Math.min(buffer.duration, viewStart + span);
                    }
                    drawWaveform();
                    playheadFrame = requestAnimationFrame(animatePlayhead);
                };
                animatePlayhead();
            } catch {}
        };
        const togglePreview = () => previewPlaying ? stopPreview() : startPreview();
        waveWrap.onwheel = event => {
            if (!buffer) return;
            event.preventDefault(); event.stopPropagation();
            const rect = waveWrap.getBoundingClientRect();
            const anchorRatio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
            const anchorTime = viewStart + anchorRatio * (viewEnd - viewStart);
            const currentSpan = viewEnd - viewStart;
            const minimumSpan = Math.min(buffer.duration, Math.max(.25, (end - start) / 20));
            const nextSpan = Math.max(minimumSpan, Math.min(buffer.duration, currentSpan * (event.deltaY < 0 ? .8 : 1.25)));
            viewStart = Math.max(0, Math.min(buffer.duration - nextSpan, anchorTime - nextSpan * anchorRatio));
            viewEnd = viewStart + nextSpan;
            drawWaveform();
        };
        waveWrap.onpointerdown = event => {
            if (!buffer) return;
            event.preventDefault();
            if (event.button === 1) {
                dragging = "view";
                panOriginX = event.clientX;
                panViewStart = viewStart;
                waveWrap.classList.add("ghh3-trim-panning");
                waveWrap.setPointerCapture(event.pointerId);
                return;
            }
            if (event.button !== 0) return;
            const wasPlaying = previewPlaying;
            const seconds = pointerSeconds(event);
            const hitSeconds = Math.max((viewEnd - viewStart) * 10 / Math.max(1, waveWrap.clientWidth), .03);
            if (Math.abs(seconds - start) <= hitSeconds) dragging = "start";
            else if (Math.abs(seconds - end) <= hitSeconds) dragging = "end";
            else if (seconds > start && seconds < end) dragging = "selection";
            else dragging = Math.abs(seconds - start) < Math.abs(seconds - end) ? "start" : "end";
            dragOriginX = seconds; dragStart = start; dragEnd = end;
            pointerDownX = event.clientX; selectionMoved = false;
            waveWrap.dataset.wasPlaying = wasPlaying ? "1" : "0";
            waveWrap.setPointerCapture(event.pointerId);
        };
        waveWrap.onpointermove = event => {
            if (!buffer || !dragging) return;
            if (dragging === "view") {
                const span = viewEnd - viewStart;
                const deltaSeconds = -(event.clientX - panOriginX) / Math.max(1, waveWrap.clientWidth) * span;
                viewStart = Math.max(0, Math.min(buffer.duration - span, panViewStart + deltaSeconds));
                viewEnd = viewStart + span;
                drawWaveform();
                return;
            }
            const seconds = pointerSeconds(event);
            if (dragging === "selection" && !selectionMoved) {
                if (Math.abs(event.clientX - pointerDownX) < 4) return;
                selectionMoved = true;
            }
            if (dragging === "start") start = Math.max(0, Math.min(end - minSelection, seconds));
            else if (dragging === "end") end = Math.min(buffer.duration, Math.max(start + minSelection, seconds));
            else {
                const length = dragEnd - dragStart;
                const nextStart = Math.max(0, Math.min(buffer.duration - length, dragStart + seconds - dragOriginX));
                start = nextStart; end = nextStart + length;
            }
            updateTimes();
        };
        const finishDrag = event => {
            if (dragging === "view") {
                dragging = null;
                waveWrap.classList.remove("ghh3-trim-panning");
                try { waveWrap.releasePointerCapture(event.pointerId); } catch {}
                return;
            }
            const clickedSelection = dragging === "selection" && !selectionMoved;
            const wasPlaying = waveWrap.dataset.wasPlaying === "1";
            delete waveWrap.dataset.wasPlaying;
            dragging = null; try { waveWrap.releasePointerCapture(event.pointerId); } catch {}
            if (clickedSelection) wasPlaying ? stopPreview() : startPreview();
        };
        waveWrap.onpointerup = finishDrag; waveWrap.onpointercancel = finishDrag;
        preview.onclick = () => togglePreview();
        syncDuration.onclick = () => {
            if (!buffer) return;
            stopPreview();
            const target = Math.max(0, Number(durationWidget?.value) || 5);
            if (buffer.duration <= target) { start = 0; end = buffer.duration; }
            else {
                start = Math.max(0, Math.min(start, buffer.duration - target));
                end = Math.min(buffer.duration, start + target);
            }
            updateTimes();
        };
        save.onclick = async () => {
            if (!buffer) return;
            save.disabled = true; cancel.disabled = true; preview.disabled = true; save.textContent = `${t("Saving")}…`;
            stopPreview();
            try {
                entry.trimStart = start;
                entry.trimEnd = end;
                entry.originalDuration = buffer.duration;
                media.set(slot, entry);
                persistState();
                close();
                render();
            } catch (error) {
                console.error("[MiniMax H3 Integration]", error);
                alert(`${t("Audio trim failed")}: ${error.message || error}`);
                save.disabled = false; cancel.disabled = false; preview.disabled = false; save.textContent = t("Save");
            }
        };
        try {
            buffer = await decodeAudioFile(sourceName);
            if (!document.body.contains(overlay)) return;
            const targetDuration = Math.max(0, Number(durationWidget?.value) || 5);
            start = Math.max(0, Math.min(buffer.duration, Number.isFinite(Number(entry.trimStart)) ? Number(entry.trimStart) : 0));
            const savedEnd = Number(entry.trimEnd);
            end = Number.isFinite(savedEnd) && savedEnd > start ? Math.min(buffer.duration, savedEnd) : Math.min(buffer.duration, targetDuration);
            if (end - start < minSelection) { start = 0; end = Math.min(buffer.duration, Math.max(minSelection, targetDuration)); }
            previewAudio = new Audio(fileUrl(sourceName));
            previewAudio.preload = "auto";
            previewAudio.ontimeupdate = () => { if (previewPlaying && previewAudio.currentTime >= end) stopPreview(); };
            previewAudio.onended = () => stopPreview();
            viewStart = 0; viewEnd = buffer.duration;
            loading.remove(); preview.disabled = false; save.disabled = false; updateTimes();
        } catch (error) {
            loading.textContent = `${t("Audio decoding failed")}: ${error.message || error}`;
            console.error("[MiniMax H3 Integration]", error);
        }
    }
    let suppressMediaClickUntil = 0;
    function canReorderMedia(sourceSlot, targetSlot) {
        if (!sourceSlot || !targetSlot || sourceSlot === targetSlot) return false;
        const source = media.get(sourceSlot);
        const target = media.get(targetSlot);
        if (!source || !target) return false;
        if (state.mode === "text_keyframes") {
            return [sourceSlot, targetSlot].every(item => item === "first_frame" || item === "last_frame")
                && source.kind === "image" && target.kind === "image";
        }
        const reserved = new Set(["first_frame", "last_frame", "hybrid_audio"]);
        return !reserved.has(sourceSlot) && !reserved.has(targetSlot) && source.kind === target.kind;
    }
    function promptMediaIdentityOrder() {
        if (state.mode === "text_keyframes") {
            return {
                picture: ["first_frame", "last_frame"].map(mediaEntryForOrder).filter(entry => entry?.kind === "image"),
                video: [],
                audio: mediaEntryForOrder("hybrid_audio") ? [mediaEntryForOrder("hybrid_audio")] : [],
            };
        }
        const ordered = kind => mediaSlots.map(slot => [slot, mediaEntryForOrder(slot)])
            .filter(([slot, entry]) => !["first_frame", "last_frame", "hybrid_audio"].includes(slot) && entry?.kind === kind)
            .sort((a, b) => a[0].localeCompare(b[0]))
            .map(([, entry]) => entry);
        const orderedAudio = [
            ...videoSlots.map(slot => mediaEntryForOrder(slot)).filter(entry => entry?.kind === "video" && !entry.muted),
            ...audioSlots.slice(1).map(slot => mediaEntryForOrder(slot)).filter(entry => entry?.kind === "audio"),
        ];
        return {
            picture: ordered("image"),
            video: ordered("video"),
            audio: orderedAudio,
        };
    }
    function applyPromptMediaMappings(mappings) {
        if (!mappings.size) return;
        let value = String(prompt.value || "");
        const matches = promptMediaMatches(value);
        for (let index = matches.length - 1; index >= 0; index--) {
            const match = matches[index];
            const key = `${match.type}:${match.ordinal}`;
            if (!mappings.has(key)) continue;
            const replacementOrdinal = mappings.get(key);
            const replacement = replacementOrdinal == null ? "" : match.raw.replace(/\d+/, String(replacementOrdinal));
            value = value.slice(0, match.index) + replacement + value.slice(match.index + match.raw.length);
        }
        if (value === prompt.value) return;
        prompt.value = value;
        promptByMode[state.mode] = value;
        setPromptWidget(node, value);
        syncGroupPrompt(value);
    }
    function remapPromptAfterMediaChange(before, removeMissing = false) {
        const after = promptMediaIdentityOrder();
        const mappings = new Map();
        for (const type of ["picture", "video", "audio"]) {
            before[type].forEach((entry, index) => {
                const nextIndex = after[type].indexOf(entry);
                if (nextIndex >= 0 && nextIndex !== index) mappings.set(`${type}:${index + 1}`, nextIndex + 1);
                else if (nextIndex < 0 && removeMissing) mappings.set(`${type}:${index + 1}`, null);
            });
        }
        applyPromptMediaMappings(mappings);
    }
    function mediaEntryIsReferenced(beforeOrder, entry) {
        if (!entry || !prompt.value) return false;
        const type = entry.kind === "image" ? "picture" : entry.kind;
        const ordinal = beforeOrder[type]?.indexOf(entry);
        if (ordinal == null || ordinal < 0) return false;
        return promptMediaMatches(prompt.value).some(match => match.type === type && match.ordinal === ordinal + 1);
    }
    function remapPromptForMediaOrder(assignments, kind) {
        const entryAt = slot => assignments.has(slot) ? assignments.get(slot) : media.get(slot);
        const orderedKindSlots = targetKind => {
            if (targetKind === "image" && state.mode === "text_keyframes") {
                return ["first_frame", "last_frame"];
            }
            if (state.mode === "all_reference") {
                return targetKind === "image" ? imageSlots.slice(2)
                    : targetKind === "video" ? videoSlots : [];
            }
            return [...media.keys()]
                .filter(slot => !["first_frame", "last_frame", "hybrid_audio"].includes(slot))
                .filter(slot => mediaEntryForOrder(slot)?.kind === targetKind)
                .sort((a, b) => a.localeCompare(b));
        };
        const orderedAudioSlots = getter => {
            const videos = (state.mode === "all_reference" ? videoSlots : [...media.keys()])
                .filter(slot => getter(slot)?.kind === "video" && !getter(slot).muted)
                .sort((a, b) => a.localeCompare(b));
            const audios = (state.mode === "all_reference" ? audioSlots.slice(1) : [...media.keys()])
                .filter(slot => getter(slot)?.kind === "audio" && slot !== "hybrid_audio")
                .sort((a, b) => a.localeCompare(b));
            return [...videos, ...audios];
        };
        const mappings = new Map();
        const mapIdentityOrdinals = (type, beforeSlots, afterSlots, beforeGetter, afterGetter) => {
            beforeSlots.forEach((slot, index) => {
                const entry = beforeGetter(slot);
                if (!entry || entry.vacant) return;
                const nextIndex = afterSlots.findIndex(candidate => afterGetter(candidate) === entry);
                if (nextIndex >= 0 && nextIndex !== index) mappings.set(`${type}:${index + 1}`, nextIndex + 1);
            });
        };
        if (kind === "image" || kind === "video") {
            const slots = orderedKindSlots(kind);
            mapIdentityOrdinals(
                kind === "image" ? "picture" : "video",
                slots, slots, mediaEntryForOrder, entryAt,
            );
        }
        if (kind === "video" || kind === "audio") {
            const slots = orderedAudioSlots(mediaEntryForOrder);
            mapIdentityOrdinals(
                "audio",
                slots, slots, mediaEntryForOrder, entryAt,
            );
        }
        applyPromptMediaMappings(mappings);
    }
    function reorderMediaSlots(sourceSlot, targetSlot) {
        if (!canReorderMedia(sourceSlot, targetSlot)) return false;
        const source = media.get(sourceSlot);
        const driveSelection = captureDriveAudioSelection();
        const assignments = new Map();
        if (state.mode === "text_keyframes") {
            assignments.set(sourceSlot, media.get(targetSlot));
            assignments.set(targetSlot, source);
        } else {
            const slots = [...media.entries()]
                .filter(([slot, entry]) => !["first_frame", "last_frame", "hybrid_audio"].includes(slot) && entry?.kind === source.kind)
                .map(([slot]) => slot)
                .sort((a, b) => a.localeCompare(b));
            const sourceIndex = slots.indexOf(sourceSlot);
            const targetIndex = slots.indexOf(targetSlot);
            if (sourceIndex < 0 || targetIndex < 0) return false;
            const entries = slots.map(slot => media.get(slot));
            const [moved] = entries.splice(sourceIndex, 1);
            entries.splice(targetIndex, 0, moved);
            slots.forEach((slot, index) => assignments.set(slot, entries[index]));
        }
        remapPromptForMediaOrder(assignments, source.kind);
        for (const [slot, entry] of assignments) {
            media.set(slot, entry);
            setMediaWidget(node, slot, entry.name);
        }
        restoreDriveAudioSelection(driveSelection);
        refreshPromptMediaPreviews(...assignments.values());
        persistState();
        render(true);
        return true;
    }
    function installMediaLongPressReorder(item, slot) {
        item.onpointerdown = event => {
            if (event.target.closest("button") || event.button !== 0 || !event.isPrimary) return;
            event.preventDefault();
            event.stopPropagation();
            const originX = event.clientX;
            const originY = event.clientY;
            let active = false;
            let target = null;
            let timer = window.setTimeout(() => {
                if (!item.isConnected) return;
                active = true;
                suppressMediaClickUntil = Date.now() + 600;
                item.classList.add("ghh3-reorder-source");
                try { item.setPointerCapture(event.pointerId); } catch {}
            }, 350);
            const setTarget = next => {
                if (target === next) return;
                target?.classList.remove("ghh3-reorder-target");
                target = next;
                target?.classList.add("ghh3-reorder-target");
            };
            const move = moveEvent => {
                if (!active) {
                    if (Math.hypot(moveEvent.clientX - originX, moveEvent.clientY - originY) > 8) {
                        clearTimeout(timer);
                        timer = 0;
                    }
                    return;
                }
                moveEvent.preventDefault();
                moveEvent.stopPropagation();
                const candidate = document.elementFromPoint(moveEvent.clientX, moveEvent.clientY)?.closest?.(".ghh3-card");
                const candidateSlot = candidate?.dataset?.ghh3DropSlot;
                setTarget(candidate && root.contains(candidate) && canReorderMedia(slot, candidateSlot) ? candidate : null);
            };
            const finish = finishEvent => {
                if (timer) clearTimeout(timer);
                window.removeEventListener("pointermove", move, true);
                window.removeEventListener("pointerup", finish, true);
                window.removeEventListener("pointercancel", finish, true);
                item.classList.remove("ghh3-reorder-source");
                target?.classList.remove("ghh3-reorder-target");
                try { item.releasePointerCapture(event.pointerId); } catch {}
                if (!active) return;
                finishEvent.preventDefault();
                finishEvent.stopPropagation();
                suppressMediaClickUntil = Date.now() + 600;
                const targetSlot = target?.dataset?.ghh3DropSlot;
                if (targetSlot) reorderMediaSlots(slot, targetSlot);
            };
            window.addEventListener("pointermove", move, true);
            window.addEventListener("pointerup", finish, true);
            window.addEventListener("pointercancel", finish, true);
        };
    }
    // 图片节点：画布长宽比取自第一张参考图（后端 vae_images[0]），给那个槽位打橙色「定比例」标记。
    // 视频节点没有这个概念，直接返回 null，行为与原来完全一致。
    function aspectAnchorSlot() {
        if (!isImageNode(node)) return null;
        return [...media.entries()]
            .filter(([name, entry]) => name.startsWith("ref_image_") && entry?.kind === "image")
            .map(([name]) => name)
            .sort((a, b) => parseInt(a.split("_").pop(), 10) - parseInt(b.split("_").pop(), 10))[0] || null;
    }
    function card(slot, entry, square = true) {
        const item = make("div"); item.className = "ghh3-card"; if (!square) item.style.aspectRatio = "16/9"; if (slot === "hybrid_audio") { item.classList.add("ghh3-audio-card"); item.style.aspectRatio = "auto"; }
        item.dataset.ghh3DropSlot = slot;
        if (slot === aspectAnchorSlot()) { item.classList.add("br-aspect-anchor"); item.title = "首图：决定画布长宽比"; }
        const reorderIndicator = make("div", {}, "✥"); reorderIndicator.className = "ghh3-reorder-indicator"; item.appendChild(reorderIndicator);
        if (entry.kind === "image") { const img = make("img"); img.src = fileUrl(entry.name); img.draggable = false; item.appendChild(img); }
        else if (entry.kind === "video") { const video = make("video"); video.src = fileUrl(entry.name); video.muted = !!entry.muted; video.preload = "metadata"; video.draggable = false; item.appendChild(video); const play = make("button", {}, "▶"); play.className = "ghh3-play"; play.onclick = e => { e.stopPropagation(); video.muted = !!entry.muted; video.paused ? video.play() : video.pause(); }; item.appendChild(play); const clipTrim = make("button", {}, "✂"); clipTrim.className = "ghh3-video-trim-button"; clipTrim.title = t("Trim video / resolution"); clipTrim.onclick = e => { e.stopPropagation(); openVideoTrimEditor(slot, entry); }; item.appendChild(clipTrim); if (entry.trimEnd > entry.trimStart || entry.faceMosaic) { const range = entry.trimEnd > entry.trimStart ? `${formatAudioMediaTime(entry.trimStart)}-${formatAudioMediaTime(entry.trimEnd)}s` : ""; const ms = entry.faceMosaic ? t("Mosaic") : ""; item.appendChild(make("div", {}, [range, ms].filter(Boolean).join(" · "))).className = "ghh3-trim-range-badge"; } }
        else {
            item.appendChild(make("div", { height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "#8ea3b4", fontSize: "22px" }, "♫"));
            const audio = new Audio(fileUrl(entry.name));
            const controls = make("div"); controls.className = "ghh3-media-controls";
            const toggle = make("button"); toggle.className = "ghh3-media-toggle";
            const time = make("span", {}, "00 s"); time.className = "ghh3-media-time";
            const selectionStart = Math.max(0, Number(entry.trimStart) || 0);
            const savedEnd = Number(entry.trimEnd);
            const selectionEnd = () => Number.isFinite(savedEnd) && savedEnd > selectionStart ? Math.min(audio.duration || savedEnd, savedEnd) : audio.duration;
            const selectionDuration = () => Math.max(0, selectionEnd() - selectionStart);
            const setPlaying = playing => { toggle.innerHTML = mediaIcon(playing); };
            const refresh = () => { const remaining = audio.paused ? selectionDuration() : Math.max(0, selectionEnd() - audio.currentTime); time.textContent = `${formatAudioMediaTime(remaining)} s`; };
            const stopSelection = () => {
                audio.pause(); audio.currentTime = selectionStart; setPlaying(false); refresh();
                if (activeMedia?.media === audio) activeMedia = null;
            };
            const start = () => {
                if (activeMedia && activeMedia.media !== audio) stopActiveMedia();
                audio.currentTime = selectionStart;
                activeMedia = { media: audio, setPlaying, resetTime: selectionStart, onStop: refresh };
                audio.play().then(() => setPlaying(true)).catch(() => { setPlaying(false); activeMedia = null; });
            };
            setPlaying(false);
            toggle.onclick = e => { e.stopPropagation(); audio.paused ? start() : stopSelection(); };
            audio.addEventListener("loadedmetadata", refresh);
            audio.addEventListener("timeupdate", () => { if (!audio.paused && audio.currentTime >= selectionEnd()) stopSelection(); else refresh(); });
            audio.addEventListener("ended", stopSelection);
            controls.append(toggle, time); item.appendChild(controls);
            const trim = make("button", {}, "✂"); trim.className = "ghh3-audio-trim-button"; trim.title = t("Trim audio");
            trim.onclick = event => { event.stopPropagation(); openAudioTrimEditor(slot, entry); };
            item.appendChild(trim);
        }
        if (entry.kind === "video") {
            const sound = make("button", {}, entry.muted ? String.fromCodePoint(0x1F507) : String.fromCodePoint(0x1F50A));
            sound.className = "ghh3-sound";
            sound.title = t(entry.muted ? "Unmute video" : "Mute video");
            sound.onclick = e => {
                e.stopPropagation();
                const previousAudioCount = state.mode === "text_keyframes"
                    ? (media.has("hybrid_audio") ? 1 : 0) : allReferenceAudioCount();
                entry.muted = !entry.muted;
                syncAudioModeAfterMediaChange(slot, previousAudioCount);
                refreshPromptMediaPreviews(); persistState(); render();
            };
            item.appendChild(sound);
            /* BlackRinRemake frame-grab v1 */
            const grabBtn = make("button", {}, "\u2316");
            grabBtn.className = "ghh3-video-grab-button";
            grabBtn.title = t("Grab frame");
            grabBtn.onclick = e => { e.stopPropagation(); entry.grabOpen = !entry.grabOpen; persistState(); render(); };
            item.appendChild(grabBtn);
            const video = item.querySelector("video");
            const oldPlay = item.querySelector(".ghh3-play");
            if (oldPlay) oldPlay.style.display = "none";
            const controls = make("div"); controls.className = "ghh3-media-controls";
            const toggle = make("button"); toggle.className = "ghh3-media-toggle";
            const time = make("span", {}, "00 s"); time.className = "ghh3-media-time";
            const setPlaying = playing => { toggle.innerHTML = mediaIcon(playing); };
            const refresh = () => { const remaining = video.paused ? video.duration : Math.max(0, video.duration - video.currentTime); time.textContent = `${formatMediaTime(remaining)} s`; };
            const start = () => { if (activeMedia && activeMedia.media !== video) stopActiveMedia(); activeMedia = { media: video, setPlaying }; video.muted = !!entry.muted; video.play().catch(() => {}); setPlaying(true); };
            setPlaying(false);
            toggle.onclick = e => { e.stopPropagation(); video.paused ? start() : stopActiveMedia(); };
            video.addEventListener("loadedmetadata", refresh); video.addEventListener("timeupdate", refresh); video.addEventListener("ended", () => { refresh(); setPlaying(false); if (activeMedia?.media === video) activeMedia = null; });
            controls.append(toggle, time); item.appendChild(controls);
        }
        item.appendChild(make("div", {}, `${labelFor(slot, entry.kind)}: ${entry.name}`)).className = "ghh3-card-name";
        const remove = make("button", {}, "×"); remove.className = "ghh3-remove"; remove.onclick = e => {
            e.stopPropagation();
            const driveSelection = captureDriveAudioSelection();
            const previousAudioCount = state.mode === "text_keyframes"
                ? (media.has("hybrid_audio") ? 1 : 0) : allReferenceAudioCount();
            const beforeOrder = promptMediaIdentityOrder();
            const removed = media.get(slot);
            const hasPromptMediaTags = promptMediaMatches(prompt.value).length > 0;
            const preserveOrdinal = hasPromptMediaTags && mediaEntryIsReferenced(beforeOrder, removed);
            if (removed && preserveOrdinal) {
                vacantMediaSlots.set(slot, { kind: removed.kind, muted: !!removed.muted });
                vacantMediaEntries.delete(slot);
            } else if (!hasPromptMediaTags) {
                // With no media tags in the prompt, there is no user-visible
                // ordinal to preserve. Restore the original compact numbering.
                vacantMediaSlots.clear();
                vacantMediaEntries.clear();
            } else {
                vacantMediaSlots.delete(slot);
                vacantMediaEntries.delete(slot);
            }
            media.delete(slot);
            setMediaWidget(node, slot, "");
            if (!preserveOrdinal) remapPromptAfterMediaChange(beforeOrder, false);
            restoreDriveAudioSelection(driveSelection);
            syncAudioModeAfterMediaChange(slot, previousAudioCount);
            refreshPromptMediaPreviews(removed);
            persistState();
            render(false, true);
        }; item.appendChild(remove);
        let clickTimer;
        installMediaLongPressReorder(item, slot);
        item.onclick = e => { if (e.target.closest("button") || Date.now() < suppressMediaClickUntil) return; e.stopPropagation(); clearTimeout(clickTimer); clickTimer = setTimeout(() => insertTag(entry.kind, slot), 220); };
        item.ondblclick = e => { if (e.target.closest("button") || Date.now() < suppressMediaClickUntil) return; e.stopPropagation(); clearTimeout(clickTimer); choose(slot); };
        item.oncontextmenu = e => { if (entry.kind !== "video") return; e.preventDefault(); e.stopPropagation(); clearTimeout(clickTimer); insertVideoAudioTag(slot); };
        item.onpointerenter = () => { hoverPasteSlot = slot; };
        item.onpointerleave = () => { if (hoverPasteSlot === slot) hoverPasteSlot = undefined; };
        item.ondragover = e => { e.preventDefault(); e.stopPropagation(); };
        item.ondrop = e => { e.preventDefault(); e.stopPropagation(); accept(e.dataTransfer.files, slot); };
        return item;
    }
    function chooseUpload(slot) { const input = document.createElement("input"); input.type = "file"; input.multiple = !slot; input.accept = slot === "first_frame" || slot === "last_frame" ? "image/*" : "image/*,video/*,audio/*"; input.onchange = () => accept(input.files, slot); input.click(); }
    // 2026-12-22 璃柚：素材选择器 —— 点击「＋添加素材」不再直接弹系统文件框（没缩略图，靠文件名认不出），
    // 改成节点内弹素材库窗格：列 input 目录的图/视频/音频（缩略图 + 搜索 + 类型筛选），也能切回「上传新文件…」。
    async function acceptExisting(name, slot) {
        uploadNotice = "";
        const kind = kindOf({ name });
        if (!kind) return;
        const targetSlot = slot || nextSlot(kind);
        if (!targetSlot) { uploadNotice = limitText(kind); render(); return; }
        const existing = media.get(targetSlot);
        if (existing && existing.kind !== kind) return;
        const beforeOrder = promptMediaIdentityOrder();
        const driveSelection = captureDriveAudioSelection();
        const previousAudioCount = state.mode === "text_keyframes"
            ? (media.has("hybrid_audio") ? 1 : 0) : allReferenceAudioCount();
        const entry = kind === "audio" ? { name, kind, trimStart: 0, trimEnd: null } : { name, kind };
        vacantMediaSlots.delete(targetSlot);
        vacantMediaEntries.delete(targetSlot);
        media.set(targetSlot, entry); setMediaWidget(node, targetSlot, name);
        syncAudioModeAfterMediaChange(targetSlot, previousAudioCount);
        remapPromptAfterMediaChange(beforeOrder, false);
        restoreDriveAudioSelection(driveSelection, true);
        refreshPromptMediaPreviews(entry);
        persistState();
        render();
    }
    function openMediaPicker(slot) {
        const overlay = make("div"); overlay.className = "ghh3-trim-overlay";
        const dialog = make("div"); dialog.className = "ghh3-trim-dialog";
        dialog.style.cssText = "width:min(780px,calc(100vw - 30px));max-height:82vh;display:flex;flex-direction:column;gap:8px";
        const head = make("div"); head.style.cssText = "display:flex;align-items:center;gap:8px";
        const title = make("div", {}, t("Choose media")); title.style.cssText = "font-size:13px;color:#e6f1f7;white-space:nowrap";
        const search = document.createElement("input"); search.placeholder = t("Search…");
        search.style.cssText = "flex:1;min-width:0;background:#1d2b36;color:#dce7ee;border:1px solid #3a4d5b;border-radius:4px;padding:4px 7px;font:12px Arial,sans-serif";
        const kindSel = document.createElement("select"); kindSel.style.cssText = "background:#1d2b36;color:#dce7ee;border:1px solid #3a4d5b;border-radius:4px;padding:4px;font:12px Arial,sans-serif";
        [["", t("All")], ["image", t("Image")], ["video", t("Video")], ["audio", t("Audio")]].forEach(([v, tx]) => kindSel.appendChild(new Option(tx, v)));
        const close = make("button", {}, "✕"); close.style.cssText = "border:0;background:transparent;color:#7d93a2;font-size:15px;cursor:pointer";
        head.append(title, search, kindSel, close);
        const grid = make("div");
        grid.style.cssText = "display:grid;grid-template-columns:repeat(auto-fill,minmax(118px,1fr));gap:6px;overflow:auto;min-height:120px;padding:2px";
        const foot = make("div"); foot.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:8px";
        const hint = make("span", {}); hint.style.cssText = "color:#7f97a6;font-size:10px";
        const upload = make("button", {}, t("Upload new file…")); upload.style.cssText = "border:1px solid #3a4d5b;border-radius:4px;background:#1d2b36;color:#cbd8e0;padding:5px 12px;cursor:pointer";
        foot.append(hint, upload);
        const pathBar = make("div"); pathBar.style.cssText = "display:flex;align-items:center;gap:4px;flex-wrap:wrap;font-size:11px;color:#8fa5b5";
        dialog.append(head, pathBar, grid, foot); overlay.appendChild(dialog); document.body.appendChild(overlay);
        const closeAll = () => overlay.remove();
        overlay.addEventListener("pointerdown", e => { if (e.target === overlay) closeAll(); });
        close.onclick = closeAll;
        upload.onclick = () => { closeAll(); chooseUpload(slot); };
        let curDir = "";
        let dirs = [];
        let files = [];
        const paintPath = () => {
            pathBar.replaceChildren();
            const rootBtn = make("span", {}, "input"); rootBtn.style.cssText = "cursor:pointer;color:#0aa4d6";
            rootBtn.onclick = () => { curDir = ""; reload(); };
            pathBar.appendChild(rootBtn);
            const segs = curDir ? curDir.split("/") : [];
            segs.forEach((seg, i) => {
                pathBar.appendChild(make("span", {}, "›"));
                const b = make("span", {}, seg); b.style.cssText = "cursor:pointer;color:#0aa4d6";
                b.onclick = () => { curDir = segs.slice(0, i + 1).join("/"); reload(); };
                pathBar.appendChild(b);
            });
            if (curDir) {
                const up = make("span", {}, "↑ " + t("Up")); up.style.cssText = "cursor:pointer;margin-left:6px;color:#cbd8e0";
                up.onclick = () => { curDir = curDir.split("/").slice(0, -1).join("/"); reload(); };
                pathBar.appendChild(up);
            }
        };
        const draw = () => {
            const q = search.value.trim().toLowerCase();
            const k = kindSel.value;
            grid.replaceChildren();
            let n = 0;
            if (!q) {
                for (const dname of dirs) {
                    const cell = make("div");
                    cell.style.cssText = "display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;cursor:pointer;border:1px solid #2d4255;border-radius:5px;background:#101d27;min-height:86px;padding:4px";
                    const ico = make("div", {}, "📁"); ico.style.cssText = "font-size:22px";
                    const nm = make("div", {}, dname); nm.title = dname;
                    nm.style.cssText = "font-size:9px;color:#b7c7d2;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis";
                    cell.append(ico, nm);
                    cell.onclick = () => { curDir = curDir ? `${curDir}/${dname}` : dname; reload(); };
                    grid.appendChild(cell);
                }
            }
            for (const f of files) {
                if (k && f.kind !== k) continue;
                if (q && !f.name.toLowerCase().includes(q)) continue;
                n += 1;
                const cell = make("div");
                cell.style.cssText = "display:flex;flex-direction:column;gap:2px;cursor:pointer;border:1px solid #2d4255;border-radius:5px;overflow:hidden;background:#0f1a22";
                const thumbWrap = make("div"); thumbWrap.style.cssText = "height:72px;display:flex;align-items:center;justify-content:center;background:#071018;overflow:hidden";
                const url = fileUrl(f.name);
                if (f.kind === "image") {
                    const img = document.createElement("img"); img.loading = "lazy"; img.src = url; img.style.cssText = "max-width:100%;max-height:100%;object-fit:contain"; thumbWrap.appendChild(img);
                } else if (f.kind === "video") {
                    const v = document.createElement("video"); v.src = url + "#t=0.1"; v.muted = true; v.preload = "metadata"; v.playsInline = true; v.style.cssText = "max-width:100%;max-height:100%;object-fit:contain"; thumbWrap.appendChild(v);
                } else {
                    thumbWrap.appendChild(make("span", {}, "♫")).style.fontSize = "22px";
                }
                const nm = make("div", {}, f.name.split("/").pop()); nm.title = f.name;
                nm.style.cssText = "font-size:9px;color:#b7c7d2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding:2px 4px";
                cell.append(thumbWrap, nm); cell.title = f.name;
                cell.onclick = () => { closeAll(); acceptExisting(f.name, slot); };
                grid.appendChild(cell);
            }
            hint.textContent = `${n} / ${files.length}`;
        };
        const reload = () => {
            hint.textContent = t("Loading…");
            paintPath();
            api.fetchApi("/blackrin/minimax-h3/input-media?dir=" + encodeURIComponent(curDir)).then(r => r.json()).then(d => {
                curDir = String(d?.dir || curDir);
                dirs = Array.isArray(d?.dirs) ? d.dirs : [];
                files = Array.isArray(d?.files) ? d.files : [];
                draw();
            }).catch(e => { hint.textContent = String(e?.message || e); });
        };
        search.oninput = draw; kindSel.onchange = draw;
        reload();
    }
    function choose(slot) { openMediaPicker(slot); }
    function addDrop(slot = null, referenceEmpty = false) {
        let title = t("+ Add media");
        let subtitle = "";
        let icon = "📤︎";
        if (slot === "first_frame") { title = t("First frame"); subtitle = t("First and last frames empty means text-to-video"); }
        else if (slot === "last_frame") { title = t("Last frame"); subtitle = t("First and last frames empty means text-to-video"); }
        else if (slot === "hybrid_audio") { title = t("Reference audio"); subtitle = t("Optional"); icon = "♫"; }
        else if (referenceEmpty) { title = t("Reference media"); subtitle = t("Images x9 · Videos x3 (mp4/mov) · Audios x3 (mp3/wav/flac...)"); }
        const d = make("div"); d.className = "ghh3-drop"; if (slot === "hybrid_audio") d.classList.add("ghh3-audio-drop"); if (referenceEmpty) d.classList.add("ghh3-reference-empty");
        d.dataset.ghh3DropSlot = slot || "";
        if (slot === "first_frame" || slot === "last_frame") {
            const row = make("div"); row.className = "ghh3-drop-title-row";
            row.appendChild(make("span", {}, icon)).className = "ghh3-drop-icon";
            row.appendChild(make("span", {}, title)).className = "ghh3-drop-title";
            row.appendChild(make("span", {}, `· ${t("Optional")}`)).className = "ghh3-optional";
            d.appendChild(row);
            d.appendChild(make("div", {}, subtitle)).className = "ghh3-drop-subtitle";
        } else if (slot === "hybrid_audio") {
            const row = make("div"); row.className = "ghh3-drop-title-row";
            row.appendChild(make("span", {}, icon)).className = "ghh3-drop-icon";
            row.appendChild(make("span", {}, title)).className = "ghh3-drop-title";
            row.appendChild(make("span", {}, `· ${t("Optional")}`)).className = "ghh3-optional";
            d.appendChild(row);
        } else {
            const row = make("div"); row.className = "ghh3-drop-title-row";
            row.appendChild(make("span", {}, icon)).className = "ghh3-drop-icon";
            row.appendChild(make("span", {}, title)).className = "ghh3-drop-title";
            d.appendChild(row);
            if (subtitle) d.appendChild(make("div", {}, subtitle)).className = "ghh3-drop-subtitle";
        }
        d.onclick = () => choose(slot); d.onpointerenter = () => { hoverPasteSlot = slot; }; d.onpointerleave = () => { if (hoverPasteSlot === slot) hoverPasteSlot = undefined; }; d.ondragover = e => { e.preventDefault(); e.stopPropagation(); }; d.ondrop = e => { e.preventDefault(); e.stopPropagation(); accept(e.dataTransfer.files, slot); }; return d;
    }
    /* BlackRinRemake frame-grab v1 */
    function buildFrameGrab(container, slot, entry) {
        const video = make("video");
        video.src = fileUrl(entry.name);
        video.muted = true; video.playsInline = true; video.controls = true; video.preload = "metadata";
        video.addEventListener("click", e => e.stopPropagation());
        const row = make("div"); row.className = "ghh3-frame-grab-row";
        const range = make("input"); range.type = "range"; range.min = "0"; range.step = "0.01"; range.value = "0";
        const timeEl = make("span", {}, "0.00s / f0"); timeEl.className = "ghh3-frame-grab-time";
        const grab = make("button", {}, t("Grab this frame")); grab.className = "ghh3-frame-grab-btn";
        const close = make("button", {}, "\u00d7"); close.className = "ghh3-frame-grab-close"; close.title = "close";
        close.onclick = e => { e.stopPropagation(); entry.grabOpen = false; persistState(); render(); };
        const fmt = s => `${Number(s).toFixed(2)}s`;
        video.addEventListener("loadedmetadata", () => { range.max = String(Math.max(0, video.duration - 0.001)); refresh(); });
        const refresh = () => {
            const s = Number(range.value) || 0;
            timeEl.textContent = `${fmt(s)} / ${fmt(video.duration || 0)} \u00b7 ${t("Frame")} ${Math.round(s * 24)}`;
        };
        range.addEventListener("input", () => {
            refresh();
            if (Number.isFinite(video.duration)) video.currentTime = Math.min(Number(range.value), Math.max(0, video.duration - 0.001));
        });
        video.addEventListener("seeked", () => {
            if (Math.abs(video.currentTime - (Number(range.value) || 0)) > 0.05) { range.value = String(video.currentTime); refresh(); }
        });
        grab.onclick = async e => {
            e.stopPropagation();
            grab.disabled = true; grab.classList.add("ghh3-grabbing");
            try {
                const target = Number(range.value) || 0;
                const dataUrl = await captureVideoFrame(fileUrl(entry.name), target);
                const blob = await (await fetch(dataUrl)).blob();
                const sec = target.toFixed(2).replace(".", "_");
                const file = new File([blob], `frame_${entry.name.replace(/[\\/:*?"<>|]/g, "_")}_${sec}s.png`, { type: "image/png" });
                const beforeOrder = promptMediaIdentityOrder();
                const driveSelection = captureDriveAudioSelection();
                const previousAudioCount = state.mode === "text_keyframes"
                    ? (media.has("hybrid_audio") ? 1 : 0) : allReferenceAudioCount();
                const slotName = nextSlot("image");
                if (!slotName) { uploadNotice = t("No free ref_image slot"); refreshPromptMediaPreviews(); persistState(); render(); return; }
                const name = await uploadFile(file);
                const newEntry = { name, kind: "image" };
                vacantMediaSlots.delete(slotName);
                vacantMediaEntries.delete(slotName);
                media.set(slotName, newEntry); setMediaWidget(node, slotName, name);
                syncAudioModeAfterMediaChange(slotName, previousAudioCount);
                remapPromptAfterMediaChange(beforeOrder, false);
                restoreDriveAudioSelection(driveSelection, true);
                refreshPromptMediaPreviews(newEntry);
                persistState();
                render();
            } catch (err) {
                console.error("[MiniMax H3 Integration] frame grab failed:", err);
                grab.disabled = false; grab.classList.remove("ghh3-grabbing");
            }
        };
        row.append(range, timeEl, grab, close);
        container.append(video, row);
        refresh();
    }
    function captureVideoFrame(url, time) {
        return new Promise((resolve, reject) => {
            const video = document.createElement("video");
            video.crossOrigin = "anonymous"; video.muted = true; video.preload = "auto";
            video.onloadedmetadata = async () => {
                try {
                    const target = Math.min(time, Math.max(0, (Number.isFinite(video.duration) ? video.duration : time) - 0.001));
                    await new Promise((done, fail) => {
                        const timeout = setTimeout(() => fail(new Error("Video frame seek timed out")), 10000);
                        video.onseeked = () => { clearTimeout(timeout); done(); };
                        video.currentTime = target;
                    });
                    const canvasEl = document.createElement("canvas");
                    canvasEl.width = video.videoWidth; canvasEl.height = video.videoHeight;
                    canvasEl.getContext("2d", { alpha: false }).drawImage(video, 0, 0);
                    resolve(canvasEl.toDataURL("image/png"));
                } catch (error) { reject(error); }
            };
            video.onerror = () => reject(new Error("Unable to read reference video"));
            video.src = url;
        });
    }
    function render(preserveAdvancedSettings = false, preservePromptTags = false) {
        syncDomWidgetWidth();
        if (!preservePromptTags) normalizePromptTagFormat();
        updateAdvancedVisibility(preserveAdvancedSettings);
        root.querySelector(".ghh3-dynamic")?.remove(); const box = make("div"); box.className = "ghh3-box ghh3-dynamic";
        if (state.mode === "text_keyframes") {
            const grid = make("div"); grid.className = "ghh3-keygrid";
            for (const s of ["first_frame", "last_frame"]) grid.appendChild(media.has(s) ? card(s, media.get(s), false) : addDrop(s));
            grid.appendChild(media.has("hybrid_audio") ? card("hybrid_audio", media.get("hybrid_audio"), false) : addDrop("hybrid_audio"));
            box.appendChild(grid);
        } else {
            const grid = make("div"); grid.className = "ghh3-grid"; const entries = [...media.entries()].filter(([slot]) => !["first_frame", "last_frame", "hybrid_audio"].includes(slot)).sort((a,b) => typeOrder[a[1].kind] - typeOrder[b[1].kind] || a[0].localeCompare(b[0]));
            if (!entries.length) grid.appendChild(addDrop(null, true));
            else { entries.forEach(([s,e]) => grid.appendChild(card(s,e))); grid.appendChild(addDrop()); }
            /* BlackRinRemake frame-grab v1 */
            for (const [vs, ve] of entries.filter(([s, e]) => e.kind === "video" && e.grabOpen)) {
                const wrap = make("div"); wrap.className = "ghh3-frame-grab";
                buildFrameGrab(wrap, vs, ve);
                box.appendChild(wrap);
            }
            if (uploadNotice) grid.appendChild(make("div", {}, uploadNotice)).className = "ghh3-limit";
            box.appendChild(grid);
        }
    // W4：素材框挂左栏 MEDIA 节（render 每次都重建），节头计数同步刷新
    railMediaSec.appendChild(box);
    if (railMediaCount) {
        const counts = { image: 0, video: 0, audio: 0 };
        for (const [, entry] of media) if (counts[entry.kind] !== undefined) counts[entry.kind]++;
        railMediaCount.textContent = isChineseLocale()
            ? `图${counts.image} · 视${counts.video} · 音${counts.audio}`
            : `${counts.image}img · ${counts.video}vid · ${counts.audio}aud`;
    }
    if (!preservePromptTags) repairLegacyReferenceTags();
    refreshTaskType(); refreshAdaptiveRatio(); syncLayout();
    }
    function limitText(kind) {
        return kind === "image" ? t("Up to 9 images") : kind === "video" ? t("Up to 3 videos") : t("Up to 3 audios");
    }
    function filesFromPasteEvent(event) {
        const files = [];
        const items = event.clipboardData?.items || [];
        for (const item of items) {
            if (item.kind !== "file") continue;
            const file = item.getAsFile();
            if (!file) continue;
            const kind = kindOf(file);
            if (kind) files.push(file);
        }
        return files;
    }
    const onPaste = event => {
        const promptActive = document.activeElement === prompt || event.composedPath?.().includes(prompt);
        if (promptActive && !prompt.readOnly) {
            event.preventDefault(); event.stopImmediatePropagation();
            const text = event.clipboardData?.getData("text/plain") || "";
            // 粘的是分段包 JSON 时：直接建组，不往编辑器里塞几千字。
            // ⚠️ 不能只看首字符：以 "[Shot 1]" 开头或以 { 开头的普通提示词也会命中，
            // 那样会被 JSON.parse 拒掉（多行文本里的裸换行 = Bad control character），
            // 粘贴内容被整个吞掉，只留一条红字报错。所以先探测，真解析不出来就当普通文本。
            const pasted = String(text || "").trim();
            if (pasted.startsWith("[") || pasted.startsWith("{")) {
                const probe = parseSegmentsJson(pasted);
                if (probe && probe.ok) {
                    const pending = importSegmentsText(pasted, "replace");
                    if (pending && typeof pending.then === "function") {
                        pending.then(result => { if (!result.ok && result.silent) notifySegments("", false); }).catch(error => notifySegments(String(error?.message || error), true));
                        return;
                    }
                    if (pending.ok) return;
                }
                // 探测失败 → 落下去当普通提示词粘贴，不报错、不拦截
            }
            const before = promptSnapshot();
            const [start, end] = selectionOffsets();
            prompt.setRangeText(text, start, end, "end");
            pushPromptUndo(before);
            promptByMode[state.mode] = prompt.value; setPromptWidget(node, prompt.value); persistState();
            return;
        }
        if (hoverPasteSlot === undefined && !root.matches(":hover")) return;
        event.preventDefault(); event.stopImmediatePropagation();
        const files = filesFromPasteEvent(event);
        if (files.length) accept(files, hoverPasteSlot);
    };
    window.addEventListener("paste", onPaste, true);
    async function accept(files, preferredSlot) {
        uploadNotice = "";
        const beforeOrder = promptMediaIdentityOrder();
        const driveSelection = captureDriveAudioSelection();
        const changedEntries = [];
        for (const file of files || []) {
            const kind = kindOf(file); if (!kind) continue;
            const slot = preferredSlot || nextSlot(kind);
            if (!slot) { uploadNotice = limitText(kind); continue; }
            const existing = media.get(slot);
            if (existing && existing.kind !== kind) continue;
            try {
                const previousAudioCount = state.mode === "text_keyframes"
                    ? (media.has("hybrid_audio") ? 1 : 0) : allReferenceAudioCount();
                const name = await uploadFile(file);
                const entry = kind === "audio" ? { name, kind, trimStart: 0, trimEnd: null } : { name, kind };
                if (existing) changedEntries.push(existing);
                vacantMediaSlots.delete(slot);
                vacantMediaEntries.delete(slot);
                media.set(slot, entry); setMediaWidget(node, slot, name);
                syncAudioModeAfterMediaChange(slot, previousAudioCount);
                changedEntries.push(entry);
            } catch (e) { console.error("[MiniMax H3 Integration]", e); }
            preferredSlot = null;
        }
        if (changedEntries.length) {
            remapPromptAfterMediaChange(beforeOrder, false);
            restoreDriveAudioSelection(driveSelection, true);
        }
        if (changedEntries.length) refreshPromptMediaPreviews(...changedEntries);
        persistState();
        render();
    }
    const captureMaterialDrop = event => {
        if (!event.dataTransfer?.types?.includes?.("Files")) return;
        const target = event.target instanceof Element ? event.target : null;
        if (!target || !root.contains(target)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.type !== "drop") return;
        const slotElement = target.closest("[data-ghh3-drop-slot]");
        const preferredSlot = slotElement?.dataset?.ghh3DropSlot || null;
        accept(event.dataTransfer.files, preferredSlot);
    };
    window.addEventListener("dragenter", captureMaterialDrop, true);
    window.addEventListener("dragover", captureMaterialDrop, true);
    window.addEventListener("drop", captureMaterialDrop, true);
    function switchMode(nextMode) {
        // 切走前：把当前激活组在**当前模式**下的文本与快照存进该组
        const leavingGroup = brGroups[brActive];
        if (leavingGroup) {
            leavingGroup.modePrompts = leavingGroup.modePrompts || {};
            // 以编辑器实时文本为准：原来写的是 group.prompt，用户在框里把提示词删空后
            // group.prompt 还留着旧文本，切回来就"复活"了。
            const liveLeavingText = cleanPrompt(prompt.value);
            leavingGroup.prompt = liveLeavingText;
            leavingGroup.modePrompts[state.mode] = liveLeavingText;
            leavingGroup.modeBefore = leavingGroup.modeBefore || {};
            leavingGroup.modeBefore[state.mode] = leavingGroup.optimizer_before ?? null;
        }
        promptByMode[state.mode] = prompt.value;
        state.mode = nextMode;
        // 图片节点只有一个提示词，切模式保留同一份文本
        if (isImageNode(node)) promptByMode.text_keyframes = promptByMode.all_reference = prompt.value;
        optimizerBefore = optimizerBeforeByMode[state.mode] ?? null;
        prompt.value = cleanPrompt(promptByMode[state.mode]);
        // 分组模式：换成该组在**新模式**下的文本（每模式各存一份，不再跨模式共享）
        if (brGroups.length >= 1 && brActive >= 0 && brActive < brGroups.length) {
            const g = brGroups[brActive];
            const modePrompts = g.modePrompts || {};
            const hasSnapshot = typeof modePrompts[nextMode] === "string";
            // 关键：没有该模式的快照就保持空，绝不拿另一模式的组文本顶替并写死成快照
            const nextText = hasSnapshot ? modePrompts[nextMode] : "";
            g.prompt = nextText;
            if (hasSnapshot) g.modePrompts = { ...modePrompts, [nextMode]: nextText };
            const modeBefore = g.modeBefore || {};
            g.optimizer_before = modeBefore[nextMode] ?? null;
            optimizerBefore = g.optimizer_before ?? optimizerBeforeByMode[nextMode] ?? null;
            prompt.value = cleanPrompt(nextText);
        }
        renderPromptHighlights();
        setPromptWidget(node, prompt.value);
        // 双来源：分组快照 or 当前模式的快照，任一存在就显示「恢复优化前」
        resetPrompt.classList.toggle(
            "visible",
            optimizerBefore != null || !!(brGroups[brActive] && brGroups[brActive].optimizer_before),
        );
        setWidget(node, "main_mode", state.mode);
        persistState();
        modeText.classList.toggle("active", state.mode === "text_keyframes");
        modeRef.classList.toggle("active", state.mode === "all_reference");
        updateAdvancedVisibility();
        render();
        // 立刻落盘：modePrompts / modeBefore 只写内存的话 segments_json 里没有，
        // 刷新后两套文本就退化成同一份了。
        saveGroups();
    }
    modeText.onclick = () => switchMode("text_keyframes");
    modeRef.onclick = () => switchMode("all_reference");
    function refreshSize() {
        dimensions.textContent = canvas(aspectInternalValue(aspect?.value), mp?.value, adaptiveRatio);
        upscalePreviewSync?.();
        node.setDirtyCanvas(true, true);
    }
    normalizeAspectWidget(node);
    installAspectDisplay(node);
    aspect && (aspect.callback = ((old) => function(v) {
        const internalValue = ASPECT_INTERNAL_VALUES.includes(v) ? v : aspectInternalValue(v);
        old?.call(this, internalValue);
        this.value = internalValue;
        this._ghH3AspectInternalValue = internalValue;
        refreshSize();
        refreshAdaptiveRatio();
    })(aspect.callback));
    mp && (mp.callback = ((old) => function(v) { old?.call(this,v); refreshSize(); })(mp.callback));
    for (const name of ["upscale_megapixels"]) {
        const w = widget(node, name);
        if (w) w.callback = ((old) => function(v) { old?.call(this, v); upscalePreviewSync?.(); })(w.callback);
    }
    setWidget(node, "main_mode", state.mode);
    modeText.classList.toggle("active", state.mode === "text_keyframes");
    modeRef.classList.toggle("active", state.mode === "all_reference");
    updateAdvancedVisibility();
    render();
    advanced.open = false;
    for (const hook of ["onAdded", "onConfigure", "onGraphConfigured"]) {
        const old = node[hook];
        node[hook] = function(...args) {
            const configuredState = hook === "onConfigure" ? args[0]?.properties?.[stateKey] : null;
            const result = old?.apply(this, args);
            sanitizeHiddenInputs(this);
            // prompt_override 已从 schema 删除：旧 workflow 的序列化里还留着这个
            // 接入口——加载时就地摘掉。
            // 注意 this.links 里存的是 link id（不是 link 对象），要动 target_slot
            // 必须拿 graph.links[id]；直接把 id 当对象用是空转，会把连线留成悬空的。
            {
                const poIdx = this.inputs?.findIndex(item => item.name === "prompt_override");
                if (poIdx >= 0) {
                    const graph = this.graph;
                    const staleId = this.inputs[poIdx]?.link;
                    if (staleId != null && graph?.links?.[staleId]) {
                        const stale = graph.links[staleId];
                        const origin = graph.getNodeById?.(stale.origin_id);
                        try {
                            origin?.disconnectOutput?.(stale.origin_slot, stale.origin_id);
                        } catch { /* 老版本没有 disconnectOutput 就算了，下面删记录一样干净 */ }
                        delete graph.links[staleId];
                    }
                    this.inputs.splice(poIdx, 1);
                    if (Array.isArray(this.links)) this.links.splice(poIdx, 1);
                    for (const id of this.links || []) {
                        const link = graph?.links?.[id];
                        if (link && link.target_slot > poIdx) link.target_slot -= 1;
                    }
                }
            }
            for (const n of [
                "main_mode", "prompt", "task_type", ...mediaSlots,
                "audio_mode", "audio_denoise_strength",
                "drive_audio_ordinal", "ref_image_size", "ref_image_scale",
                "ref_video_vae_name", "gh_state_json",
                "unet_name", "clip_name", "video_vae_name", "audio_vae_name", "vae_name", "aspect", "megapixels", "ref_short_edge",
                "upscale_megapixels",
            ]) hideWidget(widget(node,n));
            normalizeIntWidget(node, "drive_audio_ordinal", 1, 0, 6);
            if (hook === "onConfigure") {
                try {
                    const raw = args[0]?.properties?.br_segments_json ?? widget(node, "segments_json")?.value;
                    const parsed = JSON.parse(raw || "[]");
                    if (Array.isArray(parsed) && parsed.length) {
                        brGroups = parsed;
                        brActive = 0;
                        saveGroups(); renderGroups();
                    }
                } catch {}
            }
            if (hook !== "onAdded") {
                restoringState = true;
                const currentRestoreEpoch = ++restoreEpoch;
                requestAnimationFrame(() => {
                let restored = {};
                try { restored = JSON.parse(configuredState || widget(node, "gh_state_json")?.value || node.properties?.[stateKey] || "{}"); } catch {}
                const restoredMode = restored.mode || widget(node, "main_mode")?.value || "text_keyframes";
                state.mode = restoredMode;
                const restoredLegacyPrompt = cleanPrompt(restored.prompt) || cleanPrompt(widget(node, "prompt")?.value);
                const restoredPrompts = restored.prompts && typeof restored.prompts === "object" ? restored.prompts : null;
                promptByMode.text_keyframes = restoredPrompts && hasOwn(restoredPrompts, "text_keyframes")
                    ? cleanPrompt(restoredPrompts.text_keyframes)
                    : (restoredMode === "text_keyframes" ? restoredLegacyPrompt : "");
                promptByMode.all_reference = restoredPrompts && hasOwn(restoredPrompts, "all_reference")
                    ? cleanPrompt(restoredPrompts.all_reference)
                    : (restoredMode === "all_reference" ? restoredLegacyPrompt : "");
                prompt.value = cleanPrompt(promptByMode[state.mode]);
                renderPromptHighlights();
                setPromptWidget(node, prompt.value);
                // 分组存在时，最终以激活组的提示词为准（否则会被 promptByMode 覆盖）
                /* BlackRinRemake restore-guard v1
                   旧工作流里 segments_json / br_segments_json 常常是空的（单组没落盘），
                   而提示词本身存在 prompt 控件和 gh_state_json 里。以前这里无条件
                   loadGroupIntoEditor(组的空串)，会把刚恢复出来的提示词洗成空白，
                   刷新页面就"提示词消失"。现在：组里没字 -> 用恢复出来的提示词种回去。 */
                const seedGroupFromPrompt = () => {
                    if (!(brGroups.length >= 1)) return false;
                    const idx = Math.min(Math.max(brActive, 0), brGroups.length - 1);
                    const text = String(prompt.value || "");
                    if (!text.trim()) return false;
                    brGroups[idx].prompt = text;
                    brGroups[idx].modePrompts = brGroups[idx].modePrompts || {};
                    brGroups[idx].modePrompts[state.mode] = text;
                    saveGroups(); renderGroups();
                    return true;
                };
                /* BlackRinRemake mode-prompt-heal v1
                   旧版本切模式会把 A 模式文本抄给 B 模式并写死成快照（只差 normalizePromptTagFormat
                   加的一对尖括号）。加载时把这种"归一化产物"删掉，让该模式回到真正的空。 */
                try {
                    // 把媒体标签整段抹掉再比：旧版 normalizePromptTagFormat 只是加/去尖括号，
                    // 有的分支还会把 "Picture 1" 追加到结尾，所以连标签带尾巴一起忽略。
                    const normTag = value => String(value || "")
                        .replace(/<\s*(?:Picture|Image|Video|Audio)\s*#?\s*\d+\s*>/gi, " ")
                        .replace(/(?<![\w<])(?:Picture|Image|Video|Audio)\s*#?\s*\d+\b(?!\s*>)/gi, " ")
                        .replace(/\s+/g, " ")
                        .trim();
                    let healed = 0;
                    for (const group of brGroups) {
                        const snapshots = group && group.modePrompts;
                        if (!snapshots || typeof snapshots !== "object") continue;
                        const modes = Object.keys(snapshots);
                        if (modes.length < 2) continue;
                        for (const mode of modes) {
                            const other = mode === "all_reference" ? "text_keyframes" : "all_reference";
                            if (mode === state.mode) continue;   // 当前模式的快照是真件，别动
                            const a = snapshots[mode];
                            const b = snapshots[other];
                            if (typeof a !== "string" || typeof b !== "string") continue;
                            if (!a.trim() || !b.trim() || a === b) continue;
                            if (normTag(a) === normTag(b)) {
                                delete snapshots[mode];
                                healed += 1;
                            }
                        }
                    }
                    if (healed) {
                        notifySegments(`已丢弃 ${healed} 份跨模式误复制的提示词快照`);
                        saveGroups();
                        renderGroups();
                    }
                } catch {}
                /* BlackRinRemake group-vs-state v1
                   segments_json 里的分组文本可能比 state.prompts/控件旧一大截（优化器、导入 JSON、
                   程序化写入这些路径只更新 state 不更新分组），恢复时若让"分组优先"，
                   刷新后就会看到旧文本（表现为提示词消失/变成一小段）。
                   规则：两边都有字但不一致 → 以 state（更新更全的那份）为准，并反写回分组。 */
                const stateText = cleanPrompt(promptByMode[state.mode]);
                if (typeof brGroups !== "undefined" && brGroups.length >= 1 && brActive >= 0 && brActive < brGroups.length) {
                    const activeGroupText = String(brGroups[brActive].prompt || "");
                    const stateWins = stateText.trim() && activeGroupText.trim() && stateText.trim() !== activeGroupText.trim()
                        && stateText.length >= activeGroupText.length;
                    if (stateWins) {
                        seedGroupFromPrompt();
                    } else if (activeGroupText.trim()) {
                        loadGroupIntoEditor(activeGroupText);
                    } else {
                        seedGroupFromPrompt();
                    }
                }
                // 提示词组模式：编辑框内容归当前组，单组时反向同步
                if (brGroups.length >= 2) {
                    const activeGroupText2 = String(brGroups[brActive]?.prompt || "");
                    if (activeGroupText2.trim()) loadGroupIntoEditor(activeGroupText2);
                    else seedGroupFromPrompt();
                } else if (brGroups.length === 1) {
                    brGroups[0].prompt = prompt.value;
                    saveGroups();
                }
                optimizerSettings = restored.optimizer || optimizerSettings;
                refreshOptimizerName();
                optimizerCache = restored.optimizerCache || null;
                if (restored.audioModeByMode && typeof restored.audioModeByMode === "object") {
                    for (const mode of ["text_keyframes", "all_reference"]) {
                        delete audioModeByMode[mode];
                        delete audioModeAutoByMode[mode];
                        if (restored.audioModeByMode[mode] != null) {
                            audioModeByMode[mode] = restored.audioModeByMode[mode];
                            audioModeAutoByMode[mode] = restored.audioModeAutoByMode?.[mode] !== false ? true : false;
                        }
                    }
                }
                const restoredBeforeByMode = restored.optimizerBeforeByMode && typeof restored.optimizerBeforeByMode === "object"
                    ? restored.optimizerBeforeByMode
                    : { [restoredMode]: restored.optimizerBefore ?? null };
                optimizerBeforeByMode.text_keyframes = restoredBeforeByMode.text_keyframes ?? null;
                optimizerBeforeByMode.all_reference = restoredBeforeByMode.all_reference ?? null;
                optimizerBefore = optimizerBeforeByMode[state.mode] ?? null;
                resetPrompt.classList.toggle(
                    "visible",
                    optimizerBefore != null || !!(brGroups[brActive] && brGroups[brActive].optimizer_before),
                );
                setWidget(node, "main_mode", state.mode);
                promptByMode[state.mode] = prompt.value;
                        media.clear();
                // 槽位类型校验：历史错位可能把图片名写进音频槽（反之亦然），恢复时丢弃
                const slotKinds = {};
                for (const s of imageSlots) slotKinds[s] = "image";
                for (const s of videoSlots) slotKinds[s] = "video";
                for (const s of audioSlots) slotKinds[s] = "audio";
                for (const [slot, entry] of restored.media || []) {
                    if (slotKinds[slot] && entry?.kind && entry.kind !== slotKinds[slot]) continue;
                    media.set(slot, entry);
                }
                for (const name of mediaSlots) {
                    const value = widget(node, name)?.value;
                    if (!media.has(name) && value && value !== "(none)") media.set(name, { name: value, kind: kindOf({ name: value, type: "" }) });
                    if (value === "(none)") setMediaWidget(node, name, "");
                }
                syncMediaWidgets();
                refreshPromptMediaPreviews();
                const restoredHasContent = Boolean(
                    restored.prompt
                    || restored.prompts?.text_keyframes
                    || restored.prompts?.all_reference
                    || (Array.isArray(restored.media) && restored.media.length),
                );
                if (restoredHasContent && Number.isFinite(Number(restored.height)) && Number(restored.height) <= MAX_RESTORED_NODE_HEIGHT) {
                    userHeight = Number(restored.height);
                }
                modeText.classList.toggle("active", state.mode === "text_keyframes");
                modeRef.classList.toggle("active", state.mode === "all_reference");
                if (Object.prototype.hasOwnProperty.call(restored, "advanced")) {
                    advanced.open = !!restored.advanced;
                }
                updateAdvancedVisibility();
                render();
                syncLayout(userHeight, true);
                try { for (const f of panelSyncControls) f(); refreshSize(); } catch {}
                if (currentRestoreEpoch === restoreEpoch) restoringState = false;
                });
            }
            return result;
        };
    }
    const oldDrawForeground = node.onDrawForeground;
    node.onDrawForeground = function(...args) {
        syncAdvancedBackground();
        const result = oldDrawForeground?.apply(this, args);
        drawAspectDisplayOverlay(this, args[0]);
        return result;
    };
    const oldPropertyChanged = node.onPropertyChanged;
    node.onPropertyChanged = function(...args) {
        const result = oldPropertyChanged?.apply(this, args);
        syncAdvancedBackground(true);
        return result;
    };
    // Background synchronization is driven by node draw/property changes.
    // A per-frame style write can cause Nodes 2.0 to remeasure this DOM widget
    // continuously, so it must not participate in the animation loop.
    const oldSerialize = node.onSerialize;
    node.onSerialize = function(...args) {
        sanitizeHiddenInputs(this);
        if (!restoringState) { try { saveGroups(); } catch {} }
        persistState();
        const result = oldSerialize?.apply(this, args);
        const serializedNode = args[0];
        if (serializedNode) {
            serializedNode.properties = serializedNode.properties || {};
            serializedNode.properties[stateKey] = node.properties[stateKey];
        }
        return result;
    };
    const oldRemoved = node.onRemoved;
    node.onRemoved = function(...args) {
        autoOptimizerHandlers.delete(autoOptimizeBeforeQueue);
        try { if (typeof updateWorkflowState !== "undefined") workflowStateHandlers.delete(updateWorkflowState); } catch {}
        clearInterval(optimizerTimer);
        optimizerAbort?.abort();
        optimizerCompleteAudio?.pause(); optimizerCompleteAudio = null;
        if (optimizerRequestId) api.fetchApi(`${OPTIMIZER_ROUTE}/cancel`, { method: "POST", body: new Blob([JSON.stringify({ request_id: optimizerRequestId })], { type: "application/json" }) }).catch(() => {});
        stopActiveMedia();
        closeActiveTrimEditor?.();
        decodedAudioCache.clear();
        promptHighlightResizeObserver.disconnect();
        window.removeEventListener("dragenter", captureMaterialDrop, true);
        window.removeEventListener("dragover", captureMaterialDrop, true);
        window.removeEventListener("drop", captureMaterialDrop, true);
        window.removeEventListener("wheel", capturePromptWheel, true);
        if (middlePan) stopMiddlePan({ type: "blur", preventDefault() {}, stopImmediatePropagation() {} });
        window.removeEventListener("paste", onPaste, true);
        window.removeEventListener("keydown", capturePromptHistoryKeys, true);
        window.removeEventListener("keyup", releasePromptHistoryKeys, true);
        window.removeEventListener("storage", applyLocale);
        unregisterPromptEditor(prompt);
        return oldRemoved?.apply(this, args);
    };
    const initialRestoreEpoch = restoreEpoch;
    requestAnimationFrame(() => {
        const savedHasContent = Boolean(
            savedState.prompt
            || savedState.prompts?.text_keyframes
            || savedState.prompts?.all_reference
            || (Array.isArray(savedState.media) && savedState.media.length),
        );
        if (savedHasContent && Number.isFinite(Number(savedState.height)) && Number(savedState.height) <= MAX_RESTORED_NODE_HEIGHT) {
            userHeight = Math.max(0, Number(savedState.height));
        }
        advanced.open = !!savedState.advanced;
        let restoreWidth = clampWidth(savedState.panelWidth);
        // W4：老工作流（无 layout 标记）存的 500px 是旧默认宽度，静默升一次 880；
        // 有 w4 标记的 500 是用户故意拖窄的，保留并走窄屏布局
        if (restoreWidth < 620 && savedState.layout !== "w4") { restoreWidth = WIDTH; savedState.panelWidth = WIDTH; }
        if (node.size?.[0] !== restoreWidth || node.size?.[1] !== userHeight) {
            node.setSize([restoreWidth, userHeight]);
        }
        syncLayout(userHeight, true);
        if (initialRestoreEpoch === restoreEpoch) {
            restoringState = false;
            persistState();
        }
    });
    return true;
}

// 读取画布上 TriggerWord Toggle 节点当前选中的触发词（复刻其服务端过滤逻辑）。
// 触发词不能走执行连线：H3 的 models number 选型反馈会和 lora 模型链
// 组成依赖环（DependencyCycleError），只能在序列化提示词时烤成纯文本状态。
// 只取第一个有内容的 Toggle；没有就返回空串。
function collectTriggerWords() {
    for (const node of app.graph?._nodes || []) {
        if (node.comfyClass !== "TriggerWord Toggle (LoraManager)" || node.mode === 4) continue;
        const original = String(node.originalMessageWidget?.value || "").trim();
        if (!original) continue;
        const tags = node.tagWidget?.value;
        if (!Array.isArray(tags) || !tags.length) {
            return original.split(/,{2,}/).map(s => s.trim()).filter(Boolean).join(", ");
        }
        const words = [];
        for (const tag of tags) {
            if (tag.active === false) continue;
            if (Array.isArray(tag.items)) {
                for (const item of tag.items) if (item.active !== false && item.text) words.push(item.text);
            } else if (tag.text && tag.active !== false) {
                words.push(tag.text);
            }
        }
        const joined = words.join(", ").trim();
        if (joined) return joined;
    }
    return "";
}

// 把画布上 Toggle 的当前触发词写进每个一体化节点的 gh_state_json。
// 触发词不能走执行连线：H3 的 models number 选型反馈会和 lora 模型链
// 组成依赖环（DependencyCycleError），只能在序列化提示词前烤成纯文本状态。
function bakeTriggerWordsIntoState() {
    for (const n of app.graph?._nodes || []) {
        if (!isPanelNode(n.comfyClass) || n.mode === 4) continue;
        const stateWidget = (n.widgets || []).find(w => w.name === "gh_state_json");
        if (!stateWidget) continue;
        let panelState = {};
        try { panelState = JSON.parse(stateWidget.value || "{}"); } catch {}
        const words = collectTriggerWords();
        if ((panelState.trigger_words || "") === words) continue;
        panelState.trigger_words = words;
        const value = JSON.stringify(panelState);
        stateWidget.value = value;
        n.properties["gh_h3_state"] = value;
    }
}

app.registerExtension({
    name: "blackrin.minimax_h3_integration",
    rh: {
        type: "nodes",
        nodes: RH_NODE_IDS,
    },
    async setup() {
        installPromptKeyShield();
        try {
            const originalGraphToPrompt = app.graphToPrompt.bind(app);
            app.graphToPrompt = function(...args) {
                try { bakeTriggerWordsIntoState(); } catch {}
                return originalGraphToPrompt(...args);
            };
            // graphToPrompt 的包装位会被 VHS/KJNodes 等扩展以不同时机抢占，
            // 排队钩子不可靠 —— 用轻量轮询兜底（触发词只在 Toggle 变化时才会变）。
            setInterval(() => { try { bakeTriggerWordsIntoState(); } catch {} }, 800);
            window.__brTriggerBake = (window.__brTriggerBake || 0) + 1;
        } catch (e) { window.__brTriggerBakeErr = String(e); }
        for (const delay of [0, 100, 500, 1200]) setTimeout(() => patchLiteGraphPromptProcessKey(), delay);
        if (typeof app.ensureNodesRegistered !== "function") return;
        await app.ensureNodesRegistered(new Set(RH_NODE_IDS));
    },
    async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name === "BlackRin_MiniMaxH3Adapter") {
        const previousAdapter = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function() {
            const result = previousAdapter?.apply(this, arguments);
            this.size = [320, Math.max(120, this.size?.[1] || 120)];
            return result;
        };
        return;
    }
    if (!isPanelNode(nodeData.name)) return;
    const previous = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function() {
        const result = previous?.apply(this, arguments);
        if (!this._ghH3PanelReady && createPanel(this)) this._ghH3PanelReady = true;
        return result;
    };
    },
});
