"""Pytest 全局测试环境隔离配置：避免开发机本地 .env 运行配置污染离线单元测试。"""

from __future__ import annotations

import os
from typing import Any

import pytest

from app.config import Settings


@pytest.fixture(autouse=True)
def _isolate_local_dotenv(monkeypatch: pytest.MonkeyPatch) -> None:
    """在单元测试中默认跳过加载工作目录下的 .env，除非显式传 _env_file 或开启 RP_PYTEST_LOAD_DOTENV=1。"""
    if os.environ.get("RP_PYTEST_LOAD_DOTENV") == "1":
        return

    orig_init = Settings.__init__

    def _isolated_init(self: Settings, *args: Any, **kwargs: Any) -> None:
        kwargs.setdefault("_env_file", None)
        orig_init(self, *args, **kwargs)

    monkeypatch.setattr(Settings, "__init__", _isolated_init)
