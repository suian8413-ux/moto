"""Auto-install the egress guard in every child process that imports this.

Put `ai_iteration/gates/netguard_site` on PYTHONPATH; Python imports
`sitecustomize` during startup, so pytest / harness / any subprocess is guarded
before application code runs.

Kill switch: set NETGUARD_DISABLE=1 (used only by the netguard self-test's
positive control, which must prove the *unguarded* path is what the guard stops).
"""
import os
import sys

if os.getenv("NETGUARD_DISABLE", "") != "1":
    # ai_iteration/gates/netguard_site/sitecustomize.py -> ai_iteration/scripts
    _here = os.path.dirname(os.path.abspath(__file__))
    _scripts = os.path.join(os.path.dirname(os.path.dirname(_here)), "scripts")
    if _scripts not in sys.path:
        sys.path.insert(0, _scripts)
    try:
        import netguard

        netguard.install()
        if os.getenv("NETGUARD_DEBUG") == "1":
            print(f"[netguard] installed from {_scripts}", file=sys.stderr)
    except Exception as _exc:  # noqa: BLE001 - never break interpreter startup
        if os.getenv("NETGUARD_DEBUG") == "1":
            print(f"[netguard] install failed ({_scripts}): {_exc!r}", file=sys.stderr)
