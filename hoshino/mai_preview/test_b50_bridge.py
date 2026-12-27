# -*- coding: utf-8 -*-
"""b50_bridge 独立单测（纯 asyncio + unittest，不启动真实 HoshinoBot / 不联网）。

运行（在插件目录 mai_preview 下）：
    py -3.10 -m unittest test_b50_bridge -v

覆盖：
1. maimaiDX Player+Best50 → B50Data(schemaVersion 2) 字段映射、缺曲目/缺字段兜底；
2. 档案位 mobile/balanced 与环境变量覆盖；
3. 队列：同 QQ 去重、上限、位置提示、单任务派发；
4. 租约：续租、首次过期重排重试、二次过期失败、唤醒等待者；
5. HTTP 路由（真实 aiohttp TestClient + phone_bridge.make_app）：
   /api/task B50 优先/旧谱面队列兼容、/b50/report、/b50/upload、/b50/status、鉴权、413、404、坏 MP4、重传；
6. 命令层：受理 ack → 进度文本 → 成功提示 → 纯视频段（独立调用）、失败/超时/重复/三通道失败/未绑定提示；
7. maimaiDX 取数：在线优先、失败/未绑定走 score_cache 兜底、都没有给可操作提示。
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import sys
import tempfile
import time
import types
import unittest
from enum import Enum, IntEnum
from unittest.mock import patch

PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))
if PLUGIN_DIR not in sys.path:
    sys.path.insert(0, PLUGIN_DIR)

import b50_bridge as bb  # noqa: E402

try:
    import phone_bridge as pb  # noqa: E402
    PB_IMPORT_ERROR = None
except Exception as exc:  # pragma: no cover - 归档副本缺少同目录依赖时跳过 HTTP 集成用例
    pb = None
    PB_IMPORT_ERROR = exc

try:
    from aiohttp.test_utils import TestClient, TestServer  # noqa: E402
except Exception:  # pragma: no cover
    TestClient = None
    TestServer = None

# 测试期间压低日志级别，避免刷屏；个别用例用 assertLogs 临时打开
logging.getLogger("hoshino.mai_preview.b50_bridge").setLevel(logging.CRITICAL)


# ======================================================================
# 测试替身：仿 maimaiDX pydantic 模型的属性形状（不导入 pydantic/nonebot）
# ======================================================================
class FCType(str, Enum):
    APP = "app"
    AP = "ap"
    FCP = "fcp"
    FC = "fc"


class FSType(str, Enum):
    FSDP = "fsdp"
    FSD = "fsd"
    FSP = "fsp"
    FS = "fs"
    SYNC = "sync"


class LevelIndex(IntEnum):
    BASIC = 0
    ADVANCED = 1
    EXPERT = 2
    MASTER = 3
    RE_MASTER = 4


def make_diff(level_index, level, level_value, note_designer, total):
    return types.SimpleNamespace(
        level_index=LevelIndex(level_index),
        level=level,
        level_value=level_value,
        note_designer=note_designer,
        notes=types.SimpleNamespace(total=total, tap=0, hold=0, slide=0, touch=0, brk=0),
        dx_score=int(total) * 3,
        stats=None,
    )


def make_song(song_id, song_name, artist, bpm, version_str, type_, diffs):
    return types.SimpleNamespace(
        song_id=song_id,
        song_name=song_name,
        artist=artist,
        genre="",
        bpm=bpm,
        version_str=version_str,
        version_int=25500,
        type=type_,
        isnew=False,
        difficulties=diffs,
    )


class FakeTotalList:
    def __init__(self, songs):
        self._by_id = {s.song_id: s for s in songs}

    def by_id(self, song_id):
        return self._by_id.get(song_id)


def make_result(**kw):
    """构造一条 PlayedResult 形状的对象；按需覆盖字段以模拟字段缺失。"""
    base = types.SimpleNamespace(
        song_id=0,
        song_name="",
        level="",
        level_value=0.0,
        level_index=LevelIndex.BASIC,
        type="SD",
        rating=0,
        achievements=0.0,
        dx_score=0,
        fc=None,
        fs=None,
    )
    for k, v in kw.items():
        setattr(base, k, v)
    return base


SONG_DX = make_song(
    11823, "Zitronectar", "Reku Mochizuki", 222.0, "maimai DX PRiSM PLUS", "DX",
    [
        make_diff(0, "5", 5.0, "-", 150),
        make_diff(1, "8", 8.0, "-", 250),
        make_diff(2, "13", 13.0, "-", 400),
        make_diff(3, "14+", 14.7, "μ田村", 742),
    ],
)
SONG_SD = make_song(
    834, "系ぎて", "rintaro soma", 137.5, "maimai DX CiRCLE", "SD",
    [
        make_diff(0, "4", 4.0, "-", 100),
        make_diff(1, "8", 8.0, "-", 200),
        make_diff(2, "13", 13.4, "小鳥遊さん", 500),
        make_diff(3, "14", 14.2, "小鳥遊さん", 800),
    ],
)
SONG_DX_RE = make_song(
    12000, "另一个 DX", "Artist B", 180.0, "maimai DX PRiSM", "DX",
    [
        make_diff(0, "6", 6.0, "-", 120),
        make_diff(3, "14", 14.0, "Chart Maker", 666),
        make_diff(4, "14.5", 14.5, "Chart Maker", 777),
    ],
)
TOTAL_LIST = FakeTotalList([SONG_DX, SONG_SD, SONG_DX_RE])


def make_player(name="测试玩家", rating=15371, friend_code=123456789012345, **extra):
    obj = types.SimpleNamespace(name=name, rating=rating, friend_code=friend_code)
    for k, v in extra.items():
        setattr(obj, k, v)
    return obj


def make_best50(question_dx=None, question_sd=None, dx_total=None, sd_total=None):
    dx = question_dx if question_dx is not None else []
    sd = question_sd if question_sd is not None else []
    return types.SimpleNamespace(
        dx=dx,
        sd=sd,
        dx_total=sum(int(x.rating) for x in dx) if dx_total is None else dx_total,
        sd_total=sum(int(x.rating) for x in sd) if sd_total is None else sd_total,
    )


def sample_b50(title_sentinel="Zitronectar"):
    dx = [
        make_result(
            song_id=11823, song_name="Zitronectar", level="14+", level_value=14.7,
            level_index=LevelIndex.MASTER, type="DX", rating=324, achievements=100.5464,
            dx_score=2028, fc=FCType.AP, fs=FSType.FSDP,
        ),
    ]
    sd = [
        make_result(
            song_id=834, song_name="系ぎて", level="13", level_value=13.4,
            level_index=LevelIndex.EXPERT, type="SD", rating=280, achievements=100.5,
            dx_score=1234, fc=None, fs=FSType.SYNC,
        ),
    ]
    if title_sentinel != "Zitronectar":
        dx[0].song_name = title_sentinel
    return bb.build_b50_data(make_player(), make_best50(dx, sd), total_list=TOTAL_LIST, profile=bb.get_profile("mobile"))


def fake_mp4(size=4096, tag=b"VIDEO_DATA"):
    header = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2"
    if size <= len(header):
        return header[:size]
    body_len = size - len(header)
    body = (tag * (body_len // len(tag) + 1))[:body_len]
    return header + body


class FakeBot:
    def __init__(self, video_result=(True, "hook-channel")):
        self.sent = []
        self.events = []
        self.video_calls = []
        self.video_result = video_result
        self.video_exists = None
        self.video_size = None

    async def send(self, ev, message):
        self.events.append("text")
        self.sent.append(message)
        return {"message_id": len(self.sent)}

    async def call_api(self, *args, **kwargs):
        self.events.append("call_api")
        return {}


class FakeEvent:
    def __init__(self, user_id=10001, group_id=987654321, message_id=555, message="生成B50视频 balanced 多出来的参数"):
        self.user_id = user_id
        self.group_id = group_id
        self.message_id = message_id
        self.message = message
        self.raw_message = str(message)
        self.self_id = 999999


# ======================================================================
# 纯同步/异步基础用例
# ======================================================================
class B50ConversionTests(unittest.TestCase):
    def test_profiles_and_env_override(self):
        self.assertEqual(
            bb.PROFILES["mobile"],
            {"name": "mobile", "width": 960, "height": 540, "fps": 30, "bitrate": 1500000,
             "audioBitrate": 128000, "clipDurationSec": 8, "transitionDurationSec": 0.4},
        )
        self.assertEqual(
            bb.PROFILES["balanced"],
            {"name": "balanced", "width": 1280, "height": 720, "fps": 30, "bitrate": 2600000,
             "audioBitrate": 128000, "clipDurationSec": 10, "transitionDurationSec": 0.5},
        )
        env = {k: v for k, v in os.environ.items() if not k.startswith("B50_VIDEO_")}
        with patch.dict(os.environ, env, clear=True):
            self.assertEqual(bb.get_profile(), bb.PROFILES["mobile"])
            self.assertEqual(bb.get_default_profile_name(), "mobile")
            os.environ["B50_VIDEO_PROFILE"] = "balanced"
            self.assertEqual(bb.get_profile(), bb.PROFILES["balanced"])
            self.assertEqual(bb.get_profile("mobile"), bb.PROFILES["mobile"])
            os.environ["B50_VIDEO_PROFILE"] = "BALANCED "
            self.assertEqual(bb.get_default_profile_name(), "balanced")
            os.environ["B50_VIDEO_PROFILE"] = "no-such-profile"
            self.assertEqual(bb.get_profile(), bb.PROFILES["mobile"])
            # 返回的是副本，外部改动不会污染全局档位表
            p = bb.get_profile("mobile")
            p["width"] = 1
            self.assertEqual(bb.PROFILES["mobile"]["width"], 960)

    def test_queue_limits_and_timeout_defaults(self):
        env = {k: v for k, v in os.environ.items() if not k.startswith("B50_VIDEO_")}
        with patch.dict(os.environ, env, clear=True):
            self.assertEqual(bb.get_queue_limit(), 8)
            self.assertEqual(bb.get_lease_sec(), 120.0)
            self.assertEqual(bb.get_wait_timeout_sec(), 2400.0)
            os.environ["B50_VIDEO_TIMEOUT_SEC"] = "123.5"
            self.assertEqual(bb.get_wait_timeout_sec(), 123.5)
            os.environ["B50_VIDEO_QUEUE_LIMIT"] = "3"
            self.assertEqual(bb.get_queue_limit(), 3)
            os.environ["B50_VIDEO_LEASE_SEC"] = "30"
            self.assertEqual(bb.get_lease_sec(), 30.0)
            os.environ["B50_VIDEO_TIMEOUT_SEC"] = "not-a-number"
            self.assertEqual(bb.get_wait_timeout_sec(), 2400.0)

    def test_dx_entry_maps_from_song_metadata(self):
        dx = [
            make_result(
                song_id=11823, song_name="Zitronectar", level="14+", level_value=14.7,
                level_index=LevelIndex.MASTER, type="DX", rating=324, achievements=100.5464,
                dx_score=2028, fc=FCType.AP, fs=FSType.FSDP, rate="sss",
            )
        ]
        sd = [
            make_result(
                song_id=834, song_name="系ぎて", level="13", level_value=13.4,
                level_index=LevelIndex.EXPERT, type="SD", rating=280, achievements=100.5,
                dx_score=1234, fc=None, fs=FSType.SYNC, rate="sss",
            )
        ]
        player = make_player()
        best50 = make_best50(dx, sd, dx_total=324, sd_total=280)
        data = bb.build_b50_data(player, best50, total_list=TOTAL_LIST, profile=bb.get_profile("mobile"))

        self.assertEqual(data["schemaVersion"], 2)
        self.assertRegex(data["generatedAt"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")
        self.assertEqual(data["user"]["displayName"], "测试玩家")
        self.assertEqual(data["user"]["rating"], 15371)
        self.assertEqual(data["user"]["b15Sum"], 324)
        self.assertEqual(data["user"]["b35Sum"], 280)
        self.assertEqual(data["user"]["friendCode"], "123456789012345")
        self.assertEqual(data["skin"], {"id": "maigen-prism"})
        self.assertEqual(data["theme"]["preset"], "maigen-prism")
        self.assertEqual(data["settings"]["width"], 960)
        self.assertEqual(data["settings"]["height"], 540)
        self.assertEqual(data["settings"]["fps"], 30)
        self.assertEqual(data["settings"]["bitrate"], 1500000)
        self.assertEqual(data["settings"]["audioBitrate"], 128000)
        self.assertEqual(data["settings"]["clipDurationSec"], 8)
        self.assertEqual(data["settings"]["transitionDurationSec"], 0.4)
        self.assertEqual(data["settings"]["hiSpeed"], 7.0)
        self.assertEqual(data["settings"]["musicVolume"], 0.78)
        self.assertEqual(data["settings"]["mirrorMode"], "none")
        self.assertEqual(len(data["b15"]), 1)
        self.assertEqual(len(data["b35"]), 1)

        e = data["b15"][0]
        self.assertEqual(e, {
            "section": "b15", "rank": 1, "musicId": "11823", "lxnsChartId": 11823,
            "lxnsMusicId": 1823, "chartIndex": 3, "type": "dx",
            "title": "Zitronectar", "artist": "Reku Mochizuki", "bpm": 222,
            "version": "maimai DX PRiSM PLUS", "level": "14+", "detailLevel": 14.7,
            "charter": "μ田村", "score": "100.5464%", "achievement": 1005464,
            "dxScore": 2028, "dxScoreMax": 2226, "fc": "ap", "fs": "fsdp", "rating": 324,
        })
        s = data["b35"][0]
        self.assertEqual(s["section"], "b35")
        self.assertEqual(s["rank"], 1)
        self.assertEqual(s["musicId"], "834")
        self.assertEqual(s["lxnsChartId"], 834)
        self.assertEqual(s["lxnsMusicId"], 834)
        self.assertEqual(s["chartIndex"], 2)
        self.assertEqual(s["type"], "standard")
        self.assertEqual(s["title"], "系ぎて")
        self.assertEqual(s["artist"], "rintaro soma")
        self.assertEqual(s["bpm"], 137.5)
        self.assertEqual(s["level"], "13")
        self.assertEqual(s["detailLevel"], 13.4)
        self.assertEqual(s["charter"], "小鳥遊さん")
        self.assertEqual(s["score"], "100.5000%")
        self.assertEqual(s["achievement"], 1005000)
        self.assertEqual(s["dxScore"], 1234)
        self.assertEqual(s["dxScoreMax"], 1500)
        self.assertIsNone(s["fc"])
        self.assertEqual(s["fs"], "sync")
        self.assertEqual(s["rating"], 280)
        # 整份 B50Data 必须可直接 JSON 序列化（交给手机 Worker）
        json.dumps(data, ensure_ascii=False)

    def test_balanced_profile_flows_into_settings_and_task_payload(self):
        data = bb.build_b50_data(make_player(), make_best50([], []), total_list=TOTAL_LIST, profile=bb.get_profile("balanced"))
        self.assertEqual(data["settings"]["width"], 1280)
        self.assertEqual(data["settings"]["height"], 720)
        self.assertEqual(data["settings"]["bitrate"], 2600000)
        self.assertEqual(data["settings"]["clipDurationSec"], 10)
        self.assertEqual(data["settings"]["transitionDurationSec"], 0.5)

    def test_song_missing_and_difficulty_missing_fallbacks(self):
        dx = [
            # 1) 曲库有歌、difficulty 缺失（曲线只到 Master，成绩却是 Re:Master）
            make_result(song_id=11823, song_name="ignored-when-song-found", level="14+", level_value=14.9,
                        level_index=LevelIndex.RE_MASTER, type="DX", rating=330, achievements=101.0,
                        dx_score=2100, fc=FCType.APP, fs=None),
            # 2) 曲库完全缺这首歌：标题/等级/定数走 PlayedResult 兜底，其余为空
            make_result(song_id=19999, song_name="不存在的曲目", level="13+", level_value=13.9,
                        level_index=LevelIndex.MASTER, type="DX", rating=250, achievements=99.1234,
                        dx_score=999, fc=FCType.APP, fs=None),
        ]
        sd = [
            # 3) SD 曲库有歌但成绩是 Re:Master；song_id 用真实 SD 的 8
            make_result(song_id=8, song_name="", level="13", level_value=13.7,
                        level_index=LevelIndex.RE_MASTER, type="SD", rating=300, achievements=98.7654,
                        dx_score=700, fc="FC", fs=""),
        ]
        song8 = make_song(8, "True Love Song", "Kai", 150.0, "maimai", "SD",
                          [make_diff(0, "5", 5.0, "-", 96), make_diff(3, "12", 12.0, "X", 300)])
        tl = FakeTotalList([SONG_DX, SONG_SD, song8])
        data = bb.build_b50_data(make_player(friend_code=None), make_best50(dx, sd, dx_total=580, sd_total=300), total_list=tl)

        self.assertNotIn("friendCode", data["user"])
        self.assertEqual(data["user"]["displayName"], "测试玩家")
        self.assertEqual([x["rank"] for x in data["b15"]], [1, 2])
        self.assertEqual([x["rank"] for x in data["b35"]], [1])

        e1 = data["b15"][0]
        # 曲目信息仍在，缺的 difficulty 字段走 result 兜底
        self.assertEqual(e1["title"], "Zitronectar")
        self.assertEqual(e1["artist"], "Reku Mochizuki")
        self.assertEqual(e1["bpm"], 222)
        self.assertEqual(e1["version"], "maimai DX PRiSM PLUS")
        self.assertEqual(e1["chartIndex"], 4)
        self.assertEqual(e1["level"], "14+")
        self.assertEqual(e1["detailLevel"], 14.9)
        self.assertEqual(e1["charter"], "")
        self.assertIsNone(e1["dxScoreMax"])
        self.assertEqual(e1["musicId"], "11823")
        self.assertEqual(e1["lxnsMusicId"], 1823)
        self.assertEqual(e1["score"], "101.0000%")
        self.assertEqual(e1["achievement"], 1010000)
        self.assertEqual(e1["fc"], "app")
        self.assertIsNone(e1["fs"])

        e2 = data["b15"][1]
        self.assertEqual(e2["rank"], 2)
        self.assertEqual(e2["musicId"], "19999")
        self.assertEqual(e2["lxnsChartId"], 19999)
        self.assertEqual(e2["lxnsMusicId"], 9999)
        self.assertEqual(e2["type"], "dx")
        self.assertEqual(e2["title"], "不存在的曲目")
        self.assertEqual(e2["artist"], "")
        self.assertEqual(e2["bpm"], 0)
        self.assertEqual(e2["version"], "")
        self.assertEqual(e2["level"], "13+")
        self.assertEqual(e2["detailLevel"], 13.9)
        self.assertEqual(e2["charter"], "")
        self.assertEqual(e2["score"], "99.1234%")
        self.assertEqual(e2["achievement"], 991234)
        self.assertEqual(e2["rating"], 250)
        self.assertEqual(e2["fc"], "app")
        self.assertIsNone(e2["dxScoreMax"])

        s1 = data["b35"][0]
        self.assertEqual(s1["type"], "standard")
        self.assertEqual(s1["musicId"], "8")
        self.assertEqual(s1["lxnsChartId"], 8)
        self.assertEqual(s1["lxnsMusicId"], 8)
        self.assertEqual(s1["title"], "True Love Song")
        self.assertEqual(s1["artist"], "Kai")
        self.assertEqual(s1["bpm"], 150)
        self.assertEqual(s1["version"], "maimai")
        self.assertEqual(s1["level"], "13")
        self.assertEqual(s1["detailLevel"], 13.7)
        self.assertEqual(s1["charter"], "")
        self.assertIsNone(s1["dxScoreMax"])
        self.assertEqual(s1["fc"], "fc")
        self.assertIsNone(s1["fs"])
        self.assertEqual(s1["score"], "98.7654%")
        self.assertEqual(s1["achievement"], 987654)

    def test_missing_attributes_never_crash(self):
        # 只有 song_id + achievements 的极简对象；total_list 为 None
        weird = types.SimpleNamespace(song_id=834, achievements=100.0)
        data = bb.build_b50_data(
            types.SimpleNamespace(),  # 连 name/rating 都没有
            types.SimpleNamespace(sd=[weird], dx=[weird], sd_total=None, dx_total=None),
            total_list=None,
        )
        self.assertEqual(data["user"]["displayName"], "")
        self.assertEqual(data["user"]["rating"], 0)
        self.assertEqual(data["user"]["b15Sum"], 0)
        self.assertEqual(data["user"]["b35Sum"], 0)
        self.assertEqual(len(data["b15"]), 1)
        self.assertEqual(len(data["b35"]), 1)
        e = data["b15"][0]
        self.assertEqual(e["musicId"], "834")
        self.assertEqual(e["lxnsMusicId"], 834)
        self.assertEqual(e["type"], "standard")
        self.assertEqual(e["title"], "")
        self.assertEqual(e["score"], "100.0000%")
        self.assertEqual(e["achievement"], 1000000)
        self.assertEqual(e["dxScore"], 0)
        self.assertIsNone(e["dxScoreMax"])
        self.assertIsNone(e["fc"])
        self.assertIsNone(e["fs"])
        self.assertEqual(e["rating"], 0)

        # 显式 None / 空列表 / 标题非字符串也不会崩
        bad_tl = types.SimpleNamespace(by_id=lambda sid: (_ for _ in ()).throw(RuntimeError("boom")))
        data2 = bb.build_b50_data(None, {"sd": [], "dx": None}, total_list=bad_tl)
        self.assertEqual(data2["b15"], [])
        self.assertEqual(data2["b35"], [])
        data3 = bb.build_b50_data(None, {"sd": [{"song_id": 11823, "type": "dx", "level_index": 3,
                                                 "rating": 1, "achievements": 100.0, "dx_score": 1}], "dx": []}, total_list=None)
        self.assertEqual(data3["b35"][0]["musicId"], "11823")
        self.assertEqual(data3["b35"][0]["type"], "dx")

    def test_real_static_song_data_optional(self):
        data_path = os.path.normpath(os.path.join(PLUGIN_DIR, "..", "maimaiDX", "static", "data", "merge_music_data.json"))
        if not os.path.isfile(data_path):
            self.skipTest("static merge_music_data.json not available in this copy")
        with open(data_path, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
        dx_song_raw = next((x for x in raw if x.get("type") == "DX" and x.get("song_id", 0) >= 10000
                            and any(int(d.get("level_index", -1)) == 3 for d in x.get("difficulties", []))), None)
        sd_song_raw = next((x for x in raw if x.get("type") == "SD" and x.get("song_id", 0) < 10000
                            and any(int(d.get("level_index", -1)) == 3 for d in x.get("difficulties", []))), None)
        self.assertIsNotNone(dx_song_raw)
        self.assertIsNotNone(sd_song_raw)

        def to_obj(x):
            if isinstance(x, dict):
                return types.SimpleNamespace(**{k: to_obj(v) for k, v in x.items()})
            if isinstance(x, list):
                return [to_obj(v) for v in x]
            return x

        dx_song = to_obj(dx_song_raw)
        sd_song = to_obj(sd_song_raw)
        tl = FakeTotalList([dx_song, sd_song])
        dx_master = next(d for d in dx_song.difficulties if int(d.level_index) == 3)
        sd_master = next(d for d in sd_song.difficulties if int(d.level_index) == 3)
        dx_res = make_result(song_id=dx_song.song_id, type="DX", level_index=LevelIndex.MASTER,
                             rating=320, achievements=100.4321, dx_score=2000, fc=FCType.FSP if hasattr(FCType, "FSP") else FCType.FC)
        sd_res = make_result(song_id=sd_song.song_id, type="SD", level_index=LevelIndex.MASTER,
                             rating=280, achievements=99.5, dx_score=1500)
        data = bb.build_b50_data(make_player(), make_best50([dx_res], [sd_res]), total_list=tl)
        e_dx = data["b15"][0]
        self.assertEqual(e_dx["musicId"], str(dx_song.song_id))
        self.assertEqual(e_dx["lxnsChartId"], int(dx_song.song_id))
        self.assertEqual(e_dx["lxnsMusicId"], int(dx_song.song_id) - 10000)
        self.assertEqual(e_dx["title"], dx_song.song_name)
        self.assertEqual(e_dx["artist"], dx_song.artist)
        self.assertEqual(e_dx["version"], dx_song.version_str)
        self.assertEqual(e_dx["charter"], dx_master.note_designer)
        self.assertEqual(e_dx["detailLevel"], dx_master.level_value)
        self.assertEqual(e_dx["dxScoreMax"], int(dx_master.notes.total) * 3)
        e_sd = data["b35"][0]
        self.assertEqual(e_sd["musicId"], str(sd_song.song_id))
        self.assertEqual(e_sd["lxnsMusicId"], int(sd_song.song_id))
        self.assertEqual(e_sd["type"], "standard")
        self.assertEqual(e_sd["dxScoreMax"], int(sd_master.notes.total) * 3)
        self.assertEqual(e_sd["title"], sd_song.song_name)


# ======================================================================
# 异步用例基类：临时缓存目录 + 重置内存态 + 环境变量恢复
# ======================================================================
class AsyncB50Base(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="b50_bridge_test_")
        self._orig_cache_dir = bb.CACHE_DIR
        bb.CACHE_DIR = os.path.join(self._tmp.name, "cache", "b50")
        self._env_backup = {}
        bb._reset_state_for_tests()
        bb._phone_bridge = pb if pb is not None else types.SimpleNamespace(_check_token=lambda request: True)
        bb._mai_preview_module = None
        bb._send_video_hook = None
        self._logger = logging.getLogger("hoshino.mai_preview.b50_bridge")
        self._orig_log_level = self._logger.level

    async def asyncTearDown(self):
        bb._reset_state_for_tests()
        bb.CACHE_DIR = self._orig_cache_dir
        bb._phone_bridge = None
        bb._send_video_hook = None
        bb._mai_preview_module = None
        self._logger.setLevel(self._orig_log_level)
        for key, old in self._env_backup.items():
            if old is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = old
        if pb is not None:
            pb._render_tasks.clear()
            pb._render_leased.clear()
        self._tmp.cleanup()

    def set_env(self, **values):
        for key, value in values.items():
            if key not in self._env_backup:
                self._env_backup[key] = os.environ.get(key)
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = str(value)


class B50QueueTests(AsyncB50Base):
    async def test_enqueue_dedupe_limit_positions(self):
        self.set_env(B50_VIDEO_QUEUE_LIMIT="2")
        b50 = sample_b50()
        enq_a = await bb.enqueue_b50_job(90001, b50)
        self.assertRegex(enq_a["job_id"], r"^b50_[0-9a-f]{12}$")
        self.assertEqual(enq_a["name"], f"b50_{enq_a['job_id'][4:12]}.mp4")
        self.assertRegex(enq_a["name"], r"^b50_[0-9a-f]{8}\.mp4$")
        self.assertEqual(enq_a["position"], 1)
        self.assertEqual(enq_a["queue_len"], 1)
        self.assertEqual(enq_a["profile"], bb.PROFILES["mobile"])
        self.assertEqual(enq_a["timeout_sec"], 2400.0)
        self.assertEqual(enq_a["timeout_ms"], 2400000)

        enq_b = await bb.enqueue_b50_job(90002, b50)
        self.assertEqual(enq_b["position"], 2)
        self.assertEqual(enq_b["queue_len"], 2)

        with self.assertRaises(bb.B50QueueError) as cm:
            await bb.enqueue_b50_job(90003, b50)
        self.assertEqual(cm.exception.code, "queue_full")
        self.assertIn("已满", str(cm.exception))

        with self.assertRaises(bb.B50QueueError) as cm2:
            await bb.enqueue_b50_job(90001, b50)
        self.assertEqual(cm2.exception.code, "duplicate")
        self.assertEqual(cm2.exception.existing_job_id, enq_a["job_id"])

        # 派发后仍算进行中：同 QQ 仍去重、队列上限仍计入 running
        task1 = await bb.pop_b50_task()
        self.assertEqual(task1["job_id"], enq_a["job_id"])
        self.assertEqual(task1["kind"], "b50")
        self.assertEqual(task1["profile"], bb.PROFILES["mobile"])
        self.assertEqual(task1["timeout_ms"], 2400000)
        self.assertEqual(task1["b50"], b50)
        self.assertIsNot(task1["b50"], bb._jobs[enq_a["job_id"]]["b50"])  # 深拷贝，不受后续清理影响
        # 同一时刻只派发一个：已有 running 任务时 pop 返回 None
        self.assertIsNone(await bb.pop_b50_task())
        with self.assertRaises(bb.B50QueueError) as cm3:
            await bb.enqueue_b50_job(90001, b50)
        self.assertEqual(cm3.exception.code, "duplicate")
        self.assertEqual(bb._jobs[enq_a["job_id"]]["status"], "running")
        self.assertEqual(bb._jobs[enq_a["job_id"]]["attempts"], 1)
        self.assertEqual(bb._jobs[enq_b["job_id"]]["status"], "queued")

    async def test_lease_refresh_requeue_once_then_fail(self):
        b50 = sample_b50()
        enq = await bb.enqueue_b50_job(91001, b50, timeout_sec=60)
        job_id = enq["job_id"]
        job = bb._jobs[job_id]
        future = job["future"]
        task1 = await bb.pop_b50_task()
        self.assertEqual(task1["job_id"], job_id)
        self.assertEqual(job["attempts"], 1)
        self.assertEqual(job["retries"], 0)
        lease = bb.get_lease_sec()
        self.assertGreater(job["leased_until"], time.time() + lease - 5)
        self.assertFalse(future.done())

        # /b50/report 的刷新由路由用例覆盖；这里直接验证状态机：租约过期 → 重新入队（重试 1 次）
        job["leased_until"] = time.time() - 0.1
        task2 = await bb.pop_b50_task()
        self.assertIsNotNone(task2)
        self.assertEqual(task2["job_id"], job_id)   # 同一任务重新派发
        self.assertEqual(job["attempts"], 2)
        self.assertEqual(job["retries"], 1)
        self.assertEqual(job["status"], "running")
        self.assertEqual(bb._stats["requeued"], 1)
        self.assertFalse(future.done())

        # 二次过期：直接 failed 并唤醒等待者（future 收到失败结果）
        job["leased_until"] = time.time() - 0.1
        self.assertIsNone(await bb.pop_b50_task())
        self.assertTrue(future.done())
        result = future.result()
        self.assertFalse(result["ok"])
        self.assertEqual(result["reason"], "lease_expired")
        self.assertEqual(job["status"], "failed")
        self.assertEqual(job["retries"], 1)
        self.assertEqual(job["attempts"], 2)
        self.assertIsNone(job["b50"])
        self.assertIsNone(bb._active_job_id)
        self.assertEqual(bb._stats["failed"], 1)
        self.assertEqual(bb._stats["requeued"], 1)
        # 已结束任务不能再派发
        self.assertIsNone(await bb.pop_b50_task())

    async def test_requeue_goes_to_queue_and_serves_next_job(self):
        enq1 = await bb.enqueue_b50_job(92001, sample_b50(), timeout_sec=60)
        enq2 = await bb.enqueue_b50_job(92002, sample_b50(), timeout_sec=60)
        t1 = await bb.pop_b50_task()
        self.assertEqual(t1["job_id"], enq1["job_id"])
        bb._jobs[enq1["job_id"]]["leased_until"] = time.time() - 1
        # 过期任务回收后重新进队；当前队列里还有 enq2，先派发 enq2
        t2 = await bb.pop_b50_task()
        self.assertEqual(t2["job_id"], enq2["job_id"])
        self.assertEqual(bb._jobs[enq1["job_id"]]["status"], "queued")
        self.assertEqual(bb._jobs[enq1["job_id"]]["retries"], 1)
        # 完成 enq2 后可再领取重排的 enq1（第二次派发）
        fut2 = bb._jobs[enq2["job_id"]]["future"]
        async with bb._get_lock():
            bb._finish_job_locked(bb._jobs[enq2["job_id"]], ok=True, path="/tmp/fake.mp4", size=1)
        self.assertTrue(fut2.result()["ok"])
        t3 = await bb.pop_b50_task()
        self.assertEqual(t3["job_id"], enq1["job_id"])
        self.assertEqual(bb._jobs[enq1["job_id"]]["attempts"], 2)

    async def test_enqueue_balanced_profile_from_env(self):
        self.set_env(B50_VIDEO_PROFILE="balanced")
        enq = await bb.enqueue_b50_job(92501, sample_b50(), timeout_sec=60)
        self.assertEqual(enq["profile"], bb.PROFILES["balanced"])
        task = await bb.pop_b50_task()
        self.assertEqual(task["profile"], {"name": "balanced", "width": 1280, "height": 720, "fps": 30,
                                           "bitrate": 2600000, "audioBitrate": 128000, "clipDurationSec": 10,
                                           "transitionDurationSec": 0.5})
        self.assertEqual(task["name"], enq["name"])
        self.assertRegex(task["name"], r"^b50_[0-9a-f]{8}\.mp4$")
        self.assertEqual(task["timeout_ms"], 60000)
        # 生成 b50.settings 时同样读到 balanced 档位
        data = bb.build_b50_data(make_player(), make_best50([], []), total_list=None)
        self.assertEqual(data["settings"]["width"], 1280)
        self.assertEqual(data["settings"]["height"], 720)
        self.assertEqual(data["settings"]["clipDurationSec"], 10)
        self.assertEqual(data["settings"]["transitionDurationSec"], 0.5)

    async def test_status_info_has_no_b50_payload(self):
        enq = await bb.enqueue_b50_job(93001, sample_b50("SECRET_SONG_TITLE"))
        await bb.pop_b50_task()
        info = await bb.get_b50_status_info()
        text = json.dumps(info, ensure_ascii=False)
        self.assertNotIn("SECRET_SONG_TITLE", text)
        self.assertNotIn('"b50"', text.replace('"b50",', ""))  # 顶层不含 b50 字段
        self.assertTrue(info["queue"]["running"]["job_id"] == enq["job_id"])
        self.assertEqual(info["queue"]["pending"], 0)
        self.assertEqual(info["default_profile"], "mobile")
        self.assertEqual(info["profiles"], ["mobile", "balanced"])
        self.assertEqual(info["limits"]["queue_limit"], 8)
        self.assertEqual(info["limits"]["lease_sec"], 120.0)
        self.assertEqual(info["limits"]["timeout_sec"], 2400.0)
        self.assertEqual(info["limits"]["max_upload_bytes"], 200 * 1024 * 1024)


# ======================================================================
# maimaiDX 取数优先级 / 兜底（注入假模块）
# ======================================================================
class UserNotBindError(Exception):
    pass


class B50FetchTests(AsyncB50Base):
    def _install_fake_maimai(self, *, online_ok=True, online_always_raise=False, cached=None, unbound_qqs=(), current_qq=None):
        self.calls = {"get_user": [], "get_best50": [], "cached_best50": []}
        online_player = make_player("在线玩家", 15000, None)
        dx = [make_result(song_id=11823, type="DX", level_index=LevelIndex.MASTER, rating=324, achievements=100.5, song_name="Zitronectar", level="14+", level_value=14.7)]
        sd = [make_result(song_id=834, type="SD", level_index=LevelIndex.EXPERT, rating=280, achievements=99.5, song_name="系ぎて", level="13", level_value=13.4)]
        online_best = make_best50(dx, sd, dx_total=324, sd_total=280)
        cached_map = cached if cached is not None else {}

        fake = types.SimpleNamespace()

        async def get_user(qqid):
            self.calls["get_user"].append(qqid)
            if qqid in unbound_qqs:
                raise UserNotBindError("未绑定")
            return types.SimpleNamespace(qqid=qqid, service="Diving-Fish")

        async def get_best50(user):
            self.calls["get_best50"].append(user.qqid)
            if online_always_raise or not online_ok:
                raise RuntimeError("lxns upstream 502 bad gateway")
            return online_player, online_best

        def cached_best50(qqid):
            self.calls["cached_best50"].append(qqid)
            return cached_map.get(qqid)

        fake.handler = types.SimpleNamespace(get_best50=get_best50)
        fake.database = types.SimpleNamespace(get_user=get_user)
        fake.score_cache = types.SimpleNamespace(cached_best50=cached_best50)
        fake.service = types.SimpleNamespace(mai=types.SimpleNamespace(total_list=TOTAL_LIST))
        fake.exceptions = types.SimpleNamespace(UserNotBindError=UserNotBindError)
        self._orig_loader = bb._get_maimai_modules
        bb._get_maimai_modules = lambda: {
            "handler": fake.handler, "database": fake.database, "score_cache": fake.score_cache,
            "service": fake.service, "exceptions": fake.exceptions,
        }
        self.addCleanup(lambda: setattr(bb, "_get_maimai_modules", self._orig_loader))

    async def test_online_success_preferred(self):
        cached_player = make_player("缓存玩家", 11111, None)
        cached_best = make_best50([make_result(song_id=11823, type="DX", rating=300, achievements=100.0)], [], dx_total=300, sd_total=0)
        self._install_fake_maimai(cached={10001: (cached_player, cached_best, "cache note")})
        b50, meta = await bb.get_b50_for_qq(10001)
        self.assertEqual(meta["source"], "online")
        self.assertEqual(b50["user"]["displayName"], "在线玩家")
        self.assertEqual(b50["user"]["rating"], 15000)
        self.assertEqual(b50["user"]["b15Sum"], 324)
        self.assertEqual(b50["user"]["b35Sum"], 280)
        self.assertEqual(len(b50["b15"]), 1)
        self.assertEqual(len(b50["b35"]), 1)
        self.assertEqual(b50["b15"][0]["title"], "Zitronectar")
        self.assertEqual(self.calls["get_best50"], [10001])
        self.assertEqual(self.calls["cached_best50"], [])  # 在线成功不碰缓存

    async def test_online_failure_falls_back_to_cache(self):
        cached_player = make_player("缓存玩家", 12345, None)
        cached_best = make_best50(
            [make_result(song_id=11823, type="DX", level_index=LevelIndex.MASTER, rating=300, achievements=100.0,
                         song_name="Zitronectar", level="14+", level_value=14.7)], [],
            dx_total=300, sd_total=0,
        )
        self._install_fake_maimai(online_always_raise=True, cached={10002: (cached_player, cached_best, "缓存于 2026-12-27")})
        b50, meta = await bb.get_b50_for_qq(10002)
        self.assertEqual(meta["source"], "cache")
        self.assertIn("缓存", meta["note"])
        self.assertEqual(b50["user"]["displayName"], "缓存玩家")
        self.assertEqual(b50["user"]["rating"], 12345)
        self.assertEqual(b50["user"]["b15Sum"], 300)
        self.assertEqual(len(b50["b15"]), 1)
        self.assertEqual(self.calls["get_best50"], [10002])
        self.assertEqual(self.calls["cached_best50"], [10002])

    async def test_unbound_with_cache_still_works(self):
        cached_player = make_player("未绑定但有缓存", 12000, None)
        cached_best = make_best50([], [make_result(song_id=834, type="SD", level_index=LevelIndex.EXPERT, rating=280, achievements=100.0, song_name="系ぎて", level="13", level_value=13.4)], dx_total=0, sd_total=280)
        self._install_fake_maimai(unbound_qqs=(10003,), cached={10003: (cached_player, cached_best, "缓存")})
        b50, meta = await bb.get_b50_for_qq(10003)
        self.assertEqual(meta["source"], "cache")
        self.assertEqual(b50["user"]["displayName"], "未绑定但有缓存")
        self.assertEqual(b50["user"]["b35Sum"], 280)
        self.assertEqual(self.calls["get_best50"], [])  # 未绑定不尝试在线
        self.assertEqual(self.calls["cached_best50"], [10003])

    async def test_unbound_no_cache_gives_actionable_hint(self):
        self._install_fake_maimai(unbound_qqs=(10004,), cached={})
        with self.assertRaises(bb.B50DataError) as cm:
            await bb.get_b50_for_qq(10004)
        self.assertEqual(cm.exception.code, "unbound")
        msg = str(cm.exception)
        self.assertIn("lxbind", msg)
        self.assertIn("dfbind", msg)
        self.assertIn("绑定", msg)

    async def test_online_failure_no_cache_gives_reason_and_bind_hint(self):
        self._install_fake_maimai(online_always_raise=True, cached={})
        with self.assertRaises(bb.B50DataError) as cm:
            await bb.get_b50_for_qq(10005)
        self.assertEqual(cm.exception.code, "fetch_failed")
        msg = str(cm.exception)
        self.assertIn("RuntimeError", msg)
        self.assertIn("lxbind / dfbind", msg)

    async def test_maimai_unavailable_message(self):
        orig = bb._get_maimai_modules
        bb._get_maimai_modules = lambda: (_ for _ in ()).throw(bb.B50DataError("B50 服务暂不可用：maimaiDX 模块没有加载成功，请联系管理员。", code="maimai_unavailable"))
        try:
            with self.assertRaises(bb.B50DataError) as cm:
                await bb.get_b50_for_qq(10006)
            self.assertIn("maimaiDX", str(cm.exception))
        finally:
            bb._get_maimai_modules = orig


# ======================================================================
# 命令层用例（直接调 handle_b50_command，不经过 nonebot）
# ======================================================================
class B50CommandTests(AsyncB50Base):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        # 本类直接调用路由 handler（不经 TestClient），用简化 token 校验替代真实配置
        bb._phone_bridge = types.SimpleNamespace(_check_token=lambda request: request.query.get("token") == "t")
        self._orig_get_b50 = bb.get_b50_for_qq

        async def _default_get(qq):
            return sample_b50(), {"source": "online", "note": "", "qq": int(qq), "display_name": "测试玩家",
                                  "rating": 15371, "b15_count": 1, "b35_count": 1, "profile": "mobile"}
        bb.get_b50_for_qq = _default_get

    async def asyncTearDown(self):
        bb.get_b50_for_qq = self._orig_get_b50
        await super().asyncTearDown()

    async def _wait_for_messages(self, bot, count, timeout=1.0):
        deadline = time.time() + timeout
        while len(bot.sent) < count and time.time() < deadline:
            await asyncio.sleep(0.005)
        self.assertGreaterEqual(len(bot.sent), count, f"expected >= {count} messages, got {bot.sent!r}")

    async def test_success_flow_text_then_video_only(self):
        bot = FakeBot()
        ev = FakeEvent(user_id=10001)

        async def hook(b, e, abs_path):
            b.events.append("video")
            b.video_calls.append(abs_path)
            b.video_exists = os.path.isfile(abs_path)
            b.video_size = os.path.getsize(abs_path)
            return b.video_result
        bb._send_video_hook = hook

        task = asyncio.create_task(bb.handle_b50_command(bot, ev))
        await self._wait_for_messages(bot, 2)
        # 第一条立即受理 ack，第二条入队/预计耗时提示
        self.assertIn("已收到", str(bot.sent[0]))
        self.assertIn("正在获取你的 B50 成绩", str(bot.sent[0]))
        self.assertIn("已加入 B50 渲染队列", str(bot.sent[1]))
        self.assertIn("第 1 位", str(bot.sent[1]))
        self.assertIn("预计约", str(bot.sent[1]))
        self.assertIn("分钟", str(bot.sent[1]))
        self.assertEqual(len(bb._jobs), 1)
        job_id = next(iter(bb._jobs))
        job = bb._jobs[job_id]
        self.assertEqual(job["status"], "queued")
        self.assertEqual(job["qq"], "10001")
        self.assertFalse(job["future"].done())

        # 手机领取任务 → 回报进度 → 上传成品
        payload = await bb.pop_b50_task()
        self.assertEqual(payload["kind"], "b50")
        self.assertEqual(payload["job_id"], job_id)
        self.assertEqual(job["status"], "running")
        await bb.handle_b50_report(_fake_request(json_body={"job_id": job_id, "phase": "video", "frames": 12, "totalFrames": 100, "elapsed_ms": 800}, query={"token": "t"}))
        mp4 = fake_mp4(8192, tag=b"REAL_SUCCESS")
        resp = await bb.handle_b50_upload(_fake_request(query={"token": "t", "job_id": job_id}, content=mp4, headers={"Content-Type": "video/mp4", "Content-Length": str(len(mp4))}))
        self.assertEqual(resp.status, 200)
        body = json.loads(resp.body)
        self.assertTrue(body["ok"])
        self.assertEqual(body["job_id"], job_id)
        self.assertEqual(body["bytes"], len(mp4))

        result = await asyncio.wait_for(task, timeout=2.0)
        self.assertIsNone(result)
        self.assertEqual(len(bot.sent), 3)
        notice = str(bot.sent[2])
        self.assertIn("B50 视频已生成", notice)
        self.assertIn("Rating 15371", notice)
        self.assertIn("正在发送", notice)
        self.assertNotIn("[CQ:video", notice)
        self.assertNotIn("file://", notice)
        self.assertEqual(len(bot.video_calls), 1)
        self.assertEqual(bot.video_calls[0], os.path.abspath(body["path"]))
        self.assertTrue(bot.video_exists)
        self.assertEqual(bot.video_size, len(mp4))
        # 顺序：文本发送在前，纯视频段调用在最后（视频段独占一条消息，不拼文字）
        self.assertEqual(bot.events, ["text", "text", "text", "video"])
        self.assertEqual(job["status"], "done")
        self.assertIsNone(job["b50"])

    async def test_remote_error_reports_failure_without_video(self):
        async def hook(b, e, abs_path):
            b.events.append("video")
            b.video_calls.append(abs_path)
            return True, "x"
        bb._send_video_hook = hook
        bot = FakeBot()
        ev = FakeEvent(user_id=10002)
        task = asyncio.create_task(bb.handle_b50_command(bot, ev))
        await self._wait_for_messages(bot, 2)
        job_id = next(iter(bb._jobs))
        await bb.pop_b50_task()
        await bb.handle_b50_report(_fake_request(json_body={"job_id": job_id, "phase": "error", "error": "WebCodecs 编码器不可用"}, query={"token": "t"}))
        await asyncio.wait_for(task, timeout=2.0)
        self.assertEqual(len(bot.sent), 3)
        self.assertIn("B50 视频制作失败", str(bot.sent[2]))
        self.assertIn("WebCodecs", str(bot.sent[2]))
        self.assertEqual(bot.video_calls, [])
        job = bb._jobs[job_id]
        self.assertEqual(job["status"], "failed")
        self.assertEqual(job["reason"], "remote_error")
        self.assertIn("WebCodecs", job["error"])

    async def test_video_all_channels_failed_sends_error_text(self):
        async def hook(b, e, abs_path):
            b.video_calls.append(abs_path)
            return False, ""
        bb._send_video_hook = hook
        bot = FakeBot()
        ev = FakeEvent(user_id=10003)
        task = asyncio.create_task(bb.handle_b50_command(bot, ev))
        await self._wait_for_messages(bot, 2)
        job_id = next(iter(bb._jobs))
        await bb.pop_b50_task()
        mp4 = fake_mp4(2048)
        resp = await bb.handle_b50_upload(_fake_request(query={"token": "t", "job_id": job_id}, content=mp4, headers={"Content-Type": "video/mp4", "Content-Length": str(len(mp4))}))
        self.assertEqual(resp.status, 200)
        await asyncio.wait_for(task, timeout=2.0)
        self.assertEqual(len(bot.video_calls), 1)
        self.assertEqual(len(bot.sent), 4)
        self.assertIn("B50 视频已生成", str(bot.sent[2]))
        self.assertIn("视频发送失败", str(bot.sent[3]))
        self.assertIn("三条发送通道", str(bot.sent[3]))

    async def test_unbound_data_error_replies_ack_then_hint(self):
        async def failing_get(qq):
            raise bb.B50DataError("还没有找到你的 maimaiDX 绑定或成绩缓存。请先私聊机器人发送 lxbind 或 dfbind 完成绑定，再发送「生成B50视频」。", code="unbound")
        bb.get_b50_for_qq = failing_get
        bot = FakeBot()
        ev = FakeEvent(user_id=10004)
        await asyncio.wait_for(bb.handle_b50_command(bot, ev), timeout=2.0)
        self.assertEqual(len(bot.sent), 2)
        self.assertIn("已收到", str(bot.sent[0]))
        self.assertIn("lxbind", str(bot.sent[1]))
        self.assertIn("dfbind", str(bot.sent[1]))
        self.assertEqual(bb._jobs, {})

    async def test_duplicate_active_job_rejected_before_ack(self):
        await bb.enqueue_b50_job(10005, sample_b50())
        bot = FakeBot()
        ev = FakeEvent(user_id=10005)
        await asyncio.wait_for(bb.handle_b50_command(bot, ev), timeout=2.0)
        self.assertEqual(len(bot.sent), 1)
        self.assertIn("已有一个 B50 视频任务", str(bot.sent[0]))
        self.assertEqual(len(bb._jobs), 1)

    async def test_timeout_replies_and_cleans_job(self):
        self.set_env(B50_VIDEO_TIMEOUT_SEC="0.15")
        bot = FakeBot()
        ev = FakeEvent(user_id=10006)
        await asyncio.wait_for(bb.handle_b50_command(bot, ev), timeout=3.0)
        self.assertEqual(len(bot.sent), 3)
        self.assertIn("已收到", str(bot.sent[0]))
        self.assertIn("已加入 B50 渲染队列", str(bot.sent[1]))
        self.assertIn("超时", str(bot.sent[2]))
        self.assertIn("已取消", str(bot.sent[2]))
        job = bb._jobs[next(iter(bb._jobs))]
        self.assertEqual(job["status"], "failed")
        self.assertEqual(job["reason"], "timeout")
        self.assertIsNone(job["b50"])
        self.assertIsNone(bb._active_job_id)
        # 超时后任务不再派发
        self.assertIsNone(await bb.pop_b50_task())
        # 迟到的上传返回 404 JSON
        resp = await bb.handle_b50_upload(_fake_request(query={"token": "t", "job_id": job["job_id"]}, content=fake_mp4(2048), headers={"Content-Type": "video/mp4"}))
        self.assertEqual(resp.status, 404)
        self.assertEqual(json.loads(resp.body)["error"], "job_finished")

    async def test_queue_full_reply(self):
        self.set_env(B50_VIDEO_QUEUE_LIMIT="1")
        await bb.enqueue_b50_job(20001, sample_b50())
        bot = FakeBot()
        ev = FakeEvent(user_id=20002)
        await asyncio.wait_for(bb.handle_b50_command(bot, ev), timeout=2.0)
        self.assertEqual(len(bot.sent), 1)
        self.assertIn("排队人数已满", str(bot.sent[0]))
        self.assertNotIn("已收到", str(bot.sent[0]))
        self.assertEqual(len(bb._jobs), 1)


# ======================================================================
# 轻量请求替身：直接测 handle_b50_report / handle_b50_upload / handle_b50_status
# ======================================================================
class _FakeContent:
    def __init__(self, data=b""):
        self._data = data
        self._pos = 0

    async def read(self, n=65536):
        if self._pos >= len(self._data):
            return b""
        chunk = self._data[self._pos:self._pos + n]
        self._pos += len(chunk)
        return chunk


class _FakeRequest:
    def __init__(self, *, query=None, json_body=None, content=b"", headers=None, method="POST"):
        self.query = dict(query or {})
        self._json_body = json_body
        self.headers = dict(headers or {})
        self.content = _FakeContent(content)
        self.method = method
        self.remote = "127.0.0.1"
        self.content_type = self.headers.get("Content-Type", "")

    async def json(self):
        if isinstance(self._json_body, Exception):
            raise self._json_body
        if isinstance(self._json_body, (bytes, str)):
            return json.loads(self._json_body)
        return self._json_body


def _fake_request(**kw):
    return _FakeRequest(**kw)


# ======================================================================
# HTTP 路由 / 应用集成用例（真实 aiohttp TestClient）
# ======================================================================
@unittest.skipIf(pb is None or TestClient is None or TestServer is None, f"phone_bridge/aiohttp unavailable: {PB_IMPORT_ERROR}")
class B50HttpTests(AsyncB50Base):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        bb._phone_bridge = pb
        self.token = getattr(pb.cfg, "PHONE_BRIDGE_TOKEN", "") or "mai_preview_secret_token"
        self.app = pb.make_app()
        self.client = TestClient(TestServer(self.app))
        await self.client.start_server()

    async def asyncTearDown(self):
        await self.client.close()
        await super().asyncTearDown()

    def _url(self, path, token=None):
        tok = self.token if token is None else token
        return f"{path}?token={tok}"

    async def _json(self, resp):
        return json.loads(await resp.text())

    async def test_routes_registered_health_status_auth_cors(self):
        # 路由确实挂在同一个 app 上
        resources = [getattr(r, "resource", None) for r in self.app.router.routes()]
        canonical = {getattr(r, "canonical", "") for r in resources if r is not None}
        for path in ("/b50/report", "/b50/upload", "/b50/status", "/api/task", "/upload", "/status", "/healthz"):
            self.assertIn(path, canonical)
        self.assertEqual(self.app._client_max_size, 200 * 1024 * 1024)

        # 无 token / 错 token -> 403 JSON
        for path in ("/b50/status", "/b50/report", "/b50/upload"):
            method = self.client.get if path == "/b50/status" else self.client.post
            resp = await method(path)
            self.assertEqual(resp.status, 403)
            body = await self._json(resp)
            self.assertFalse(body["ok"])
            self.assertEqual(body["error"], "unauthorized")
            resp2 = await method(path + "?token=wrong-token")
            self.assertEqual(resp2.status, 403)
            self.assertEqual((await self._json(resp2))["error"], "unauthorized")

        # OPTIONS 预检仍由 _cors_middleware 应答并带跨域头
        resp = await self.client.options("/b50/upload", headers={"Origin": "http://127.0.0.1:8777"})
        self.assertEqual(resp.status, 204)
        self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), "http://127.0.0.1:8777")
        self.assertIn("Content-Type", resp.headers.get("Access-Control-Allow-Headers", ""))

        # 正确的 token：状态接口 200，返回队列/限制摘要且不含 b50 全文
        resp = await self.client.get(self._url("/b50/status"))
        self.assertEqual(resp.status, 200)
        body = await self._json(resp)
        self.assertEqual(body["status"], "ok")
        self.assertEqual(body["default_profile"], "mobile")
        self.assertEqual(body["profiles"], ["mobile", "balanced"])
        self.assertEqual(body["limits"]["queue_limit"], 8)
        self.assertIn("queue", body)
        self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), "*")
        await bb.enqueue_b50_job(40001, sample_b50("TOP_SECRET_TITLE_X"))
        await bb.pop_b50_task()
        resp = await self.client.get(self._url("/b50/status"))
        text = await resp.text()
        self.assertNotIn("TOP_SECRET_TITLE_X", text)
        body = json.loads(text)
        self.assertIn("running", body["queue"])
        self.assertEqual(body["queue"]["running"]["phase"], "dispatched")
        self.assertNotIn("b50", body["queue"]["running"])
        # 旧健康检查不受影响
        resp_h = await self.client.get("/healthz")
        self.assertEqual(resp_h.status, 200)
        self.assertEqual((await self._json(resp_h))["status"], "ok")

    async def test_api_task_b50_first_and_old_chart_queue_intact(self):
        # 1) 只有旧谱面任务：返回原格式（无 kind 字段，带渲染 url）
        old_req = "rnd_test_old_chart_11879_5"
        await pb.enqueue_render_task("11879", 5, old_req)
        resp = await self.client.get(self._url("/api/task"))
        body = await self._json(resp)
        self.assertEqual(body["status"], "ok")
        task = body["task"]
        self.assertIsNotNone(task)
        self.assertNotIn("kind", task)
        self.assertEqual(task["request_id"], old_req)
        self.assertEqual(task["chart_id"], "11879")
        self.assertEqual(task["diff"], 5)
        self.assertIn("url", task)
        self.assertIn("11879", task["url"])
        self.assertIn("server_time", body)
        # 清掉谱面租约，避免影响后续断言
        pb._finish_render_task(old_req)
        pb._finish_render_task_by_ids("11879", 5)
        pb._render_tasks.clear()
        pb._render_leased.clear()

        # 2) B50 与谱面同时在队：先返回 B50 任务（kind=b50，字段符合契约）
        b50_data = sample_b50()
        enq = await bb.enqueue_b50_job(40002, b50_data)
        await pb.enqueue_render_task("11879", 5, old_req)
        resp = await self.client.get(self._url("/api/task"))
        body = await self._json(resp)
        self.assertEqual(body["status"], "ok")
        task = body["task"]
        self.assertEqual(task["kind"], "b50")
        self.assertEqual(set(task.keys()), {"kind", "job_id", "b50", "profile", "name", "timeout_ms"})
        self.assertEqual(task["job_id"], enq["job_id"])
        self.assertEqual(task["b50"], b50_data)
        self.assertEqual(task["profile"], {"name": "mobile", "width": 960, "height": 540, "fps": 30,
                                           "bitrate": 1500000, "audioBitrate": 128000, "clipDurationSec": 8,
                                           "transitionDurationSec": 0.4})
        self.assertEqual(task["name"], f"b50_{enq['job_id'][4:12]}.mp4")
        self.assertEqual(task["name"], enq["name"])
        self.assertRegex(task["name"], r"^b50_[0-9a-f]{8}\.mp4$")
        self.assertEqual(task["timeout_ms"], 2400000)
        self.assertIsInstance(body["server_time"], float)

        # 3) B50 进行中时手机再来轮询：不会重复派发 B50；B50 完成后旧谱面仍能正常领取
        #    （契约规定工作页在 B50 未结束前不会再次轮询；这里只验证服务器不重复发 B50）
        #    先让 B50 上传完成，再取到旧谱面任务
        mp4 = fake_mp4(4096)
        up = await self.client.post(
            self._url("/b50/upload") + f"&job_id={enq['job_id']}",
            data=mp4, headers={"Content-Type": "video/mp4"},
        )
        self.assertEqual(up.status, 200)
        up_body = await self._json(up)
        self.assertTrue(up_body["ok"])
        self.assertEqual(up_body["bytes"], len(mp4))
        self.assertTrue(up_body["path"].startswith(os.path.join(bb.CACHE_DIR, enq["job_id"])))
        with open(up_body["path"], "rb") as fh:
            self.assertEqual(fh.read(), mp4)

        resp = await self.client.get(self._url("/api/task"))
        body = await self._json(resp)
        self.assertIsNotNone(body["task"])
        self.assertNotIn("kind", body["task"])
        self.assertEqual(body["task"]["request_id"], old_req)
        pb._finish_render_task(old_req)
        pb._finish_render_task_by_ids("11879", 5)

        # 4) 队列全空：task=null
        pb._render_tasks.clear()
        pb._render_leased.clear()
        resp = await self.client.get(self._url("/api/task"))
        body = await self._json(resp)
        self.assertEqual(body["status"], "ok")
        self.assertIsNone(body["task"])
        self.assertIn("server_time", body)

    async def test_report_heartbeat_lease_refresh_error_and_404(self):
        enq = await bb.enqueue_b50_job(40003, sample_b50())
        job_id = enq["job_id"]
        job = bb._jobs[job_id]
        fut = job["future"]
        # 未派发前上报也允许刷新/记录，但不改成 running
        r0 = await self.client.post(self._url("/b50/report"), json={"job_id": job_id, "phase": "preparing"})
        self.assertEqual(r0.status, 200)
        self.assertEqual(await self._json(r0), {"ok": True})
        self.assertEqual(job["status"], "queued")
        await bb.pop_b50_task()
        self.assertEqual(job["status"], "running")
        old_lease = job["leased_until"]
        job["leased_until"] = time.time() + 1.0
        r1 = await self.client.post(self._url("/b50/report"), json={
            "job_id": job_id, "phase": "video", "frames": 123, "totalFrames": 12000, "elapsed_ms": 12345,
        })
        self.assertEqual(r1.status, 200)
        self.assertEqual(await self._json(r1), {"ok": True})
        self.assertEqual(job["phase"], "video")
        self.assertEqual(job["frames"], 123)
        self.assertEqual(job["total_frames"], 12000)
        self.assertEqual(job["elapsed_ms"], 12345)
        self.assertGreater(job["leased_until"], time.time() + 100)  # 刷新到 now+120
        self.assertGreater(job["leased_until"], old_lease - 200)
        self.assertFalse(fut.done())

        # done 仅日志，不结束任务（成功只认 upload）
        r_done = await self.client.post(self._url("/b50/report"), json={"job_id": job_id, "phase": "done", "frames": 12000, "totalFrames": 12000})
        self.assertEqual(r_done.status, 200)
        self.assertEqual(job["status"], "running")
        self.assertFalse(fut.done())

        # 未知 job -> 404 JSON
        r_unknown = await self.client.post(self._url("/b50/report"), json={"job_id": "b50_000000000000", "phase": "video"})
        self.assertEqual(r_unknown.status, 404)
        ub = await self._json(r_unknown)
        self.assertFalse(ub["ok"])
        self.assertEqual(ub["error"], "job_not_found")
        # 坏 JSON -> 400 JSON
        r_bad = await self.client.post(self._url("/b50/report"), data=b"{not-json", headers={"Content-Type": "application/json"})
        self.assertEqual(r_bad.status, 400)
        self.assertEqual((await self._json(r_bad))["error"], "invalid_json")

        # phase=error 立即失败并唤醒等待者
        r_err = await self.client.post(self._url("/b50/report"), json={"job_id": job_id, "phase": "error", "error": "muxer exploded"})
        self.assertEqual(r_err.status, 200)
        self.assertEqual(await self._json(r_err), {"ok": True})
        self.assertTrue(fut.done())
        result = fut.result()
        self.assertFalse(result["ok"])
        self.assertEqual(result["reason"], "remote_error")
        self.assertIn("muxer exploded", result["error"])
        self.assertEqual(job["status"], "failed")
        self.assertIsNone(job["b50"])
        self.assertIsNone(bb._active_job_id)
        # 已结束任务：迟到心跳按幂等忽略；上传 404
        r_late = await self.client.post(self._url("/b50/report"), json={"job_id": job_id, "phase": "done"})
        self.assertEqual(r_late.status, 200)
        lb = await self._json(r_late)
        self.assertTrue(lb["ok"])
        self.assertTrue(lb.get("ignored"))
        self.assertEqual(lb["state"], "failed")
        up = await self.client.post(self._url("/b50/upload") + f"&job_id={job_id}", data=fake_mp4(2048), headers={"Content-Type": "video/mp4"})
        self.assertEqual(up.status, 404)
        ub2 = await self._json(up)
        self.assertFalse(ub2["ok"])
        self.assertEqual(ub2["error"], "job_finished")

    async def test_upload_validation_retry_success_and_404(self):
        enq = await bb.enqueue_b50_job(40004, sample_b50())
        job_id = enq["job_id"]
        job = bb._jobs[job_id]
        fut = job["future"]
        await bb.pop_b50_task()

        # 未知 / 缺失 job_id -> 404 JSON
        for url, payload in ((self._url("/b50/upload") + "&job_id=b50_ffffffffffff", fake_mp4(2048)),
                             (self._url("/b50/upload"), fake_mp4(2048)),
                             (self._url("/b50/upload") + "&job_id=../../evil", fake_mp4(2048))):
            resp = await self.client.post(url, data=payload, headers={"Content-Type": "video/mp4"})
            self.assertEqual(resp.status, 404)
            body = await self._json(resp)
            self.assertFalse(body["ok"])
            self.assertEqual(body["error"], "job_not_found")
            self.assertFalse(fut.done())
        final_path = os.path.join(bb.CACHE_DIR, job_id + ".mp4")
        part_path = final_path + ".part"
        self.assertFalse(os.path.exists(final_path))

        # 1) 空体 -> 400，任务保持 running 可重传
        r = await self.client.post(self._url("/b50/upload") + f"&job_id={job_id}", data=b"", headers={"Content-Type": "video/mp4"})
        self.assertEqual(r.status, 400)
        self.assertEqual((await self._json(r))["error"], "empty_body")
        self.assertEqual(job["status"], "running")
        self.assertFalse(os.path.exists(part_path))

        # 2) 头不是 ftyp -> 400 invalid_mp4_header，无 .part 残留
        bad_header = bytearray(fake_mp4(4096))
        bad_header[4:8] = b"junk"
        r = await self.client.post(self._url("/b50/upload") + f"&job_id={job_id}", data=bytes(bad_header), headers={"Content-Type": "video/mp4"})
        self.assertEqual(r.status, 400)
        body = await self._json(r)
        self.assertEqual(body["error"], "invalid_mp4_header")
        self.assertEqual(job["status"], "running")
        self.assertFalse(os.path.exists(part_path))
        self.assertFalse(os.path.exists(final_path))

        # 3) 有 ftyp 但短于下限 -> 400 too_short
        short = fake_mp4(1023)
        self.assertEqual(short[4:8], b"ftyp")
        r = await self.client.post(self._url("/b50/upload") + f"&job_id={job_id}", data=short, headers={"Content-Type": "video/mp4"})
        self.assertEqual(r.status, 400)
        self.assertEqual((await self._json(r))["error"], "too_short")
        self.assertEqual(job["status"], "running")
        self.assertFalse(os.path.exists(part_path))

        # 4) 租约在重传前被续上（上次失败上传也刷新租约），正确 MP4 -> 200 落盘
        old_lease = job["leased_until"]
        job["leased_until"] = time.time() + 0.5
        mp4 = fake_mp4(65536, tag=b"FINAL_VIDEO_BYTES")
        r = await self.client.post(self._url("/b50/upload") + f"&job_id={job_id}", data=mp4, headers={"Content-Type": "video/mp4"})
        self.assertEqual(r.status, 200)
        body = await self._json(r)
        self.assertEqual(body, {"ok": True, "job_id": job_id, "bytes": len(mp4), "path": final_path})
        self.assertEqual(os.path.getsize(final_path), len(mp4))
        with open(final_path, "rb") as fh:
            self.assertEqual(fh.read(), mp4)
        self.assertFalse(os.path.exists(part_path))  # 原子 rename 后 .part 消失
        self.assertTrue(fut.done())
        self.assertTrue(fut.result()["ok"])
        self.assertEqual(fut.result()["path"], final_path)
        self.assertEqual(job["status"], "done")
        self.assertIsNone(job["b50"])
        self.assertIsNone(bb._active_job_id)
        self.assertEqual(bb._stats["done"], 1)

        # 5) 已结束 job 再次上传 -> 404 JSON
        r2 = await self.client.post(self._url("/b50/upload") + f"&job_id={job_id}", data=mp4, headers={"Content-Type": "video/mp4"})
        self.assertEqual(r2.status, 404)
        b2 = await self._json(r2)
        self.assertFalse(b2["ok"])
        self.assertEqual(b2["error"], "job_finished")

    async def test_upload_after_lease_expiry_requeues_then_succeeds(self):
        enq = await bb.enqueue_b50_job(40501, sample_b50(), timeout_sec=60)
        job_id = enq["job_id"]
        job = bb._jobs[job_id]
        fut = job["future"]
        t1 = await bb.pop_b50_task()
        self.assertEqual(t1["job_id"], job_id)
        self.assertEqual(job["attempts"], 1)
        # 模拟手机静默超过租约：旧派发的上传被拒 → 任务回到队列（重试 1 次）
        job["leased_until"] = time.time() - 1.0
        mp4 = fake_mp4(4096)
        r = await self.client.post(self._url("/b50/upload") + f"&job_id={job_id}", data=mp4, headers={"Content-Type": "video/mp4"})
        self.assertEqual(r.status, 409)
        body = await self._json(r)
        self.assertFalse(body["ok"])
        self.assertEqual(body["error"], "lease_expired")
        self.assertEqual(job["status"], "queued")
        self.assertEqual(job["retries"], 1)
        self.assertEqual(job["attempts"], 1)
        self.assertFalse(fut.done())
        self.assertFalse(os.path.exists(os.path.join(bb.CACHE_DIR, job_id + ".mp4")))

        # 手机重新轮询领取同一任务（第二次派发，attempts=2），上传成功
        resp = await self.client.get(self._url("/api/task"))
        task = (await self._json(resp))["task"]
        self.assertEqual(task["kind"], "b50")
        self.assertEqual(task["job_id"], job_id)
        self.assertEqual(job["status"], "running")
        self.assertEqual(job["attempts"], 2)
        r2 = await self.client.post(self._url("/b50/upload") + f"&job_id={job_id}", data=mp4, headers={"Content-Type": "video/mp4"})
        self.assertEqual(r2.status, 200)
        b2 = await self._json(r2)
        self.assertTrue(b2["ok"])
        self.assertEqual(b2["bytes"], len(mp4))
        self.assertTrue(fut.result()["ok"])
        self.assertEqual(job["status"], "done")

    async def test_upload_size_limit_413_json(self):
        enq = await bb.enqueue_b50_job(40005, sample_b50())
        job_id = enq["job_id"]
        job = bb._jobs[job_id]
        fut = job["future"]
        await bb.pop_b50_task()
        orig_max = bb.MAX_UPLOAD_BYTES
        try:
            bb.MAX_UPLOAD_BYTES = 2048
            over = fake_mp4(4096)
            r = await self.client.post(self._url("/b50/upload") + f"&job_id={job_id}", data=over, headers={"Content-Type": "video/mp4"})
            self.assertEqual(r.status, 413)
            body = await self._json(r)
            self.assertFalse(body["ok"])
            self.assertEqual(body["error"], "payload_too_large")
            self.assertEqual(body["max_bytes"], 2048)
            self.assertEqual(job["status"], "running")
            self.assertFalse(fut.done())
            part_path = os.path.join(bb.CACHE_DIR, job_id + ".mp4.part")
            self.assertFalse(os.path.exists(part_path))
            # 恰好等于上限仍然是允许的
            exact = fake_mp4(2048)
            r_ok = await self.client.post(self._url("/b50/upload") + f"&job_id={job_id}", data=exact, headers={"Content-Type": "video/mp4"})
            self.assertEqual(r_ok.status, 200)
            body_ok = await self._json(r_ok)
            self.assertTrue(body_ok["ok"])
            self.assertEqual(body_ok["bytes"], 2048)
            self.assertTrue(fut.result()["ok"])
        finally:
            bb.MAX_UPLOAD_BYTES = orig_max

    async def test_logs_include_job_qq_stage_elapsed_size(self):
        self._logger.setLevel(logging.INFO)
        enq = await bb.enqueue_b50_job(40006, sample_b50())
        job_id = enq["job_id"]
        with self.assertLogs("hoshino.mai_preview.b50_bridge", level="INFO") as cm:
            await bb.pop_b50_task()
            mp4 = fake_mp4(3072)
            # 直接用 TestClient 走路由
            resp = await self.client.post(self._url("/b50/upload") + f"&job_id={job_id}", data=mp4, headers={"Content-Type": "video/mp4"})
            self.assertEqual(resp.status, 200)
        output = "\n".join(cm.output)
        self.assertIn(job_id, output)
        self.assertIn("qq=40006", output)
        self.assertIn("上传完成", output)
        self.assertIn("size=3072", output)
        self.assertIn("elapsed=", output)


if __name__ == "__main__":
    unittest.main(verbosity=2)
