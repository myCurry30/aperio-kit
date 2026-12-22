"""密码哈希、访问令牌、密钥加密（AI API Key 使用 Fernet）。"""
from __future__ import annotations

import base64
import hashlib
import hmac
import os
import secrets

from . import config

PBKDF2_ITERATIONS = 200_000
_SALT_BYTES = 16


def hash_password(password: str) -> str:
    salt = os.urandom(_SALT_BYTES)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PBKDF2_ITERATIONS)
    return "pbkdf2_sha256${}${}${}".format(PBKDF2_ITERATIONS, salt.hex(), dk.hex())


def verify_password(password: str, stored: str) -> bool:
    try:
        algo, iters, salt_hex, hash_hex = stored.split("$", 3)
        if algo != "pbkdf2_sha256":
            return False
        salt = bytes.fromhex(salt_hex)
        dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, int(iters))
        return hmac.compare_digest(dk.hex(), hash_hex)
    except Exception:
        return False


def new_token() -> tuple[str, str, str]:
    """返回 (明文令牌, sha256 哈希, 展示用前缀)。"""
    token = secrets.token_urlsafe(32)
    return token, hash_token(token), token[:10]


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def mask_secret(value: str) -> str:
    if not value:
        return ""
    if len(value) <= 6:
        return "*" * len(value)
    return value[:3] + "*" * (len(value) - 6) + value[-3:]


# ---------------------------------------------------------------------------
# Fernet 加密（AI API Key 落库前加密；密钥文件与数据库同目录）
# ---------------------------------------------------------------------------
_fernet_cache: dict[str, object] = {}


def _load_key() -> bytes:
    path = config.secret_path()
    if path.exists():
        try:
            key = path.read_bytes().strip()
            if key:
                return key
        except OSError:
            pass
    path.parent.mkdir(parents=True, exist_ok=True)
    key = _fernet_new_key()
    path.write_bytes(key)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return key


def _fernet_new_key() -> bytes:
    try:
        from cryptography.fernet import Fernet
    except Exception as exc:  # pragma: no cover
        raise RuntimeError("缺少 cryptography 依赖，无法加密保存 API Key，请先 pip install cryptography") from exc
    return Fernet.generate_key()


def _fernet():
    path = str(config.secret_path())
    f = _fernet_cache.get(path)
    if f is None:
        from cryptography.fernet import Fernet
        f = Fernet(_load_key())
        _fernet_cache[path] = f
    return f


def encrypt_secret(plain: str) -> str:
    if not plain:
        return ""
    from cryptography.fernet import Fernet  # noqa: F401
    return _fernet().encrypt(plain.encode("utf-8")).decode("ascii")


def decrypt_secret(enc: str) -> str:
    if not enc:
        return ""
    from cryptography.fernet import Fernet  # noqa: F401
    try:
        return _fernet().decrypt(enc.encode("ascii")).decode("utf-8")
    except Exception:
        return ""


def b64_key_preview() -> str:  # 调试用，不暴露密钥
    try:
        return base64.b64encode(_load_key())[:6].decode("ascii") + "…"
    except Exception:
        return ""
