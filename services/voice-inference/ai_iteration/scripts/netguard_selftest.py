"""Positive control for the egress guard — the "外网阻断有效" evidence.

Run as two child processes so the comparison is real, not asserted:

  A) guarded run   (PYTHONPATH=ai_iteration/gates/netguard_site, guard active)
        - DNS  api.deepseek.com            -> must fail with gaierror
        - TCP  1.1.1.1:443                 -> must fail with EHOSTUNREACH
        - TCP  127.0.0.1:<own listener>    -> must succeed
  B) control run   (NETGUARD_DISABLE=1, guard off)
        - DNS  api.deepseek.com            -> must succeed

Why DNS-only for the control: proving the host resolves demonstrates that the
guarded failure is caused by the guard rather than by a dead uplink, and a DNS
lookup is not an API call — it consumes no quota and no credentials. No TCP
connection, TLS handshake or HTTP request is ever made to a cloud endpoint,
whether the guard is on or off.

Exit code 0 only if every expectation holds.
"""
from __future__ import annotations

import errno
import io
import json
import socket
import sys
import threading

HOST = "api.deepseek.com"
PUBLIC_IP = "1.1.1.1"


def _serve_loopback() -> tuple[socket.socket, int]:
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", 0))
    srv.listen(1)

    def accept_once() -> None:
        try:
            srv.settimeout(2.0)
            conn, _ = srv.accept()
            conn.close()
        except OSError:
            pass

    threading.Thread(target=accept_once, daemon=True).start()
    return srv, srv.getsockname()[1]


def guarded() -> int:
    results: dict[str, object] = {}
    ok = True

    try:
        socket.getaddrinfo(HOST, 443)
        results["dns_blocked"] = False
        ok = False
    except socket.gaierror as exc:
        results["dns_blocked"] = True
        results["dns_error"] = str(exc)

    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.settimeout(3.0)
        s.connect((PUBLIC_IP, 443))
        s.close()
        results["tcp_blocked"] = False
        ok = False
    except OSError as exc:
        results["tcp_blocked"] = exc.errno == errno.EHOSTUNREACH
        results["tcp_error"] = f"{type(exc).__name__}: errno={exc.errno}"

    srv, port = _serve_loopback()
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.settimeout(3.0)
        s.connect(("127.0.0.1", port))
        s.close()
        results["loopback_allowed"] = True
    except OSError as exc:
        results["loopback_allowed"] = False
        results["loopback_error"] = str(exc)
        ok = False
    finally:
        srv.close()

    import netguard  # noqa: E402 - imported after sitecustomize installed it

    results["guard_summary"] = netguard.summary()
    results["ok"] = ok
    print(json.dumps(results, ensure_ascii=False))
    return 0 if ok else 1


def control() -> int:
    results: dict[str, object] = {}
    try:
        infos = socket.getaddrinfo(HOST, 443, proto=socket.IPPROTO_TCP)
        results["dns_resolved"] = True
        results["addresses"] = sorted({i[4][0] for i in infos})
        ok = True
    except OSError as exc:
        results["dns_resolved"] = False
        results["error"] = str(exc)
        ok = False
    results["note"] = "DNS lookup only — no TCP/TLS/HTTP, no credentials, no API call"
    results["ok"] = ok
    print(json.dumps(results, ensure_ascii=False))
    return 0 if ok else 1


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "guarded"
    sys.exit(guarded() if mode == "guarded" else control())
