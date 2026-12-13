#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""蚂蚁阿福体重秤 Web 服务（AntAF）。

蓝牙采集交给浏览器 Web Bluetooth（Chrome / Edge，需 HTTPS 或 localhost）：

1. 页面连接体重秤，订阅 FFB2 通知，把原始帧通过 WebSocket 转发给本服务；
2. 本服务解析帧，按 BIA 公式估算身体成分；
3. 维护成员档案与测量记录，并实时推送到所有已打开页面；
4. 提供静态页面（大屏仪表盘）与调试用的 JSON 状态接口。

后端不直接操作蓝牙，也不依赖 bleak。
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import socket
import time
from pathlib import Path
from typing import Any

from aiohttp import WSMsgType, web

from weight.db import Database
from weight.integrations import Integrations, load_config
from weight.scale_protocol import ScaleProtocol

BASE_DIR = Path(__file__).resolve().parent
# 前端静态资源目录
WEB_DIR = BASE_DIR / "weight" / "web"
# SQLite 数据库默认路径（统一存放在项目根 data/ 目录）
DB_PATH = BASE_DIR / "data" / "antaf.db"
# 旧 JSON 文件路径（首次运行时迁移）
JSON_PATH = BASE_DIR / "weight" / "weight_store.json"
# 外部推送配置（含 API Key，已在 .gitignore 中忽略）
CONFIG_PATH = BASE_DIR / "config.local.json"
# 测量后再等待一段时间推送，给阻抗帧留出补全时间
PUSH_DELAY_SECONDS = 8.0

# 访问令牌 Cookie 名称
TOKEN_COOKIE = "antaf_token"
# 资料包重发间隔（秒）：保持下发时间新鲜，并确保秤唤醒后不会丢失资料
PROFILE_RESEND_SECONDS = 15.0
# 只读数据接口的 CORS 头，便于其他应用直接调用
CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
}


class ScaleHub:
    """维护测量记录、采集端状态与 WebSocket 客户端集合。"""

    def __init__(
        self,
        default_height_cm: int = 173,
        default_age: int = 25,
        default_sex: str = "male",
        db_path: str | Path = DB_PATH,
        json_path: str | Path = JSON_PATH,
        config_path: str | Path = CONFIG_PATH,
    ) -> None:
        """初始化集线器。

        Args:
            default_height_cm: 首个成员的身高（厘米），用于默认档案与体成分估算。
            default_age: 首个成员的年龄（岁）。
            default_sex: 首个成员的性别，male 或 female。
            db_path: SQLite 数据库文件路径。
            json_path: 旧 JSON 文件路径（首次运行时迁移）。
            config_path: 外部推送配置文件路径。
        """
        self.store = Database(
            db_path=db_path,
            default_height_cm=default_height_cm,
            default_age=default_age,
            default_sex=default_sex,
            json_path=json_path,
        )
        self.integrations = Integrations(load_config(config_path))
        profile = self.store.active_profile()
        self.proto = ScaleProtocol(
            on_event=self._on_scale_event,
            height_cm=profile["height_cm"],
            age=profile["age"],
            is_male=profile["sex"] == "male",
        )
        self.clients: set[web.WebSocketResponse] = set()
        # 正在采集的浏览器：连接 -> {device, since, last_frame}
        self.collectors: dict[web.WebSocketResponse, dict[str, Any]] = {}
        self._events: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=512)
        self._tasks: list[asyncio.Task[Any]] = []
        # 记录 ID -> 延迟推送任务，用于合并阻抗帧后再推送
        self._push_tasks: dict[str, asyncio.Task[Any]] = {}

    async def start(self) -> None:
        """启动事件广播、资料包刷新与外部推送。"""
        await self.integrations.start()
        self._tasks = [
            asyncio.create_task(self._pump()),
            asyncio.create_task(self._profile_ticker()),
        ]

    async def stop(self) -> None:
        """结束后台任务并关闭外部连接。"""
        for task in self._push_tasks.values():
            task.cancel()
        self._push_tasks.clear()
        for task in self._tasks:
            task.cancel()
        for task in self._tasks:
            try:
                await task
            except asyncio.CancelledError:
                pass
        self._tasks.clear()
        await self.integrations.close()

    def _on_scale_event(self, event: dict[str, Any]) -> None:
        """测量回调：写入记录并推送页面。

        Args:
            event: 协议模块解析出的测量事件。
        """
        before = self.store.version
        record = self.store.add_measurement(event)
        self._put({"type": "weight", **event})
        if record is not None and self.store.version != before:
            impedance = record.get("impedance")
            logging.info(
                "已保存测量记录 %s：%.2f kg%s",
                record["id"],
                float(record["kg"]),
                f"，阻抗 {float(impedance):.0f} Ω" if impedance else "",
            )
            self._schedule_push(record["id"])
            self._put_weight_state()

    def ingest_record(
        self, payload: dict[str, Any]
    ) -> tuple[dict[str, Any], bool]:
        """接收 PWA 上传的完整记录，按 UUID 幂等入库。

        Args:
            payload: PWA 提交的记录。

        Returns:
            ``(记录, 是否重复)``。
        """
        record, duplicate = self.store.add_synced_record(payload)
        if duplicate:
            logging.info("忽略重复上传记录 %s", record["id"])
            return record, True
        impedance = record.get("impedance")
        logging.info(
            "已接收 PWA 记录 %s：%.2f kg%s",
            record["id"],
            float(record["kg"]),
            f"，阻抗 {float(impedance):.0f} Ω" if impedance else "",
        )
        self._put({"type": "weight", **record})
        self._schedule_push(record["id"])
        self._put_weight_state()
        return record, False

    def _schedule_push(self, record_id: str) -> None:
        """延迟推送一条记录，期间如有更新则合并。

        Args:
            record_id: 记录 ID。
        """
        if not self.integrations.enabled or not self.integrations.auto_enabled:
            return
        old = self._push_tasks.pop(record_id, None)
        if old is not None:
            old.cancel()
        self._push_tasks[record_id] = asyncio.create_task(self._push_later(record_id))

    async def _push_later(self, record_id: str) -> None:
        """等待阻抗帧补全后把最新记录推送到外部服务。

        Args:
            record_id: 记录 ID。
        """
        try:
            await asyncio.sleep(PUSH_DELAY_SECONDS)
            record = self.store.get_record(record_id)
            if record is not None:
                await self.integrations.push(record)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001
            logging.exception("推送测量记录时出现异常")
        finally:
            if self._push_tasks.get(record_id) is asyncio.current_task():
                self._push_tasks.pop(record_id, None)

    def _put_weight_state(self) -> None:
        """把成员档案与记录快照放入推送队列。"""
        self._put({"type": "weight_state", **self.store.state()})

    def _notice(self, text: str, level: str = "warn") -> None:
        """向页面推送一条提示。

        Args:
            text: 提示内容。
            level: 提示级别，info / ok / warn / err。
        """
        self._put({"type": "notice", "level": level, "text": text})

    def sync_profile(self, broadcast: bool = True) -> str:
        """把当前生效成员的资料同步给解析器，并返回资料包十六进制。

        Args:
            broadcast: 是否把新资料包推送给已连接的页面。

        Returns:
            下发给秤的资料包（十六进制字符串）。
        """
        profile = self.store.active_profile()
        self.proto.set_profile(profile["height_cm"], profile["age"], profile["sex"])
        packet = self.proto.build_user_info().hex()
        if broadcast:
            self._put({"type": "profile_packet", "hex": packet})
        return packet

    def assign_record(self, record_id: str, user_id: str | None) -> dict[str, Any] | None:
        """把一条测量记录归属到成员，并同步资料与页面状态。

        Args:
            record_id: 记录 ID。
            user_id: 成员 ID；None 表示取消归属。

        Returns:
            更新后的记录；记录或成员不存在时返回 None。
        """
        record = self.store.assign(record_id, user_id)
        if record is None:
            self._notice("记录或成员不存在，归属失败")
            return None
        self.sync_profile()
        self._put_weight_state()
        # 配置了成员过滤时，归属完成后才推送
        if self.integrations.needs_assignment():
            self._schedule_push(record["id"])
        return record

    def _collector_list(self) -> list[dict[str, Any]]:
        """生成当前采集端的摘要列表。

        Returns:
            采集端信息列表。
        """
        now = time.time()
        items = []
        for rec in self.collectors.values():
            last = rec.get("last_frame")
            items.append(
                {
                    "device": rec.get("device") or "AFU",
                    "since": round(rec.get("since") or now * 1000),
                    "lastFrame": round(last * 1000) if last else None,
                }
            )
        return items

    def _collector_event(self) -> dict[str, Any]:
        """构建采集端状态事件。

        Returns:
            可直接广播的字典。
        """
        items = self._collector_list()
        return {
            "type": "ble_state",
            "active": bool(items),
            "count": len(items),
            "collectors": items,
            "ts": round(time.time() * 1000),
        }

    def _collector(self, ws: web.WebSocketResponse) -> dict[str, Any]:
        """取得（必要时创建）某个客户端的采集登记。

        Args:
            ws: 客户端 WebSocket。

        Returns:
            该客户端的采集登记字典。
        """
        rec = self.collectors.get(ws)
        if rec is None:
            rec = {
                "device": "AFU",
                "since": round(time.time() * 1000),
                "last_frame": None,
            }
            self.collectors[ws] = rec
        return rec

    def update_ble_state(self, ws: web.WebSocketResponse, data: dict[str, Any]) -> None:
        """更新浏览器上报的蓝牙连接状态。

        Args:
            ws: 上报状态的客户端。
            data: 指令内容，connected 为真表示已连接。
        """
        if not data.get("connected"):
            if self.collectors.pop(ws, None) is not None:
                self._put(self._collector_event())
            return
        rec = self._collector(ws)
        if data.get("device"):
            rec["device"] = str(data["device"])
        rec["last_frame"] = time.time()
        self._put(self._collector_event())

    def ingest_frame(self, ws: web.WebSocketResponse, data: dict[str, Any]) -> None:
        """接收浏览器转发的原始通知帧并交给协议模块解析。

        Args:
            ws: 转发帧的客户端。
            data: 指令内容，hex 为原始帧的十六进制字符串。
        """
        text = str(data.get("hex") or "").strip()
        if not text:
            return
        try:
            raw = bytes.fromhex(text)
        except ValueError:
            return
        rec = self._collector(ws)
        if not rec.get("last_frame"):
            self._put(self._collector_event())
        if data.get("device"):
            rec["device"] = str(data["device"])
        rec["last_frame"] = time.time()
        self.proto.handle_frame(raw, device_name=str(rec.get("device") or "AFU"))

    def snapshot(self, include_store: bool = False) -> dict[str, Any]:
        """生成当前的状态快照。

        Args:
            include_store: 是否附带成员档案与测量记录（/api/status 调试用）。

        Returns:
            可直接序列化为 JSON 的字典。
        """
        result: dict[str, Any] = {
            "type": "status",
            "ts": round(time.time() * 1000),
            "weight": self.proto.last,
            "profile": dict(self.proto.profile),
            "collectors": self._collector_list(),
            "profilePacket": self.proto.build_user_info().hex(),
            "integrations": self.integrations.target_names(),
        }
        if include_store:
            result["weightStore"] = self.store.state()
        return result

    def hello(self) -> dict[str, Any]:
        """生成 WebSocket 建连时的首包。

        Returns:
            包含最近测量与采集端状态的字典。
        """
        return {
            "type": "hello",
            "ts": round(time.time() * 1000),
            "weight": self.proto.last,
            "collectors": self._collector_list(),
            "integrations": self.integrations.target_names(),
        }

    def _put(self, event: dict[str, Any]) -> None:
        """将事件放入发送队列；队列满时丢弃最旧事件。

        Args:
            event: 待发送的事件。
        """
        try:
            self._events.put_nowait(event)
        except asyncio.QueueFull:
            try:
                self._events.get_nowait()
            except asyncio.QueueEmpty:
                pass
            self._events.put_nowait(event)

    async def _pump(self) -> None:
        """持续从队列取出事件并广播给所有客户端。"""
        while True:
            event = await self._events.get()
            await self._broadcast(event)

    async def _profile_ticker(self) -> None:
        """周期性广播最新资料包（时间戳随时间刷新）。"""
        while True:
            await asyncio.sleep(PROFILE_RESEND_SECONDS)
            if self.clients:
                self._put(
                    {
                        "type": "profile_packet",
                        "hex": self.proto.build_user_info().hex(),
                    }
                )

    async def _broadcast(self, event: dict[str, Any]) -> None:
        """向所有 WebSocket 客户端发送事件。

        Args:
            event: 事件字典。
        """
        if not self.clients:
            return
        text = json.dumps(event, ensure_ascii=False)
        stale: list[web.WebSocketResponse] = []
        for ws in list(self.clients):
            try:
                await ws.send_str(text)
            except Exception:
                stale.append(ws)
        for ws in stale:
            self.clients.discard(ws)
            self.collectors.pop(ws, None)


async def manifest_handler(request: web.Request) -> web.FileResponse:
    """返回 PWA manifest。"""
    return web.FileResponse(
        WEB_DIR / "manifest.json",
        headers={
            "Cache-Control": "no-cache",
            "Content-Type": "application/manifest+json",
        },
    )


async def service_worker_handler(request: web.Request) -> web.FileResponse:
    """返回 Service Worker 脚本，允许其控制根路径。"""
    return web.FileResponse(
        WEB_DIR / "sw.js",
        headers={
            "Cache-Control": "no-cache",
            "Content-Type": "application/javascript; charset=utf-8",
            "Service-Worker-Allowed": "/",
        },
    )


async def icon_handler(request: web.Request) -> web.FileResponse:
    """返回 PWA 图标。"""
    name = request.match_info.get("name", "")
    if name not in {"icon-192.png", "icon-512.png"}:
        raise web.HTTPNotFound()
    return web.FileResponse(
        WEB_DIR / "icons" / name,
        headers={"Cache-Control": "public, max-age=86400"},
    )


async def index_handler(request: web.Request) -> web.FileResponse:
    """返回仪表盘页面。

    Args:
        request: HTTP 请求。

    Returns:
        首页文件响应。
    """
    return web.FileResponse(
        WEB_DIR / "index.html", headers={"Cache-Control": "no-cache"}
    )


async def status_handler(request: web.Request) -> web.Response:
    """返回当前状态的 JSON 快照，便于调试。

    Args:
        request: HTTP 请求。

    Returns:
        JSON 响应。
    """
    hub: ScaleHub = request.app["hub"]
    return _api_json(hub.snapshot(include_store=True))


def _api_json(data: Any, status: int = 200) -> web.Response:
    """构造带 CORS 头的 JSON 响应。

    Args:
        data: 可序列化内容。
        status: HTTP 状态码。

    Returns:
        JSON 响应。
    """
    return web.json_response(data, status=status, headers=CORS_HEADERS)


def _int_param(request: web.Request, name: str) -> int | None:
    """读取整型查询参数。

    Args:
        request: HTTP 请求。
        name: 参数名。

    Returns:
        整数值；缺失或非法时返回 None。
    """
    raw = request.query.get(name)
    if raw is None or raw == "":
        return None
    try:
        return int(float(raw))
    except (TypeError, ValueError):
        return None


async def records_handler(request: web.Request) -> web.Response:
    """按条件返回测量记录，供其他应用调用。

    查询参数：limit（默认 100，最大 1000）、user_id、since、until（毫秒时间戳）。

    Args:
        request: HTTP 请求。

    Returns:
        记录列表 JSON。
    """
    hub: ScaleHub = request.app["hub"]
    records = hub.store.list_records(
        limit=_int_param(request, "limit") or 100,
        user_id=request.query.get("user_id") or None,
        since=_int_param(request, "since"),
        until=_int_param(request, "until"),
    )
    return _api_json({"type": "records", "count": len(records), "records": records})


async def users_handler(request: web.Request) -> web.Response:
    """返回成员档案与各自记录数。

    Args:
        request: HTTP 请求。

    Returns:
        成员列表 JSON。
    """
    hub: ScaleHub = request.app["hub"]
    users = hub.store.list_users()
    return _api_json({"type": "users", "count": len(users), "users": users})


async def latest_handler(request: web.Request) -> web.Response:
    """返回最近一条测量记录。

    Args:
        request: HTTP 请求。

    Returns:
        含 record 字段的 JSON；没有记录时为 None。
    """
    hub: ScaleHub = request.app["hub"]
    records = hub.store.list_records(
        limit=1, user_id=request.query.get("user_id") or None
    )
    return _api_json({"type": "latest", "record": records[0] if records else None})


async def export_handler(request: web.Request) -> web.Response:
    """导出全部成员与记录，便于备份或对接其他应用。

    Args:
        request: HTTP 请求。

    Returns:
        含 users / records 的 JSON。
    """
    hub: ScaleHub = request.app["hub"]
    users = hub.store.list_users()
    records = hub.store.list_records(limit=1000)
    return _api_json(
        {
            "type": "export",
            "exportedAt": round(time.time() * 1000),
            "users": users,
            "records": records,
        }
    )


async def weight_ingest_handler(request: web.Request) -> web.Response:
    """接收 PWA 的单条完整测量记录，按 UUID 去重。

    Args:
        request: HTTP 请求。

    Returns:
        入库结果；重复记录返回 duplicate=True。
    """
    hub: ScaleHub = request.app["hub"]
    try:
        payload = await request.json()
    except (ValueError, TypeError):
        return _api_json({"ok": False, "error": "请求体必须是 JSON"}, status=400)
    if not isinstance(payload, dict):
        return _api_json({"ok": False, "error": "请求体必须是对象"}, status=400)
    try:
        record, duplicate = hub.ingest_record(payload)
    except ValueError as error:
        return _api_json({"ok": False, "error": str(error)}, status=400)
    return _api_json({"ok": True, "duplicate": duplicate, "record": record})


async def push_record_handler(request: web.Request) -> web.Response:
    """手动把指定记录上传到外部服务。

    请求体：``{"targets": ["intervals", "sparkyfitness"]}``；
    省略 targets 时上传到全部已启用目标。

    Args:
        request: HTTP 请求。

    Returns:
        每个目标的结果 JSON。
    """
    hub: ScaleHub = request.app["hub"]
    record = hub.store.get_record(request.match_info.get("record_id"))
    if record is None:
        return _api_json({"ok": False, "error": "记录不存在"}, status=404)
    try:
        payload = await request.json()
    except (ValueError, TypeError):
        payload = {}
    targets = payload.get("targets") if isinstance(payload, dict) else None
    if targets is not None:
        if not isinstance(targets, list):
            return _api_json({"ok": False, "error": "targets 必须是数组"}, status=400)
        targets = [str(item) for item in targets if str(item).strip()]
        if not targets:
            return _api_json(
                {"ok": False, "error": "请选择至少一个上传目标"}, status=400
            )
    available = hub.integrations.target_names()
    if not available:
        return _api_json(
            {"ok": False, "error": "未配置上传目标，请检查 config.local.json"},
            status=400,
        )
    if targets is None:
        targets = available
    results = await hub.integrations.push(record, targets)
    ok = any(item.get("ok") for item in results.values())
    return _api_json(
        {"ok": ok, "record_id": record["id"], "results": results},
        status=200 if ok else 502,
    )


async def options_handler(request: web.Request) -> web.Response:
    """处理 CORS 预检请求。

    Args:
        request: HTTP 请求。

    Returns:
        空响应。
    """
    return web.Response(status=204, headers=CORS_HEADERS)


def _parse_user_fields(data: dict[str, Any]) -> dict[str, Any] | None:
    """校验成员资料字段。

    Args:
        data: WebSocket 指令内容。

    Returns:
        规范化后的成员字段；校验失败时返回 None。
    """
    try:
        height = int(data.get("height_cm", 0))
        age = int(data.get("age", 0))
    except (TypeError, ValueError):
        return None
    name = str(data.get("name", "")).strip()[:12]
    if not name or not 100 <= height <= 230 or not 10 <= age <= 100:
        return None
    sex = "female" if str(data.get("sex", "male")).lower() == "female" else "male"
    return {"name": name, "height_cm": height, "age": age, "sex": sex}


async def websocket_handler(request: web.Request) -> web.WebSocketResponse:
    """处理 WebSocket 连接：推送状态、接收蓝牙帧与档案指令。

    Args:
        request: WebSocket 升级请求。

    Returns:
        已关闭的 WebSocket 响应。
    """
    hub: ScaleHub = request.app["hub"]
    ws = web.WebSocketResponse(heartbeat=30)
    await ws.prepare(request)
    hub.clients.add(ws)
    try:
        await ws.send_str(json.dumps(hub.hello(), ensure_ascii=False))
        await ws.send_str(
            json.dumps(
                {
                    "type": "profile_packet",
                    "hex": hub.proto.build_user_info().hex(),
                },
                ensure_ascii=False,
            )
        )
        await ws.send_str(
            json.dumps(
                {"type": "weight_state", **hub.store.state()}, ensure_ascii=False
            )
        )
        async for msg in ws:
            if msg.type != WSMsgType.TEXT:
                continue
            try:
                data = json.loads(msg.data)
            except json.JSONDecodeError:
                continue
            action = data.get("type")
            if action == "ble_frame":
                hub.ingest_frame(ws, data)
            elif action == "ble_state":
                hub.update_ble_state(ws, data)
            elif action == "get_profile_packet":
                await ws.send_str(
                    json.dumps(
                        {
                            "type": "profile_packet",
                            "hex": hub.proto.build_user_info().hex(),
                        },
                        ensure_ascii=False,
                    )
                )
            elif action == "add_user":
                fields = _parse_user_fields(data)
                if fields is None:
                    hub._notice(
                        "成员资料无效：姓名必填，身高 100–230 cm，年龄 10–100 岁"
                    )
                    continue
                hub.store.add_user(**fields)
                hub.sync_profile()
                hub._put_weight_state()
                hub._notice("成员已新增", "ok")
            elif action == "update_user":
                user_id = str(data.get("id") or "")
                fields = _parse_user_fields(data)
                if not user_id or fields is None:
                    hub._notice("成员资料无效，请检查姓名、身高与年龄")
                    continue
                if hub.store.update_user(user_id, **fields) is None:
                    hub._notice("成员不存在，更新失败")
                    continue
                hub.sync_profile()
                hub._put_weight_state()
                hub._notice("成员资料已更新，名下记录体成分已重算", "ok")
            elif action == "delete_user":
                user_id = str(data.get("id") or "")
                ok, reason = hub.store.delete_user(user_id)
                if not ok:
                    hub._notice(reason)
                    continue
                hub.sync_profile()
                hub._put_weight_state()
                hub._notice("成员已删除", "ok")
            elif action == "assign_record":
                hub.assign_record(
                    str(data.get("record_id") or ""),
                    str(data.get("user_id") or "") or None,
                )
            elif action == "delete_record":
                record_id = str(data.get("record_id") or "")
                if hub.store.delete_record(record_id):
                    hub._put_weight_state()
                    hub._notice("记录已删除", "ok")
                else:
                    hub._notice("记录不存在，删除失败")
            elif action == "ping":
                await ws.send_str(
                    json.dumps(
                        {"type": "pong", "ts": round(time.time() * 1000)},
                        ensure_ascii=False,
                    )
                )
    finally:
        hub.clients.discard(ws)
        if hub.collectors.pop(ws, None) is not None:
            hub._put(hub._collector_event())
    return ws


def make_auth_middleware(token: str) -> Any:
    """创建可选的访问令牌中间件。

    Args:
        token: 访问令牌明文。

    Returns:
        可注册到 aiohttp 的中间件函数。
    """

    @web.middleware
    async def auth_middleware(
        request: web.Request, handler: Any
    ) -> web.StreamResponse:
        """校验访问令牌，首次带 token 打开页面时写入 Cookie。"""
        if request.method == "OPTIONS":
            return await handler(request)
        supplied = request.query.get("token") or request.cookies.get(TOKEN_COOKIE)
        if supplied != token:
            raise web.HTTPUnauthorized(
                text="需要访问令牌，请使用 /?token=你的令牌 打开页面"
            )
        response = await handler(request)
        if request.path == "/" and request.query.get("token"):
            response.set_cookie(TOKEN_COOKIE, token, httponly=True, samesite="Lax")
        return response

    return auth_middleware


async def _on_startup(app: web.Application) -> None:
    """应用启动钩子：启动推送任务。

    Args:
        app: aiohttp 应用。
    """
    await app["hub"].start()


async def _on_shutdown(app: web.Application) -> None:
    """应用关闭钩子：释放后台任务。

    Args:
        app: aiohttp 应用。
    """
    await app["hub"].stop()


def build_app(hub: ScaleHub, token: str = "") -> web.Application:
    """构建 aiohttp 应用。

    Args:
        hub: 体重秤集线器。
        token: 可选的访问令牌。

    Returns:
        配置完成的应用实例。
    """
    app = web.Application()
    app["hub"] = hub
    app.router.add_get("/", index_handler)
    app.router.add_get("/manifest.json", manifest_handler)
    app.router.add_get("/sw.js", service_worker_handler)
    app.router.add_get("/icons/{name}", icon_handler)
    app.router.add_get("/api/status", status_handler)
    app.router.add_get("/api/records", records_handler)
    app.router.add_get("/api/users", users_handler)
    app.router.add_get("/api/latest", latest_handler)
    app.router.add_get("/api/export", export_handler)
    app.router.add_post("/api/weight", weight_ingest_handler)
    app.router.add_post("/api/records/{record_id}/push", push_record_handler)
    app.router.add_route("OPTIONS", "/api/{tail:.*}", options_handler)
    app.router.add_get("/ws", websocket_handler)
    app.router.add_static("/static", WEB_DIR, show_index=False)
    app.on_startup.append(_on_startup)
    app.on_shutdown.append(_on_shutdown)
    if token:
        app.middlewares.append(make_auth_middleware(token))
    return app


def _lan_urls(port: int) -> list[str]:
    """列出本机可访问的服务地址。

    Args:
        port: 监听端口。

    Returns:
        去重后的 URL 列表。
    """
    urls = [f"http://127.0.0.1:{port}"]
    try:
        infos = socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)
    except OSError:
        return urls
    for info in infos:
        ip = str(info[4][0])
        if ip.startswith("127.") or ip.startswith("169.254."):
            continue
        url = f"http://{ip}:{port}"
        if url not in urls:
            urls.append(url)
    return urls


def parse_args() -> argparse.Namespace:
    """解析命令行参数。

    Returns:
        解析结果。
    """
    parser = argparse.ArgumentParser(description="蚂蚁阿福体重秤 Web 服务")
    parser.add_argument("--host", default="0.0.0.0", help="监听地址，默认 0.0.0.0")
    parser.add_argument("--port", type=int, default=8765, help="监听端口，默认 8765")
    parser.add_argument(
        "--token",
        default="",
        help="可选的访问令牌；设置后局域网访问需带 ?token=令牌",
    )
    parser.add_argument(
        "--scale-height",
        type=int,
        default=173,
        help="首个成员的身高（厘米），默认 173",
    )
    parser.add_argument(
        "--scale-age",
        type=int,
        default=25,
        help="首个成员的年龄（岁），默认 25",
    )
    parser.add_argument(
        "--scale-sex",
        choices=("male", "female"),
        default="male",
        help="首个成员的性别，默认 male",
    )
    parser.add_argument(
        "--db",
        default=str(DB_PATH),
        help="SQLite 数据库文件路径",
    )
    parser.add_argument(
        "--json",
        default=str(JSON_PATH),
        help="旧 JSON 文件路径（首次运行时迁移）",
    )
    parser.add_argument(
        "--config",
        default=str(CONFIG_PATH),
        help="外部推送配置文件路径，默认 config.local.json",
    )
    return parser.parse_args()


def main() -> None:
    """程序入口：启动 Web 服务。"""
    args = parse_args()
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
        datefmt="%H:%M:%S",
    )
    hub = ScaleHub(
        default_height_cm=args.scale_height,
        default_age=args.scale_age,
        default_sex=args.scale_sex,
        db_path=args.db,
        json_path=args.json,
        config_path=args.config,
    )
    app = build_app(hub, token=args.token)
    logging.info("数据库：%s", Path(args.db).resolve())
    logging.info("推送配置：%s", Path(args.config).resolve())
    logging.info("访问地址：")
    for url in _lan_urls(args.port):
        logging.info("  %s", url)
    logging.info("蓝牙采集由浏览器 Web Bluetooth 完成，请使用 HTTPS 地址打开页面。")
    if args.token:
        logging.info("已启用访问令牌，请在地址后追加 ?token=%s", args.token)
    web.run_app(app, host=args.host, port=args.port)


if __name__ == "__main__":
    main()
