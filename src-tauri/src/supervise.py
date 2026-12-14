import os
import subprocess
import sys
import threading

with subprocess.Popen(sys.argv[1:], stdin=subprocess.PIPE) as child:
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
