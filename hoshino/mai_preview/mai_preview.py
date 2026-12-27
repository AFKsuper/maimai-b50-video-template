# -*- coding: utf-8 -*-
"""mai_preview —— QQ 群「谱面确认」命令。

命令面只有一条：
  谱面确认 <曲id或别名> [难度]

服务器不出图不渲染，视频由手机节点编码（60fps MP4）：
  ① 先查服务器本地缓存，命中直接发；
  ② 没缓存就向手机要预录成品；
  ③ 还没有就排入渲染队列，由手机 App 里的常驻工作页现场编码回传。

谱面数据来自「ADX 谱面资源」https://adxdls.saop.cc （CC BY 4.0）
"""
from __future__ import annotations

import asyncio
import base64
import os
from typing import Optional, Tuple

from nonebot import NoneBot

from hoshino import priv
from hoshino.service import Service
from hoshino.typing import CQEvent, MessageSegment

try:
    from . import config as cfg
    from . import render_core as core
    from . import alias_resolve as ar
    from . import phone_bridge as pb
    from . import b50_bridge
except ImportError:  # 兼容极端加载方式
    import config as cfg
    import render_core as core
    import alias_resolve as ar
    import phone_bridge as pb
    import b50_bridge

# 模块加载时安全拉起手机通信网关
pb.ensure_bridge_running()


# bot 启动后拉起常驻服务：手机通信网关（8778）。
# 渲染器与落盘服务都在手机 App 里（LocalServer.java），服务器这边只剩这一个
# 必须常驻的端口，所以放在 on_startup 里而不是等首个命令。
try:
    from nonebot import on_startup
except ImportError:  # 兼容极端加载方式
    on_startup = None

if on_startup is not None:
    @on_startup
    async def _mai_preview_startup():
        try:
            ok = await pb.start_server()
            sv.logger.info(f"mai_preview 手机通信网关启动: {ok}")
        except Exception:
            sv.logger.exception("mai_preview 手机通信网关启动失败")

sv_help = """谱面确认：查谱面，发 60fps 原视频

用法
  谱面确认 曲id或别名          发这首最高等级的谱面
  谱面确认 曲id或别名 难度     发指定难度
  例：谱面确认 11879          发这首最高的那档
      谱面确认 11879 4        紫 Master
      谱面确认 11879 紫       同上

难度
  数字 1 2 3 4 5 = 绿 黄 红 紫 白，从上往下数第几档
  也可以写 绿/黄/红/紫/白、basic/advanced/expert/master/re:master
  宴谱写 宴
  不写难度就取该曲最高难度档：有白发白，没白发紫，宴谱发宴

流程
  已有成品直接发；没有就现做，约 1-2 分钟。

生成B50视频
  群聊/私聊发送「生成B50视频」，用你在 maimaiDX 绑定的成绩
  生成 B50 视频（B35 35 首 + B15 15 首），完成后机器人把成品视频发回来
  使用前需先绑定查分器：lxbind（落雪）或 dfbind（水鱼）
  手机端渲染需要数分钟，请耐心等待；同一时间每人只能有一个任务。"""

sv = Service(
    "mai_preview", manage_priv=priv.ADMIN, enable_on_default=True, help_=sv_help,
)

CREDIT = "谱面数据来自 ADX 谱面资源 https://adxdls.saop.cc ，CC BY 4.0 许可"


def _credit(chart_id: Optional[str] = None) -> str:
    """署名行；给了曲 id 就指向该谱的在线预览页。"""
    if chart_id:
        return (f"谱面数据来自 ADX 谱面资源 "
                f"https://adxdls.saop.cc/charts/{chart_id}?preview=1 ，CC BY 4.0 许可")
    return CREDIT

confirm_cmd = sv.on_prefix(["谱面确认"])
help_cmd = sv.on_fullmatch(["帮助mai_preview"])
# B50 视频命令：前缀后带空格/其它参数一律忽略，统一交给 b50_bridge 处理。
b50_cmd = sv.on_prefix(["生成B50视频", "生成b50视频"])


# ---------------------------------------------------------------- 曲库每日同步
# ADX 的 sitemap 每天 00:49Z 左右更新一次，这里每天 05:00 拉一遍索引、把本地
# 还没有的曲号增量补进来（曲库 1900+ 首，日常新增通常 0~2 首，成本很低）。
#
# 为什么必须自动化：曲库是随插件打包的离线快照，不补就永远搜不到新曲 ——
# 12025、1154 都是这么"消失"的。同步只做增量，不动已有条目，失败只写日志。
#
# 注意：sync_catalog.main() 是纯同步函数（requests + ffprobe 子进程），
# 必须丢到线程里跑，否则会卡住整个事件循环。
@sv.scheduled_job("cron", hour="5", minute="0")
async def _sync_catalog_daily():
    import asyncio
    try:
        from .tools import sync_catalog
    except ImportError:
        try:
            from tools import sync_catalog  # 兼容极端加载方式
        except ImportError:
            sv.logger.warning("mai_preview 曲库同步脚本缺失，跳过每日同步")
            return
    try:
        rc = await asyncio.to_thread(sync_catalog.main, ["--quiet"])
        if rc == 0:
            sv.logger.info("mai_preview 曲库每日同步完成")
        else:
            sv.logger.warning(f"mai_preview 曲库每日同步返回 {rc}（详见 sync_catalog 输出）")
    except Exception:
        sv.logger.exception("mai_preview 曲库每日同步失败")

_USAGE = "用法：谱面确认 曲id或别名 难度，例：谱面确认 11879 4，难度不写就发最高那档"


def _parse_args(text: str, usage: str,
                ) -> Tuple[str, Optional[dict], Optional[int]]:
    """解析 <id或别名> [难度]；参数不合法抛 PreviewError。

    返回 (chart_id, catalog_entry|None, diff|None)。
    """
    parts = text.strip().split()
    if not parts:
        raise core.PreviewError(usage)
    chart_id, entry = ar.resolve_chart(parts[0])   # 纯数字直通 / 别名桥接
    diff: Optional[int] = None
    if len(parts) >= 2:
        diff = core.parse_diff(parts[1])
    ar.ensure_difficulty(entry, diff)              # 目录提前校验，错误更可读
    return chart_id, entry, diff


def _confirm_line(chart_id: str, entry: Optional[dict],
                  diff: Optional[int], note: bool = True) -> str:
    """《曲名》 · 曲id 11879 · 紫 MASTER Lv.14.9，缺省取最高时加一句说明。"""
    if diff is None and entry:
        diff = ar.highest_slot(entry)
        note_txt = "，没写难度，取的最高" if note else ""
    else:
        note_txt = ""
    if entry:
        head = f"《{entry.get('title', '?')}》 · 曲id {chart_id}"
    else:
        head = f"曲 {chart_id}"
    if diff is not None:
        head += " · " + (ar.describe_difficulty(entry, diff) or f"难度 {diff}")
    return head + note_txt


def _available_diffs(entry: Optional[dict]) -> str:
    opts = ar.difficulty_options(entry)
    if not opts:
        return ""
    return "可用：" + " ".join(
        f"{ar.SLOT_COLOR.get(s, '')}{name} {level}"
        for s, name, level in opts
    )


async def _send_video_only(bot: NoneBot, ev: CQEvent, abs_path: str):
    """把 MP4 单独发出去（视频段必须独占一条消息）。

    返回 (是否成功, 走通的通道名)。三条通道依次尝试：

    ① `file:///C:/...` —— 协议端自己读本地文件做 NTV2 高速上传，
       不用把几十 MB 塞进 WebSocket，最快。SnowLuma 的
       `resolveLocalFilePath()` 支持 file:// 且会自动去掉 Windows 盘符前导斜杠。
    ② `base64://...` —— 进程内直传，慢且吃内存，但不受路径权限影响。
    ③ `upload_group_file` —— 群文件上传。视频通道彻底不可用时，
       至少让群友能在群文件里点开。
    """
    file_uri = f"file:///{abs_path.replace(os.sep, '/')}"

    # ① file URI
    try:
        await bot.send(ev, MessageSegment.video(file_uri))
        return True, "video/file-uri"
    except Exception as e1:
        sv.logger.warning(f"mai_preview 视频发送失败（file-uri）：{e1!r}")

    # ② base64 直传
    try:
        with open(abs_path, "rb") as vf:
            vdata = vf.read()
        b64_str = "base64://" + base64.b64encode(vdata).decode()
        await bot.send(ev, MessageSegment.video(b64_str))
        return True, "video/base64"
    except Exception as e2:
        sv.logger.warning(f"mai_preview 视频发送失败（base64）：{e2!r}")

    # ③ 退成群文件
    group_id = getattr(ev, "group_id", None)
    if group_id:
        try:
            await bot.call_api(
                "upload_group_file",
                group_id=group_id,
                file=abs_path,
                name=os.path.basename(abs_path),
            )
            return True, "group-file"
        except Exception as e3:
            sv.logger.warning(f"mai_preview 群文件上传失败：{e3!r}")

    return False, ""


async def _send_cached_video(bot: NoneBot, ev: CQEvent, video_path: str,
                             confirm: str = "", chart_id: str = "",
                             cache_hit: bool = False):
    """发 MP4 到群：先引用回复发命令的人，再把视频单独发一条。

    ⚠ 这里有一条不能改错的协议端硬限制（SnowLuma `assertVideoSendPolicy`）：
        message element "video" must be the only segment in a message
    视频段**不能和任何文字/表情/reply/at 拼在同一条消息里**，否则整条消息
    直接失败，报 retcode=1400。所以必须拆成两条：先发一句提示（可以带
    reply/at），再发纯 video 段。

    历史教训：2026-10 从 GitHub 同步代码时，这处「拆两条」被仓库里的
    旧写法（video + text 拼一条）覆盖回去过一次，导致视频发不出去、
    只在 error.log 里留下 retcode=1400。改回去之前先看上面的报错原文。
    """
    abs_path = os.path.abspath(video_path)

    # 服务器端重压是后台跑的（phone_shrink.start_background），发群前在这里等一小会儿：
    # 压完了就发低码率版（QQ 群里才不卡），没压完也照发当前文件——绝不能让用户干等。
    # 120 秒是实测 2 核 veryfast 压一支 138 秒 720p60 的耗时上限（约 115fps 即 2.0x 实时）。
    _shrink = getattr(pb, "phone_shrink", None)
    try:
        waited = True
        if _shrink is not None:
            waited = await asyncio.to_thread(_shrink.wait_for_background, abs_path, 120.0)
        if not waited:
            sv.logger.warning(f"mai_preview 重压未按时完成，按当前码率发送：{abs_path}")
    except Exception as e:
        sv.logger.warning(f"mai_preview 等待重压出错（忽略）：{e!r}")

    notice = "正在发送，请稍后。"

    # ① 引用回复发命令的人（失败退化成 @）
    try:
        await bot.send(ev, MessageSegment.reply(ev.message_id) + MessageSegment.text(notice))
    except Exception:
        sv.logger.warning("mai_preview 引用回复失败，改用 @")
        try:
            await bot.send(ev, MessageSegment.at(ev.user_id) + MessageSegment.text(notice))
        except Exception:
            sv.logger.warning("mai_preview @ 发送也失败")

    # ② 视频单独一条，不带任何文字
    ok, channel = await _send_video_only(bot, ev, abs_path)
    if ok:
        sv.logger.info(f"mai_preview 视频已发送（{channel}）：{abs_path}")
    else:
        sv.logger.error(f"mai_preview 视频三通道均失败：{abs_path}")
        await bot.send(ev, "视频发送失败，请联系管理员")


@confirm_cmd
async def confirm_handler(bot: NoneBot, ev: CQEvent):
    args = ev.message.extract_plain_text().strip()
    try:
        # 兼容用户输入里带「原视频」「视频」「mp4」这类词缀
        tokens = [tok for tok in args.split() if tok not in ("原视频", "视频", "mp4", "MP4")]
        chart_id, entry, diff = _parse_args(" ".join(tokens), _USAGE)

        resolved_diff = diff if diff is not None else (
            ar.highest_slot(entry) if entry else None)
        confirm = _confirm_line(chart_id, entry, diff)

        # 1. 难度定不下来就没法继续：产物没法命名，也没法校验时长。
        if resolved_diff is None:
            await bot.send(
                ev,
                f"这首曲查不到难度，做不了。\n"
                f"{_available_diffs(entry)}"
            )
            return

        # 2. 服务器本地缓存有成品就直接发
        cached_path = pb.get_cached_mp4(chart_id, resolved_diff)
        if cached_path:
            await _send_cached_video(bot, ev, cached_path, confirm, chart_id, cache_hit=True)
            return

        # 3. 没缓存：拉起通信服务，看手机侧谁能干活
        await pb.start_server()

        phone_online = pb.is_phone_online()      # 手机节点 App 在线（能回传预录视频）
        worker_alive = pb.is_worker_alive()      # 浏览器工作页在轮询（能现场渲染）

        if not phone_online and not worker_alive:
            await bot.send(ev, "视频服务还没上线，请联系管理员")
            return

        # 4. 手机节点 App 在线，先要预录成品（预录命中是秒回的）
        reason = "not_found"
        if phone_online:
            await bot.send(ev, "正在查找视频，请稍后")
            # 超时不能用小数值：一支全曲 60fps MP4 有 30-70 MB，
            # 手机走 WiFi 回传实测约 1.2 MB/s，52 MB 要 40 秒以上。
            # 这里必须给足时间，否则会出现「手机传完了、服务器早就放弃」的错判。
            success, video_path, reason = await pb.request_video_from_phone(
                chart_id, resolved_diff, timeout=getattr(cfg, "PHONE_VIDEO_TIMEOUT_S", 180)
            )
            if success and video_path:
                await _send_cached_video(bot, ev, video_path, confirm, chart_id, cache_hit=False)
                return

        # 5. 手机没预录：排入渲染队列，由手机工作页现场编码回传
        #    render_failed = 手机确实传回了文件，但守门判定不合格（时长/归属对不上），
        #    这和「没预录」一样应该转到现场渲染，而不是直接报错给用户。
        if reason in ("not_found", "timeout", "render_failed") and getattr(cfg, "PHONE_RENDER_ENABLED", True):
            if not worker_alive:
                await bot.send(ev, "视频服务没运行，请联系管理员")
                return

            await bot.send(ev, "正在制作视频，大约 1 到 2 分钟")
            # 渲染器与落盘服务都在手机 App 里（LocalServer.java），
            # 服务器这边没有需要预先拉起的静态服务，直接把任务排进队列即可。
            render_timeout = float(getattr(cfg, "PHONE_RENDER_TIMEOUT_S", 900))
            ok2, path2, reason2 = await pb.request_render_on_phone(
                chart_id, resolved_diff, timeout=render_timeout
            )
            if ok2 and path2:
                await _send_cached_video(bot, ev, path2, confirm, chart_id, cache_hit=False)
                return
            sv.logger.warning(f"mai_preview 现场制作失败：{reason2}")
            await bot.send(ev, "制作超时了，请联系管理员")
            return

        # 6. 预录没要到、现场渲染也没开
        sv.logger.warning(f"mai_preview 预录未获取：{reason}")
        await bot.send(ev, "获取视频失败，请联系管理员")
        return

    except core.PreviewError as e:
        await bot.send(ev, f"谱面确认失败：{e}")
    except Exception:
        sv.logger.exception("mai_preview 谱面确认处理出错")
        await bot.send(ev, "出错了，稍后再试一次。")


@b50_cmd
async def b50_video_handler(bot: NoneBot, ev: CQEvent):
    """生成B50视频：服务端取成绩/排任务/收成品，手机 App 常驻工作页负责渲染。

    全部 B50 逻辑（取数、B50Data 转换、队列/租约、成品发送）都在 b50_bridge 里；
    这里只做命令入口与异常兜底，不影响原有「谱面确认」流程。
    """
    try:
        await b50_bridge.handle_b50_command(bot, ev)
    except Exception:
        sv.logger.exception("mai_preview 生成B50视频处理出错")
        try:
            await bot.send(ev, "生成B50视频时出错了，请稍后再试。")
        except Exception:
            pass


@help_cmd
async def _(bot: NoneBot, ev: CQEvent):
    await bot.send(ev, sv_help + "\n" + _credit())
