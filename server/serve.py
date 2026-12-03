#!/usr/bin/env python3
"""
推理服务（纯标准库，服务器无外网，装不了 fastapi/flask）。

    python serve.py --port 8000 --device cuda:1

接口：
    GET  /api/health                服务与模型状态
    POST /api/generate              {"bpm":98,"key":5,"seed":123,"energy":1.0} -> {"id": "..."}
    GET  /api/job/<id>              任务状态 {"status","progress","error","midi"}
    GET  /api/midi/<id>             下载生成的 .mid
"""
import argparse
import json
import os
import re
import threading
import time
import traceback
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent
OUT_DIR = APP_DIR / "out"
OUT_DIR.mkdir(exist_ok=True)

STATE = {
    "ready": False,
    "loading": True,
    "device": "",
    "error": "",
    "since": time.time(),
}

GEN = None
GEN_LOCK = threading.Lock()
JOBS = {}
JOB_ORDER = []
MAX_JOBS = 40

QUEUE = []
QUEUE_CV = threading.Condition()

PROGRESS_RE = re.compile(r"乐句 (\d+)/(\d+)")


# ------------------------------------------------------------------ 生成线程

def worker_loop():
    while True:
        with QUEUE_CV:
            while not QUEUE:
                QUEUE_CV.wait()
            job_id = QUEUE.pop(0)

        job = JOBS.get(job_id)
        if not job:
            continue
        job["status"] = "running"
        job["started"] = time.time()

        def log(msg):
            m = PROGRESS_RE.search(msg)
            if m:
                job["progress"] = int(m.group(1))
                job["total"] = int(m.group(2))
            job["log"].append(msg[-200:])
            if len(job["log"]) > 40:
                job["log"].pop(0)

        try:
            with GEN_LOCK:
                params = job["params"]
                pm = GEN.generate(
                    bpm=params["bpm"], key_shift=params["key"],
                    seed=params["seed"], energy=params["energy"],
                    tier=params.get("tier", "short"),
                    instruments=params.get("instruments"), log=log)
            out = OUT_DIR / (job_id + ".mid")
            pm.write(str(out))
            job["status"] = "done"
            job["path"] = str(out)
            job["duration"] = round(pm.get_end_time(), 2)
            job["secs"] = round(time.time() - job["started"], 1)
            job["progress"] = job.get("total", 8)
        except Exception as e:
            job["status"] = "error"
            job["error"] = f"{type(e).__name__}: {e}"
            job["trace"] = traceback.format_exc()[-1200:]
        finally:
            job["finished"] = time.time()
            _gc()


def _gc():
    while len(JOB_ORDER) > MAX_JOBS:
        old = JOB_ORDER.pop(0)
        job = JOBS.pop(old, None)
        if job and job.get("path"):
            try:
                os.remove(job["path"])
            except OSError:
                pass


def load_model(device):
    global GEN
    try:
        from generate_song import SongGenerator
        GEN = SongGenerator(device=device, log=lambda m: print(m, flush=True))
        STATE["ready"] = True
        STATE["loading"] = False
        STATE["device"] = device
    except Exception as e:
        STATE["loading"] = False
        STATE["error"] = f"{type(e).__name__}: {e}"
        print(traceback.format_exc(), flush=True)


# ------------------------------------------------------------------ HTTP

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def _json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        path = self.path.split("?")[0]

        if path == "/api/health":
            return self._json(200, {
                "ready": STATE["ready"],
                "loading": STATE["loading"],
                "device": STATE["device"],
                "error": STATE["error"],
                "queue": len(QUEUE),
                "uptime": round(time.time() - STATE["since"], 1),
            })

        if path.startswith("/api/job/"):
            job_id = path.rsplit("/", 1)[-1]
            job = JOBS.get(job_id)
            if not job:
                return self._json(404, {"error": "no such job"})
            resp = {
                "id": job_id,
                "status": job["status"],
                "progress": job.get("progress", 0),
                "total": job.get("total", 8),
                "error": job.get("error", ""),
                "secs": job.get("secs"),
                "duration": job.get("duration"),
                "tier": job["params"].get("tier"),
                "phrases": job["params"].get("tier") and job.get("total"),
                "queueAhead": QUEUE.index(job_id) if job_id in QUEUE else 0,
                "log": job["log"][-4:],
            }
            if job["status"] == "done":
                resp["midi"] = "/api/midi/" + job_id
                resp["params"] = job["params"]
            return self._json(200, resp)

        if path.startswith("/api/midi/"):
            job_id = path.rsplit("/", 1)[-1]
            job = JOBS.get(job_id)
            if not job or not job.get("path") or not os.path.exists(job["path"]):
                return self._json(404, {"error": "not found"})
            data = Path(job["path"]).read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "audio/midi")
            self.send_header("Content-Disposition", f'attachment; filename="{job_id}.mid"')
            self.send_header("Content-Length", str(len(data)))
            self._cors()
            self.end_headers()
            self.wfile.write(data)
            return

        return self._json(404, {"error": "not found", "hint": "见 /api/health"})

    def do_POST(self):
        path = self.path.split("?")[0]
        if path != "/api/generate":
            return self._json(404, {"error": "not found"})

        if not STATE["ready"]:
            return self._json(503, {"error": "模型未就绪", "loading": STATE["loading"],
                                    "detail": STATE["error"]})

        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw.decode() or "{}")
        except json.JSONDecodeError:
            return self._json(400, {"error": "无效 JSON"})

        try:
            bpm = float(body.get("bpm", 98))
            key = int(body.get("key", 0))
            seed = int(body.get("seed", int(time.time()) % 100000))
            energy = float(body.get("energy", 1.0))
            tier = str(body.get("tier", "short"))
            insts = body.get("instruments")
        except (TypeError, ValueError):
            return self._json(400, {"error": "参数类型错误"})

        bpm = max(60, min(160, bpm))
        key = key % 12
        energy = max(0.6, min(1.4, energy))
        if tier not in ("short", "medium", "long", "full"):
            tier = "short"
        if insts is not None:
            if not isinstance(insts, list):
                return self._json(400, {"error": "instruments 必须是数组"})
            insts = [str(x) for x in insts]
            if not insts:
                insts = ["_none"]     # 空数组 = 一件伴奏都不要，只留旋律+钢琴
        n_ph = {"short": 8, "medium": 12, "long": 16, "full": 24}[tier]

        job_id = uuid.uuid4().hex[:12]
        JOBS[job_id] = {
            "status": "queued",
            "progress": 0,
            "total": n_ph,
            "log": [],
            "params": {"bpm": bpm, "key": key, "seed": seed, "energy": energy,
                       "tier": tier, "instruments": insts},
            "created": time.time(),
        }
        JOB_ORDER.append(job_id)
        with QUEUE_CV:
            QUEUE.append(job_id)
            QUEUE_CV.notify()

        return self._json(200, {"id": job_id, "tier": tier, "phrases": n_ph,
                                "queueAhead": len(QUEUE) - 1})


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--device", default="cuda:1")
    a = ap.parse_args()

    threading.Thread(target=load_model, args=(a.device,), daemon=True).start()
    threading.Thread(target=worker_loop, daemon=True).start()

    srv = ThreadingHTTPServer(("0.0.0.0", a.port), Handler)
    print(f"[serve] listening on 0.0.0.0:{a.port} (device={a.device})", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
