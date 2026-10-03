"""Real pipe/process fixture for lifecycle tests; no hardware or models needed."""
import json
from pathlib import Path
import sys
import time


def send(value):
    print(json.dumps({"version": 1, **value}), flush=True)


mode = sys.argv[1]
if mode == "old":
    print("unknown argument --bili-worker", file=sys.stderr, flush=True)
    sys.exit(2)
if mode == "startup_timeout":
    time.sleep(60)
send({"type": "ready", "npu": mode != "cpu"})
for line in sys.stdin:
    request = json.loads(line)
    request_id = request["id"]
    send({"type": "progress", "id": request_id, "progress": 50})
    if mode == "hang":
        time.sleep(60)
    if mode == "crash":
        sys.exit(3)
    if mode == "bad":
        print("not json", flush=True)
        continue
    if mode == "wrong_id":
        send({"type": "result", "id": "wrong"})
        continue
    if mode == "error":
        send({"type": "error", "id": request_id, "message": "inference failed"})
        continue
    send({"type": "progress", "id": request_id, "progress": 20})
    Path(request["result"]).write_text(json.dumps({"transcription": [
        {"offsets": {"from": 250, "to": 1000}, "text": request["language"]}
    ]}), encoding="utf-8")
    send({"type": "result", "id": request_id})
