# caminstrument

A webcam that listens for **motion** and plays a **note** from the exact spot
where it happens — an 8×8 grid of pitches, the more of the frame that moves
the louder that cell rings. A from-scratch Python 3 / OpenCV rewrite of the
original *camstrument* project (no MediaPipe).

Two ways to run it from one codebase:

|                 | **Server app**                                   | **GitHub Pages**                          |
|-----------------|--------------------------------------------------|------------------------------------------|
| Detection       | `opencv-python` (native, your webcam)            | `opencv.js` (WebAssembly, in-browser)     |
| Camera          | Your webcam / CSI camera                         | The *visitor's* webcam                    |
| Runs on         | Mac, Raspberry Pi, Windows, Linux                | Any browser — no server needed            |
| Served by       | Flask (LAN-accessible)                           | Static files on GitHub Pages              |

## Layout

```
caminstrument/
├── server/     the app: motion detection (opencv-python) + Flask server
├── site/       the UI: an Astro site (served live, or deployed to Pages)
├── deploy/     Raspberry Pi: systemd unit + one-time setup script
└── .github/    CI test gate + GitHub Pages deploy
```

## Run it

> **Full server setup** — the venv, requirements, options, Raspberry
> Pi/headless, and the standalone desktop app — is in
> [`server/README.md`](server/README.md). The one-liners below are the fastest
> path.

### Mac / Linux / Pi  (needs Python 3.9+ and Node 22.23.4+ — CI uses Node 24)
```bash
git clone https://github.com/nick-spain/caminstrument.git
cd caminstrument
./server/run.sh                    # or: ./server/run.sh --synthetic
# open http://localhost:5000/caminstrument
```

> **macOS: port 5000 is taken by AirPlay.** The macOS AirPlay Receiver listens on
> port 5000 by default, so the server can fail to bind with "Address already in
> use". Either point it at another port:
>
> ```bash
> PORT=5001 ./server/run.sh        # then open http://localhost:5001/caminstrument
> ```
>
> …or switch AirPlay off: Control Center → AirPlay Receiver (or System Settings
> → General → AirDrop & Handoff). `PORT` works the same on Windows/Linux/Pi.

### Windows
```bat
git clone https://github.com/nick-spain/caminstrument.git
cd caminstrument
server\run.bat
```

Reachable from other devices on your WiFi:
```bash
HOST=0.0.0.0 ./server/run.sh       # then open http://<this-machine-ip>:5000/caminstrument
```

## Raspberry Pi (always-on)
```bash
./deploy/setup-pi.sh
sudo cp deploy/caminstrument.generated.service /etc/systemd/system/caminstrument.service
sudo systemctl daemon-reload && sudo systemctl enable --now caminstrument
```
Then it lives at `http://<pi-ip>:5000/caminstrument` from any device on the network.

## Plans
One source (`site/`) feeds every version, so an update reaches all of them.
- [x] **Website** — updates itself on every push to `main`.
- [ ] **Desktop app (Electron)** — an installer and a portable `.exe` from one
  build. GitHub Actions builds both when a version is tagged and posts them as
  a Release; the installed app updates itself from there, and the portable one
  says when a newer version is out.
- [ ] **iPhone app** — wrap `site/` with Capacitor and test it through
  TestFlight. Needs an Apple Developer account ($99/year), which also signs
  the Mac build.
- [ ] **Code signing** — so Windows and macOS stop warning about an unknown
  publisher.

## Notes
- **Sound** uses the browser's Web Audio API — no extra installs.
- **No real camera?** `--synthetic` (or the built-in freeze-detector) plays
  moving blobs so you can see and hear it work.
- **Cross-platform:** same code on Mac / Pi / Windows / Linux; the Pi and CI
  use headless OpenCV, the desktops use the full build (which also lets the
  standalone `caminstrument.py` open its optional `--debug` motion-mask window).
- **Original project** (Sean Brewer's *camstrument_client*) is credited in
  [site](site/) — this is a clean rewrite, not a copy of his code.
