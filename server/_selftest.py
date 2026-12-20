#!/usr/bin/env python3
"""Headless self-test for the logic in caminstrument.py and server.py.

No camera, audio, or display required, so it runs identically on Mac, Pi,
Windows, Linux and in CI. The server.py checks drive the Source loop with a
fake camera object (no real device is ever opened) and are skipped, with a
printed note, when flask is not installed:

    python server/_selftest.py
"""
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import numpy as np

import caminstrument as ci

ROWS, COLS = 8, 8


def _block(x0, x1, y0, y1, size=255):
    img = np.zeros((480, 640), np.uint8)
    img[y0:y1, x0:x1] = size
    return img


def main():
    failures = []

    # cell_to_freq must map every grid cell into the audible band, with a real
    # spread of distinct notes (not one flat pitch).
    freqs = [ci.cell_to_freq(c, r, ROWS) for r in range(ROWS) for c in range(COLS)]
    lo, hi = min(freqs), max(freqs)
    if not (150 <= lo and hi <= 2500):
        failures.append("frequency range %g..%g Hz is outside the audible band" % (lo, hi))
    distinct = len(set(round(f, 1) for f in freqs))
    if distinct < 8:
        failures.append("only %d distinct frequencies (want at least one per column, i.e. >= %d)"
                        % (distinct, COLS))

    # A perfectly still field must produce no motion.
    still = np.zeros((480, 640), np.uint8)
    if ci.motion_mask(still, still, still, 20).sum() != 0:
        failures.append("motion_mask is nonzero on a perfectly still field")

    # Three frames with a solid block at left / center / right. The center
    # block is present in both frame-to-frame differences, so the "moving in
    # both steps" rule must light it, and the lit cells must sit in the middle
    # of the frame and stay inside the grid.
    f1 = _block(50, 150, 200, 300)
    f2 = _block(270, 370, 200, 300)
    f3 = _block(490, 590, 200, 300)
    mask = ci.motion_mask(f1, f2, f3, 20)
    if mask.sum() == 0:
        failures.append("a clearly moving block produced an empty motion mask")
    else:
        cells = set(ci.motion_cells(mask, ROWS, COLS))
        if not cells:
            failures.append("moving block lit no grid cells")
        else:
            for c, r in cells:
                if not (0 <= c < COLS and 0 <= r < ROWS):
                    failures.append("cell (%d, %d) is outside the %dx%d grid" % (c, r, COLS, ROWS))
            if not any(2 <= c <= 5 for c, r in cells):
                failures.append("expected a middle-of-frame cell, got %s" % sorted(cells))

    # ---- server.py camera-source checks (fake camera, no real device) ----
    server_checks_ran = False
    try:
        import flask  # noqa: F401  (importing server requires flask)
    except ImportError:
        print("note: flask not installed - skipping the server.py checks")
    else:
        import server as srv

        if srv.FORCE_DEMO:
            print("note: FORCE_DEMO is on - skipping the server.py camera checks")
        else:
            server_checks_ran = True

            class FakeCam:
                """Just enough of cv2.VideoCapture for the Source logic."""

                def __init__(self, frames, opened=True, read_ok=True):
                    self.frames = list(frames)
                    self.opened = opened
                    self.read_ok = read_ok
                    self.i = 0
                    self.released = False

                def isOpened(self):
                    return self.opened

                def read(self):
                    if not self.read_ok:
                        return False, None
                    f = self.frames[self.i % len(self.frames)]
                    self.i += 1
                    return True, f.copy()

                def release(self):
                    self.released = True

            # "Still but noisy": each frame differs ever so slightly from its
            # neighbour (well under the old 1.5 mean-difference freeze check,
            # yet never EXACTLY identical to it).
            rng = np.random.default_rng(1234)
            noisy = [(rng.random((480, 640, 3)) * 2).astype(np.uint8) for _ in range(4)]
            # "Frozen": the very same frame over and over.
            frozen_frame = np.zeros((480, 640, 3), np.uint8)

            real_capture = srv.cv2.VideoCapture
            queue = []
            srv.cv2.VideoCapture = lambda index: queue.pop(0)

            def run(cam, seconds, label, want_mode):
                """Run the Source thread with `cam` and one viewer, then let
                the viewer leave and check the camera was released and mode
                went idle."""
                queue.append(cam)
                s = srv.Source()
                s.start()
                s.add_viewer()
                time.sleep(seconds)
                if s.mode != want_mode:
                    failures.append("%s: expected mode %r, got %r" % (label, want_mode, s.mode))
                s.drop_viewer()
                time.sleep(0.7)
                if s.mode != "idle":
                    failures.append("%s: expected mode 'idle' after the last viewer left, got %r"
                                   % (label, s.mode))
                if not cam.released:
                    failures.append("%s: camera was not released when the last viewer left" % label)
                s.stop()
                s.thread.join(timeout=2)

            try:
                # 1) A still-but-noisy camera must stay in "camera" mode.
                n0 = len(failures)
                run(FakeCam(noisy), 1.0, "noisy camera stays live", "camera")
                if len(failures) == n0:
                    print("  ok: still-but-noisy camera stays in 'camera' mode")

                # 2) A camera streaming exactly identical frames must fall back
                #    to the demo source (FROZEN_LIMIT lowered so it is fast).
                old_limit = srv.FROZEN_LIMIT
                srv.FROZEN_LIMIT = 5
                n0 = len(failures)
                run(FakeCam([frozen_frame]), 1.5, "identical frames fall back", "synthetic")
                srv.FROZEN_LIMIT = old_limit
                if len(failures) == n0:
                    print("  ok: identical frames fall back to synthetic")

                # 3) Recovery: the first open fails (read error), then the
                #    retry delivers good frames and the mode goes back to
                #    "camera" (CAMERA_RETRY lowered so the retry is immediate).
                old_retry = srv.CAMERA_RETRY
                srv.CAMERA_RETRY = 0
                bad = FakeCam([frozen_frame], read_ok=False)
                good = FakeCam(noisy)
                queue.append(bad)
                queue.append(good)
                s = srv.Source()
                s.start()
                s.add_viewer()
                time.sleep(1.0)
                n0 = len(failures)
                if s.mode != "camera":
                    failures.append("recovery: camera did not come back (mode %r)" % s.mode)
                if not bad.released:
                    failures.append("recovery: failed camera was not released")
                s.drop_viewer()
                time.sleep(0.7)
                if s.mode != "idle":
                    failures.append("recovery: not idle after the last viewer left (mode %r)" % s.mode)
                if not good.released:
                    failures.append("recovery: camera not released when the last viewer left")
                s.stop()
                s.thread.join(timeout=2)
                srv.CAMERA_RETRY = old_retry
                if len(failures) == n0:
                    print("  ok: recovers when the camera delivers good frames again")

                # 4) With no viewers the camera must be released and the mode
                #    "idle".
                n0 = len(failures)
                run(FakeCam(noisy), 0.8, "no viewers -> idle", "camera")
                if len(failures) == n0:
                    print("  ok: no viewers means camera released and mode 'idle'")

                # 5) FORCE_DEMO (--synthetic): the demo runs all the time,
                #    with or without viewers, and must never go "idle".
                old_demo = srv.FORCE_DEMO
                srv.FORCE_DEMO = True
                n0 = len(failures)
                s = srv.Source()
                s.start()
                time.sleep(0.6)
                if s.mode != "synthetic":
                    failures.append("FORCE_DEMO: expected mode 'synthetic' with no viewers, got %r"
                                   % s.mode)
                if s.cam is not None:
                    failures.append("FORCE_DEMO: must never touch the camera, but cam is %r" % (s.cam,))
                s.add_viewer()
                time.sleep(0.6)
                if s.mode != "synthetic":
                    failures.append("FORCE_DEMO: expected mode 'synthetic' with a viewer, got %r"
                                   % s.mode)
                s.drop_viewer()
                time.sleep(0.7)
                if s.mode != "synthetic":
                    failures.append("FORCE_DEMO: mode went %r after the viewer left (must stay 'synthetic')"
                                   % s.mode)
                s.stop()
                s.thread.join(timeout=2)
                srv.FORCE_DEMO = old_demo
                if len(failures) == n0:
                    print("  ok: with --synthetic the mode is always 'synthetic', never 'idle'")
            finally:
                srv.cv2.VideoCapture = real_capture

    if failures:
        print("SELFTEST FAILED:")
        for f in failures:
            print("  - " + f)
        sys.exit(1)

    extra = " + server.py camera checks" if server_checks_ran else ""
    print("SELFTEST OK: %d cells -> %.2f..%.2f Hz (%d distinct)%s"
          % (len(freqs), lo, hi, distinct, extra))


if __name__ == "__main__":
    main()
