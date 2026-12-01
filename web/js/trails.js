// Satellite / aircraft trail detection: a Hough transform on a downsampled, background-subtracted
// luminance image, verified by looking for a long *continuous* bright run along each candidate line
// (stars line up by chance, but they never form a 100-pixel unbroken streak).
// Used by DeepStack (mask trails in every sub before integration) and PixelLab (paint them out).

// lum: Float32Array W×H (any linear units). Returns [{x0, y0, x1, y1, hw}] in full-resolution pixels (hw = half width).
export function detectTrails(lum, W, H, opts = {}) {
  const f = Math.max(1, Math.round(Math.max(W, H) / 640)); // downsample factor
  const w = Math.floor(W / f), h = Math.floor(H / f), n = w * h;
  const d = new Float32Array(n);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0; for (let j = 0; j < f; j++) { const row = (y * f + j) * W + x * f; for (let i = 0; i < f; i++) s += lum[row + i]; }
    d[y * w + x] = s / (f * f);
  }
  // local background (coarse grid of medians) and robust noise
  const G = 24, gx = Math.ceil(w / G), gy = Math.ceil(h / G), bg = new Float32Array(gx * gy);
  for (let j = 0; j < gy; j++) for (let i = 0; i < gx; i++) {
    const s = []; for (let y = j * G; y < Math.min(h, (j + 1) * G); y += 2) for (let x = i * G; x < Math.min(w, (i + 1) * G); x += 2) { const v = d[y * w + x]; if (Number.isFinite(v)) s.push(v); }
    s.sort((a, b) => a - b); bg[j * gx + i] = s.length ? s[s.length >> 1] : 0;
  }
  const res = new Float32Array(n); const samp = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const fx = Math.min(gx - 1.001, Math.max(0, x / G - 0.5)), fy = Math.min(gy - 1.001, Math.max(0, y / G - 0.5));
    const i0 = Math.floor(fx), j0 = Math.floor(fy), u = fx - i0, v = fy - j0, i1 = Math.min(gx - 1, i0 + 1), j1 = Math.min(gy - 1, j0 + 1);
    const b = bg[j0 * gx + i0] * (1 - u) * (1 - v) + bg[j0 * gx + i1] * u * (1 - v) + bg[j1 * gx + i0] * (1 - u) * v + bg[j1 * gx + i1] * u * v;
    const r = d[y * w + x] - b; res[y * w + x] = Number.isFinite(r) ? r : 0; if (((x * 7 + y * 13) & 15) === 0) samp.push(Math.abs(res[y * w + x]));
  }
  samp.sort((a, b) => a - b); const sigma = Math.max(1e-9, (samp[samp.length >> 1] || 0) * 1.4826);
  const thr = (opts.sigma || 3) * sigma;
  // candidate pixels; very bright compact blobs (stars) are down-weighted by requiring a non-isotropic neighbourhood
  const cand = [];
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) { const i = y * w + x; if (res[i] > thr) cand.push(i); }
  if (cand.length > n * 0.25 || cand.length < 20) return [];
  const NT = 180, diag = Math.ceil(Math.hypot(w, h)), NR = diag * 2 + 1;
  const cs = new Float32Array(NT), sn = new Float32Array(NT);
  for (let t = 0; t < NT; t++) { cs[t] = Math.cos((t * Math.PI) / NT); sn[t] = Math.sin((t * Math.PI) / NT); }
  const acc = new Int32Array(NT * NR);
  const vote = (i, s) => { const x = i % w, y = (i / w) | 0; for (let t = 0; t < NT; t++) acc[t * NR + Math.round(x * cs[t] + y * sn[t]) + diag] += s; };
  for (const i of cand) vote(i, 1);
  const on = new Uint8Array(n); for (const i of cand) on[i] = 1;
  const used = new Uint8Array(n); // pixels of trails already found (so a crossing doesn't split the next one)
  const lines = []; const minRun = opts.minRun || Math.max(40, Math.min(w, h) * 0.12);
  for (let iter = 0; iter < (opts.max || 16); iter++) {
    let best = 0, bi = -1; for (let i = 0; i < acc.length; i++) if (acc[i] > best) { best = acc[i]; bi = i; }
    if (best < minRun * 0.6) break;
    const t = Math.floor(bi / NR);
    // refine the Hough peak (its angle is quantized) with a principal-axis fit of the nearby candidate pixels
    let c = cs[t], s = sn[t], rho = (bi % NR) - diag;
    for (const tol of [4, 2.5, 1.8]) {
      let n0 = 0, mx = 0, my = 0; const pts = [];
      for (const i of cand) { if (!on[i]) continue; const x = i % w, y = (i / w) | 0; if (Math.abs(x * c + y * s - rho) <= tol) { pts.push(x, y); mx += x; my += y; n0++; } }
      if (n0 < 8) break;
      mx /= n0; my /= n0; let sxx = 0, syy = 0, sxy = 0;
      for (let k = 0; k < pts.length; k += 2) { const dx = pts[k] - mx, dy = pts[k + 1] - my; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }
      const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy); // direction of the line
      c = -Math.sin(ang); s = Math.cos(ang); rho = mx * c + my * s;
    }
    // walk the line, find the longest run of 'on' pixels allowing small gaps
    const x0 = rho * c, y0 = rho * s; // closest point to origin
    let runA = 0, runB = 0, curA = null, gap = 0, bestLen = 0;
    const span = diag;
    for (let q = -span; q <= span; q++) {
      const x = Math.round(x0 - q * s), y = Math.round(y0 + q * c);
      if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) { if (curA !== null && q - 1 - curA - gap > bestLen) { bestLen = q - 1 - curA - gap; runA = curA; runB = q - 1 - gap; } curA = null; gap = 0; continue; }
      let hit = 0; for (let o = -2; o <= 2 && !hit; o++) { const xx = Math.round(x0 - q * s + o * c), yy = Math.round(y0 + q * c + o * s); if (xx >= 0 && yy >= 0 && xx < w && yy < h) hit = on[yy * w + xx] || used[yy * w + xx]; }
      if (hit) { if (curA === null) curA = q; gap = 0; }
      else if (curA !== null) { gap++; if (gap > 4) { const len = q - gap - curA; if (len > bestLen) { bestLen = len; runA = curA; runB = q - gap; } curA = null; gap = 0; } }
    }
    // un-vote this line's pixels so the next strongest line can surface
    const unvote = new Set();
    for (const i of cand) { if (!on[i]) continue; const x = i % w, y = (i / w) | 0; if (Math.abs(x * c + y * s - rho) <= 3) unvote.add(i); }
    for (const i of cand) { if (!on[i]) continue; const x = i % w, y = (i / w) | 0; if (Math.abs(x * cs[t] + y * sn[t] - ((bi % NR) - diag)) <= 1.5) unvote.add(i); } // and the raw peak's own pixels
    for (const i of unvote) { vote(i, -1); on[i] = 0; }
    if (bestLen < minRun) { if (!unvote.size) break; continue; }
    // a trail is evenly bright along its length; a chain of stars is mostly gaps with bright spikes
    { const v = []; for (let q = runA; q <= runB; q++) { let m = -Infinity; for (let o = -1; o <= 1; o++) { const xx = Math.round(x0 - q * s + o * c), yy = Math.round(y0 + q * c + o * s); if (xx >= 0 && yy >= 0 && xx < w && yy < h) m = Math.max(m, res[yy * w + xx]); } v.push(m); }
      const fill = v.filter((x) => x > thr * 0.7).length / v.length; v.sort((a2, b2) => a2 - b2); const med = v[v.length >> 1], p90 = v[Math.floor(v.length * 0.9)];
      if (fill < 0.75 || p90 > Math.max(med, thr) * 5) continue; }
    // width: perpendicular extent of above-threshold signal on each side, at points along the run.
    // A trail is a narrow ridge, bright in the middle and dark on both sides; an edge (horizon, tree line,
    // frame border, nebula boundary) is bright on one side only.
    const side = [[], []];
    for (let k = 1; k <= 15; k++) {
      const q = runA + ((runB - runA) * k) / 16; const cx = x0 - q * s, cy = y0 + q * c;
      [-1, 1].forEach((sg, si) => { let o = 1; for (; o < 40; o++) { const x = Math.round(cx + sg * o * c), y = Math.round(cy + sg * o * s); if (x < 0 || y < 0 || x >= w || y >= h || res[y * w + x] < thr * 0.6) break; } side[si].push(o); });
    }
    const medOf = (a2) => a2.sort((p, q2) => p - q2)[a2.length >> 1];
    const wA = medOf(side[0]), wB = medOf(side[1]), hw = Math.max(wA, wB, 1);
    if (hw >= 12 || Math.max(wA, wB) > 2.5 * Math.min(wA, wB) + 2) continue; // broad region or a one-sided edge, not a trail
    // ridge test against the sky right beside the line: a trail stands out from *both* sides by about the same amount
    { let pass = 0, tot = 0; const at = (x, y) => { const X = Math.round(x), Y = Math.round(y); return X >= 0 && Y >= 0 && X < w && Y < h ? d[Y * w + X] : NaN; };
      for (let q = runA; q <= runB; q += 2) {
        const cx = x0 - q * s, cy = y0 + q * c; let C = -Infinity; for (let o = -1; o <= 1; o++) { const v0 = at(cx + o * c, cy + o * s); if (v0 > C) C = v0; }
        const sideV = (sg) => { const v = []; for (let o = hw + 3; o <= hw + 7; o++) { const v0 = at(cx + sg * o * c, cy + sg * o * s); if (Number.isFinite(v0)) v.push(v0); } return v.length ? v.sort((p, q2) => p - q2)[v.length >> 1] : NaN; };
        const Ls = sideV(-1), Rs = sideV(1); if (!Number.isFinite(C) || !Number.isFinite(Ls) || !Number.isFinite(Rs)) continue;
        tot++; const con = C - (Ls + Rs) / 2; if (con > thr * 0.8 && Math.abs(Ls - Rs) < 0.5 * con) pass++;
      }
      if (!tot || pass / tot < 0.7) continue; }
    for (const i of unvote) used[i] = 1;
    const ext = 6; // extend past the detected ends a little
    lines.push({ x0: (x0 - (runA - ext) * s + 0.5) * f, y0: (y0 + (runA - ext) * c + 0.5) * f, x1: (x0 - (runB + ext) * s + 0.5) * f, y1: (y0 + (runB + ext) * c + 0.5) * f, hw: (hw + 1.5) * f + 1, len: bestLen * f });
  }
  return lines;
}

// Visit every pixel within hw of each line segment
function eachPixel(lines, W, H, fn) {
  for (const L of lines) {
    const dx = L.x1 - L.x0, dy = L.y1 - L.y0, len = Math.hypot(dx, dy) || 1, ux = dx / len, uy = dy / len;
    const xa = Math.max(0, Math.floor(Math.min(L.x0, L.x1) - L.hw)), xb = Math.min(W - 1, Math.ceil(Math.max(L.x0, L.x1) + L.hw));
    const ya = Math.max(0, Math.floor(Math.min(L.y0, L.y1) - L.hw)), yb = Math.min(H - 1, Math.ceil(Math.max(L.y0, L.y1) + L.hw));
    for (let y = ya; y <= yb; y++) for (let x = xa; x <= xb; x++) {
      const px = x + 0.5 - L.x0, py = y + 0.5 - L.y0, along = px * ux + py * uy; if (along < 0 || along > len) continue;
      const perp = px * -uy + py * ux; if (Math.abs(perp) <= L.hw) fn(y * W + x, x, y, perp, L, ux, uy);
    }
  }
}
// Stacking: drop the trail pixels (NaN = "no data", the stacker skips them)
export function maskTrails(chans, W, H, lines) { let n = 0; eachPixel(lines, W, H, (i) => { for (const a of chans) a[i] = NaN; n++; }); return n; }
// Processing: replace trail pixels with the median of clean pixels just beside the trail
export function inpaintTrails(chans, W, H, lines) {
  let n = 0;
  eachPixel(lines, W, H, (i, x, y, perp, L, ux, uy) => {
    const nx = -uy, ny = ux; const off = L.hw + 2;
    for (const a of chans) {
      const v = [];
      for (const sg of [-1, 1]) for (const o of [0, 1.5, 3]) for (const al of [-2, 0, 2]) {
        const sx = Math.round(x + nx * (sg * off + sg * o - perp) + ux * al), sy = Math.round(y + ny * (sg * off + sg * o - perp) + uy * al);
        if (sx >= 0 && sy >= 0 && sx < W && sy < H) { const q = a[sy * W + sx]; if (Number.isFinite(q)) v.push(q); }
      }
      if (v.length) { v.sort((p, q) => p - q); a[i] = v[v.length >> 1]; }
    }
    n++;
  });
  return n;
}
