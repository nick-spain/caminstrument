#!/usr/bin/env python3
"""server.py -- caminstrument on the web: Flask + the Astro site + OpenCV.

This is the "local application" version, which answers the question "can Flask
and Astro run together?" -- yes:

  * Astro builds to a static site (site/dist). Flask serves it, so the
    portfolio page and the interactive click-to-play demo both work.
  * A background thread runs the OpenCV camera loop. It reuses caminstrument.py
    (motion_mask, motion_cells, cell_to_freq) -- nothing is re-implemented.
  * The browser shows the live feed (/video), receives motion events (/events),
    and plays the matching notes with the Web Audio API.

If the camera can't be opened (no device, or macOS permission denied) -- or
opens but delivers frozen frames (macOS sometimes reports the device as ready
without actually streaming video) -- the server falls back to a synthetic
motion source that drives the exact same pipeline, so you can still watch and
hear it work.

Run (from the repo root):
    pip install -r server/requirements.txt
    python server/server.py             # -> http://localhost:5000
    python server/server.py --synthetic # demo blobs, no camera needed
"""

import json
import math
import os
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import cv2
import numpy as np

from flask import Flask, Response, jsonify, send_from_directory
import caminstrument as ci

HERE = os.path.dirname(os.path.abspath(__file__))
DIST = os.path.normpath(os.path.join(HERE, "..", "site", "dist"))

ROWS = int(os.environ.get("ROWS", "8"))
COLS = int(os.environ.get("COLS", "8"))
THRESHOLD = int(os.environ.get("THRESHOLD", "20"))
CAMERA = int(os.environ.get("CAMERA", "0"))
# How many consecutive near-identical frames before we declare the camera
# frozen and fall back to the demo source.
FROZEN_LIMIT = int(os.environ.get("FROZEN_LIMIT", "25"))
# Force the synthetic demo source even when a camera is present. Set by the
# --synthetic CLI flag (run.sh / run.bat) or SYNTHETIC=1.
FORCE_DEMO = ("--synthetic" in sys.argv) or os.environ.get("SYNTHETIC") == "1"


class Source:
    """A thread that continuously produces the latest frame + active cells.

    Live (camera) when available, synthetic (demo) otherwise. A camera that
    reports open but streams frozen frames is detected and switched away from.
    """

    def __init__(self):
        self.mode = None            # "camera" | "synthetic"
        self.cam = None
        self._lock = threading.Lock()
        self._frame = None          # latest BGR frame
        self._cells = []            # latest [(col, row, freq)]
        self._ticks = 0
        self._t0 = time.time()
        self._stop = threading.Event()
        self._last_gray = None      # previous camera frame, for freeze detection
        self._frozen = 0            # consecutive near-identical frames seen

    def start(self):
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()
        return self

    def _open_camera(self):
        if FORCE_DEMO:
            self.mode = "synthetic"
            print("--synthetic -> forcing demo motion source (camera not opened)")
            return
        cam = cv2.VideoCapture(CAMERA)
        if cam.isOpened():
            self.cam = cam
            self.mode = "camera"
            return
        self.mode = "synthetic"
        print("camera unavailable -> synthetic motion source (demo mode)")

    def _to_synthetic(self, reason):
        print(reason + " -> synthetic motion source (demo mode)")
        if self.cam is not None:
            self.cam.release()
            self.cam = None
        self.mode = "synthetic"
        self._frozen = 0
        self._last_gray = None

    def _synth(self, t, w=640, h=480):
        """Two bright disks on a dark field, moving on Lissajous paths.

        Speeds are high enough that the three-frame differencing pipeline
        registers motion (a slow blob only lights a thin rim, below min_area).
        """
        img = np.zeros((h, w), np.uint8)
        for speed, phase, rad, bright in ((2.6, 0.0, 28, 255), (1.9, 2.1, 20, 190)):
            cx = int(w * (0.5 + 0.42 * math.sin(t * speed + phase)))
            cy = int(h * (0.5 + 0.42 * math.cos(t * (speed + 0.4) + phase)))
            cv2.circle(img, (cx, cy), rad, bright, -1, lineType=cv2.LINE_AA)
        return img

    def snapshot(self):
        with self._lock:
            return self._frame, list(self._cells)

    def _run(self):
        self._open_camera()
        prev = curr = nxt = None
        while not self._stop.is_set():
            t = time.time() - self._t0
            if self.mode == "camera":
                if self.cam is None:
                    self._to_synthetic("camera unavailable")
                    continue
                ok, frame = self.cam.read()
                if not ok or frame is None:
                    self._to_synthetic("camera read failed")
                    continue
                gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)

                # Freeze detector: some drivers report the camera as open but
                # keep returning the same frame. If consecutive frames stop
                # changing, treat it as unusable and fall back to the demo.
                if self._last_gray is not None:
                    if cv2.absdiff(gray, self._last_gray).mean() < 1.5:
                        self._frozen += 1
                    else:
                        self._frozen = 0
                    if self._frozen >= FROZEN_LIMIT:
                        self._to_synthetic("camera appears frozen (frames not changing)")
                        continue
                self._last_gray = gray

                if prev is None:
                    prev = curr = nxt = gray
                    mask = np.zeros_like(gray)
                else:
                    prev, curr, nxt = curr, nxt, gray
                    mask = ci.motion_mask(prev, curr, nxt, THRESHOLD)
                frame_out = frame
            else:
                f1, f2, f3 = self._synth(t - 0.08), self._synth(t - 0.04), self._synth(t)
                mask = ci.motion_mask(f1, f2, f3, THRESHOLD)
                frame_out = cv2.cvtColor(f3, cv2.COLOR_GRAY2BGR)

            cells = [(c, r, round(ci.cell_to_freq(c, r, ROWS), 1))
                     for (c, r) in ci.motion_cells(mask, ROWS, COLS)]
            with self._lock:
                self._frame = frame_out
                self._cells = cells
                self._ticks += 1
            time.sleep(0.02)

    def stop(self):
        self._stop.set()
        if self.cam is not None:
            self.cam.release()


SRC = Source().start()
app = Flask(__name__)


@app.get("/api/status")
def status():
    with SRC._lock:
        return jsonify({
            "mode": SRC.mode,
            "rows": ROWS,
            "cols": COLS,
            "ticks": SRC._ticks,
            "active_cells": len(SRC._cells),
            "dist_present": os.path.exists(DIST),
            "sound": "browser (Web Audio)",
        })


def _jpeg(frame, quality=80):
    ok, buf = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, quality])
    return buf.tobytes()


@app.get("/video")
def video():
    boundary = "frame"

    def gen():
        while not SRC._stop.is_set():
            frame, _ = SRC.snapshot()
            if frame is None:
                time.sleep(0.1)
                continue
            yield (b"--" + boundary.encode() + b"\r\n"
                   b"Content-Type: image/jpeg\r\n\r\n" + _jpeg(frame) + b"\r\n")
            time.sleep(0.04)

    return Response(gen(),
                    mimetype="multipart/x-mixed-replace; boundary=" + boundary)


@app.get("/events")
def events():
    def gen():
        last = None
        yield "retry: 3000\n\n"
        while not SRC._stop.is_set():
            _, cells = SRC.snapshot()
            payload = json.dumps({"mode": SRC.mode, "cells": cells})
            if payload != last:
                yield "data: " + payload + "\n\n"
                last = payload
            else:
                yield ": keepalive\n\n"
            time.sleep(0.1)

    return Response(gen(), mimetype="text/event-stream",
                    headers={"Cache-Control": "no-cache",
                             "X-Accel-Buffering": "no"})


@app.get("/", defaults={"path": ""})
@app.get("/<path:path>")
def static_site(path):
    """Serve the built Astro site from site/dist."""
    base = os.path.abspath(DIST)
    full = os.path.abspath(os.path.join(base, path))
    if not full.startswith(base):
        return "forbidden", 403
    if os.path.isdir(full):
        return send_from_directory(base, os.path.join(path, "index.html"))
    if os.path.isfile(full):
        return send_from_directory(base, path)
    return send_from_directory(base, "index.html")


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5000"))
    print("caminstrument web server -> http://localhost:%d" % port)
    print("  /             Astro site (served from %s)" % DIST)
    print("  /video        MJPEG feed (camera, or synthetic demo)")
    print("  /events       Server-Sent Events: motion cells + frequencies")
    print("  /api/status   mode / grid / live cell count")
    host = os.environ.get("HOST", "127.0.0.1")
    if host in ("0.0.0.0",):
        import socket
        try:
            lan_ip = socket.gethostbyname(socket.gethostname())
            print("  (also on the LAN:  http://%s:%d)" % (lan_ip, port))
        except Exception:
            pass
    app.run(host=host, port=port, threaded=True)
