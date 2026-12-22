"""路径与常量（支持环境变量覆盖，便于测试与远程部署）。"""
from __future__ import annotations

import os
from pathlib import Path

from . import __version__

VERSION = __version__
SERVER_DIR = Path(__file__).resolve().parent.parent


def data_dir() -> Path:
    env = os.environ.get("APERIO_DATA_DIR", "").strip()
    if env:
        return Path(env)
    return SERVER_DIR / "data"


def db_path() -> Path:
    env = os.environ.get("APERIO_DB_PATH", "").strip()
    if env:
        return Path(env)
    return data_dir() / "aperio.db"


def secret_path() -> Path:
    return db_path().parent / "secret.key"


CORS_ORIGINS = [
    "http://tauri.localhost",
    "https://tauri.localhost",
    "tauri://localhost",
    "http://localhost:8765",
    "http://127.0.0.1:8765",
]
CORS_ORIGIN_REGEX = r"^(https?://(localhost|127\.0\.0\.1)(:\d+)?|https?://tauri\.localhost|tauri://localhost)$"

DEFAULT_SHORTCUT = "Ctrl+Alt+Space"

# AI 服务商默认配置
AI_PROVIDERS = {
    "deepseek": {"name": "DeepSeek", "base_url": "https://api.deepseek.com", "model": "deepseek-chat"},
    "qwen": {"name": "通义千问", "base_url": "https://dashscope.aliyuncs.com/compatible-mode/v1", "model": "qwen-plus"},
    "openai": {"name": "OpenAI", "base_url": "https://api.openai.com/v1", "model": "gpt-4o-mini"},
    "custom": {"name": "自定义", "base_url": "", "model": ""},
}

AI_JOB_RETENTION_DAYS = 90
