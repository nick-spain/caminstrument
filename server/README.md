# `server/` — camera-to-sound web server

Flask + OpenCV. A background thread produces the latest frame + active cells
(the camera is opened only while a viewer is watching `/video` or `/events`),
diffs consecutive frames, and maps motion on an `8×8` grid to note frequencies.
Flask serves the built
Astro site, an MJPEG video feed, and a live event stream — **the browser plays
the notes with Web Audio; the server itself produces no sound.**

This is the "camera runs server-side" version of the instrument. The
browser-only version (camera + Web Audio entirely in the page, no server) is
the static site at the repo root and on GitHub Pages.

## Quick start

One command handles the venv, the dependencies, and the site build:

**Mac / Linux / Pi**

```bash
./run.sh                 # use the camera
./run.sh --synthetic     # moving-blob demo, no camera needed
```

**Windows**

```bat
run.bat
run.bat --synthetic
```

Then open <http://localhost:5000/caminstrument>.

`run.sh` / `run.bat` create `server/.venv`, install `requirements.txt`, build
the Astro site into `site/dist` (if it's missing), and start the server.

## Requirements

- **Python 3.9+** with `venv` and `pip` (bundled on macOS/Windows; on
  Debian/Ubuntu install `python3-venv`).
- **A camera** — a webcam or a Raspberry Pi CSI camera — *or skip it:*
  `--synthetic` runs a moving-blob demo so you can see and hear the whole
  pipeline with no camera at all.
- **Node 22.23.4+** — only to build the Astro UI (`site/dist`) if it isn't already
  built. The built site is **not** committed, so a fresh clone needs this once;
  `run.sh` does it automatically. If you only need the raw endpoints
  (`/video`, `/events`, `/api/status`), Node isn't required.
- **Optional:** `simpleaudio` (listed in `requirements.txt`) is only used by
  the standalone app's built-in tone mode (`--sound tone`). The web server does
  not use it.

## Manual setup (venv)

Prefer to set it up yourself instead of using `run.sh`?

```bash
cd server

# 1) Python environment
python3 -m venv .venv
./.venv/bin/pip install --upgrade pip
./.venv/bin/pip install -r requirements.txt

# 2) Build the site UI (once) — skip this if site/dist already exists
cd ../site && npm install && npm run build    # -> site/dist
cd ../server

# 3) Run
./.venv/bin/python server.py                 # camera source
./.venv/bin/python server.py --synthetic     # no-camera demo
```

**Windows**

```bat
cd server
python -m venv .venv
.venv\Scripts\pip install --upgrade pip
.venv\Scripts\pip install -r requirements.txt
cd ..\site && npm install && npm run build
cd ..\server
.venv\Scripts\python server.py
```

> **`simpleaudio` won't build?** It's optional for the web server (only the
> standalone app's `--sound tone` needs it). If it fails because of a missing C
> compiler or audio headers, install the rest without it:
>
> ```bash
> ./.venv/bin/pip install "opencv-python>=4.9" "numpy>=1.24" "flask>=2.0"
> ```

## Options

| Flag / env var | Default | Meaning |
|---|---|---|
| `--synthetic` (or `SYNTHETIC=1`) | off | Force the moving-blob demo even if a camera is present |
| `PORT` | `5000` | Port to listen on |
| `HOST` | `0.0.0.0` | Bind address (`127.0.0.1` to keep it local-only) |
| `CAMERA` | `0` | Camera index |
| `ROWS` / `COLS` | `8` / `8` | Grid size |
| `THRESHOLD` | `20` | 0–255 frame difference that counts as motion (lower = more sensitive) |
| `FROZEN_LIMIT` | `75` | Consecutive EXACTLY identical frames before a frozen camera falls back to the demo |
| `CAMERA_RETRY` | `10` | Seconds between camera retries while running on the demo source |

The server **also** auto-falls back to the synthetic demo on its own when the
camera is missing or frozen, and (unless `--synthetic`) retries the camera
every `CAMERA_RETRY` seconds — `--synthetic` is mainly for *seeing* the demo
on a machine that does have a camera. The camera is only opened while
`/video` or `/events` has a viewer (mode `camera`); when the last viewer
leaves it is released again and the server sits in mode `idle` until the next viewer arrives, so it never fights the browser's own camera stream for
the device. Under `--synthetic` the demo runs all the time, with or without
viewers, and the mode is always `synthetic` (never `idle`).

## macOS: port 5000 is taken by AirPlay

Recent macOS uses port 5000 for AirPlay / Control Center, so the server may not
be able to bind it. If you get an "address already in use" error, run on a
different port:

```bash
PORT=5001 ./.venv/bin/python server.py     # then open http://localhost:5001/caminstrument
```

## Endpoints

| Path | What it is |
|---|---|
| `/`, `/caminstrument` | The built Astro site (served from `site/dist`) |
| `/video` | MJPEG stream of the camera (or the synthetic demo) |
| `/events` | Server-Sent Events: motion cells + note frequencies |
| `/api/status` | JSON: `mode` (`camera`/`synthetic`/`idle`), grid size, active cells, `dist_present` |

## Raspberry Pi / headless

The Pi usually has no display, so use the headless OpenCV build and the
one-time setup script (which also writes a `systemd` unit):

```bash
./deploy/setup-pi.sh
```

It installs `requirements-headless.txt`, builds the site, and prints the
`systemctl` commands to enable the service. Then open
`http://<pi-ip>:5000/caminstrument` from any device on the same WiFi (find the
Pi's IP with `hostname -I`).

## Standalone desktop app (no web server)

Just want your camera to play notes, with no browser? Run the engine directly:

```bash
./.venv/bin/python caminstrument.py                 # play notes from the camera
./.venv/bin/python caminstrument.py --debug         # also show the motion-mask window (ESC quits)
./.venv/bin/python caminstrument.py --sound udp --udp-host 127.0.0.1 --udp-port 10001
./.venv/bin/python caminstrument.py --verbose       # print each motion event
```

Flags: `--camera N`, `--rows N`, `--cols N`, `--threshold N`,
`--sound tone|udp|off`, `--udp-host`, `--udp-port`, `--debug`, `--verbose`.
(`--debug` and `--sound tone` need the full OpenCV build + `simpleaudio`, not
the headless one.)

## How it works

camera frame → grayscale → frame-to-frame difference → downsample to an
`ROWS×COLS` grid → each lit column maps to a note
(C4 D4 E4 G4 A4 C5 D5 E5, +12 semitones on the lower half of the grid) →
frequencies from **261.63 Hz to 1318.53 Hz**. The browser turns those into Web
Audio notes; the server never produces sound.

## Testing

```bash
./.venv/bin/python _selftest.py
```

Exercises the motion → grid → frequency logic and, with a fake camera object,
the server's camera-source behaviour (no real camera is ever opened); the
server checks are skipped with a printed note when flask is not installed.
The CI pipeline runs this on every push.
