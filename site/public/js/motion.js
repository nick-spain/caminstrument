// Motion detection: three-frame differencing on a small, slightly blurred copy
// of the camera image, then a per-cell "activity" value for a cols x rows grid.
//
// A pixel counts as moving only if it changed between frames 1->2 AND 2->3,
// which ignores one-frame flicker. On top of that:
//  - Shadow filter: a shadow makes a spot darker but keeps its color, so
//    brightness-only changes are ignored.
//  - Auto threshold: in low light, webcams add noise; the threshold rises with
//    the measured noise level.
//  - Lighting flash rejection: when most of the image changes at once (lights,
//    camera auto-exposure), the frame is ignored.
//
// Two engines, one contract, identical output shape:
//  - OpenCV.js (self-hosted, js/vendor/opencv.js) is the primary path. It does
//    the image work in the real engine: cvtColor (BGR2GRAY + BGR2HSV),
//    GaussianBlur, absdiff (x2), threshold, bitwise AND/OR, erode,
//    countNonZero. The shadow filter is expressed in OpenCV terms: a "real"
//    change is one whose saturation or hue also changed (a shadow keeps H/S
//    but a hand does not), or a large relative brightness drop (an object), or
//    a region too dark to judge color.
//  - Canvas/JS is the fallback, used until the WASM module finishes its async
//    init and, permanently, if OpenCV ever throws. It is the proven pure-JS
//    implementation, so the app never errors.

const CHROMA_DARK = 24; // below this brightness, color is too noisy to trust

// OpenCV.js constants (present in the self-hosted 4.10.0 build; verified).
const OC = {
  CV_8UC1: 0,
  CV_8UC3: 16,
  COLOR_BGR2GRAY: 6,
  COLOR_BGR2HSV: 40,
  THRESH_BINARY: 0,
  MORPH_RECT: 0,
};

export class MotionDetector {
  constructor() {
    this.canvas = document.createElement('canvas');
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    this.w = 0;
    this.h = 0;
    this.filled = 0;
    this.gridKey = '';
    this.noise = 0; // smoothed noise estimate (median luma difference)
    this.effThreshold = 0;
    this.flash = false;

    // Engine bookkeeping. `engine` is "opencv" or "canvas", set on the first
    // frame each path produces (read-only for consumers).
    this.engine = 'canvas';
    this._cvDead = false; // sticky: if the OpenCV path throws, stop trying
    this._cvErrShown = false;
    this._cvLoading = false;

    // JS-fallback buffers.
    this.frames = [];
    this.planes = {
      r: new Uint8Array(0), g: new Uint8Array(0), l: new Uint8Array(0),
      tmp: new Uint8Array(0), raw: new Uint8Array(0), eroded: new Uint8Array(0),
    };
    this.hist = new Uint32Array(256); // histogram for the auto threshold

    // OpenCV buffers (created lazily in _cvResize).
    this._cv = null;
    this._w = 0;
    this._h = 0;
    this._hist = []; // ring of the 3 most recent frames (oldest -> newest)
    this._pool = []; // free slot objects for reuse

    // Kick off the ~10 MB WASM download early so it is ready by the time the
    // user starts the camera. Idempotent; no-op if already loaded/loading.
    this.loadOpenCV();
  }

  /**
   * Lazily inject the self-hosted OpenCV.js script. Base-agnostic: resolved
   * relative to this module's own URL (js/motion.js -> js/vendor/opencv.js),
   * so it works at "/" or under a subpath such as "/caminstrument".
   */
  loadOpenCV() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (window.cv || this._cvLoading) return;
    this._cvLoading = true;
    let src;
    try {
      src = new URL('vendor/opencv.js', import.meta.url).href;
    } catch (_e) {
      return; // not a module context; the JS fallback covers us
    }
    const s = document.createElement('script');
    s.src = src;
    s.async = false;
    s.onerror = () => { this._cvLoading = false; };
    (document.head || document.documentElement).appendChild(s);
  }

  /** Forget previous frames (after a source or resolution change). */
  reset() {
    this.filled = 0;
    this._hist.length = 0;
    while (this._pool.length) this._pool.pop();
  }

  /** Route a frame to the best available engine, with a hard JS fallback. */
  process(source, srcW, srcH, o) {
    if (!srcW || !srcH) return null;
    if (window.cv && typeof window.cv.Mat === 'function' && !this._cvDead) {
      try {
        const r = this._processCV(source, srcW, srcH, o);
        if (r) { this.engine = 'opencv'; return r; }
      } catch (e) {
        this._cvDead = true;
        if (!this._cvErrShown) {
          this._cvErrShown = true;
          // eslint-disable-next-line no-console
          console.warn('[caminstrument] OpenCV path unavailable, using canvas fallback:', e);
        }
      }
    }
    const r = this._processJS(source, srcW, srcH, o);
    if (r) this.engine = 'canvas';
    return r;
  }

  // =============================================================== OpenCV ==

  _m8() { return new window.cv.Mat(this._h, this._w, OC.CV_8UC1); }
  _m8c() { return new window.cv.Mat(this._h, this._w, OC.CV_8UC3); }

  _cvResize(w, h) {
    const cv = window.cv;
    this._w = w;
    this._h = h;
    this._cvW = w;
    this._cvH = h;
    const c = {};
    c.bgr = this._m8c();
    c.bgrB = this._m8c();
    c.hsv = this._m8c();
    for (const suf of ['1', '2']) {
      c['L' + suf] = this._m8();
      c['ML' + suf] = this._m8();
      c['mObj' + suf] = this._m8();
      c['mDark' + suf] = this._m8();
      c['DH' + suf] = this._m8();
      c['DS' + suf] = this._m8();
      c['TH' + suf] = this._m8();
      c['TS' + suf] = this._m8();
      c['MC' + suf] = this._m8();
      c['OA' + suf] = this._m8();
      c['OB' + suf] = this._m8();
      c['RE' + suf] = this._m8();
    }
    c.M0 = this._m8();
    c.M1 = this._m8();
    c.moving = this._m8();
    c.maskF = this._m8();
    c.kernel = cv.getStructuringElement(OC.MORPH_RECT, new cv.Size(2, 2));
    c.newSlot = () => ({ g: this._m8(), hh: this._m8(), ss: this._m8() });
    this._cv = c;
    this._hist = [];
    this._pool = [];
  }

  _cvSlot() {
    return this._pool.length ? this._pool.pop() : this._cv.newSlot();
  }

  _cvRelease() {
    const c = this._cv;
    this._cv = null;
    const hist = this._hist;
    const pool = this._pool;
    this._hist = [];
    this._pool = [];
    if (!c) return;
    try {
      for (const list of [hist, pool]) {
        for (const s of list) { s.g.delete(); s.hh.delete(); s.ss.delete(); }
      }
      for (const k in c) {
        const v = c[k];
        if (v && typeof v.delete === 'function') v.delete();
      }
    } catch (_e) {}
  }

  _processCV(source, srcW, srcH, o) {
    const cv = window.cv;
    const w = Math.max(16, o.procWidth | 0);
    const h = Math.max(1, Math.round((w * srcH) / srcW));
    if (this._cv === null || this._cvW !== w || this._cvH !== h) {
      this._cvRelease();
      this._cvResize(w, h);
      this.w = w; this.h = h; this.gridKey = '';
    }
    const c = this._cv;
    const n = w * h;

    // 1. Draw (mirrored to match the screen) and read pixels.
    const ctx = this.ctx;
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w; this.canvas.height = h;
    }
    if (o.mirror) ctx.setTransform(-1, 0, 0, 1, w, 0);
    else ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(source, 0, 0, w, h);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const px = ctx.getImageData(0, 0, w, h).data;

    // 2. Build a BGR 8UC3 mat from RGBA bytes.
    const bd = c.bgr.data;
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      bd[i * 3] = px[j + 2]; bd[i * 3 + 1] = px[j + 1]; bd[i * 3 + 2] = px[j];
    }

    // 3. Blur to calm sensor noise (out-of-place to avoid in-place edge cases).
    const passes = o.smoothing | 0;
    if (passes > 0) {
      const k = (3 + 2 * (passes - 1)) | 0;
      const sz = new cv.Size(k, k);
      for (let p = 0; p < passes; p++) {
        cv.GaussianBlur(c.bgr, c.bgrB, sz, 0);
        c.bgr.data.set(c.bgrB.data);
      }
    }

    // 4. Derive gray (luma) + hue/sat planes into a fresh ring slot.
    const slot = this._cvSlot();
    cv.cvtColor(c.bgr, slot.g, OC.COLOR_BGR2GRAY);
    cv.cvtColor(c.bgr, c.hsv, OC.COLOR_BGR2HSV);
    const hh = slot.hh.data, ss = slot.ss.data, hd = c.hsv.data;
    for (let i = 0; i < n; i++) { hh[i] = hd[i * 3]; ss[i] = hd[i * 3 + 1]; }

    // 5. Commit into the 3-deep ring (oldest slot recycled to the pool).
    this._hist.push(slot);
    if (this._hist.length > 3) this._pool.push(this._hist.shift());
    if (this._hist.length < 3) return null; // still warming up
    const P = this._hist[0];
    const C = this._hist[1];
    const N = this._hist[2];

    // 6. Auto threshold from the luma diff (median), matching the JS path.
    cv.absdiff(N.g, C.g, c.L1);
    let thr = o.threshold;
    if (o.autoThreshold) {
      const ld = c.L1.data, hist = this.hist;
      for (let i = 0; i < 256; i++) hist[i] = 0;
      for (let i = 0; i < n; i++) hist[ld[i]]++;
      let acc = 0, median = 0;
      while (median < 255 && acc + hist[median] < n / 2) acc += hist[median++];
      this.noise = this.noise ? this.noise * 0.9 + median * 0.1 : median;
      thr = Math.max(thr, Math.round(this.noise * 5 + 6));
    }
    this.effThreshold = thr;

    // 7. Per-pair "real change" computation.
    const sf = o.shadowFilter;
    const hTol = Math.round(2 + 8 * sf);
    const sTol = Math.round(3 + 15 * sf);
    const objFrac = 1 - (0.6 - 0.3 * sf); // object if lum > objFrac * hi

    const pair = (A, B, suf) => {
      const L = c['L' + suf], ML = c['ML' + suf], mObj = c['mObj' + suf],
        mDark = c['mDark' + suf], DH = c['DH' + suf], DS = c['DS' + suf],
        TH = c['TH' + suf], TS = c['TS' + suf], MC = c['MC' + suf],
        OA = c['OA' + suf], OB = c['OB' + suf], RE = c['RE' + suf];
      cv.absdiff(A.g, B.g, L);
      cv.threshold(L, ML, thr, 255, OC.THRESH_BINARY);
      if (sf > 0) {
        const gA = A.g.data, gB = B.g.data, ld = L.data,
          mo = mObj.data, md = mDark.data;
        for (let i = 0; i < n; i++) {
          const a = gA[i], b = gB[i];
          const mx = a > b ? a : b, mn = a > b ? b : a;
          mo[i] = (mx > 0 && ld[i] > objFrac * mx) ? 255 : 0;
          md[i] = (mn < CHROMA_DARK) ? 255 : 0;
        }
        cv.absdiff(A.hh, B.hh, DH);
        cv.absdiff(A.ss, B.ss, DS);
        cv.threshold(DH, TH, hTol, 255, OC.THRESH_BINARY);
        cv.threshold(DS, TS, sTol, 255, OC.THRESH_BINARY);
        cv.bitwise_or(TH, TS, MC); // chroma changed
        cv.bitwise_or(mObj, mDark, OA);
        cv.bitwise_or(OA, MC, OB); // (obj | dark) | chroma
        cv.bitwise_and(ML, OB, RE); // real = luma & (obj | dark | chroma)
      } else {
        RE.data.set(ML.data); // shadow filter off: every brightness change is real
      }
    };
    pair(N, C, '1');
    pair(C, P, '2');

    // 8. Combine: moving = (ML1 & ML2) & (RE1 | RE2).
    if (sf > 0) {
      cv.bitwise_and(c.ML1, c.ML2, c.M0);
      cv.bitwise_or(c.RE1, c.RE2, c.M1);
      cv.bitwise_and(c.M0, c.M1, c.moving);
    } else {
      cv.bitwise_and(c.ML1, c.ML2, c.moving);
    }

    // 9. Denoise (2x2 erosion ~= the JS 2x2 AND).
    if (o.denoise) cv.erode(c.moving, c.maskF, c.kernel);
    else c.maskF.data.set(c.moving.data);

    // 10. Count + flash.
    const rawCount = cv.countNonZero(c.maskF);
    const ratio = rawCount / n;
    const flash = o.flashLimit < 1 && ratio > o.flashLimit;
    this.flash = flash;

    // 11. Build the binary mask + per-grid activity.
    const md2 = c.maskF.data;
    const mask = new Uint8Array(n);
    for (let i = 0; i < n; i++) mask[i] = md2[i] ? 1 : 0;
    const { grid, cellPixels } = this._layoutGrid(o.cols, o.rows, w, h);
    const activity = new Float32Array(grid.length);
    if (!flash) {
      for (let i = 0; i < n; i++) if (mask[i]) activity[grid[i]]++;
      const inv = 1 / cellPixels;
      for (let cidx = 0; cidx < activity.length; cidx++) activity[cidx] *= inv;
    }

    return {
      w, h, mask, activity,
      cols: o.cols, rows: o.rows,
      amount: Math.min(1, ratio * 3),
      flash, threshold: thr,
    };
  }

  // ============================================================== Canvas/JS ==

  _processJS(source, srcW, srcH, o) {
    if (!srcW || !srcH) return null;
    const w = Math.max(16, o.procWidth | 0);
    const h = Math.max(1, Math.round((w * srcH) / srcW));
    // Guard on the real invariant (plane size), not just this.w/this.h: the CV
    // path also writes this.w/this.h but never sizes this.planes, so a JS frame
    // after a CV frame would otherwise write into zero-length planes (no-op)
    // and emit an empty mask.
    if (w !== this.w || h !== this.h || this.planes.r.length !== w * h) this._resize(w, h);
    const n = w * h;
    const ctx = this.ctx;
    if (o.mirror) ctx.setTransform(-1, 0, 0, 1, w, 0);
    else ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(source, 0, 0, w, h);
    ctx.setTransform(1, 0, 0, 1, 0, 0);

    const px = ctx.getImageData(0, 0, w, h).data;
    const pl = this.planes;
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      const r = px[j], g = px[j + 1], b = px[j + 2];
      pl.r[i] = r; pl.g[i] = g;
      pl.l[i] = (r * 77 + g * 150 + b * 29) >> 8;
      const s = r + g + b || 1;
      pl.r[i] = (r * 255) / s;
      pl.g[i] = (g * 255) / s;
    }

    const passes = o.smoothing | 0;
    if (passes > 0) for (let p = 0; p < passes; p++) this._blur(w, h, 1);

    if (this.filled === 0) {
      this.frames.push({ r: pl.r.slice(0), g: pl.g.slice(0), l: pl.l.slice(0) });
      this.filled = 1;
      return null;
    }
    this.frames.push({ r: pl.r.slice(0), g: pl.g.slice(0), l: pl.l.slice(0) });
    if (this.frames.length > 3) this.frames.shift();
    if (this.filled < 3) { this.filled++; return null; }
    this.filled = 3;

    const f0 = this.frames[0], f1 = this.frames[1], f2 = this.frames[2];
    let thr = o.threshold;
    if (o.autoThreshold) {
      const hist = this.hist;
      for (let i = 0; i < 256; i++) hist[i] = 0;
      for (let i = 0; i < n; i++) hist[Math.abs(f2.l[i] - f1.l[i])]++;
      let acc = 0, median = 0;
      while (median < 255 && acc + hist[median] < n / 2) acc += hist[median++];
      this.noise = this.noise ? this.noise * 0.9 + median * 0.1 : median;
      thr = Math.max(thr, Math.round(this.noise * 5 + 6));
    }
    this.effThreshold = thr;

    const sf = o.shadowFilter;
    const chromaTol = 3 + 15 * sf;
    const minRatio = 0.6 - 0.3 * sf;
    const raw = pl.raw;
    for (let i = 0; i < n; i++) {
      const real = this._change(f0, f1, f2, i, thr, sf, chromaTol, minRatio);
      raw[i] = real ? 1 : 0;
    }

    if (o.denoise) this._erode2x2(n, raw, pl.eroded);
    else pl.eroded.set(raw);
    const eroded = o.denoise ? pl.eroded : raw;

    let rawCount = 0;
    for (let i = 0; i < n; i++) if (eroded[i]) rawCount++;
    const ratio = rawCount / n;
    const flash = o.flashLimit < 1 && ratio > o.flashLimit;
    this.flash = flash;

    const { grid, cellPixels } = this._layoutGrid(o.cols, o.rows, w, h);
    const activity = new Float32Array(grid.length);
    if (!flash) {
      for (let i = 0; i < n; i++) if (eroded[i]) activity[grid[i]]++;
      const inv = 1 / cellPixels;
      for (let c = 0; c < activity.length; c++) activity[c] *= inv;
    }

    return {
      w, h, mask: new Uint8Array(eroded), activity,
      cols: o.cols, rows: o.rows,
      amount: Math.min(1, ratio * 3),
      flash, threshold: thr,
    };
  }

  /**
   * Is pixel `i` a genuine change (2) or not (0)?
   * A shadow is dark but same-color, so a brightness-only change (1) is
   * discarded. When the image is too dark to judge color, luma changes pass.
   */
  _change(f0, f1, f2, i, thr, sf, chromaTol, minRatio) {
    const la = f2.l[i], lb = f1.l[i], lc = f0.l[i];
    const d1 = Math.abs(la - lb), d2 = Math.abs(lb - lc);
    if (d1 < thr || d2 < thr) return 0;
    if (sf <= 0) return 2;
    let hi = la, lo = lb;
    if (lc > hi) hi = lc;
    if (lc < lo) lo = lc;
    if (hi === 0) return 0;
    if (Math.max(d1, d2) > (1 - minRatio) * hi) return 2;
    const sum = f1.r[i] + f1.g[i];
    if (sum < CHROMA_DARK * 3) return 2;
    const dr = Math.abs(f2.r[i] - f1.r[i]);
    const dg = Math.abs(f2.g[i] - f1.g[i]);
    return (dr + dg) > chromaTol ? 2 : 0;
  }

  // -------------------------------------------------------------- shared ==

  _resize(w, h) {
    const n = w * h;
    this.w = w; this.h = h;
    this.canvas.width = w;
    this.canvas.height = h;
    const pl = this.planes;
    for (const k of ['r', 'g', 'l', 'tmp']) pl[k] = new Uint8Array(n);
    pl.raw = new Uint8Array(n);
    pl.eroded = new Uint8Array(n);
    this.frames.length = 0;
    this.filled = 0;
    this.gridKey = '';
  }

  _layoutGrid(cols, rows, w, h) {
    const key = cols + 'x' + rows;
    if (this.gridKey === key && this._gridCache &&
        this._gridCache.cols === cols && this._gridCache.rows === rows) {
      return this._gridCache;
    }
    const n = w * h;
    const cw = Math.ceil(w / cols), ch = Math.ceil(h / rows);
    const grid = new Uint32Array(n);
    for (let y = 0; y < h; y++) {
      const gy = Math.min(rows - 1, (y / ch) | 0);
      for (let x = 0; x < w; x++) {
        const gx = Math.min(cols - 1, (x / cw) | 0);
        grid[y * w + x] = gy * cols + gx;
      }
    }
    const cellPixels = Math.round(n / (cols * rows));
    this._gridCache = { grid, cellPixels, cols, rows };
    this.gridKey = key;
    return this._gridCache;
  }

  _blur(w, h, passes) {
    const pl = this.planes;
    const tmp = pl.tmp;
    for (let p = 0; p < passes; p++) {
      for (const k of ['r', 'g', 'l']) {
        const src = pl[k];
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            let sum = 0, cnt = 0;
            for (let dy = -1; dy <= 1; dy++) {
              const yy = y + dy;
              if (yy < 0 || yy >= h) continue;
              for (let dx = -1; dx <= 1; dx++) {
                const xx = x + dx;
                if (xx < 0 || xx >= w) continue;
                sum += src[yy * w + xx];
                cnt++;
              }
            }
            tmp[y * w + x] = Math.round(sum / cnt);
          }
        }
        pl[k].set(tmp);
      }
    }
  }

  _erode2x2(n, raw, out) {
    const w = this.w, h = this.h;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const right = x + 1 < w, down = y + 1 < h;
        out[i] =
          raw[i] &&
          (right ? raw[i + 1] : raw[i]) &&
          (down ? raw[i + w] : raw[i]) &&
          (right && down ? raw[i + w + 1] : raw[i]) ? 1 : 0;
      }
    }
  }
}

export const motion = new MotionDetector();
