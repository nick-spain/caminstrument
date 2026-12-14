// caminstrument — browser engine (motion -> notes -> sound + visuals).
// Original implementation; no code from other projects.
// Runs client-side only. Exposes init(rootEl) -> { destroy }.

const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const C4 = 261.626;

const SCALES = {
  'C pentatonic': { shape: [0, 2, 4, 7, 9], root: 261.626 },
  'A pentatonic': { shape: [0, 3, 5, 7, 10], root: 220.0 },
  'D pentatonic': { shape: [0, 2, 4, 7, 9], root: 293.66 },
  'Chromatic':    { shape: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], root: 261.626 },
};

const SCHEMA = [
  {
    group: 'Input',
    items: [
      { key: 'source', label: 'Source', type: 'select', options: ['camera', 'demo'] },
      { key: 'mirror', label: 'Mirror', type: 'toggle', showIf: (s) => s.source === 'camera' },
    ],
  },
  {
    group: 'Motion',
    items: [
      { key: 'sensitivity', label: 'Sensitivity', type: 'range', min: 0, max: 100, step: 1 },
      { key: 'smoothing', label: 'Smoothing', type: 'range', min: 0, max: 3, step: 1 },
      { key: 'rows', label: 'Grid rows', type: 'range', min: 4, max: 12, step: 1 },
      { key: 'cols', label: 'Grid columns', type: 'range', min: 4, max: 12, step: 1 },
    ],
  },
  {
    group: 'Music',
    items: [
      { key: 'scale', label: 'Scale', type: 'select', options: Object.keys(SCALES) },
      { key: 'octave', label: 'Octave', type: 'range', min: -1, max: 2, step: 1 },
      { key: 'pitchMode', label: 'Pitch by', type: 'select', options: ['columns', 'rows'] },
      { key: 'noteLength', label: 'Note length', type: 'range', min: 0.15, max: 1.5, step: 0.05 },
      { key: 'retrigger', label: 'Retrigger', type: 'toggle' },
    ],
  },
  {
    group: 'Sound',
    items: [
      { key: 'voice', label: 'Voice', type: 'select', options: ['marimba', 'bell', 'soft'] },
      { key: 'volume', label: 'Volume', type: 'range', min: 0, max: 1, step: 0.01 },
      { key: 'brightness', label: 'Brightness', type: 'range', min: 0, max: 1, step: 0.01 },
      { key: 'echo', label: 'Echo', type: 'range', min: 0, max: 1, step: 0.01 },
      { key: 'stereo', label: 'Stereo width', type: 'range', min: 0, max: 1, step: 0.01 },
    ],
  },
  {
    group: 'Visuals',
    items: [
      { key: 'cameraOpacity', label: 'Camera opacity', type: 'range', min: 0, max: 1, step: 0.01, showIf: (s) => s.source === 'camera' },
      { key: 'grayscale', label: 'B&W camera', type: 'toggle', showIf: (s) => s.source === 'camera' },
      { key: 'motionColor', label: 'Motion color', type: 'color' },
      { key: 'noteColor', label: 'Note color', type: 'select', options: ['rainbow', 'cyan', 'violet'] },
      { key: 'glow', label: 'Glow', type: 'range', min: 0, max: 2, step: 0.05 },
      { key: 'grid', label: 'Grid lines', type: 'toggle' },
      { key: 'noteNames', label: 'Note names', type: 'toggle' },
      { key: 'ripples', label: 'Ripples', type: 'toggle' },
    ],
  },
];

const DEFAULTS = {
  source: 'camera',
  mirror: true,
  sensitivity: 65,
  smoothing: 1,
  rows: 8,
  cols: 8,
  scale: 'C pentatonic',
  octave: 0,
  pitchMode: 'columns',
  noteLength: 0.6,
  retrigger: true,
  voice: 'marimba',
  volume: 0.8,
  brightness: 0.7,
  echo: 0.25,
  stereo: 0.5,
  cameraOpacity: 0.55,
  grayscale: false,
  motionColor: '#4de1ff',
  noteColor: 'rainbow',
  glow: 1.0,
  grid: true,
  noteNames: false,
  ripples: true,
};

const STORE_KEY = 'caminst';

function loadSettings() {
  const out = { ...DEFAULTS };
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      const saved = JSON.parse(raw);
      for (const k of Object.keys(DEFAULTS)) if (k in saved) out[k] = saved[k];
    }
  } catch (_) { /* ignore */ }
  return out;
}

function saveSettings(s) {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(s)); } catch (_) { /* ignore */ }
}

function noteName(hz) {
  const semis = Math.round(12 * Math.log2(hz / C4));
  const idx = ((semis % 12) + 12) % 12;
  const oct = 4 + Math.floor(semis / 12);
  return NAMES[idx] + oct;
}

function hueFor(semisFromC4, mode) {
  if (mode === 'cyan') return 192;
  if (mode === 'violet') return 265;
  const base = (semisFromC4 * 26 + 180) % 360;
  return (base + 360) % 360;
}

export function init(root) {
  const $ = (id) => root.querySelector('#' + id);
  const canvas = $('ci-stage');
  const cctx = canvas.getContext('2d');
  const video = $('ci-video');
  const hud = $('ci-hud');
  const panel = $('ci-panel');
  const panelBody = $('ci-panel-body');
  const start = $('ci-start');

  let settings = loadSettings();
  let notes = [];
  let ctx = null, master = null, echoSend = null, fb = null, wet = null, delayNode = null;
  let muted = false;
  let running = false;
  let demoT = 0;
  let raf = 0;

  // motion state
  let a = null, b = null;
  const cellIntensity = new Float32Array(settings.rows * settings.cols);
  const cooldown = new Float32Array(settings.rows * settings.cols);
  const glows = [];   // {x,y,r,base,hue,life,max}
  const ripples = []; // {x,y,r,life,max,hue}

  // ---- audio ----
  function ensureAudio() {
    if (ctx) { if (ctx.state === 'suspended') ctx.resume(); return; }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    ctx = new AC();
    master = ctx.createGain();
    master.gain.value = settings.volume;
    master.connect(ctx.destination);

    delayNode = ctx.createDelay(1.0);
    delayNode.delayTime.value = 0.3;
    fb = ctx.createGain(); fb.gain.value = settings.echo * 0.4;
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 2600;
    wet = ctx.createGain(); wet.gain.value = settings.echo;
    echoSend = ctx.createGain(); echoSend.gain.value = 1;

    echoSend.connect(delayNode);
    delayNode.connect(lp);
    lp.connect(wet);
    wet.connect(master);
    lp.connect(fb);
    fb.connect(delayNode);
    if (ctx.state === 'suspended') ctx.resume();
  }

  function playNote(freq, panPos, semis) {
    if (muted || !ctx) return;
    const t = ctx.currentTime;
    const dur = settings.noteLength;
    const g = ctx.createGain();
    const f = ctx.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = 500 + settings.brightness * 7000;
    f.Q.value = 0.6;

    let overtone = 2.0, overtoneGain = 0.18, type = 'sine';
    if (settings.voice === 'bell') { overtone = 3.0; overtoneGain = 0.22; type = 'sine'; }
    if (settings.voice === 'soft') { overtone = 2.0; overtoneGain = 0.08; type = 'sine'; }

    const o1 = ctx.createOscillator();
    o1.type = type; o1.frequency.value = freq;
    const o2 = ctx.createOscillator();
    o2.type = 'triangle'; o2.frequency.value = freq * overtone;
    const g2 = ctx.createGain(); g2.gain.value = overtoneGain;

    let tail = g;
    if (ctx.createStereoPanner) {
      const pan = ctx.createStereoPanner();
      pan.pan.value = panPos * settings.stereo;
      tail.connect(pan);
      const out = pan;
      out.connect(master);
      out.connect(echoSend);
    } else {
      tail.connect(master);
      tail.connect(echoSend);
    }
    o1.connect(g); o2.connect(g2); g2.connect(g);
    g.connect(f);

    const peak = settings.volume;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(peak, t + 0.006);
    g.gain.exponentialRampToValueAtTime(0.0008, t + dur);

    o1.start(t); o2.start(t);
    o1.stop(t + dur + 0.06); o2.stop(t + dur + 0.06);
  }

  // ---- notes ----
  function buildNotes() {
    const { shape, root } = SCALES[settings.scale] || SCALES['C pentatonic'];
    const rows = settings.rows, cols = settings.cols;
    notes = [];
    for (let r = 0; r < rows; r++) {
      const row = [];
      for (let c = 0; c < cols; c++) {
        const idx = settings.pitchMode === 'columns' ? c : r;
        const semis = shape[idx % shape.length] + Math.floor(idx / shape.length) * 12;
        const up = (settings.pitchMode === 'columns' ? r : c) >= Math.floor(rows / 2) ? 12 : 0;
        const oct = settings.octave * 12;
        const hz = root * Math.pow(2, (semis + up + oct) / 12);
        row.push(hz);
      }
      notes.push(row);
    }
  }

  function threshold() { return Math.max(3, 78 - settings.sensitivity * 0.72); }

  // ---- grid sampling ----
  function sampleFromVideo() {
    const N = settings.rows * settings.cols;
    const cur = new Float32Array(N);
    const w = settings.cols, h = settings.rows;
    const off = workCanvas; off.width = w; off.height = h;
    wctx.drawImage(video, 0, 0, w, h);
    let data;
    try { data = wctx.getImageData(0, 0, w, h).data; } catch (_) { return cur; }
    for (let i = 0; i < w * h; i++) {
      const r = data[i * 4], g = data[i * 4 + 1], bl = data[i * 4 + 2];
      cur[i] = 0.299 * r + 0.587 * g + 0.114 * bl;
    }
    return cur;
  }

  function sampleDemo(dt) {
    const N = settings.rows * settings.cols;
    const cur = new Float32Array(N);
    demoT += dt;
    const px = settings.cols / 2 + Math.cos(demoT * 1.5) * settings.cols * 0.34;
    const py = settings.rows / 2 + Math.sin(demoT * 1.1) * settings.rows * 0.34;
    const px2 = settings.cols / 2 + Math.cos(demoT * 0.9 + 2) * settings.cols * 0.3;
    const py2 = settings.rows / 2 + Math.sin(demoT * 1.6 + 1) * settings.rows * 0.3;
    for (let r = 0; r < settings.rows; r++) {
      for (let c = 0; c < settings.cols; c++) {
        const i = r * settings.cols + c;
        const d1 = Math.hypot(c - px, r - py);
        const d2 = Math.hypot(c - px2, r - py2);
        let v = Math.exp(-d1 * d1 * 1.1) * 235 + Math.exp(-d2 * d2 * 1.3) * 165;
        v += (Math.random() - 0.5) * 8;
        cur[i] = Math.max(0, Math.min(255, v));
      }
    }
    return cur;
  }

  function updateMotion(cur) {
    const N = settings.rows * settings.cols;
    if (a === null) { a = cur; b = cur; return; }
    const thr = threshold();
    let any = false;
    for (let i = 0; i < N; i++) {
      const d1 = Math.abs(cur[i] - b[i]);
      const d2 = Math.abs(b[i] - a[i]);
      let m = (d1 > thr && d2 > thr) ? Math.min(1, Math.min(d1, d2) / 70) : 0;
      if (settings.smoothing > 0) m = m * 0.6 + cellIntensity[i] * 0.4;
      cellIntensity[i] = m;
      if (m > 0.2) any = true;
    }
    a = b; b = cur;
    return any;
  }

  // ---- visuals ----
  function cellCenter(i) {
    const c = i % settings.cols, r = Math.floor(i / settings.cols);
    const cw = canvas.width / settings.cols, ch = canvas.height / settings.rows;
    return { x: cw * (c + 0.5), y: ch * (r + 0.5), cw, ch };
  }

  function fire(i, hz) {
    const { x, y } = cellCenter(i);
    const semis = Math.round(12 * Math.log2(hz / C4));
    const hue = hueFor(semis, settings.noteColor);
    glows.push({ x, y, r: 0, base: Math.min(canvas.width, canvas.height) * 0.09, hue, life: 1 });
    if (settings.ripples) ripples.push({ x, y, r: 6, life: 1, hue });
    const c = i % settings.cols;
    const panPos = (c / settings.cols) * 2 - 1;
    playNote(hz, panPos, semis);
    lastNote = noteName(hz);
    activeCount = 1;
  }

  function draw(now) {
    const W = canvas.width, H = canvas.height;
    cctx.clearRect(0, 0, W, H);
    cctx.fillStyle = '#05060c';
    cctx.fillRect(0, 0, W, H);

    // camera background
    if (settings.source === 'camera' && video.readyState >= 2 && video.videoWidth) {
      const vw = video.videoWidth, vh = video.videoHeight;
      const scale = Math.max(W / vw, H / vh);
      const dw = vw * scale, dh = vh * scale;
      const dx = (W - dw) / 2, dy = (H - dh) / 2;
      cctx.save();
      cctx.globalAlpha = settings.cameraOpacity;
      if (settings.grayscale) cctx.filter = 'grayscale(1)';
      if (settings.mirror) {
        cctx.translate(W, 0); cctx.scale(-1, 1);
      }
      cctx.drawImage(video, dx, dy, dw, dh);
      cctx.restore();
      cctx.filter = 'none';
    }

    // motion overlay
    const mc = settings.motionColor;
    for (let i = 0; i < settings.rows * settings.cols; i++) {
      const m = cellIntensity[i];
      if (m < 0.08) continue;
      const { x, y, cw, ch } = cellCenter(i);
      const rad = Math.min(cw, ch) * (0.6 + m * 0.6);
      const grd = cctx.createRadialGradient(x, y, 0, x, y, rad * 2.2);
      grd.addColorStop(0, hexA(mc, 0.55 * m * settings.glow));
      grd.addColorStop(1, hexA(mc, 0));
      cctx.fillStyle = grd;
      cctx.fillRect(x - rad * 2.2, y - rad * 2.2, rad * 4.4, rad * 4.4);
    }

    // grid lines
    if (settings.grid) {
      cctx.strokeStyle = 'rgba(255,255,255,0.06)';
      cctx.lineWidth = 1;
      const cw = W / settings.cols, ch = H / settings.rows;
      cctx.beginPath();
      for (let c = 1; c < settings.cols; c++) { cctx.moveTo(c * cw, 0); cctx.lineTo(c * cw, H); }
      for (let r = 1; r < settings.rows; r++) { cctx.moveTo(0, r * ch); cctx.lineTo(W, r * ch); }
      cctx.stroke();
    }

    // note glows (decay)
    for (let k = glows.length - 1; k >= 0; k--) {
      const g = glows[k];
      const t = 1 - g.life;
      const rad = g.base * (0.4 + t * 2.2) * (0.6 + settings.glow * 0.6);
      const alpha = g.life * 0.85 * settings.glow;
      const grd = cctx.createRadialGradient(g.x, g.y, 0, g.x, g.y, rad);
      grd.addColorStop(0, `hsla(${g.hue},90%,65%,${alpha})`);
      grd.addColorStop(0.6, `hsla(${g.hue},90%,55%,${alpha * 0.4})`);
      grd.addColorStop(1, `hsla(${g.hue},90%,50%,0)`);
      cctx.fillStyle = grd;
      cctx.beginPath(); cctx.arc(g.x, g.y, rad, 0, Math.PI * 2); cctx.fill();
      g.life -= 0.028;
      if (g.life <= 0) glows.splice(k, 1);
    }

    // ripples
    for (let k = ripples.length - 1; k >= 0; k--) {
      const rp = ripples[k];
      rp.r += Math.max(W, H) * 0.012;
      cctx.strokeStyle = `hsla(${rp.hue},90%,70%,${rp.life * 0.5})`;
      cctx.lineWidth = 2;
      cctx.beginPath(); cctx.arc(rp.x, rp.y, rp.r, 0, Math.PI * 2); cctx.stroke();
      rp.life -= 0.03;
      if (rp.life <= 0) ripples.splice(k, 1);
    }

    // note names
    if (settings.noteNames) {
      cctx.fillStyle = 'rgba(255,255,255,0.8)';
      cctx.font = `${Math.max(11, Math.min(W, H) / 34)}px ui-monospace, monospace`;
      cctx.textAlign = 'center'; cctx.textBaseline = 'middle';
      for (let r = 0; r < settings.rows; r++)
        for (let c = 0; c < settings.cols; c++) {
          const i = r * settings.cols + c;
          if (cellIntensity[i] < 0.1) continue;
          const { x, y } = cellCenter(i);
          cctx.fillText(noteName(notes[r][c]), x, y);
        }
    }
  }

  function hexA(hex, a) {
    const h = hex.replace('#', '');
    const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
    return `rgba(${r},${g},${b},${Math.max(0, Math.min(1, a))})`;
  }

  // ---- loop ----
  let lastTs = 0;
  function loop(ts) {
    raf = requestAnimationFrame(loop);
    const dt = lastTs ? Math.min(0.05, (ts - lastTs) / 1000) : 0.016;
    lastTs = ts;

    let cur;
    if (settings.source === 'demo') cur = sampleDemo(dt);
    else if (video.readyState >= 2) cur = sampleFromVideo();
    else return;

    const any = updateMotion(cur);
    if (any) {
      const now = performance.now();
      let count = 0;
      for (let i = 0; i < settings.rows * settings.cols; i++) {
        if (cellIntensity[i] > 0.2) {
          const hz = notes[Math.floor(i / settings.cols)][i % settings.cols];
          const cd = cooldown[i];
          if (settings.retrigger || now - cd > 220) {
            fire(i, hz);
            cooldown[i] = now;
            count++;
          }
        }
      }
      activeCount = count;
    } else {
      activeCount = 0;
    }

    draw(ts);
    updateHud();
  }

  let lastNote = '—';
  let activeCount = 0;
  function updateHud() {
    const mode = settings.source === 'demo' ? 'demo' : 'camera';
    hud.innerHTML =
      `<div class="ci-hud-row"><span class="ci-dot ${running && !muted ? 'on' : ''}"></span>` +
      `<span class="ci-hud-mode">${mode} · ${settings.rows}×${settings.cols}</span></div>` +
      `<div class="ci-hud-note">${lastNote}</div>` +
      `<div class="ci-hud-cells">${activeCount} active</div>`;
  }

  // ---- panel ----
  function val(key) { return settings[key]; }

  function makeRow(item) {
    const row = document.createElement('div');
    row.className = 'ctl ctl-' + item.type;
    const label = document.createElement('label');
    const name = document.createElement('span'); name.className = 'ctl-name'; name.textContent = item.label;
    label.appendChild(name);
    row.appendChild(label);

    let out = null;
    if (item.type === 'range') {
      const inp = document.createElement('input');
      inp.type = 'range'; inp.min = item.min; inp.max = item.max; inp.step = item.step;
      inp.value = val(item.key);
      const o = document.createElement('output'); o.textContent = fmt(item.key);
      row.appendChild(inp); row.appendChild(o); out = o;
      inp.addEventListener('input', () => {
        settings[item.key] = parseFloat(inp.value);
        o.textContent = fmt(item.key);
        onChange(item.key);
      });
    } else if (item.type === 'select') {
      const sel = document.createElement('select');
      for (const op of item.options) {
        const opEl = document.createElement('option'); opEl.value = op; opEl.textContent = op;
        sel.appendChild(opEl);
      }
      sel.value = val(item.key);
      sel.addEventListener('change', () => { settings[item.key] = sel.value; onChange(item.key); });
      row.appendChild(sel);
    } else if (item.type === 'toggle') {
      const inp = document.createElement('input'); inp.type = 'checkbox'; inp.checked = !!val(item.key);
      inp.addEventListener('change', () => { settings[item.key] = inp.checked; onChange(item.key); });
      row.appendChild(inp);
    } else if (item.type === 'color') {
      const inp = document.createElement('input'); inp.type = 'color'; inp.value = val(item.key);
      inp.addEventListener('input', () => { settings[item.key] = inp.value; onChange(item.key); });
      row.appendChild(inp);
    }

    row._showIf = item.showIf;
    row._item = item;
    if (out) row._out = out;
    return row;
  }

  function fmt(key) {
    const v = settings[key];
    if (key === 'noteLength') return v.toFixed(2) + 's';
    if (typeof v === 'number' && (key === 'volume' || key === 'brightness' || key === 'echo' || key === 'stereo' || key === 'cameraOpacity' || key === 'glow')) return Math.round(v * 100) + '%';
    return String(v);
  }

  function buildPanel() {
    panelBody.innerHTML = '';
    for (const g of SCHEMA) {
      const det = document.createElement('details');
      det.open = true;
      const sum = document.createElement('summary'); sum.textContent = g.group; det.appendChild(sum);
      for (const item of g.items) det.appendChild(makeRow(item));
      panelBody.appendChild(det);
    }
    refreshVisibility();
  }

  function refreshVisibility() {
    for (const det of panelBody.querySelectorAll('details')) {
      for (const row of det.querySelectorAll('.ctl')) {
        if (row._showIf) row.style.display = row._showIf(settings) ? '' : 'none';
        if (row._out) row._out.textContent = fmt(row._item.key);
      }
    }
  }

  function onChange(key) {
    saveSettings(settings);
    refreshVisibility();
    const structural = ['rows', 'cols', 'scale', 'octave', 'pitchMode', 'source'];
    if (structural.includes(key)) {
      if (['rows', 'cols', 'scale', 'octave', 'pitchMode'].includes(key)) buildNotes();
      if (key === 'source') restartSource();
      if (key === 'rows' || key === 'cols') { cellIntensity.fill(0); }
    }
    if (key === 'volume' && master) master.gain.value = settings.volume;
    if (key === 'echo') { if (fb) fb.gain.value = settings.echo * 0.4; if (wet) wet.gain.value = settings.echo; }
    updateHud();
  }

  // ---- sources ----
  let stream = null;
  function stopStream() {
    if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
    if (video.srcObject) video.srcObject = null;
  }

  async function startCamera() {
    stopStream();
    ensureAudio();
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
        audio: false,
      });
      video.srcObject = stream;
      await video.play();
    } catch (err) {
      toast('Camera blocked or unavailable: ' + err.message + ' — try the demo');
      return;
    }
    startRunning();
  }

  function startDemo() {
    stopStream();
    settings.source = 'demo';
    saveSettings(settings);
    buildPanel();
    ensureAudio();
    startRunning();
  }

  function restartSource() {
    if (settings.source === 'demo') startDemo();
    else startCamera();
  }

  function startRunning() {
    if (running) return;
    running = true;
    a = null; b = null;
    start.classList.add('hidden');
    if (!raf) raf = requestAnimationFrame(loop);
    toast(settings.source === 'demo' ? 'Demo mode — move happens automatically' : 'Live — move in front of the camera');
  }

  let toastTimer = 0;
  function toast(msg) {
    const el = $('ci-toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
  }

  // ---- toolbar / keys ----
  function togglePanel() { panel.classList.toggle('open'); }
  function toggleMute() {
    muted = !muted;
    $('ci-mute').textContent = muted ? 'Unmute' : 'Mute';
    $('ci-mute').classList.toggle('on', muted);
    if (muted && ctx) { ctx.suspend(); } else if (ctx) { ctx.resume(); }
    updateHud();
  }
  function toggleFull() {
    if (document.fullscreenElement) document.exitFullscreen();
    else root.requestFullscreen && root.requestFullscreen();
  }

  $('ci-settings').addEventListener('click', togglePanel);
  $('ci-panel-close').addEventListener('click', togglePanel);
  $('ci-mute').addEventListener('click', toggleMute);
  $('ci-full').addEventListener('click', toggleFull);
  $('ci-start-cam').addEventListener('click', () => { settings.source = 'camera'; saveSettings(settings); buildPanel(); startCamera(); });
  $('ci-start-demo').addEventListener('click', startDemo);
  $('ci-reset').addEventListener('click', () => {
    settings = { ...DEFAULTS }; saveSettings(settings); buildNotes(); buildPanel(); restartSource();
  });
  $('ci-preset-save').addEventListener('click', () => { saveSettings(settings); toast('Preset saved to this browser'); });

  window.addEventListener('keydown', (e) => {
    if (e.target && /input|select|textarea/i.test(e.target.tagName)) return;
    const k = e.key.toLowerCase();
    if (k === 's') togglePanel();
    else if (k === 'm') toggleMute();
    else if (k === 'f') toggleFull();
  });

  // ---- resize ----
  function resize() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.floor(root.clientWidth * dpr);
    canvas.height = Math.floor(root.clientHeight * dpr);
    canvas.style.width = root.clientWidth + 'px';
    canvas.style.height = root.clientHeight + 'px';
  }
  window.addEventListener('resize', resize);

  // ---- work canvases ----
  const workCanvas = document.createElement('canvas');
  const wctx = workCanvas.getContext('2d', { willReadFrequently: true });

  // ---- boot ----
  buildNotes();
  buildPanel();
  resize();
  updateHud();
  raf = requestAnimationFrame(loop);

  return {
    destroy() {
      cancelAnimationFrame(raf);
      stopStream();
      if (ctx) ctx.close();
    },
  };
}
