"""配置面板专用的 .env 读写与敏感值脱敏。

- read_env_file / write_env_file：逐行保留原文件的注释、空行与未修改项；
- mask_secret：只显示前 4 后 4 位，中间用固定长度掩码，不足 8 位全掩码；
- 敏感值永远不回传明文，前端提交空/掩码值表示「不修改」。
"""
from __future__ import annotations

from pathlib import Path


def read_env_file(path: Path) -> dict[str, str]:
    """读取 .env 为有序键值对（重复键取最后一次，与 _load_dotenv 一致）。"""
    values: dict[str, str] = {}
    if not path.exists():
        return values
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key, value = key.strip(), value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        values[key] = value
    return values


def write_env_file(path: Path, updates: dict[str, str]) -> None:
    """把 updates 合并进 .env：已有键原位替换，新键追加到文件尾部。

    保留原有注释、空行与未修改项的原始顺序。值统一不加引号（本项目解析器
    支持成对引号，但密钥/路径不含空格时无需引号；含 # 或空格时自动加引号）。
    """
    lines = path.read_text(encoding="utf-8").splitlines() if path.exists() else []
    pending = dict(updates)
    out_lines: list[str] = []
    seen: set[str] = set()

    for raw in lines:
        stripped = raw.strip()
        if not stripped or stripped.startswith("#") or "=" not in stripped:
            out_lines.append(raw)
            continue
        key = stripped.split("=", 1)[0].strip()
        if key in pending:
            out_lines.append(f"{key}={_quote(pending.pop(key))}")
            seen.add(key)
        else:
            out_lines.append(raw)

    for key, value in pending.items():
        out_lines.append(f"{key}={_quote(value)}")

    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(out_lines) + "\n", encoding="utf-8")


def _quote(value: str) -> str:
    """值含空格/#/引号时用双引号包裹（解析器支持成对引号）。"""
    if value == "":
        return ""
    if any(ch in value for ch in (" ", "#", '"', "'")):
        escaped = value.replace('"', '\\"')
        return f'"{escaped}"'
    return value


def mask_secret(value: str) -> str:
    """脱敏：前 4 后 4 可见，中间固定 6 个 *；长度 <8 全掩码；空值返回空串。"""
    if not value:
        return ""
    if len(value) < 8:
        return "*" * len(value)
    return f"{value[:4]}{'*' * 6}{value[-4:]}"


def is_masked(value: str) -> bool:
    """判断前端回传的值是否是掩码（含 * 即视为「未修改」）。"""
    return "*" in value
