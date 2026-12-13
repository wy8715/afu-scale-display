#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把测量记录推送到外部健康服务。

支持：
- Intervals.icu：PUT /api/v1/athlete/{athlete_id}/wellness/{date}
- SparkyFitness：POST /api/health-data

配置从仓库根目录的 ``config.local.json`` 读取（已被 .gitignore 忽略），
格式见 ``config.example.json``。密钥只保存在本地文件，不会写入代码或日志。
"""

from __future__ import annotations

import json
import logging
import os
import ssl
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import quote

import aiohttp

# 请求超时时间（秒）
TIMEOUT_SECONDS = 12

# SparkyFitness /api/health-data 支持的推送指标：
# 键为记录中的字段，值为（写入 SparkyFitness 的 type 名称, 小数位）
SPARKY_METRICS: dict[str, tuple[str, int]] = {
    "weight": ("weight", 2),
    "body_fat": ("body fat", 1),
    "muscle": ("muscle", 2),
    "bone": ("bone", 2),
    "bmr": ("bmr", 0),
}
DEFAULT_SPARKY_METRICS = list(SPARKY_METRICS)

# 敏感项优先从环境变量读取，避免把密钥写进配置文件或代码
ENV_KEYS: dict[str, dict[str, str]] = {
    "intervals": {
        "api_key": "AFU_INTERVALS_API_KEY",
        "athlete_id": "AFU_INTERVALS_ATHLETE_ID",
        "base_url": "AFU_INTERVALS_BASE_URL",
    },
    "sparkyfitness": {
        "api_key": "AFU_SPARKY_API_KEY",
        "base_url": "AFU_SPARKY_BASE_URL",
        "verify_ssl": "AFU_SPARKY_VERIFY_SSL",
    },
}


def _env_bool(value: str) -> bool:
    """把环境变量字符串解析为布尔值。

    Args:
        value: 环境变量值。

    Returns:
        除 0 / false / no / off 外均为 True。
    """
    return value.strip().lower() not in ("", "0", "false", "no", "off")


def _apply_env(config: dict[str, Any]) -> dict[str, Any]:
    """用环境变量覆盖配置中的敏感项。

    Args:
        config: 从配置文件读取的配置。

    Returns:
        覆盖后的配置（原地修改并返回）。
    """
    for target, mapping in ENV_KEYS.items():
        section = config.get(target)
        if not isinstance(section, dict):
            section = {}
            config[target] = section
        for key, env_name in mapping.items():
            raw = os.environ.get(env_name)
            if raw is None or raw == "":
                continue
            section[key] = _env_bool(raw) if key == "verify_ssl" else raw
    return config


def load_config(path: str | Path) -> dict[str, Any]:
    """读取推送配置文件，并应用环境变量覆盖。

    Args:
        path: 配置文件路径；不存在时仅使用环境变量。

    Returns:
        配置字典。
    """
    config_path = Path(path)
    data: dict[str, Any] = {}
    if config_path.exists():
        try:
            parsed = json.loads(config_path.read_text("utf-8"))
            if isinstance(parsed, dict):
                data = parsed
        except (OSError, json.JSONDecodeError):
            logging.exception("读取推送配置失败：%s", config_path)
    return _apply_env(data)


def _number(value: Any) -> float | None:
    """把值转换为浮点数。

    Args:
        value: 任意值。

    Returns:
        浮点数；无法转换时返回 None。
    """
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if number == number else None  # 过滤 NaN


class Integrations:
    """按配置把测量记录推送到 Intervals.icu 与 SparkyFitness。"""

    def __init__(self, config: dict[str, Any] | None = None) -> None:
        """初始化推送器。

        Args:
            config: 配置字典。
        """
        self.config = config or {}
        self._session: aiohttp.ClientSession | None = None
        self._ssl_contexts: dict[str, ssl.SSLContext] = {}

    def _targets(self) -> list[tuple[str, dict[str, Any]]]:
        """列出已启用且配置完整的推送目标。

        Returns:
            (名称, 配置) 列表。
        """
        targets: list[tuple[str, dict[str, Any]]] = []
        intervals = self.config.get("intervals") or {}
        if (
            intervals.get("enabled")
            and intervals.get("api_key")
            and intervals.get("athlete_id")
        ):
            targets.append(("intervals", intervals))
        sparky = self.config.get("sparkyfitness") or {}
        if sparky.get("enabled") and sparky.get("api_key") and sparky.get("base_url"):
            targets.append(("sparkyfitness", sparky))
        return targets

    @property
    def enabled(self) -> bool:
        """是否有可用的推送目标。"""
        return bool(self._targets())

    @property
    def auto_enabled(self) -> bool:
        """是否允许测量后自动推送；默认关闭，只能在配置中显式开启。"""
        return bool(self.config.get("auto_push", False))

    def target_names(self) -> list[str]:
        """返回已启用的推送目标名称。

        Returns:
            目标名称列表。
        """
        return [name for name, _ in self._targets()]

    def needs_assignment(self) -> bool:
        """是否有目标要求记录已归属到指定成员。"""
        return any((cfg.get("user_name") or "").strip() for _, cfg in self._targets())

    def _ssl_for(self, cfg: dict[str, Any]) -> bool | ssl.SSLContext | None:
        """返回该目标的 TLS 校验设置。

        自建服务（如 SparkyFitness）常用内网自签证书，可在配置中处理：
        - ``"verify_ssl": false``：跳过证书校验，仅用于可信内网；
        - ``"ca_file": "/path/root.crt"``：改用指定根证书校验。

        Args:
            cfg: 目标配置。

        Returns:
            传给 aiohttp 的 ``ssl`` 参数；None 表示使用默认校验。
        """
        if cfg.get("verify_ssl") is False:
            return False
        ca_file = str(cfg.get("ca_file") or "").strip()
        if not ca_file:
            return None
        context = self._ssl_contexts.get(ca_file)
        if context is None:
            context = ssl.create_default_context(cafile=ca_file)
            self._ssl_contexts[ca_file] = context
        return context

    async def start(self) -> None:
        """创建复用的 HTTP 会话。"""
        if self._targets() and self._session is None:
            timeout = aiohttp.ClientTimeout(total=TIMEOUT_SECONDS)
            self._session = aiohttp.ClientSession(timeout=timeout)
        names = [name for name, _ in self._targets()]
        if names:
            logging.info("外部推送已启用：%s", "、".join(names))

    async def close(self) -> None:
        """关闭 HTTP 会话。"""
        if self._session is not None:
            await self._session.close()
            self._session = None

    @staticmethod
    def _allowed(record: dict[str, Any], cfg: dict[str, Any]) -> bool:
        """判断记录是否应推送到该目标。

        Args:
            record: 测量记录。
            cfg: 目标配置。

        Returns:
            配置未限制成员，或记录已归属到该成员时为 True。
        """
        wanted = (cfg.get("user_name") or "").strip()
        return not wanted or record.get("user_name") == wanted

    async def push(
        self,
        record: dict[str, Any],
        targets: list[str] | None = None,
    ) -> dict[str, dict[str, Any]]:
        """把一条记录推送到指定（默认全部）目标。

        Args:
            record: 已保存的测量记录。
            targets: 目标名称列表；None 表示全部已启用目标。

        Returns:
            每个目标的执行结果：``{"ok": bool, "message": str}``。
        """
        results: dict[str, dict[str, Any]] = {}
        available = {name: cfg for name, cfg in self._targets()}
        if targets is None:
            targets = list(available)
        else:
            targets = list(dict.fromkeys(targets))
        if not available:
            return results
        if self._session is None:
            await self.start()
        if self._session is None:
            return results
        for name in targets:
            cfg = available.get(name)
            if cfg is None:
                results[name] = {"ok": False, "message": "该目标未启用或配置不完整"}
                continue
            if not self._allowed(record, cfg):
                results[name] = {"ok": False, "message": "该记录未归属到配置的成员"}
                continue
            try:
                if name == "intervals":
                    await self._push_intervals(record, cfg)
                elif name == "sparkyfitness":
                    await self._push_sparkyfitness(record, cfg)
                else:
                    results[name] = {"ok": False, "message": "未知目标"}
                    continue
                results[name] = {"ok": True, "message": "已上传"}
            except Exception as error:  # noqa: BLE001
                message = str(error) or error.__class__.__name__
                results[name] = {"ok": False, "message": message}
                logging.warning("推送 %s 失败：%s", name, message)
        return results

    async def _push_intervals(
        self, record: dict[str, Any], cfg: dict[str, Any]
    ) -> None:
        """推送到 Intervals.icu 的 wellness 数据。

        Args:
            record: 测量记录。
            cfg: Intervals.icu 配置。
        """
        weight = _number(record.get("kg"))
        if weight is None or self._session is None:
            return
        moment = self._moment(record)
        payload: dict[str, Any] = {"weight": round(weight, 2)}
        body_fat = _number((record.get("body") or {}).get("body_fat"))
        if body_fat is not None:
            payload["bodyFat"] = round(body_fat, 1)
        athlete = quote(str(cfg["athlete_id"]), safe="")
        base = str(cfg.get("base_url") or "https://intervals.icu").rstrip("/")
        url = f"{base}/api/v1/athlete/{athlete}/wellness/{moment:%Y-%m-%d}"
        async with self._session.put(
            url,
            json=payload,
            auth=aiohttp.BasicAuth("API_KEY", str(cfg["api_key"])),
            ssl=self._ssl_for(cfg),
        ) as response:
            await self._log_result("Intervals.icu", response)

    @staticmethod
    def _sparky_metric_keys(cfg: dict[str, Any]) -> list[str]:
        """解析 SparkyFitness 要推送的指标。

        Args:
            cfg: SparkyFitness 配置。

        Returns:
            指标键列表。
        """
        raw = cfg.get("metrics")
        if isinstance(raw, list):
            keys = [str(key) for key in raw if key in SPARKY_METRICS]
            return keys or ["weight"]
        keys = list(DEFAULT_SPARKY_METRICS)
        if cfg.get("push_body_fat") is False and "body_fat" in keys:
            keys.remove("body_fat")
        return keys

    @staticmethod
    def _metric_value(record: dict[str, Any], key: str) -> float | None:
        """读取记录中的指标值。

        Args:
            record: 测量记录。
            key: 指标键。

        Returns:
            数值；缺失时返回 None。
        """
        if key == "weight":
            return _number(record.get("kg"))
        return _number((record.get("body") or {}).get(key))

    async def _push_sparkyfitness(
        self, record: dict[str, Any], cfg: dict[str, Any]
    ) -> None:
        """推送到 SparkyFitness 的 health-data 接口。

        官方接口允许 `type` 为 weight 或自定义测量名（首次写入会自动创建分类），
        因此体重、体脂、肌肉、骨量、BMR 都通过同一接口提交。

        Args:
            record: 测量记录。
            cfg: SparkyFitness 配置。
        """
        if self._session is None:
            return
        moment = self._moment(record)
        date = moment.strftime("%Y-%m-%d")
        timestamp = moment.isoformat(timespec="seconds")
        names = cfg.get("type_names")
        if not isinstance(names, dict):
            names = {}
        entries: list[dict[str, Any]] = []
        for key in self._sparky_metric_keys(cfg):
            value = self._metric_value(record, key)
            if value is None:
                continue
            default_name, decimals = SPARKY_METRICS[key]
            number = int(round(value)) if decimals == 0 else round(value, decimals)
            entries.append(
                {
                    "value": number,
                    "type": str(names.get(key) or default_name),
                    "date": date,
                    "timestamp": timestamp,
                }
            )
        if not entries:
            return
        url = str(cfg["base_url"]).rstrip("/") + "/api/health-data"
        headers = {"Authorization": f"Bearer {cfg['api_key']}"}
        async with self._session.post(
            url, json=entries, headers=headers, ssl=self._ssl_for(cfg)
        ) as response:
            await self._log_result("SparkyFitness", response)

    @staticmethod
    def _moment(record: dict[str, Any]) -> datetime:
        """把记录时间转换为本地时间。

        Args:
            record: 测量记录。

        Returns:
            带时区的本地 datetime。
        """
        ts = record.get("ts")
        if not ts:
            return datetime.now().astimezone()
        return datetime.fromtimestamp(float(ts) / 1000).astimezone()

    @staticmethod
    async def _log_result(name: str, response: aiohttp.ClientResponse) -> None:
        """记录推送结果。

        Args:
            name: 目标名称。
            response: HTTP 响应。
        """
        if 200 <= response.status < 300:
            logging.info("已推送到 %s：HTTP %s", name, response.status)
            return
        text = await response.text()
        raise RuntimeError(f"HTTP {response.status} {text[:160]}")
