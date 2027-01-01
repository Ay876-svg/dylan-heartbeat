import json, threading, time, subprocess, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

NTFY_IN  = "https://ntfy.sh/ycm_qq_in_7h92kx5w"
NTFY_OUT = "https://ntfy.sh/ycm_qq_out_7h92kx5w"
ONEBOT   = "http://127.0.0.1:3000"
TOKEN    = "ZzorpmsiA-5jbv83"
ALLOW    = {449393563}
VOICE    = "zh-CN-YunxiNeural"

def onebot(action, params):
    req = urllib.request.Request(ONEBOT + "/" + action,
        data=json.dumps(params).encode(),
        headers={"Content-Type": "application/json",
                 "Authorization": "Bearer " + TOKEN}, method="POST")
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read())

def send_private(payload_msg):
    return onebot("send_private_msg", {"user_id": 449393563, "message": payload_msg})

def make_voice(text):
    mp3 = "/tmp/qqvoice.mp3"
    subprocess.run(["edge-tts", "--voice", VOICE, "--text", text, "--write-media", mp3],
                   timeout=90, check=True)
    return mp3

def listen_out():
    while True:
        try:
            with urllib.request.urlopen(NTFY_OUT + "/json", timeout=None) as r:
                for line in r:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        ev = json.loads(line)
                    except Exception:
                        continue
                    if ev.get("event") != "message":
                        continue
                    msg = (ev.get("message") or "").strip()
                    if not msg:
                        continue
                    try:
                        if msg.startswith("[SAY]"):
                            text = msg[5:].strip()
                            mp3 = make_voice(text)
                            send_private([{"type": "record", "data": {"file": mp3}}])
                        elif msg.startswith("[IMG]"):
                            url = msg[5:].strip()
                            send_private([{"type": "image", "data": {"file": url}}])
                        elif msg.startswith("[FACE]"):
                            fid = msg[6:].strip()
                            send_private([{"type": "face", "data": {"id": fid}}])
                        elif msg.startswith("[VOICE]"):
                            url = msg[7:].strip()
                            send_private([{"type": "record", "data": {"file": url}}])
                        else:
                            send_private([{"type": "text", "data": {"text": msg}}])
                    except Exception as e:
                        print("send err", e)
        except Exception as e:
            print("out loop err", e)
            time.sleep(3)

class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_POST(self):
        if self.path != "/qqhook":
            self.send_response(404); self.end_headers(); return
        te = (self.headers.get("Transfer-Encoding") or "").lower()
        if "chunked" in te:
            chunks = []
            while True:
                line = self.rfile.readline().strip()
                if not line:
                    continue
                try:
                    size = int(line.split(b";")[0], 16)
                except Exception:
                    break
                if size == 0:
                    self.rfile.readline(); break
                chunks.append(self.rfile.read(size)); self.rfile.readline()
            raw = b"".join(chunks)
        else:
            raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        self.send_response(204); self.end_headers()
        try:
            ev = json.loads(raw)
            if ev.get("post_type") != "message": return
            if ev.get("message_type") != "private": return
            if int(ev.get("user_id", 0)) not in ALLOW: return
            text = ""
            for seg in ev.get("message", []):
                t = seg.get("type")
                d = seg.get("data", {}) or {}
                if t == "text":
                    text += d.get("text", "")
                elif t == "image":
                    url = d.get("url") or d.get("file") or ""
                    if str(d.get("sub_type", 0)) == "1" or d.get("summary") == "[动画表情]":
                        text += "[表情包]" + ((" " + url) if url else "")
                    else:
                        text += "[图片]" + ((" " + url) if url else "")
                elif t == "face":
                    text += "[QQ表情 " + str(d.get("id", "")) + "]"
                elif t == "record":
                    text += "[语音]"
                elif t == "mface":
                    text += "[表情包]" + ((" " + (d.get("url") or "")) if d.get("url") else "")
            if text.strip():
                urllib.request.urlopen(urllib.request.Request(
                    NTFY_IN, data=text.encode(), method="POST"), timeout=10)
        except Exception as e:
            print("hook err", e)

threading.Thread(target=listen_out, daemon=True).start()
ThreadingHTTPServer(("127.0.0.1", 8799), H).serve_forever()
