"""Reload the app in place through the TV's inspector (tunnelled to
127.0.0.1:9998), so it runs freshly installed files. The page, its process and
its saved sign-in stay as they are; only the document is reloaded.

    PORT=9998 APP=io.github.clacksy.silotv python3 tools/reload.py
"""
import base64, json, os, socket, struct, sys, urllib.request
from urllib.parse import urlparse

PORT = int(os.environ.get("PORT", "9998"))
APP = os.environ.get("APP", "io.github.clacksy.silotv")

targets = json.loads(urllib.request.urlopen("http://127.0.0.1:%d/json" % PORT, timeout=10).read())
page = next((t for t in targets if t.get("description") == APP), None)
if not page:
    sys.exit("no inspector target for " + APP + " - is it running?")

s = socket.create_connection(("127.0.0.1", PORT), timeout=10)
key = base64.b64encode(os.urandom(16)).decode()
s.sendall(("GET %s HTTP/1.1\r\nHost: 127.0.0.1:%d\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
           "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n"
           % (urlparse(page["webSocketDebuggerUrl"]).path, PORT, key)).encode())
if b"101" not in s.recv(4096).split(b"\r\n")[0]:
    sys.exit("the inspector refused the connection")

payload = json.dumps({"id": 1, "method": "Page.reload", "params": {"ignoreCache": True}}).encode()
frame = bytearray([0x81])
if len(payload) < 126:
    frame.append(0x80 | len(payload))
else:
    frame.append(0x80 | 126)
    frame += struct.pack(">H", len(payload))
mask = os.urandom(4)
frame += mask
s.sendall(bytes(frame) + bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))
s.recv(4096)  # the {"id":1,"result":{}} acknowledgement
s.close()
