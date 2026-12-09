# -*- coding: utf-8 -*-
"""蚂蚁阿福体重秤模块。

对外暴露帧协议解析器与体成分计算入口，便于上层服务按需引入：

    from weight import ScaleProtocol
"""

from .body_composition import calculate
from .scale_protocol import ScaleProtocol

__all__ = ["ScaleProtocol", "calculate"]
