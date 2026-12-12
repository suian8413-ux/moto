"""Hard network egress guard + independent call accounting.

Why this exists
----------------
The iteration must prove that **zero** paid cloud API calls happen during any
gate run. A mock injected in one place is not proof: a single production client
constructed from `.env` (which holds real Tencent/DeepSeek credentials) would
silently reach the internet. This module blocks egress at the socket layer for
the whole process tree, so "no call happened" is enforced, not hoped for.

What is blocked
--------------
* `socket.socket.connect` / `connect_ex` to any non-loopback address
  -> raises OSError(EHOSTUNREACH) before a SYN is sent
* `socket.getaddrinfo` / `gethostbyname` for any non-local hostname
  -> raises gaierror(EAI_NONAME) so DNS itself cannot leak
* `socket.socket.sendto` to non-loopback (best-effort UDP guard)

What is allowed
--------------
127.0.0.0/8, ::1, "localhost", "0.0.0.0"/"" only for bind-style resolution.

Accounting
----------
Every attempt is appended to `$NETGUARD_LOG` as one JSON line:
  {"t": <iso>, "kind": "connect"|"dns"|"sendto", "target": "...", "allowed": bool}
`summary()` aggregates them. `EgressGuard.summary["external_attempts"]` is the
number of non-loopback attempts (blocked), i.e. the independent cloud-call
counter used by the gate.

Enabling: import and call `install()` before any client is constructed, or set
`PYTHONPATH` to `ai_iteration/gates/netguard_site` so `sitecustomize.py` does it
automatically for every child process.
"""
from __future__ import annotations

import errno
import ipaddress
import json
import os
import socket
import threading
import time
from typing import Any

_LOG_LOCK = threading.Lock()
_LOCAL_HOSTS = {"localhost", "localhost.localdomain", "ip6-localhost", "127.0.0.1", "::1", ""}
_installed = False
_summary: dict[str, Any] = {
    "enabled": False,
    "connect_attempts": 0,
    "dns_attempts": 0,
    "sendto_attempts": 0,
    "external_attempts": 0,
    "blocked": 0,
    "allowed": 0,
    "targets": {},          # target -> count (external only)
    "by_kind": {},          # kind -> {"allowed": n, "blocked": n}
}
_orig_connect = socket.socket.connect
_orig_connect_ex = socket.socket.connect_ex
_orig_getaddrinfo = socket.getaddrinfo
_orig_gethostbyname = socket.gethostbyname
_orig_sendto = socket.socket.sendto


def _log_path() -> str:
    return os.getenv("NETGUARD_LOG", "")


def _record(kind: str, target: str, allowed: bool) -> None:
    s = _summary
    s["enabled"] = True
    s[f"{kind}_attempts"] += 1
    bucket = s["by_kind"].setdefault(kind, {"allowed": 0, "blocked": 0})
    if allowed:
        s["allowed"] += 1
        bucket["allowed"] += 1
    else:
        s["blocked"] += 1
        bucket["blocked"] += 1
        s["external_attempts"] += 1
        s["targets"][target] = s["targets"].get(target, 0) + 1
    path = _log_path()
    if path:
        line = json.dumps({"t": time.strftime("%Y-%m-%dT%H:%M:%S"), "kind": kind,
                           "target": target, "allowed": allowed, "pid": os.getpid()})
        try:
            with _LOG_LOCK:
                with open(path, "a", encoding="utf-8") as fh:
                    fh.write(line + "\n")
        except OSError:
            pass


def _is_local_host(host: str) -> bool:
    if not host:
        return True
    h = host.strip().lower()
    if h in _LOCAL_HOSTS:
        return True
    if h.startswith("[") and h.endswith("]"):
        h = h[1:-1]
    try:
        return ipaddress.ip_address(h).is_loopback
    except ValueError:
        return False


def _addr_target(address: Any) -> str:
    if isinstance(address, tuple) and address:
        return str(address[0])
    return str(address)


def install(*, allow_env_override: bool = False) -> None:
    """Install the guard (idempotent)."""
    global _installed
    if _installed:
        return
    _installed = True
    _summary["enabled"] = True

    def connect(self, address):  # type: ignore[no-untyped-def]
        host = _addr_target(address)
        if not _is_local_host(host):
            _record("connect", host, False)
            raise OSError(errno.EHOSTUNREACH, f"netguard: egress to {host!r} blocked")
        _record("connect", host, True)
        return _orig_connect(self, address)

    def connect_ex(self, address):  # type: ignore[no-untyped-def]
        host = _addr_target(address)
        if not _is_local_host(host):
            _record("connect", host, False)
            return errno.EHOSTUNREACH
        _record("connect", host, True)
        return _orig_connect_ex(self, address)

    def getaddrinfo(host, *args, **kwargs):  # type: ignore[no-untyped-def]
        if host is None or _is_local_host(str(host)):
            _record("dns", str(host), True)
            return _orig_getaddrinfo(host, *args, **kwargs)
        _record("dns", str(host), False)
        raise socket.gaierror(socket.EAI_NONAME, f"netguard: DNS for {host!r} blocked")

    def gethostbyname(host):  # type: ignore[no-untyped-def]
        if _is_local_host(str(host)):
            _record("dns", str(host), True)
            return _orig_gethostbyname(host)
        _record("dns", str(host), False)
        raise socket.gaierror(socket.EAI_NONAME, f"netguard: DNS for {host!r} blocked")

    def sendto(self, data, *args):  # type: ignore[no-untyped-def]
        addr = args[-1] if args else None
        host = _addr_target(addr) if isinstance(addr, tuple) else ""
        if host and not _is_local_host(host):
            _record("sendto", host, False)
            raise OSError(errno.EHOSTUNREACH, f"netguard: udp egress to {host!r} blocked")
        if host:
            _record("sendto", host, True)
        return _orig_sendto(self, data, *args)

    socket.socket.connect = connect            # type: ignore[assignment]
    socket.socket.connect_ex = connect_ex      # type: ignore[assignment]
    socket.getaddrinfo = getaddrinfo           # type: ignore[assignment]
    socket.gethostbyname = gethostbyname       # type: ignore[assignment]
    socket.socket.sendto = sendto              # type: ignore[assignment]


def summary() -> dict[str, Any]:
    return json.loads(json.dumps(_summary))


def reset() -> None:
    for key in ("connect_attempts", "dns_attempts", "sendto_attempts",
                "external_attempts", "blocked", "allowed"):
        _summary[key] = 0
    _summary["targets"] = {}
    _summary["by_kind"] = {}


def socket_table_external() -> list[str]:
    """Independent OS-level check: this process's TCP peers must all be loopback.

    Uses psutil (own-process inspection, no admin needed). Returns a list of
    human-readable entries for any non-loopback peer, empty when clean.
    """
    try:
        import psutil
    except ImportError:
        return ["psutil-missing"]
    proc = psutil.Process()
    bad: list[str] = []
    try:
        conns = proc.net_connections(kind="tcp")
    except Exception as exc:  # noqa: BLE001 - psutil raises AccessDenied on some builds
        return [f"psutil-error:{type(exc).__name__}"]
    for conn in conns:
        for addr in (getattr(conn, "raddr", None), getattr(conn, "laddr", None)):
            if not addr:
                continue
            ip = getattr(addr, "ip", None) or (addr[0] if isinstance(addr, tuple) else None)
            if not ip:
                continue
            if ip in ("0.0.0.0", "::"):
                continue
            try:
                if ipaddress.ip_address(ip).is_loopback:
                    continue
            except ValueError:
                pass
            bad.append(f"{ip}:{getattr(addr, 'port', '?')}")
    return bad
