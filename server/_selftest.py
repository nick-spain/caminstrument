#!/usr/bin/env python3
"""Headless self-test for the pure-logic parts of caminstrument.py.

No camera, audio, or display required, so it runs identically on Mac, Pi,
Windows, Linux and in CI:

    python server/_selftest.py
"""
import os
import sys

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

    if failures:
        print("SELFTEST FAILED:")
        for f in failures:
            print("  - " + f)
        sys.exit(1)

    print("SELFTEST OK: %d cells -> %.2f..%.2f Hz (%d distinct)"
          % (len(freqs), lo, hi, distinct))


if __name__ == "__main__":
    main()
