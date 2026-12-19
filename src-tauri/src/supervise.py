import os
import socket
import subprocess
import sys
import threading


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
    sys.exit(child.wait())
