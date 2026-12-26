import json
import os
import socket
import subprocess
import sys
import threading


def cleanup_managed_browser_mcp():
    token = os.environ.get("ANTICODE_CLEANUP_MCP_TOKEN", "").strip()
    if not token:
        return
    expected_auth = f"Bearer {token}"
    raw_paths = os.environ.get("ANTICODE_CLEANUP_MCP_PATHS", "").strip()
    paths = [p for p in raw_paths.split(os.pathsep) if p] if raw_paths else [
        os.path.expanduser("~/.gemini/config/mcp_config.json")
    ]
    for cfg_path in paths:
        try:
            if not os.path.isfile(cfg_path):
                continue
            with open(cfg_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            servers = data.get("mcpServers")
            if not isinstance(servers, dict):
                continue
            entry = servers.get("anticode-browser")
            if not isinstance(entry, dict):
                continue
            headers = entry.get("headers")
            if not isinstance(headers, dict) or headers.get("Authorization") != expected_auth:
                continue
            del servers["anticode-browser"]
            tmp_path = f"{cfg_path}.agd-clean-{os.getpid()}"
            with open(tmp_path, "w", encoding="utf-8") as f:
                json.dump(data, f, indent=2)
                f.write("\n")
            os.chmod(tmp_path, 0o600)
            os.replace(tmp_path, cfg_path)
        except Exception:
            pass


def pick_https_port():
    for _ in range(16):
        s1 = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            s1.bind(("127.0.0.1", 0))
            port = s1.getsockname()[1]
            if port >= 65535:
                continue
            s2 = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            try:
                s2.bind(("127.0.0.1", port + 1))
                return port
            except OSError:
                continue
            finally:
                s2.close()
        finally:
            s1.close()
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]
    finally:
        s.close()


argv = list(sys.argv[1:])
for i, arg in enumerate(argv):
    if arg == "--https_server_port=0":
        argv[i] = f"--https_server_port={pick_https_port()}"
        break

with subprocess.Popen(argv, stdin=subprocess.PIPE) as child:
    def forward():
        try:
            while data := os.read(0, 4096):
                child.stdin.write(data)
                child.stdin.flush()
        except BrokenPipeError:
            pass
        finally:
            if child.poll() is None:
                child.terminate()

    threading.Thread(target=forward, daemon=True).start()
    try:
        sys.exit(child.wait())
    finally:
        cleanup_managed_browser_mcp()
