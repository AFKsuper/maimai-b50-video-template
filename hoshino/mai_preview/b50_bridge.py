# -*- coding: utf-8 -*-
"""mai_preview 的 B50 视频服务端桥接（b50_bridge）。

职责边界：服务器只负责「取成绩 → 转 B50Data → 排任务 → 收成品 → 交给 QQ 发送」，
视频渲染全部在手机 App 的常驻工作页（worker.html + b50-worker.js）里完成。

与 phone_bridge 的关系
----------------------
- phone_bridge.make_app() 调本模块 register_routes(app) 挂上 /b50/report、/b50/upload、
  /b50/status 三条路由，复用原有 8778 aiohttp app、_cors_middleware 与 _check_token。
- phone_bridge.handle_api_task() 先调本模块 pop_b50_task()；取到任务就直接下发
  （task.kind == "b50"），取不到才继续走原来的谱面渲染队列。
- 本模块顶层不 import phone_bridge / mai_preview / maimaiDX / nonebot，全部按需延迟加载，
  因此可脱离 HoshinoBot 运行时做纯 asyncio 单测。

内存内任务模型（_jobs: job_id -> dict）
--------------------------------------
status: queued → running → done / failed
- 同一 QQ 同时只允许一个 queued/running 任务；队列上限默认 8（pending+running 合计）。
- 同一时刻只派发一个任务（手机一次只跑一个），pop_b50_task() 在已有 running 任务时返回 None。
- /b50/report（非 error）与 /b50/upload 刷新租约（默认 120s）。
- 租约过期：首次重新入队（retries=1，同一 job_id 第二次派发），二次过期直接 failed 并唤醒等待者。
- report phase=error：立即 failed 并唤醒等待者。
- upload 成功：原子落盘 cache/b50/<job_id>.mp4，resolve 等待 future；失败（非致命）可在租约内重传覆盖 .part。

环境变量（不修改 config.py）
--------------------------
- B50_VIDEO_PROFILE            默认档位：mobile（默认）/ balanced
- B50_VIDEO_TIMEOUT_SEC        命令等待总超时，默认 2400 秒
- B50_VIDEO_QUEUE_LIMIT        队列上限（pending+running），默认 8
- B50_VIDEO_LEASE_SEC          租约时长，默认 120 秒
- B50_VIDEO_ESTIMATE_SEC       排队提示里每个任务的预估耗时，默认 420 秒
"""
from __future__ import annotations

import asyncio
import copy
import importlib
import inspect
import logging
import math
import os
import re
import sys
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

from aiohttp import web

logger = logging.getLogger("hoshino.mai_preview.b50_bridge")

# ======================================================================
# 档位与常量
# ======================================================================

PROFILES: Dict[str, Dict[str, Any]] = {
    "mobile": {
        "name": "mobile",
        "width": 960,
        "height": 540,
        "fps": 30,
        "bitrate": 1500000,
        "audioBitrate": 128000,
        "clipDurationSec": 8,
        "transitionDurationSec": 0.4,
    },
    "balanced": {
        "name": "balanced",
        "width": 1280,
        "height": 720,
        "fps": 30,
        "bitrate": 2600000,
        "audioBitrate": 128000,
        "clipDurationSec": 10,
        "transitionDurationSec": 0.5,
    },
}
DEFAULT_PROFILE_NAME = "mobile"

DEFAULT_SKIN_ID = "maigen-prism"
DEFAULT_THEME_PRESET = "maigen-prism"

# 与 maimai-b50-video-template 的 DEFAULT_SETTINGS 对齐；与档位相关的五项由 profile 覆盖。
BASE_RENDER_SETTINGS: Dict[str, Any] = {
    "width": 960,
    "height": 540,
    "fps": 30,
    "clipDurationSec": 8,
    "introDurationSec": 5,
    "hiSpeed": 7.0,
    "musicVolume": 0.78,
    "sfxVolume": 0.42,
    "audioFadeSec": 0.8,
    "transitionDurationSec": 0.4,
    "musicOffsetMs": 0,
    "soundOffsetMs": 0,
    "mirrorMode": "none",
    "showFireworks": True,
    "showHitEffect": True,
    "pinkSlideStart": False,
    "highlightExNotes": True,
}

DEFAULT_THEME: Dict[str, Any] = {
    "preset": "maigen-prism",
    "accentColor": "",
    "showDxScore": True,
    "showCharter": True,
    "showProgressBar": True,
    "commentFontSize": 22,
}

# 单次上传上限（与 phone_bridge.make_app 的 client_max_size=200MB 对齐）。
MAX_UPLOAD_BYTES = 200 * 1024 * 1024
# MP4 长度下限：比这还小的文件必然是被截断的残片（ftyp 头之外至少要有实际负载）。
MIN_UPLOAD_BYTES = 1024

LEASE_SEC_DEFAULT = 120.0
MAX_LEASE_RETRIES = 1
QUEUE_LIMIT_DEFAULT = 8
WAIT_TIMEOUT_SEC_DEFAULT = 2400.0
ESTIMATE_SEC_PER_JOB_DEFAULT = 420.0

# 插件目录 cache/b50；测试可改这个模块级变量指向临时目录。
CACHE_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "cache", "b50")
_JOB_ID_RE = re.compile(r"^b50_[0-9a-f]{12}$")

# 每条任务保留的已结束历史条数上限（超出时淘汰最老的已结束任务）。
_MAX_FINISHED_JOBS = 80


# ======================================================================
# 环境变量 / 档位
# ======================================================================
def _env_float(name: str, default: float, minimum: Optional[float] = None) -> float:
    raw = os.environ.get(name)
    if raw is None or str(raw).strip() == "":
        return float(default)
    try:
        value = float(str(raw).strip())
    except (TypeError, ValueError):
        logger.warning("[B50] 环境变量 %s=%r 不是数字，使用默认值 %s", name, raw, default)
        return float(default)
    if not math.isfinite(value):
        return float(default)
    if minimum is not None and value < minimum:
        logger.warning("[B50] 环境变量 %s=%r 小于下限 %s，使用默认值 %s", name, raw, minimum, default)
        return float(default)
    return value


def _env_int(name: str, default: int, minimum: int = 1) -> int:
    raw = os.environ.get(name)
    if raw is None or str(raw).strip() == "":
        return int(default)
    try:
        value = int(float(str(raw).strip()))
    except (TypeError, ValueError):
        logger.warning("[B50] 环境变量 %s=%r 不是整数，使用默认值 %s", name, raw, default)
        return int(default)
    if value < minimum:
        return int(default)
    return value


def get_default_profile_name() -> str:
    """读取 B50_VIDEO_PROFILE；未知值回退 mobile。"""
    raw = str(os.environ.get("B50_VIDEO_PROFILE", "") or "").strip().lower()
    if not raw:
        return DEFAULT_PROFILE_NAME
    if raw not in PROFILES:
        logger.warning("[B50] 未知的 B50_VIDEO_PROFILE=%r，回退默认档位 %s", raw, DEFAULT_PROFILE_NAME)
        return DEFAULT_PROFILE_NAME
    return raw


def get_profile(name: Optional[str] = None) -> Dict[str, Any]:
    """返回档位副本；name 为空时取服务器默认档位。未知档位回退 mobile。"""
    key = str(name or get_default_profile_name()).strip().lower()
    base = PROFILES.get(key)
    if base is None:
        logger.warning("[B50] 未知的档位 %r，回退默认档位 %s", key, DEFAULT_PROFILE_NAME)
        base = PROFILES[DEFAULT_PROFILE_NAME]
    return dict(base)


def get_queue_limit() -> int:
    return _env_int("B50_VIDEO_QUEUE_LIMIT", QUEUE_LIMIT_DEFAULT, minimum=1)


def get_lease_sec() -> float:
    return _env_float("B50_VIDEO_LEASE_SEC", LEASE_SEC_DEFAULT, minimum=0.05)


def get_wait_timeout_sec() -> float:
    return _env_float("B50_VIDEO_TIMEOUT_SEC", WAIT_TIMEOUT_SEC_DEFAULT, minimum=0.05)


def get_estimate_sec_per_job() -> float:
    return _env_float("B50_VIDEO_ESTIMATE_SEC", ESTIMATE_SEC_PER_JOB_DEFAULT, minimum=1.0)


# ======================================================================
# 异常类型
# ======================================================================
class B50Error(Exception):
    """B50 桥接的基类异常。"""


class B50DataError(B50Error):
    """取成绩 / 转换阶段失败；str(exc) 是可以直接发到群里的用户提示。"""

    def __init__(self, message: str, code: str = "fetch_failed", detail: str = ""):
        super().__init__(message)
        self.message = message
        self.code = code
        self.detail = detail


class B50QueueError(B50Error):
    """入队被拒（同 QQ 重复 / 队列已满等）；str(exc) 可发群。"""

    def __init__(self, code: str, message: str, existing_job_id: Optional[str] = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.existing_job_id = existing_job_id


# ======================================================================
# 内存态：任务表 / 队列 / 租约
# ======================================================================
_jobs: Dict[str, Dict[str, Any]] = {}
_queue: List[str] = []
_active_job_id: Optional[str] = None
_jobs_lock: Optional[asyncio.Lock] = None
_stats: Dict[str, int] = {"enqueued": 0, "done": 0, "failed": 0, "requeued": 0}

# 延迟注入点（便于单测 / 解耦循环依赖）
_phone_bridge: Any = None          # 提供 _check_token(request) 的模块
_send_video_hook: Any = None       # async (bot, ev, abs_path) -> (ok, channel) 或 bool
_mai_preview_module: Any = None    # 提供 _send_video_only 的 mai_preview 模块（可手动注入）


def _get_lock() -> asyncio.Lock:
    global _jobs_lock
    if _jobs_lock is None:
        _jobs_lock = asyncio.Lock()
    return _jobs_lock


def _get_phone_bridge_module() -> Any:
    global _phone_bridge
    if _phone_bridge is not None:
        return _phone_bridge
    try:
        from . import phone_bridge as pb  # type: ignore
    except ImportError:
        import phone_bridge as pb  # type: ignore
    _phone_bridge = pb
    return pb


def _authorized(request: web.Request) -> bool:
    """鉴权复用 phone_bridge._check_token（query token / X-Token / Bearer）。"""
    try:
        return bool(_get_phone_bridge_module()._check_token(request))
    except Exception:
        logger.exception("[B50] 鉴权检查异常，按未授权处理")
        return False


def _json_error(error: str, status: int, **extra: Any) -> web.Response:
    payload: Dict[str, Any] = {"ok": False, "error": error}
    payload.update(extra)
    return web.json_response(payload, status=status)


def _brief_exc(exc: Any, limit: int = 100) -> str:
    text = str(exc).replace("\r", " ").replace("\n", " ").strip()
    text = re.sub(r"\s+", " ", text)
    full = f"{type(exc).__name__}: {text}" if text else type(exc).__name__
    return full[:limit]


# ======================================================================
# maimaiDX → B50Data（schemaVersion 2）
# ======================================================================
def _attr(obj: Any, name: str, default: Any = None) -> Any:
    """同时兼容 pydantic 模型、普通对象、dict 与 None。"""
    if obj is None:
        return default
    if isinstance(obj, dict):
        return obj.get(name, default)
    return getattr(obj, name, default)


def _as_int(value: Any, default: int = 0) -> int:
    if value is None or isinstance(value, bool):
        return default
    try:
        raw = getattr(value, "value", value)
        return int(raw)
    except (TypeError, ValueError, OverflowError):
        return default


def _as_number(value: Any, default: float = 0.0) -> float:
    if value is None or isinstance(value, bool):
        return default
    try:
        raw = getattr(value, "value", value)
        out = float(raw)
    except (TypeError, ValueError, OverflowError):
        return default
    return out if math.isfinite(out) else default


def _clean_number(value: Any, default: Any = 0) -> Any:
    """数字原样输出；整数值的 float 收成 int（例如 bpm 222.0 → 222）。"""
    f = _as_number(value, float("nan") if not isinstance(default, (int, float)) else float(default))
    if not math.isfinite(f):
        return default
    return int(f) if float(f).is_integer() else f


def _enum_lower(value: Any) -> Optional[str]:
    """fc/fs 枚举取小写字面值；None / 空串 → None。"""
    if value is None:
        return None
    raw = getattr(value, "value", value)
    if isinstance(raw, str):
        text = raw.strip().lower()
        return text or None
    name = getattr(value, "name", None)
    if isinstance(name, str):
        text = name.strip().lower()
        return text or None
    return None


def _lookup_song(total_list: Any, song_id: int) -> Any:
    if total_list is None:
        return None
    try:
        song = total_list.by_id(song_id)
    except Exception:
        return None
    return song


def _find_difficulty(song: Any, chart_index: int) -> Any:
    if song is None:
        return None
    diffs = _attr(song, "difficulties", None)
    if not diffs:
        return None
    try:
        for diff in diffs:
            if _as_int(_attr(diff, "level_index", None), -999) == chart_index:
                return diff
    except Exception:
        return None
    return None


def _entry_from_result(result: Any, section: str, rank: int, total_list: Any) -> Dict[str, Any]:
    """把一条 maimaiDX PlayedResult 转成 B50Entry；字段缺失时安全兜底。"""
    song_id = _as_int(_attr(result, "song_id", 0), 0)
    raw_type = _attr(result, "type", "")
    rtype = str(getattr(raw_type, "value", raw_type) or "").strip().lower()
    if rtype == "standard":
        rtype = "sd"
    song = _lookup_song(total_list, song_id)

    song_type = str(_attr(song, "type", "") or "").strip().upper()
    if song_type not in ("DX", "SD"):
        if rtype in ("dx", "sd"):
            song_type = rtype.upper()
        elif 10000 <= song_id < 100000:
            song_type = "DX"
        else:
            song_type = "SD"
    is_dx = song_type == "DX"

    # maimaiDX 侧 song_id：DX 谱是水鱼风格 10000+base，SD 谱就是 base。
    # B50Entry：lxnsMusicId 永远是 base；DX 的 musicId/lxnsChartId=10000+base，SD 两者=base。
    if is_dx and song_id >= 10000:
        base_id = song_id - 10000
    elif (not is_dx) and song_id >= 100000:
        base_id = song_id % 10000
    else:
        base_id = song_id
    lxns_music_id = int(base_id)
    lxns_chart_id = int(base_id + 10000) if is_dx else int(base_id)
    music_id = str(lxns_chart_id)

    chart_index = _as_int(_attr(result, "level_index", 0), 0)
    diff = _find_difficulty(song, chart_index)

    # 曲目基础信息：优先本地曲库，缺曲目时用 PlayedResult 已有字段兜底。
    title = _attr(song, "song_name", None)
    if not isinstance(title, str) or not title:
        fallback_title = _attr(result, "song_name", "")
        title = fallback_title if isinstance(fallback_title, str) else str(fallback_title or "")
    artist_val = _attr(song, "artist", "")
    artist = artist_val if isinstance(artist_val, str) else str(artist_val or "")
    bpm = _clean_number(_attr(song, "bpm", 0), 0)
    version_val = _attr(song, "version_str", None)
    if version_val is None:
        version_val = _attr(result, "version", "") or ""
    version = version_val if isinstance(version_val, str) else str(version_val)

    level_val = _attr(diff, "level", None) if diff is not None else None
    if level_val is None or level_val == "":
        level_val = _attr(result, "level", "") or ""
    level = level_val if isinstance(level_val, str) else str(level_val)

    detail_val = _attr(diff, "level_value", None) if diff is not None else None
    if detail_val is None:
        detail_val = _attr(result, "level_value", 0)
    detail_level = _as_number(detail_val, 0.0)

    charter_val = _attr(diff, "note_designer", None) if diff is not None else None
    if charter_val is None:
        charter_val = _attr(result, "charter", "") or ""
    charter = charter_val if isinstance(charter_val, str) else str(charter_val)

    # DX 谱面满分为物量 × 3；缺曲目/缺 notes 时拿不到满分，置 None。
    dx_score_max: Optional[int] = None
    if diff is not None:
        notes = _attr(diff, "notes", None)
        total = _attr(notes, "total", None) if notes is not None else None
        if total is not None and not isinstance(total, bool):
            try:
                dx_score_max = int(total) * 3
            except (TypeError, ValueError, OverflowError):
                dx_score_max = None

    achievements = _as_number(_attr(result, "achievements", 0), 0.0)
    score_text = f"{achievements:.4f}%"
    achievement_int = int(round(achievements * 10000))

    return {
        "section": section,
        "rank": int(rank),
        "musicId": music_id,
        "lxnsChartId": lxns_chart_id,
        "lxnsMusicId": lxns_music_id,
        "chartIndex": int(chart_index),
        "type": "dx" if is_dx else "standard",
        "title": title,
        "artist": artist,
        "bpm": bpm,
        "version": version,
        "level": level,
        "detailLevel": detail_level,
        "charter": charter,
        "score": score_text,
        "achievement": achievement_int,
        "dxScore": _as_int(_attr(result, "dx_score", 0), 0),
        "dxScoreMax": dx_score_max,
        "fc": _enum_lower(_attr(result, "fc", None)),
        "fs": _enum_lower(_attr(result, "fs", None)),
        "rating": _as_int(_attr(result, "rating", 0), 0),
    }


def _convert_result(result: Any, section: str, rank: int, total_list: Any) -> Dict[str, Any]:
    """_entry_from_result 的防崩包装：任何意外都退化为最小可用条目，不拖垮整份 B50。"""
    try:
        return _entry_from_result(result, section, rank, total_list)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[B50] 成绩条目转换异常，使用最小字段兜底 rank=%s: %s", rank, _brief_exc(exc))
        song_id = _as_int(_attr(result, "song_id", 0), 0)
        raw_type = _attr(result, "type", "")
        rtype = str(getattr(raw_type, "value", raw_type) or "").strip().lower()
        is_dx = rtype in ("dx", "utage") or (10000 <= song_id < 100000)
        base_id = song_id - 10000 if (is_dx and song_id >= 10000) else song_id
        chart_id = base_id + 10000 if is_dx else base_id
        ach = _as_number(_attr(result, "achievements", 0), 0.0)
        return {
            "section": section,
            "rank": int(rank),
            "musicId": str(chart_id),
            "lxnsChartId": int(chart_id),
            "lxnsMusicId": int(base_id),
            "chartIndex": _as_int(_attr(result, "level_index", 0), 0),
            "type": "dx" if is_dx else "standard",
            "title": str(_attr(result, "song_name", "") or ""),
            "artist": "",
            "bpm": 0,
            "version": "",
            "level": str(_attr(result, "level", "") or ""),
            "detailLevel": _as_number(_attr(result, "level_value", 0), 0.0),
            "charter": "",
            "score": f"{ach:.4f}%",
            "achievement": int(round(ach * 10000)),
            "dxScore": _as_int(_attr(result, "dx_score", 0), 0),
            "dxScoreMax": None,
            "fc": _enum_lower(_attr(result, "fc", None)),
            "fs": _enum_lower(_attr(result, "fs", None)),
            "rating": _as_int(_attr(result, "rating", 0), 0),
        }


def _utc_now_iso() -> str:
    now = datetime.now(timezone.utc)
    return now.strftime("%Y-%m-%dT%H:%M:%S.") + f"{now.microsecond // 1000:03d}Z"


def build_b50_data(
    player: Any,
    best50: Any,
    *,
    total_list: Any = None,
    profile: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """maimaiDX 的 Player + Best50 → maimai-b50-video-template 的 B50Data（schemaVersion 2）。

    - b15 = best50.dx 的前 15 条（rank = idx + 1）
    - b35 = best50.sd 的前 35 条（rank = idx + 1）
    - settings 与服务器下发的 profile 对齐，theme/skin 默认 maigen-prism
    """
    prof = dict(profile) if profile else get_profile()
    settings = dict(BASE_RENDER_SETTINGS)
    settings.update(
        width=int(prof.get("width", 960)),
        height=int(prof.get("height", 540)),
        fps=int(prof.get("fps", 30)),
        clipDurationSec=prof.get("clipDurationSec", 8),
        transitionDurationSec=prof.get("transitionDurationSec", 0.4),
        bitrate=int(prof.get("bitrate", 1500000)),
        audioBitrate=int(prof.get("audioBitrate", 128000)),
    )

    user: Dict[str, Any] = {
        "displayName": str(_attr(player, "name", "") or ""),
        "rating": _as_int(_attr(player, "rating", 0), 0),
        "b15Sum": _as_int(_attr(best50, "dx_total", 0), 0),
        "b35Sum": _as_int(_attr(best50, "sd_total", 0), 0),
    }
    friend_code = _attr(player, "friend_code", 0)
    if friend_code:
        try:
            fc_int = int(friend_code)
            if fc_int > 0:
                user["friendCode"] = str(fc_int).zfill(15)
        except (TypeError, ValueError, OverflowError):
            pass

    dx_list = list(_attr(best50, "dx", []) or [])[:15]
    sd_list = list(_attr(best50, "sd", []) or [])[:35]
    b15 = [_convert_result(item, "b15", idx + 1, total_list) for idx, item in enumerate(dx_list)]
    b35 = [_convert_result(item, "b35", idx + 1, total_list) for idx, item in enumerate(sd_list)]

    return {
        "schemaVersion": 2,
        "generatedAt": _utc_now_iso(),
        "user": user,
        "settings": settings,
        "theme": dict(DEFAULT_THEME),
        "skin": {"id": DEFAULT_SKIN_ID},
        "b15": b15,
        "b35": b35,
    }


# ======================================================================
# maimaiDX 运行时模块加载（在线取数优先 + 本地缓存兜底）
# ======================================================================
_MAIMAI_SUFFIXES = {
    "handler": "core.handler",
    "database": "core.database.qq",
    "score_cache": "core.score_cache",
    "service": "core.service",
    "exceptions": "core.clients.exceptions",
}


def _find_loaded_maimai_prefix() -> Optional[str]:
    """在 sys.modules 里找已经加载的 maimaiDX 包前缀。

    必须复用运行中的模块实例：maimaiDX 的 mai.total_list 是进程内单例加载的，
    若另起一个模块名重新 import，会得到 total_list 未加载的空实例。
    """
    found: List[str] = []
    for key in list(sys.modules.keys()):
        if key == "maimaiDX" or key.startswith("maimaiDX."):
            pref = "maimaiDX"
        elif ".maimaiDX." in key or key.endswith(".maimaiDX"):
            idx = key.rfind("maimaiDX")
            pref = key[: idx + len("maimaiDX")]
        else:
            continue
        if pref in found:
            continue
        if (pref + ".core.service") in sys.modules or (pref + ".core.handler") in sys.modules:
            found.append(pref)
    if not found:
        return None
    # 优先带完整 handler+database 的那个前缀
    for pref in found:
        if (pref + ".core.handler") in sys.modules and (pref + ".core.database.qq") in sys.modules:
            return pref
    return found[0]


def _get_maimai_modules() -> Dict[str, Any]:
    """返回 maimaiDX 的 handler/database/score_cache/service/exceptions 模块字典。"""
    prefix = _find_loaded_maimai_prefix()
    last_exc: Optional[BaseException] = None
    if prefix is None:
        for cand in ("hoshino.modules.maimaiDX",):
            try:
                importlib.import_module(cand + ".core.handler")
                prefix = cand
                break
            except Exception as exc:  # noqa: BLE001
                last_exc = exc
    if prefix is None:
        # 极端加载方式：把兄弟 modules 目录放进 sys.path 再按顶层包导入
        modules_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        if modules_dir and modules_dir not in sys.path:
            sys.path.insert(0, modules_dir)
        try:
            importlib.import_module("maimaiDX.core.handler")
            prefix = "maimaiDX"
        except Exception as exc:  # noqa: BLE001
            last_exc = exc
            prefix = None
    if prefix is None:
        raise B50DataError(
            "B50 服务暂不可用：maimaiDX 模块没有加载成功，请联系管理员。",
            code="maimai_unavailable",
            detail=_brief_exc(last_exc) if last_exc else "",
        )
    mods: Dict[str, Any] = {}
    for short, suffix in _MAIMAI_SUFFIXES.items():
        try:
            mods[short] = importlib.import_module(prefix + "." + suffix)
        except Exception as exc:  # noqa: BLE001
            logger.warning("[B50] 加载 maimaiDX 子模块失败 %s.%s: %s", prefix, suffix, _brief_exc(exc))
            if short in ("handler", "database"):
                raise B50DataError(
                    "B50 服务暂不可用：maimaiDX 模块不完整，请联系管理员。",
                    code="maimai_unavailable",
                    detail=_brief_exc(exc),
                ) from exc
    return mods


async def get_b50_for_qq(qq: Any) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """按 QQ 取 B50 并转换成 B50Data；返回 (b50_data, meta)。

    取数顺序：在线 get_best50(user) → score_cache.cached_best50(qqid) 兜底。
    未绑定或两者都没有时抛出 B50DataError（str(exc) 可直接发群）。
    """
    try:
        qqid = int(str(qq).strip())
    except (TypeError, ValueError):
        raise B50DataError("无法识别你的 QQ 号，无法查询 B50 成绩。", code="bad_qq")

    mods = _get_maimai_modules()
    handler = mods.get("handler")
    database = mods.get("database")
    score_cache = mods.get("score_cache")
    service = mods.get("service")

    unbound = False
    online_err: Optional[BaseException] = None
    player: Any = None
    best50: Any = None
    user: Any = None

    try:
        user = await database.get_user(qqid)
    except Exception as exc:  # noqa: BLE001
        if type(exc).__name__ == "UserNotBindError":
            unbound = True
        else:
            online_err = exc
            logger.warning("[B50] 读取 maimaiDX 绑定失败 qq=%s: %s", qqid, _brief_exc(exc))

    if user is not None and handler is not None:
        try:
            fetched = await handler.get_best50(user)
            player, best50 = fetched[0], fetched[1]
        except Exception as exc:  # noqa: BLE001
            online_err = exc
            logger.warning("[B50] 在线获取 Best50 失败 qq=%s: %s", qqid, _brief_exc(exc))

    source = "online"
    note = ""
    if player is None or best50 is None:
        fallback = None
        if score_cache is not None:
            try:
                fallback = score_cache.cached_best50(qqid)
            except Exception as exc:  # noqa: BLE001
                logger.warning("[B50] 读取本地成绩缓存失败 qq=%s: %s", qqid, _brief_exc(exc))
                fallback = None
        if fallback is None:
            if unbound:
                raise B50DataError(
                    "还没有找到你的 maimaiDX 绑定或成绩缓存。请先私聊机器人发送 lxbind 或 dfbind 完成绑定，再发送「生成B50视频」。",
                    code="unbound",
                )
            brief = _brief_exc(online_err) if online_err is not None else "未知错误"
            raise B50DataError(
                f"获取你的 B50 成绩失败（{brief}）。请稍后重试，或先确认已用 lxbind / dfbind 完成绑定。",
                code="fetch_failed",
                detail=brief,
            )
        try:
            player, best50 = fallback[0], fallback[1]
            note = str(fallback[2]) if len(fallback) >= 3 and fallback[2] else ""
        except Exception as exc:  # noqa: BLE001
            raise B50DataError(
                "本地缓存的成绩数据格式异常，无法生成 B50 视频。请稍后重试或重新绑定查分器。",
                code="cache_broken",
                detail=_brief_exc(exc),
            ) from exc
        source = "cache"
        logger.info("[B50] 在线查分不可用，使用本地缓存兜底 qq=%s: %s", qqid, _brief_exc(online_err) if online_err else "未绑定")

    if not list(_attr(best50, "dx", []) or []) and not list(_attr(best50, "sd", []) or []):
        raise B50DataError(
            "没有找到可用于生成 B50 的视频成绩（B35/B15 均为空），请确认查分器已有成绩后再试。",
            code="empty_b50",
        )

    total_list = None
    try:
        total_list = getattr(getattr(service, "mai", None), "total_list", None)
    except Exception:  # noqa: BLE001
        total_list = None
    if total_list is None:
        logger.warning("[B50] maimaiDX 曲库 total_list 尚未加载，缺曲目字段将走兜底 qq=%s", qqid)

    profile = get_profile()
    try:
        b50 = build_b50_data(player, best50, total_list=total_list, profile=profile)
    except Exception as exc:  # noqa: BLE001
        logger.exception("[B50] B50 数据转换失败 qq=%s", qqid)
        raise B50DataError("B50 成绩转换失败，请联系管理员。", code="convert_failed", detail=_brief_exc(exc)) from exc

    meta = {
        "source": source,
        "note": note,
        "qq": qqid,
        "display_name": b50["user"].get("displayName", ""),
        "rating": b50["user"].get("rating", 0),
        "b15_count": len(b50["b15"]),
        "b35_count": len(b50["b35"]),
        "profile": profile["name"],
    }
    logger.info(
        "[B50] 取数成功 qq=%s source=%s player=%s rating=%s b15=%d b35=%d",
        qqid, source, meta["display_name"], meta["rating"], meta["b15_count"], meta["b35_count"],
    )
    return b50, meta


# ======================================================================
# 任务状态机（以下 *_locked 函数要求调用方已持有 _get_lock()）
# ======================================================================
def _new_job_id() -> str:
    while True:
        jid = "b50_" + uuid.uuid4().hex[:12]
        if jid not in _jobs:
            return jid


def _clear_active_if(job_id: str) -> None:
    global _active_job_id
    if _active_job_id == job_id:
        _active_job_id = None


def _remove_from_queue(job_id: str) -> None:
    try:
        _queue.remove(job_id)
    except ValueError:
        pass


def _finish_job_locked(job: Dict[str, Any], *, ok: bool, reason: str = "", error: str = "",
                       path: Optional[str] = None, size: int = 0) -> Dict[str, Any]:
    """把任务置为终态并唤醒等待者（成功或失败共用）。"""
    now = time.time()
    job_id = job["job_id"]
    if ok:
        job["status"] = "done"
        job["phase"] = "done"
        job["reason"] = ""
        job["error"] = ""
        job["path"] = path
        job["size"] = int(size)
        job["bytes"] = int(size)
        result: Dict[str, Any] = {
            "ok": True,
            "job_id": job_id,
            "path": path,
            "bytes": int(size),
            "size": int(size),
        }
        _stats["done"] = _stats.get("done", 0) + 1
    else:
        job["status"] = "failed"
        job["reason"] = reason or "failed"
        job["error"] = str(error or reason or "failed")
        result = {
            "ok": False,
            "job_id": job_id,
            "reason": job["reason"],
            "error": job["error"],
        }
        _stats["failed"] = _stats.get("failed", 0) + 1
    job["finished_at"] = now
    job["leased_until"] = 0.0
    _clear_active_if(job_id)
    _remove_from_queue(job_id)
    # 终态后不再保留 b50 全文（省内存，也避免状态接口/日志误带成绩全文）
    job["b50"] = None
    fut = job.get("future")
    if fut is not None and not fut.done():
        try:
            fut.set_result(result)
        except Exception:  # pragma: no cover - future 被并发取消时忽略
            pass
    return result


def _reclaim_expired_locked(now: float) -> int:
    """回收租约过期的 running 任务：首次重新入队，二次过期判失败。返回回收条数。"""
    reclaimed = 0
    lease_limit = MAX_LEASE_RETRIES
    for job in list(_jobs.values()):
        if job.get("status") != "running":
            continue
        leased_until = float(job.get("leased_until") or 0.0)
        if leased_until > now:
            continue
        job_id = job["job_id"]
        retries = int(job.get("retries") or 0)
        elapsed = now - float(job.get("created_at") or now)
        if retries < lease_limit:
            job["retries"] = retries + 1
            job["status"] = "queued"
            job["dispatched_at"] = 0.0
            job["leased_until"] = 0.0
            job["phase"] = "requeued"
            job["last_error"] = f"租约过期（第 {job['retries']} 次重试）"
            _clear_active_if(job_id)
            if job_id not in _queue:
                _queue.append(job_id)
            _stats["requeued"] = _stats.get("requeued", 0) + 1
            logger.warning(
                "[B50] 租约过期，重新入队 job_id=%s qq=%s attempt=%s retry=%s elapsed=%.1fs",
                job_id, job.get("qq"), job.get("attempts", 0), job["retries"], elapsed,
            )
        else:
            logger.warning(
                "[B50] 租约二次过期，判定失败 job_id=%s qq=%s attempts=%s elapsed=%.1fs",
                job_id, job.get("qq"), job.get("attempts", 0), elapsed,
            )
            _finish_job_locked(
                job, ok=False, reason="lease_expired",
                error="手机端长时间未回报进度，渲染任务已失败（租约二次过期）",
            )
        reclaimed += 1
    return reclaimed


def _prune_finished_locked() -> None:
    finished = [j for j in _jobs.values() if j.get("status") in ("done", "failed")]
    if len(finished) <= _MAX_FINISHED_JOBS:
        return
    finished.sort(key=lambda j: float(j.get("finished_at") or j.get("created_at") or 0.0))
    for job in finished[: len(finished) - _MAX_FINISHED_JOBS]:
        _jobs.pop(job["job_id"], None)


def _count_active_locked() -> int:
    return sum(1 for j in _jobs.values() if j.get("status") in ("queued", "running"))


def _job_summary(job: Dict[str, Any], now: float) -> Dict[str, Any]:
    """给 /b50/status 用的简要视图：不含 b50 全文。"""
    status = job.get("status")
    leased_until = float(job.get("leased_until") or 0.0)
    last_report = float(job.get("last_report_at") or 0.0)
    return {
        "job_id": job.get("job_id"),
        "qq": job.get("qq"),
        "status": status,
        "phase": job.get("phase"),
        "profile": job.get("profile_name"),
        "attempts": int(job.get("attempts") or 0),
        "retries": int(job.get("retries") or 0),
        "frames": job.get("frames"),
        "total_frames": job.get("total_frames"),
        "elapsed_ms": job.get("elapsed_ms"),
        "age_s": round(max(0.0, now - float(job.get("created_at") or now)), 1),
        "lease_remaining_s": round(max(0.0, leased_until - now), 1) if status == "running" else 0.0,
        "last_report_age_s": round(max(0.0, now - last_report), 1) if last_report else None,
        "size": int(job.get("size") or 0),
        "error": job.get("error") or None,
        "reason": job.get("reason") or None,
    }


# ======================================================================
# 入队 / 派发 / 中止（供 phone_bridge 与命令层调用）
# ======================================================================
async def _precheck_new_job(qq: str) -> Dict[str, Any]:
    async with _get_lock():
        now = time.time()
        _reclaim_expired_locked(now)
        for job in _jobs.values():
            if job.get("qq") == qq and job.get("status") in ("queued", "running"):
                where = "制作中" if job.get("status") == "running" else "排队中"
                return {
                    "ok": False, "code": "duplicate",
                    "message": f"你已有一个 B50 视频任务正在{where}，请等它完成后再发送指令。",
                }
        limit = get_queue_limit()
        if _count_active_locked() >= limit:
            return {
                "ok": False, "code": "queue_full",
                "message": f"当前 B50 视频排队人数已满（最多 {limit} 个任务），请稍后再试。",
            }
        return {"ok": True}


async def enqueue_b50_job(
    qq: Any,
    b50: Dict[str, Any],
    *,
    profile_name: Optional[str] = None,
    timeout_sec: Optional[float] = None,
) -> Dict[str, Any]:
    """把一份 B50Data 入队。同一 QQ 仅一个进行中任务；队列上限默认 8。

    成功返回快照 {job_id, name, profile, position, ahead, queue_len, timeout_sec, timeout_ms}。
    被拒时抛 B50QueueError（str(exc) 可直接回复用户）。
    """
    qq_str = str(qq).strip()
    async with _get_lock():
        now = time.time()
        _reclaim_expired_locked(now)
        for job in _jobs.values():
            if job.get("qq") == qq_str and job.get("status") in ("queued", "running"):
                raise B50QueueError(
                    "duplicate",
                    "你已有一个 B50 视频任务正在进行中，请等它完成后再发送指令。",
                    existing_job_id=job.get("job_id"),
                )
        limit = get_queue_limit()
        if _count_active_locked() >= limit:
            raise B50QueueError(
                "queue_full",
                f"当前 B50 视频排队人数已满（最多 {limit} 个任务），请稍后再试。",
            )
        _prune_finished_locked()

        profile = get_profile(profile_name)
        if timeout_sec is None:
            timeout = get_wait_timeout_sec()
        else:
            timeout = float(timeout_sec)
            if not math.isfinite(timeout) or timeout <= 0:
                timeout = get_wait_timeout_sec()
        job_id = _new_job_id()
        name = f"b50_{job_id[4:12]}.mp4"   # ASCII 安全文件名
        try:
            loop = asyncio.get_running_loop()
            future: Optional[asyncio.Future] = loop.create_future()
        except RuntimeError:
            future = None

        job: Dict[str, Any] = {
            "job_id": job_id,
            "qq": qq_str,
            "name": name,
            "b50": b50,
            "profile": dict(profile),
            "profile_name": profile["name"],
            "status": "queued",
            "phase": "queued",
            "created_at": now,
            "enqueued_at": now,
            "dispatched_at": 0.0,
            "leased_until": 0.0,
            "attempts": 0,
            "retries": 0,
            "frames": None,
            "total_frames": None,
            "elapsed_ms": None,
            "last_report_at": 0.0,
            "last_upload_at": 0.0,
            "last_upload_error": "",
            "error": "",
            "reason": "",
            "path": None,
            "size": 0,
            "bytes": 0,
            "finished_at": 0.0,
            "timeout_sec": float(timeout),
            "timeout_ms": int(round(float(timeout) * 1000)),
            "deadline": now + float(timeout),
            "future": future,
            "upload_lock": asyncio.Lock(),
        }
        _jobs[job_id] = job
        _queue.append(job_id)
        _stats["enqueued"] = _stats.get("enqueued", 0) + 1

        running_count = sum(1 for j in _jobs.values() if j.get("status") == "running")
        queued_ahead = sum(
            1 for j in _jobs.values()
            if j.get("status") == "queued" and j.get("job_id") != job_id
        )
        ahead = running_count + queued_ahead
        position = ahead + 1
        queue_len = _count_active_locked()

    logger.info(
        "[B50] 入队 job_id=%s qq=%s profile=%s position=%d queue_len=%d b15=%d b35=%d timeout=%.0fs",
        job_id, qq_str, profile["name"], position, queue_len,
        len(b50.get("b15", []) or []), len(b50.get("b35", []) or []), timeout,
    )
    return {
        "job_id": job_id,
        "qq": qq_str,
        "name": name,
        "profile": dict(profile),
        "position": position,
        "ahead": ahead,
        "queue_len": queue_len,
        "timeout_sec": float(timeout),
        "timeout_ms": int(round(float(timeout) * 1000)),
        "enqueued_at": now,
    }


async def pop_b50_task() -> Optional[Dict[str, Any]]:
    """供 phone_bridge.handle_api_task 调用的 B50 任务弹出接口。

    返回契约任务体 {kind:'b50', job_id, b50, profile, name, timeout_ms}；无可派发任务返回 None。
    已有 running（租约未过期）任务时返回 None：手机一次只跑一个任务。
    """
    global _active_job_id
    async with _get_lock():
        now = time.time()
        _reclaim_expired_locked(now)

        active = _jobs.get(_active_job_id or "")
        if active is not None and active.get("status") == "running":
            return None
        _active_job_id = None
        # 防御：若有不一致留下的 running 任务，不派发第二个
        for job in _jobs.values():
            if job.get("status") == "running":
                _active_job_id = job["job_id"]
                return None

        picked: Optional[Dict[str, Any]] = None
        while _queue:
            jid = _queue.pop(0)
            job = _jobs.get(jid)
            if job is not None and job.get("status") == "queued":
                picked = job
                break
        if picked is None:
            return None

        lease = get_lease_sec()
        picked["status"] = "running"
        picked["phase"] = "dispatched"
        picked["dispatched_at"] = now
        picked["leased_until"] = now + lease
        picked["attempts"] = int(picked.get("attempts") or 0) + 1
        picked["last_report_at"] = 0.0
        _active_job_id = picked["job_id"]
        payload = {
            "kind": "b50",
            "job_id": picked["job_id"],
            "b50": copy.deepcopy(picked.get("b50")),
            "profile": dict(picked.get("profile") or {}),
            "name": picked["name"],
            "timeout_ms": int(picked.get("timeout_ms") or int(round(get_wait_timeout_sec() * 1000))),
        }
        logger.info(
            "[B50] 派发任务 job_id=%s qq=%s attempt=%d retry=%s lease=%.0fs profile=%s name=%s",
            picked["job_id"], picked.get("qq"), picked["attempts"],
            picked.get("retries", 0), lease, picked["profile_name"], picked["name"],
        )
        return payload


async def _abort_job(job_id: str, reason: str, error: str) -> Dict[str, Any]:
    """把仍在进行中的任务置为 failed（超时 / 取消 / 内部错误）；已结束则返回已有结果。"""
    async with _get_lock():
        now = time.time()
        _reclaim_expired_locked(now)
        job = _jobs.get(job_id)
        if job is None:
            return {"ok": False, "job_id": job_id, "reason": "not_found", "error": "任务不存在"}
        status = job.get("status")
        if status == "done":
            return {
                "ok": True, "job_id": job_id, "path": job.get("path"),
                "bytes": int(job.get("bytes") or 0), "size": int(job.get("size") or 0),
            }
        if status == "failed":
            return {
                "ok": False, "job_id": job_id,
                "reason": job.get("reason") or "failed",
                "error": job.get("error") or "任务失败",
            }
        elapsed = now - float(job.get("created_at") or now)
        result = _finish_job_locked(job, ok=False, reason=reason, error=error)
        logger.warning(
            "[B50] 任务中止 job_id=%s qq=%s reason=%s elapsed=%.1fs",
            job_id, job.get("qq"), reason, elapsed,
        )
        return result


# ======================================================================
# 状态查询（GET /b50/status）
# ======================================================================
async def get_b50_status_info() -> Dict[str, Any]:
    async with _get_lock():
        now = time.time()
        _reclaim_expired_locked(now)
        pending = [
            j for j in (_jobs.get(jid) for jid in _queue)
            if j is not None and j.get("status") == "queued"
        ]
        running = [
            j for j in _jobs.values() if j.get("status") == "running"
        ]
        recent_finished = sorted(
            (j for j in _jobs.values() if j.get("status") in ("done", "failed")),
            key=lambda j: float(j.get("finished_at") or 0.0),
            reverse=True,
        )[:10]
        info = {
            "server_time": now,
            "default_profile": get_default_profile_name(),
            "profiles": list(PROFILES.keys()),
            "limits": {
                "queue_limit": get_queue_limit(),
                "lease_sec": get_lease_sec(),
                "timeout_sec": get_wait_timeout_sec(),
                "max_upload_bytes": MAX_UPLOAD_BYTES,
                "lease_max_retries": MAX_LEASE_RETRIES,
            },
            "queue": {
                "pending": len(pending),
                "running": _job_summary(running[0], now) if running else None,
                "pending_jobs": [_job_summary(j, now) for j in pending[:20]],
            },
            "stats": dict(_stats),
            "recent_finished": [_job_summary(j, now) for j in recent_finished],
        }
        return info


# ======================================================================
# HTTP 路由处理：/b50/report /b50/upload /b50/status
# ======================================================================
def _opt_nonneg_int(value: Any) -> Optional[int]:
    if value is None or isinstance(value, bool):
        return None
    try:
        out = int(float(value))
    except (TypeError, ValueError, OverflowError):
        return None
    return out if out >= 0 else None


def _remove_quiet(path: str) -> None:
    try:
        if path and os.path.isfile(path):
            os.remove(path)
    except OSError:
        pass


async def handle_b50_report(request: web.Request) -> web.Response:
    """POST /b50/report  JSON {job_id, phase, frames?, totalFrames?, elapsed_ms?, error?}。

    - phase=error：立即 fail job 并唤醒等待者。
    - 其它 phase（preparing/audio/video/flushing/muxing/uploading/done/working/progress 等）：
      更新进度并刷新租约；done 仅记日志，成功只认 /b50/upload。
    - 未知 job_id → 404 JSON；已结束任务的心跳按幂等忽略，返回 {ok:true, ignored:true}。
    """
    if not _authorized(request):
        return _json_error("unauthorized", 403)
    try:
        payload = await request.json()
    except Exception:
        return _json_error("invalid_json", 400)
    if not isinstance(payload, dict):
        return _json_error("invalid_json", 400)

    job_id = str(payload.get("job_id") or request.query.get("job_id") or "").strip()
    phase = str(payload.get("phase") or "").strip().lower()[:32]
    error_text = str(payload.get("error") or "").strip().replace("\n", " ")[:300]
    frames = _opt_nonneg_int(payload.get("frames"))
    total_frames = _opt_nonneg_int(payload.get("totalFrames"))
    elapsed_ms = _opt_nonneg_int(payload.get("elapsed_ms"))
    if not job_id:
        return _json_error("job_not_found", 404)

    async with _get_lock():
        now = time.time()
        _reclaim_expired_locked(now)
        job = _jobs.get(job_id)
        if job is None:
            return _json_error("job_not_found", 404)
        status = job.get("status")
        if status in ("done", "failed"):
            logger.info(
                "[B50] 忽略已结束任务的上报 job_id=%s qq=%s phase=%s state=%s",
                job_id, job.get("qq"), phase or "-", status,
            )
            return web.json_response({"ok": True, "ignored": True, "job_id": job_id, "state": status})

        job["last_report_at"] = now
        if phase == "error":
            elapsed = now - float(job.get("created_at") or now)
            _finish_job_locked(
                job, ok=False, reason="remote_error",
                error=error_text or "手机端渲染失败",
            )
            logger.warning(
                "[B50] 手机端报告失败 job_id=%s qq=%s phase=error elapsed=%.1fs error=%s",
                job_id, job.get("qq"), elapsed, error_text or "(无详情)",
            )
            return web.json_response({"ok": True})

        if frames is not None:
            job["frames"] = frames
        if total_frames is not None:
            job["total_frames"] = total_frames
        if elapsed_ms is not None:
            job["elapsed_ms"] = elapsed_ms
        if phase:
            job["phase"] = phase
        lease = get_lease_sec()
        if status == "running":
            job["leased_until"] = now + lease
        logger.info(
            "[B50] 进度 job_id=%s qq=%s phase=%s frames=%s/%s elapsed_ms=%s status=%s",
            job_id, job.get("qq"), job.get("phase"), job.get("frames"), job.get("total_frames"),
            job.get("elapsed_ms"), status,
        )
    return web.json_response({"ok": True})


async def handle_b50_upload(request: web.Request) -> web.Response:
    """POST /b50/upload?job_id=…  body 原始 MP4（Content-Type: video/mp4）。

    - 校验大小 ≤ MAX_UPLOAD_BYTES（200MB），超限返回 413 JSON；
    - 校验 MP4 头（偏移 4 字节 'ftyp'）与长度下限（MIN_UPLOAD_BYTES）；
    - 写入 cache/b50/<job_id>.part，校验通过后 os.replace 原子改名为 .mp4；
    - 成功 resolve 等待者并返回 {ok:true, job_id, bytes, path}；
    - 未知/已结束 job 返回 404 JSON；校验/中断失败不终结任务，租约内可重传覆盖 .part。
    """
    if not _authorized(request):
        return _json_error("unauthorized", 403)

    job_id = str(request.query.get("job_id") or request.headers.get("X-Job-ID") or "").strip()
    if not job_id or not _JOB_ID_RE.match(job_id):
        return _json_error("job_not_found", 404)

    # 第一段检查（拿锁前）：确认任务存在、未结束、正在租约内，并拿到上传互斥锁。
    async with _get_lock():
        now = time.time()
        _reclaim_expired_locked(now)
        job = _jobs.get(job_id)
        if job is None:
            return _json_error("job_not_found", 404)
        status = job.get("status")
        if status in ("done", "failed"):
            return _json_error("job_finished", 404, job_id=job_id, state=status)
        if status != "running":
            code = "lease_expired" if int(job.get("retries") or 0) > 0 else "job_not_active"
            return _json_error(code, 409, job_id=job_id, state=status)
        upload_lock: asyncio.Lock = job["upload_lock"]

    async with upload_lock:
        # 第二段检查（拿到上传锁后）：期间可能被别的请求改过状态，重新确认并刷新租约。
        async with _get_lock():
            now = time.time()
            _reclaim_expired_locked(now)
            job = _jobs.get(job_id)
            if job is None:
                return _json_error("job_not_found", 404)
            status = job.get("status")
            if status in ("done", "failed"):
                return _json_error("job_finished", 404, job_id=job_id, state=status)
            if status != "running":
                code = "lease_expired" if int(job.get("retries") or 0) > 0 else "job_not_active"
                return _json_error(code, 409, job_id=job_id, state=status)
            attempt = int(job.get("attempts") or 0)
            lease = get_lease_sec()
            upload_started = time.time()
            job["leased_until"] = upload_started + lease
            job["last_upload_at"] = upload_started
            qq = job.get("qq")

        # 提前按 Content-Length 拦截明显超限，不浪费磁盘 I/O；分块/无长度时在流里计数。
        content_length = request.headers.get("Content-Length")
        if content_length and content_length.strip().isdigit():
            if int(content_length.strip()) > MAX_UPLOAD_BYTES:
                logger.warning(
                    "[B50] 上传超限（Content-Length）job_id=%s qq=%s content_length=%s limit=%d",
                    job_id, qq, content_length, MAX_UPLOAD_BYTES,
                )
                return _json_error("payload_too_large", 413, job_id=job_id, max_bytes=MAX_UPLOAD_BYTES)

        try:
            os.makedirs(CACHE_DIR, exist_ok=True)
        except OSError as exc:
            logger.error("[B50] 无法创建缓存目录 %s: %s", CACHE_DIR, _brief_exc(exc))
            return _json_error("storage_unavailable", 500, job_id=job_id)
        final_path = os.path.abspath(os.path.join(CACHE_DIR, job_id + ".mp4"))
        part_path = final_path + ".part"

        written = 0
        header = b""
        too_large = False
        try:
            with open(part_path, "wb") as fh:
                while True:
                    chunk = await request.content.read(256 * 1024)
                    if not chunk:
                        break
                    written += len(chunk)
                    if written > MAX_UPLOAD_BYTES:
                        too_large = True
                        break
                    if len(header) < 16:
                        header += chunk[: 16 - len(header)]
                    fh.write(chunk)
                    # 大文件上传耗时可能超过租约：每收到一块且任务仍属于本次派发就续租。
                    cur = _jobs.get(job_id)
                    if cur is not None and cur.get("status") == "running" and int(cur.get("attempts") or 0) == attempt:
                        cur["leased_until"] = time.time() + lease
                if not too_large:
                    try:
                        fh.flush()
                        os.fsync(fh.fileno())
                    except OSError:
                        pass
        except Exception as exc:  # noqa: BLE001
            _remove_quiet(part_path)
            status_code = getattr(exc, "status", None)
            if status_code == 413 or "EntityTooLarge" in type(exc).__name__:
                logger.warning(
                    "[B50] 上传超限（请求体限制）job_id=%s qq=%s written=%d limit=%d err=%s",
                    job_id, qq, written, MAX_UPLOAD_BYTES, _brief_exc(exc),
                )
                return _json_error("payload_too_large", 413, job_id=job_id, max_bytes=MAX_UPLOAD_BYTES)
            logger.warning(
                "[B50] 上传中断 job_id=%s qq=%s written=%d elapsed=%.1fs err=%s",
                job_id, qq, written, time.time() - upload_started, _brief_exc(exc),
            )
            return _json_error("upload_interrupted", 400, job_id=job_id, bytes=written)

        if too_large:
            _remove_quiet(part_path)
            logger.warning(
                "[B50] 上传超限（流式计数）job_id=%s qq=%s written=%d limit=%d",
                job_id, qq, written, MAX_UPLOAD_BYTES,
            )
            return _json_error("payload_too_large", 413, job_id=job_id, max_bytes=MAX_UPLOAD_BYTES)

        def _touch_attempt_lease() -> None:
            cur_job = _jobs.get(job_id)
            if cur_job is not None and cur_job.get("status") == "running" and int(cur_job.get("attempts") or 0) == attempt:
                cur_job["leased_until"] = time.time() + lease

        # 校验：空体 / 过短 / 偏移 4 字节不是 'ftyp' 都不入库，保留任务让手机重传。
        invalid_reason = ""
        if written == 0:
            invalid_reason = "empty_body"
        elif len(header) < 8 or header[4:8] != b"ftyp":
            invalid_reason = "invalid_mp4_header"
        elif written < MIN_UPLOAD_BYTES:
            invalid_reason = "too_short"
        if invalid_reason:
            _remove_quiet(part_path)
            _touch_attempt_lease()
            cur = _jobs.get(job_id)
            if cur is not None:
                cur["last_upload_error"] = invalid_reason
            logger.warning(
                "[B50] 上传校验未通过 job_id=%s qq=%s reason=%s bytes=%d upload_elapsed=%.1fs (任务保持进行中，可重传)",
                job_id, qq, invalid_reason, written, time.time() - upload_started,
            )
            return _json_error(invalid_reason, 400, job_id=job_id, bytes=written)

        # 原子落盘 + 更新任务终态并唤醒等待者。
        async with _get_lock():
            now = time.time()
            _touch_attempt_lease()
            _reclaim_expired_locked(now)
            job = _jobs.get(job_id)
            if job is None:
                _remove_quiet(part_path)
                return _json_error("job_not_found", 404)
            status = job.get("status")
            if status in ("done", "failed"):
                _remove_quiet(part_path)
                return _json_error("job_finished", 404, job_id=job_id, state=status)
            if status != "running" or int(job.get("attempts") or 0) != attempt:
                # 旧派发的迟到上传：任务已被重排/重新派发，不接受这份字节。
                _remove_quiet(part_path)
                logger.warning(
                    "[B50] 拒绝过期派发的上传 job_id=%s qq=%s upload_attempt=%s current_attempt=%s status=%s",
                    job_id, qq, attempt, job.get("attempts"), status,
                )
                return _json_error("lease_expired", 409, job_id=job_id, state=status)
            try:
                os.replace(part_path, final_path)
            except OSError as exc:
                _remove_quiet(part_path)
                logger.error("[B50] 上传落盘失败 job_id=%s qq=%s: %s", job_id, qq, _brief_exc(exc))
                return _json_error("upload_store_failed", 500, job_id=job_id)
            result = _finish_job_locked(job, ok=True, path=final_path, size=written)
            total_elapsed = now - float(job.get("created_at") or now)

        logger.info(
            "[B50] 上传完成 job_id=%s qq=%s phase=done attempt=%d total_elapsed=%.1fs upload_elapsed=%.1fs size=%d bytes (%.2fMB) path=%s",
            job_id, qq, attempt, total_elapsed, time.time() - upload_started, written,
            written / 1048576.0, final_path,
        )
        return web.json_response({
            "ok": True,
            "job_id": job_id,
            "bytes": int(result.get("bytes") or written),
            "path": final_path,
        })


async def handle_b50_status(request: web.Request) -> web.Response:
    """GET /b50/status?token=… 队列 / 当前任务简要状态（不含 b50 全文）。"""
    if not _authorized(request):
        return _json_error("unauthorized", 403)
    try:
        info = await get_b50_status_info()
    except Exception as exc:  # noqa: BLE001
        logger.exception("[B50] 状态查询失败")
        return _json_error("status_failed", 500, message=_brief_exc(exc))
    payload = {"status": "ok", "ok": True}
    payload.update(info)
    return web.json_response(payload)


async def handle_debug_b50(request: web.Request) -> web.Response:
    """POST /debug/b50?token=… —— 管理员联调：直接入队一份 b50.json（不经过 QQ/maimaiDX）。

    body: {"b50": {user,b15,b35,...}, "qq": "可选", "profile": "mobile", "timeout_sec": 600}
    与正式命令共用同一队列/租约/手机渲染/上传链路，但不发送任何 QQ 消息；进度看 /b50/status。
    """
    if not _authorized(request):
        return _json_error("unauthorized", 403)
    try:
        body = await request.json()
    except Exception:
        return _json_error("invalid_json", 400, message="body 需为 JSON 对象")
    if not isinstance(body, dict):
        return _json_error("invalid_body", 400)
    b50 = body.get("b50")
    if not (isinstance(b50, dict) and isinstance(b50.get("user"), dict)
            and isinstance(b50.get("b15"), list) and isinstance(b50.get("b35"), list)):
        return _json_error("invalid_b50", 400, message="缺少 b50.user / b50.b15 / b50.b35")
    qq = str(body.get("qq") or ("debug_" + _new_job_id()))
    try:
        timeout_sec = float(body.get("timeout_sec") or 600.0)
    except (TypeError, ValueError):
        timeout_sec = 600.0
    timeout_sec = max(10.0, min(timeout_sec, get_wait_timeout_sec()))
    try:
        enq = await enqueue_b50_job(qq, b50, profile_name=body.get("profile"), timeout_sec=timeout_sec)
    except B50QueueError as exc:
        return _json_error(exc.code, 409, message=str(exc))
    except B50Error as exc:
        return _json_error(getattr(exc, "code", "bad_request"), 400, message=str(exc))
    logger.info("[B50] DEBUG 入队 job_id=%s qq=%s profile=%s", enq["job_id"], qq, enq["profile"]["name"])
    return web.json_response({"ok": True, "status": "ok", **enq})


def register_routes(app: web.Application) -> None:
    """在现有 phone_bridge aiohttp app 上注册 B50 路由（沿用 app 级 CORS 中间件）。"""
    app.router.add_post("/b50/report", handle_b50_report)
    app.router.add_post("/b50/upload", handle_b50_upload)
    app.router.add_get("/b50/status", handle_b50_status)
    app.router.add_options("/b50/report", lambda r: web.Response(status=204))
    app.router.add_options("/b50/upload", lambda r: web.Response(status=204))
    app.router.add_options("/b50/status", lambda r: web.Response(status=204))
    # 管理员联调入口：直接入队一份 b50.json（同样要 token，不发 QQ 消息）
    app.router.add_post("/debug/b50", handle_debug_b50)
    app.router.add_options("/debug/b50", lambda r: web.Response(status=204))


# ======================================================================
# QQ 命令处理：handle_b50_command(bot, ev)
# ======================================================================
def _get_message_segment_cls() -> Any:
    """仅在真实 HoshinoBot 运行时延迟导入 MessageSegment；单测环境 import 不到时回退纯文本。"""
    try:
        from hoshino.typing import MessageSegment  # type: ignore
        return MessageSegment
    except Exception:  # noqa: BLE001
        return None


async def _plain_send(bot: Any, ev: Any, text: str) -> bool:
    try:
        await bot.send(ev, text)
        return True
    except Exception as exc:  # noqa: BLE001
        logger.warning("[B50] 发送文本失败: %r", exc)
        return False


async def _reply_text(bot: Any, ev: Any, text: str) -> bool:
    """优先引用回复，其次 @，最后纯文本。"""
    seg = _get_message_segment_cls()
    if seg is not None:
        message_id = getattr(ev, "message_id", None)
        if message_id is not None:
            try:
                await bot.send(ev, seg.reply(message_id) + seg.text(text))
                return True
            except Exception as exc:  # noqa: BLE001
                logger.warning("[B50] 引用回复失败，尝试 @：%r", exc)
        user_id = getattr(ev, "user_id", None)
        if user_id is not None:
            try:
                await bot.send(ev, seg.at(user_id) + seg.text(text))
                return True
            except Exception as exc:  # noqa: BLE001
                logger.warning("[B50] @ 发送也失败，降级纯文本：%r", exc)
    return await _plain_send(bot, ev, text)


def _get_mai_preview_module() -> Any:
    global _mai_preview_module
    if _mai_preview_module is not None:
        return _mai_preview_module
    for key in list(sys.modules.keys()):
        if key == "mai_preview" or key.endswith(".mai_preview"):
            mod = sys.modules.get(key)
            if mod is not None and hasattr(mod, "_send_video_only"):
                _mai_preview_module = mod
                return mod
    try:
        from . import mai_preview as mp  # type: ignore
    except Exception:  # noqa: BLE001
        mp = importlib.import_module("mai_preview")
    _mai_preview_module = mp
    return mp


async def _send_video_only_compat(bot: Any, ev: Any, abs_path: str) -> Tuple[bool, str]:
    """调用 mai_preview._send_video_only 发纯视频段（视频段独占一条消息）。"""
    if _send_video_hook is not None:
        res = _send_video_hook(bot, ev, abs_path)
        if inspect.isawaitable(res):
            res = await res
        if isinstance(res, tuple):
            return bool(res[0]), str(res[1]) if len(res) > 1 and res[1] is not None else ""
        return bool(res), "hook"
    mp = _get_mai_preview_module()
    res = await mp._send_video_only(bot, ev, abs_path)
    if isinstance(res, tuple):
        return bool(res[0]), str(res[1]) if len(res) > 1 and res[1] is not None else ""
    return bool(res), ""


async def handle_b50_command(bot: Any, ev: Any) -> None:
    """「生成B50视频」命令入口：取发送者 QQ → 取 B50 → 入队 → 等待 → 发提示文本 + 纯视频段。"""
    raw_qq = getattr(ev, "user_id", None)
    qq = str(raw_qq).strip() if raw_qq is not None else ""
    group_id = getattr(ev, "group_id", None)
    scope = f"group:{group_id}" if group_id else "private"
    if not qq:
        await _plain_send(bot, ev, "无法识别发送者 QQ，生成B50视频失败。")
        return

    logger.info("[B50] 收到命令 qq=%s scope=%s", qq, scope)

    # 1) 快速检查：同 QQ 已有进行中任务 / 队列已满时不必先取成绩
    try:
        pre = await _precheck_new_job(qq)
    except Exception:  # noqa: BLE001
        logger.exception("[B50] 入队预检查异常 qq=%s", qq)
        pre = {"ok": True}
    if not pre.get("ok"):
        logger.info("[B50] 命令被预检查拒绝 qq=%s code=%s", qq, pre.get("code"))
        await _plain_send(bot, ev, str(pre.get("message") or "当前无法提交 B50 任务，请稍后再试。"))
        return

    # 2) 立刻 ack，避免取数几秒钟内用户以为没反应
    await _plain_send(bot, ev, "已收到，正在获取你的 B50 成绩并交给手机渲染，请稍候…")

    # 3) 取成绩并转 B50Data（在线优先，失败走缓存兜底）
    try:
        b50, meta = await get_b50_for_qq(qq)
    except B50DataError as exc:
        logger.warning("[B50] 取数失败 qq=%s code=%s detail=%s", qq, exc.code, exc.detail or "-")
        await _plain_send(bot, ev, str(exc))
        return
    except Exception:  # noqa: BLE001
        logger.exception("[B50] 取数异常 qq=%s", qq)
        await _plain_send(bot, ev, "获取 B50 成绩时出错了，请稍后再试。")
        return

    # 4) 入队
    try:
        enq = await enqueue_b50_job(qq, b50)
    except B50QueueError as exc:
        logger.info("[B50] 入队被拒 qq=%s code=%s", qq, exc.code)
        await _plain_send(bot, ev, str(exc))
        return
    except Exception:  # noqa: BLE001
        logger.exception("[B50] 入队异常 qq=%s", qq)
        await _plain_send(bot, ev, "提交 B50 任务时出错了，请稍后再试。")
        return

    job_id = enq["job_id"]
    timeout_sec = float(enq["timeout_sec"])
    t0 = float(enq.get("enqueued_at") or time.time())
    position = int(enq.get("position") or 1)
    est_sec = position * get_estimate_sec_per_job()
    est_min = max(1, int(math.ceil(est_sec / 60.0)))

    progress_lines: List[str] = []
    if meta.get("source") == "cache":
        progress_lines.append("在线查分暂不可用，本次使用本地缓存成绩（可能不是最新）。")
    progress_lines.append(f"已加入 B50 渲染队列：第 {position} 位（当前共 {enq.get('queue_len', position)} 个任务）。")
    progress_lines.append(f"预计约 {est_min} 分钟完成（取决于手机性能），完成后会把视频发到这里。")
    await _plain_send(bot, ev, "\n".join(progress_lines))
    logger.info(
        "[B50] 命令已入队 job_id=%s qq=%s scope=%s source=%s position=%d queue_len=%s profile=%s timeout=%.0fs",
        job_id, qq, scope, meta.get("source"), position, enq.get("queue_len"),
        enq["profile"]["name"], timeout_sec,
    )

    # 5) 等待手机回传（总超时默认 2400s；shield 防止 wait_for 取消底层 future）
    job = _jobs.get(job_id)
    future = job.get("future") if job is not None else None
    if future is None:
        await _abort_job(job_id, "internal_error", "任务内部状态异常")
        await _plain_send(bot, ev, "提交 B50 任务时出错了，请稍后再试。")
        return

    result: Optional[Dict[str, Any]] = None
    try:
        result = await asyncio.wait_for(asyncio.shield(future), timeout=timeout_sec)
    except asyncio.TimeoutError:
        late = await _abort_job(job_id, "timeout", "等待手机端完成超时")
        if late and late.get("ok"):
            result = late
        else:
            elapsed = time.time() - t0
            logger.warning(
                "[B50] 等待超时，已清理任务 job_id=%s qq=%s timeout=%.0fs elapsed=%.1fs reason=%s",
                job_id, qq, timeout_sec, elapsed, (late or {}).get("reason"),
            )
            await _plain_send(
                bot, ev,
                f"生成B50视频超时了（等待超过 {int(round(timeout_sec))} 秒），任务已取消，请稍后再试。",
            )
            return
    except asyncio.CancelledError:
        try:
            await asyncio.shield(_abort_job(job_id, "cancelled", "机器人处理被取消"))
        except Exception:  # noqa: BLE001
            pass
        logger.info("[B50] 命令等待被取消 job_id=%s qq=%s", job_id, qq)
        raise
    except Exception:  # noqa: BLE001
        logger.exception("[B50] 等待任务异常 job_id=%s qq=%s", job_id, qq)
        try:
            await _abort_job(job_id, "internal_error", "等待任务内部异常")
        except Exception:  # noqa: BLE001
            pass
        await _plain_send(bot, ev, "生成B50视频时出错了，请稍后再试。")
        return

    elapsed = time.time() - t0
    if not result or not result.get("ok"):
        reason = str((result or {}).get("reason") or "failed")
        err = str((result or {}).get("error") or "")
        logger.warning(
            "[B50] 任务失败 job_id=%s qq=%s stage=%s elapsed=%.1fs reason=%s error=%s",
            job_id, qq, "failed", elapsed, reason, err[:200] or "-",
        )
        if reason == "remote_error":
            await _plain_send(bot, ev, f"B50 视频制作失败：{(err or '手机端渲染出错')[:120]}。请稍后再试。")
        elif reason == "lease_expired":
            await _plain_send(bot, ev, "B50 视频制作失败：手机端长时间没有响应，请确认手机 App 在线后再试。")
        else:
            await _plain_send(bot, ev, "B50 视频制作失败，请稍后再试。")
        return

    path = result.get("path")
    size = int(result.get("bytes") or result.get("size") or 0)
    if not path or not os.path.isfile(path):
        logger.error("[B50] 成品文件缺失 job_id=%s qq=%s path=%s", job_id, qq, path)
        await _plain_send(bot, ev, "B50 视频生成完成，但服务器上找不到成品文件，请联系管理员。")
        return
    abs_path = os.path.abspath(path)

    user = b50.get("user", {}) if isinstance(b50, dict) else {}
    rating = user.get("rating", "?")
    b15_count = len(b50.get("b15", []) or []) if isinstance(b50, dict) else 0
    b35_count = len(b50.get("b35", []) or []) if isinstance(b50, dict) else 0
    notice = f"你的 B50 视频已生成（Rating {rating}，B35 {b35_count} 首 + B15 {b15_count} 首），正在发送。"
    if meta.get("source") == "cache":
        notice += "成绩来自本地缓存，可能不是最新。"
    # ⚠ 视频段必须独占一条消息：先发提示文本（可带 reply/@），再单独发纯 video 段。
    await _reply_text(bot, ev, notice)

    try:
        ok, channel = await _send_video_only_compat(bot, ev, abs_path)
    except Exception as exc:  # noqa: BLE001
        logger.exception("[B50] 调用视频发送异常 job_id=%s qq=%s err=%r", job_id, qq, exc)
        ok, channel = False, ""
    if ok:
        logger.info(
            "[B50] 完成 job_id=%s qq=%s scope=%s stage=sent channel=%s elapsed=%.1fs size=%d bytes (%.2fMB) path=%s",
            job_id, qq, scope, channel or "video", elapsed, size, size / 1048576.0, abs_path,
        )
    else:
        logger.error(
            "[B50] 视频三通道均失败 job_id=%s qq=%s scope=%s elapsed=%.1fs size=%d bytes path=%s",
            job_id, qq, scope, elapsed, size, abs_path,
        )
        await _plain_send(bot, ev, "B50 视频发送失败（三条发送通道都不可用），请联系管理员。")


# ======================================================================
# 测试辅助：重置内存态（不删除已落盘文件）
# ======================================================================
def _reset_state_for_tests() -> None:
    global _active_job_id, _jobs_lock
    for job in _jobs.values():
        fut = job.get("future")
        if fut is not None and not fut.done():
            try:
                fut.cancel()
            except Exception:  # pragma: no cover
                pass
    _jobs.clear()
    _queue.clear()
    _active_job_id = None
    _jobs_lock = None
    _stats.update({"enqueued": 0, "done": 0, "failed": 0, "requeued": 0})
