// Mission Control — the space programme: R&D tree, spacecraft designer, launch contracts, fleet
// operations, a live satellite tracker for the shared sky, and your own space telescopes.
import { h, toast, select, confirmDlg, dialog, promptDlg, renderDock } from '../wm.js';
import { lineChart } from '../components.js';
import * as A from '../astro.js';
import { G, on, off, emit, save, fmtDate, fmtTime, isSandbox, idbSet } from '../state.js';
import { GEAR, LOC, money, sensorAt, filterLabel } from '../gear.js';
import * as SAT from '../space.js';
import * as S from '../session.js';
import { renderRecipe, makeThumb, rgbaToCanvas } from '../imaging.js';
import { findLocal, sesame, cat } from '../catalog.js';
import { ensureSpace, frameBytes, fmtBytes } from '../storage.js';
import { gibsUrl } from '../geo.js';
import { uid, mulberry32, hashStr } from '../util.js';

const DAY = 86400000;
let BRIGHT = [];
const bearing = (a, b) => { const p1 = a.lat * A.D2R, p2 = b.lat * A.D2R, dl = (b.lon - a.lon) * A.D2R; return (Math.atan2(Math.sin(dl) * Math.cos(p2), Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl)) * A.R2D + 360) % 360; };
const compass = (az) => ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'][Math.round(az / 45) % 8];
const signed = (n) => { const r = Math.round(n); return r > 0 ? '+' + money(r) : r < 0 ? '−' + money(-r) : money(0); };
// space-telescope runs live outside the window, so switching tabs (or closing the app) doesn't lose them
const RUNS = SAT.RUNS;
// Mission Control actions: run here, or — for a co-op guest — on the host
async function act(name, ...args) {
  if (G.guest) { if (!S.NET.rpc) return { error: 'Not connected.' }; const r = await S.NET.rpc('space', [name, args]); return r || { ok: true }; }
  const fn = SAT.ACT[name] || SAT.HOOKS[name]; return fn ? fn(...args) : { error: 'Unknown action' };
}
const GUEST_OBS = { obsPlan: {}, obsTarget: null };
const OBS = () => (G.guest ? GUEST_OBS : G.s.space); // a co-op guest keeps its own plan & target (the host's state is mirrored over it)
const runOf = (gid) => RUNS[gid] || (RUNS[gid] = { running: false, abort: false, log: [], thumbs: [], preview: null, ui: null });
function sayRun(gid, m, cls = '') {
  const R = runOf(gid); R.log.unshift([m, cls]); if (R.log.length > 150) R.log.length = 150;
  const u = R.ui; if (u && u.logEl.isConnected) u.logEl.prepend(h('div', { class: 'small ' + cls }, m));
  emit('spacerun', gid);
}
function setRunBtn(gid) { const R = runOf(gid); const b = R.ui && R.ui.runBtn; if (!b) return; b.disabled = R.ui.ro() || (R.running && R.abort); b.textContent = R.running ? (R.abort ? 'Stopping after this frame…' : '■ Stop') : '▶ Uplink plan & expose'; b.classList.toggle('danger', !!R.running); }
export function stopRun(gid) { const R = runOf(gid); if (R.running) { R.abort = true; setRunBtn(gid); emit('spacerun', gid); } return { ok: true }; }
// Expose a plan with a space telescope. P: {type, exp, gain, count, filter, bin, dither}; T: {name, ra, dec}
export async function startRun(gid, P, T, who = null) {
  const g = SAT.telescopes().find((x) => x.id === gid); if (!g) return { error: 'That telescope isn’t available.' };
  const R = runOf(gid); if (R.running) return { error: 'It is already running a plan.' };
  if (P.type === 'light' && !T) return { error: 'Pick a target first.' };
  const cam = GEAR[g.camera], so = SAT.SAT_OPTIC[g.optic];
  const fovW = cam.w * cam.pix / so.focal * 0.0573, fovH = cam.h * cam.pix / so.focal * 0.0573, scale = 206.265 * cam.pix / so.focal;
  const say = (m, cls) => sayRun(gid, m, cls);
  R.running = true; R.abort = false; setRunBtn(gid); emit('spacerun', gid);
  const tz = LOC.backyard.tz; const day = Math.floor(G.s.time / DAY);
  const sessId = `orbit-${g.id}-${day}`; let sess = G.s.sessions.find((x) => x.id === sessId);
  if (!sess) { sess = { id: sessId, date: day, location: 'orbit', start: SAT.satTime(g), frames: 0, sat: g.name }; G.s.sessions.push(sess); }
  let t = SAT.satTime(g) + 45000; // slew & settle
  say(`${who ? who + ' uplinked' : 'Uplinked'}: ${P.count}× ${P.type} ${P.exp}s${P.filter ? ' · ' + filterLabel(P.filter) : ''}${T && P.type === 'light' ? ' on ' + T.name : ''}.`);
  try {
    for (let i = 0; i < P.count && !R.abort; i++) {
      if (!SAT.telescopes().includes(g)) throw new Error('The spacecraft stopped responding.');
      if (P.type === 'light') {
        const pc = SAT.pointingCheck(g, T.ra, T.dec, t); if (pc.error) throw new Error(pc.error);
        const vis = SAT.nextVisible(g, T.ra, T.dec, t, P.exp);
        if (vis === null) throw new Error(`The Earth hides the target for part of every orbit — no ${P.exp}s window. Use shorter exposures.`);
        if (vis > t + 5000) say(`Waiting ${((vis - t) / 60000).toFixed(0)} min for the target to rise over the Earth’s limb…`, 'muted');
        t = vis;
      }
      const id = uid(); const rng = mulberry32(hashStr(id));
      const bodies = P.type === 'light' ? S.bodiesNear(T.ra, T.dec, Math.hypot(fovW, fovH) / 2 + 0.05, t + P.exp * 500) : [];
      const r = SAT.spaceRecipe(g, { id, type: P.type, exp: P.exp, gain: P.gain, bin: P.bin, filter: g.wheel ? P.filter : null, ra: T ? T.ra : 0, dec: T ? T.dec : 0, target: P.type === 'light' ? T.name : '', dither: P.dither && i ? scale * 15 : 0, quality: G.s.settings.quality, bodies }, t, rng);
      if (P.type === 'light') { try { r.sats = SAT.streaksFor({ sat: [g, 0] }, r.t0, r.exp, r.ra, r.dec, Math.hypot(fovW, fovH) / 2 + 0.05); } catch (e) { r.sats = []; console.warn(e); } }
      const bytes = frameBytes({ type: P.type, cam: g.camera, recipe: r, bin: P.bin });
      if (SAT.downlinkLeft(g) < bytes) { say(`📡 Downlink budget used up for today (${fmtBytes(g.ev.mbDay * 1e6)}/day). The rest of the plan waits for tomorrow.`, 'warnline'); break; }
      ensureSpace(bytes, 'this frame');
      say(`Exposing ${i + 1}/${P.count}… (${r.space.saa ? 'SAA — heavy cosmic rays, ' : ''}${fmtTime(t, tz)} UTC${tz >= 0 ? '+' : ''}${tz})`, 'muted');
      const res = await renderRecipe(r, { thumb: true, linked: G.s.settings.linked });
      SAT.useDownlink(g, bytes);
      const meta = {
        id, session: sessId, type: P.type, target: r.target, label: '', exp: r.exp, gain: r.gain, offset: r.offset, bin: r.bin, filter: r.filter ? r.filter.id : null, temp: +r.sensorTemp.toFixed(1), t0: r.t0, loc: 'orbit',
        cam: g.camera, optic: g.optic, focal: so.focal, fstop: +(so.focal / so.D).toFixed(1), quality: r.quality, meteors: 0, sats: (res.sats || []).map((x) => (x.mine ? '★ ' : '') + x.name + (x.mine ? '' : ` (${x.owner})`)), satHits: (res.sats || []).map((x) => ({ key: x.key, name: x.name, mine: !!x.mine, real: !!x.real, flare: !!x.flare })), satellite: g.name,
        stats: { hfr: +res.stats.hfr.toFixed(2), stars: res.stats.stars, median: Math.round(res.stats.median), ecc: +res.stats.ecc.toFixed(2), sat: res.stats.saturated, trail: +res.trailPx.toFixed(1) }, recipe: r, scale: res.scale,
      };
      meta.bytes = frameBytes(meta); G.s.frames.push(meta); G.s.stats.frames++; if (P.type === 'light') G.s.stats.integration += r.exp; sess.frames++; g.frames = (g.frames || 0) + 1; G.s.space.stats.frames = (G.s.space.stats.frames || 0) + 1;
      if (res.thumb) makeThumb(res.thumb).then((url) => { idbSet('thumb:' + id, url); R.thumbs.unshift(url); if (R.thumbs.length > 40) R.thumbs.length = 40; const u = R.ui; if (u && u.thumbs.isConnected) u.thumbs.prepend(h('img', { src: url, title: `${meta.target || meta.type} · ${meta.exp}s` })); });
      if (res.preview) { R.preview = res.preview; const u = R.ui; if (u && u.prev.isConnected) { try { rgbaToCanvas(res.preview, u.prev); } catch { /* preview optional */ } } }
      say(`✓ Frame ${i + 1}: ${res.stats.stars} stars · HFR ${res.stats.hfr.toFixed(2)} px${res.cosmics ? ` · ${res.cosmics} cosmic-ray hits` : ''}${res.sats && res.sats.length ? ` · 🛰 ${res.sats.length} satellite trail(s)` : ''}`, 'good');
      emit('spaceframe', { meta, res }); save();
      t += (P.exp + (cam.type === 'dslr' ? 2 : 1)) * 1000; SAT.advanceSatTime(g, t);
      if (R.ui && R.ui.logEl.isConnected) R.ui.renderStatus();
    }
  } catch (e) { say('✕ ' + (e.message || e), 'warnline'); }
  const aborted = R.abort; R.running = false; R.abort = false; setRunBtn(gid);
  say(aborted ? 'Plan stopped.' : 'Plan complete. Frames are in Files → Low Earth orbit; stack them in DeepStack.');
  if (R.ui && R.ui.logEl.isConnected) R.ui.renderStatus();
  return { ok: true };
}
SAT.HOOKS.observe = (gid, P, T, who) => { const g = SAT.telescopes().find((x) => x.id === gid); if (!g) return { error: 'That telescope isn’t available.' }; if (runOf(gid).running) return { error: 'It is already running a plan.' }; startRun(gid, P, T, who); return { ok: true }; };
SAT.HOOKS.stop = (gid) => stopRun(gid);
const ICON = `<svg viewBox="0 0 40 40"><defs><linearGradient id="gmc" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1b2a4e"/><stop offset="1" stop-color="#05070f"/></linearGradient></defs><rect width="40" height="40" rx="9" fill="url(#gmc)"/><circle cx="20" cy="20" r="12" fill="none" stroke="#3d6bb3" stroke-width="1.2" stroke-dasharray="2 2"/><rect x="16.5" y="16.5" width="7" height="7" rx="1" fill="#e8c46a" transform="rotate(-30 20 20)"/><rect x="5" y="17" width="9" height="6" fill="#2f6bd8" stroke="#9cc1ff" stroke-width=".6" transform="rotate(-30 20 20)"/><rect x="26" y="17" width="9" height="6" fill="#2f6bd8" stroke="#9cc1ff" stroke-width=".6" transform="rotate(-30 20 20)"/><circle cx="31" cy="9" r="1.4" fill="#fff"/></svg>`;

// ---------------------------------------------------------------- world map (Blue Marble by day, Black Marble by night)
const MAPS = {};
function mapImg(layer) {
  if (MAPS[layer]) return MAPS[layer];
  const img = new Image(); img.crossOrigin = 'anonymous'; img.src = gibsUrl(layer, -90, -180, 90, 180, 1024, 512, 'image/jpeg');
  MAPS[layer] = img; return img;
}
export function drawWorld(cv, ms, dots = [], track = [], site = null) {
  const dpr = window.devicePixelRatio || 1, W = cv.clientWidth || 600, H = cv.clientHeight || 300;
  cv.width = W * dpr; cv.height = H * dpr; const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0);
  const X = (lon) => ((lon + 180) / 360) * W, Y = (lat) => ((90 - lat) / 180) * H;
  g.fillStyle = '#06101c'; g.fillRect(0, 0, W, H);
  const day = mapImg('BlueMarble_NextGeneration'), night = mapImg('VIIRS_Black_Marble');
  if (day.complete && day.naturalWidth) { g.globalAlpha = 0.85; g.drawImage(day, 0, 0, W, H); g.globalAlpha = 1; }
  // night side polygon from the subsolar point
  const sun = A.sunRaDec(ms); const sLon = A.norm180(sun.ra - A.lst(ms, 0)), dec = sun.dec * A.D2R;
  g.save(); g.beginPath();
  const south = dec > 0; g.moveTo(0, south ? H : 0);
  for (let x = 0; x <= W; x += 4) { const lon = (x / W) * 360 - 180; const lat = Math.atan(-Math.cos((lon - sLon) * A.D2R) / Math.tan(Math.abs(dec) < 0.01 ? 0.01 : dec)) * A.R2D; g.lineTo(x, Y(lat)); }
  g.lineTo(W, south ? H : 0); g.closePath(); g.fillStyle = 'rgba(2,6,14,0.62)'; g.fill(); g.clip();
  if (night.complete && night.naturalWidth) { g.globalCompositeOperation = 'lighter'; g.globalAlpha = 0.75; g.drawImage(night, 0, 0, W, H); g.globalAlpha = 1; g.globalCompositeOperation = 'source-over'; }
  g.restore();
  g.strokeStyle = 'rgba(140,170,210,.14)'; g.lineWidth = 1;
  for (let lon = -150; lon <= 150; lon += 30) { g.beginPath(); g.moveTo(X(lon), 0); g.lineTo(X(lon), H); g.stroke(); }
  for (let lat = -60; lat <= 60; lat += 30) { g.beginPath(); g.moveTo(0, Y(lat)); g.lineTo(W, Y(lat)); g.stroke(); }
  g.fillStyle = '#ffd34d'; g.beginPath(); g.arc(X(sLon), Y(sun.dec), 4, 0, 7); g.fill();
  if (site) { g.strokeStyle = '#ff5f7a'; g.lineWidth = 1.5; g.beginPath(); g.arc(X(site.lon), Y(site.lat), 5, 0, 7); g.stroke(); }
  if (track.length) {
    g.strokeStyle = 'rgba(255,200,90,.8)'; g.lineWidth = 1.4; g.beginPath(); let prev = null;
    for (const p of track) { const x = X(p.lon), y = Y(p.lat); if (!prev || Math.abs(p.lon - prev.lon) > 180) g.moveTo(x, y); else g.lineTo(x, y); prev = p; }
    g.stroke();
  }
  for (const d of dots) { g.fillStyle = d.mine ? (d.lit ? '#ffc65a' : '#8a6a2a') : d.debris ? 'rgba(255,120,90,.55)' : d.lit ? 'rgba(200,220,255,.75)' : 'rgba(110,130,160,.45)'; const r = d.mine ? 2.6 : 1.4; g.fillRect(X(d.lon) - r / 2, Y(d.lat) - r / 2, r, r); }
}

// ---------------------------------------------------------------- spacecraft schematic (isometric)
export function drawSat(cv, d, ev) {
  const dpr = window.devicePixelRatio || 1, W = cv.clientWidth || 360, H = cv.clientHeight || 280;
  cv.width = W * dpr; cv.height = H * dpr; const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0);
  const bg = g.createRadialGradient(W * 0.5, H * 0.45, 10, W * 0.5, H * 0.5, W * 0.7); bg.addColorStop(0, '#111a2c'); bg.addColorStop(1, '#04060c'); g.fillStyle = bg; g.fillRect(0, 0, W, H);
  const r = mulberry32(7); for (let i = 0; i < 90; i++) { g.fillStyle = `rgba(255,255,255,${0.15 + r() * 0.5})`; g.fillRect(r() * W, r() * H, r() < 0.1 ? 1.5 : 1, r() < 0.1 ? 1.5 : 1); }
  const bus = SAT.BUS[d.bus]; const [bx, by, bz] = bus.dims; const so = d.optic ? SAT.SAT_OPTIC[d.optic] : null;
  const cube = bus.tier < 4, mit = new Set(d.mitig || []), dark = mit.has('mt_dark');
  const pw = SAT.SUBSYS.power.find((o) => o.id === d.power), wing = pw.panel ? Math.sqrt(pw.gen(bus.k) / 180 * pw.panel) : 0;
  // units: cubesat U = 1; bigger buses scaled so the drawing fits
  const tubeL = so ? Math.max(1, (so.focal / so.D) * (so.D / 100) * 0.6) : 0;
  const unit = cube ? 1 : bx / 6;
  const ext = Math.max(bx + (wing ? 2 * Math.max(wing * (cube ? 10 : 1) / unit, 1.4) : 0), (bz + (so ? Math.min(tubeL / unit, bz * 1.4) : 0)) * 1.1, by * 2);
  const s = Math.min(W, H) / (ext * 1.45 + 1.5); const cx = W / 2, cy = H * 0.58;
  const P = (x, y, z) => [cx + (x - y) * 0.866 * s, cy + (x + y) * 0.5 * s - z * s];
  const poly = (pts, fill, stroke) => { g.beginPath(); pts.forEach((p, i) => (i ? g.lineTo(...p) : g.moveTo(...p))); g.closePath(); if (fill) { g.fillStyle = fill; g.fill(); } if (stroke) { g.strokeStyle = stroke; g.lineWidth = 1; g.stroke(); } };
  const x0 = -bx / 2, x1 = bx / 2, y0 = -by / 2, y1 = by / 2, z0 = -bz / 2, z1 = bz / 2;
  const skin = cube ? (dark ? ['#2a2d33', '#1d1f24', '#33363d'] : ['#a9b1bd', '#7c8592', '#c9d0da']) : d.thermal === 'th_mli' || d.thermal === 'th_cryo' ? (dark ? ['#5a4a1f', '#3e3315', '#6d5a25'] : ['#d9a93c', '#a87d22', '#efc766']) : (dark ? ['#2b2f36', '#1c1f24', '#3a3f48'] : ['#d7dce3', '#a4acb7', '#eef1f5']);
  // solar wings (behind)
  const drawWing = (sgn) => {
    const L = Math.max(1.2, wing * (cube ? 10 : 1) / unit), hW = Math.min(bz * 0.9, cube ? bz * 0.95 : bz * 0.7);
    const xa = sgn > 0 ? x1 + 0.15 : x0 - 0.15, xb = xa + sgn * L;
    g.strokeStyle = '#9aa4b2'; g.lineWidth = 1.2; g.beginPath(); g.moveTo(...P(sgn > 0 ? x1 : x0, 0, 0)); g.lineTo(...P(xa, 0, 0)); g.stroke();
    const rosa = d.power === 'pw_rosa';
    poly([P(xa, 0, -hW / 2), P(xb, 0, -hW / 2), P(xb, 0, hW / 2), P(xa, 0, hW / 2)], rosa ? '#1b3f86' : d.power === 'pw_tj' ? '#1a2f63' : '#1d3d7a', '#6f8fc4');
    const segs = Math.max(2, Math.round(L / (cube ? 0.5 : 1.5)));
    g.strokeStyle = 'rgba(160,190,240,.45)'; g.lineWidth = 0.7;
    for (let i = 1; i < segs; i++) { const x = xa + ((xb - xa) * i) / segs; g.beginPath(); g.moveTo(...P(x, 0, -hW / 2)); g.lineTo(...P(x, 0, hW / 2)); g.stroke(); }
    for (let j = 1; j < 4; j++) { const z = -hW / 2 + (hW * j) / 4; g.beginPath(); g.moveTo(...P(xa, 0, z)); g.lineTo(...P(xb, 0, z)); g.stroke(); }
    if (rosa) { g.fillStyle = '#c9a54a'; const e = P(xb, 0, 0); g.fillRect(e[0] - 2, e[1] - hW * s / 2, 4, hW * s); }
  };
  if (wing) { drawWing(-1); }
  // bus box: left, right, top faces
  poly([P(x0, y1, z0), P(x1, y1, z0), P(x1, y1, z1), P(x0, y1, z1)], skin[1], '#00000055');
  poly([P(x1, y0, z0), P(x1, y1, z0), P(x1, y1, z1), P(x1, y0, z1)], skin[0], '#00000055');
  poly([P(x0, y0, z1), P(x1, y0, z1), P(x1, y1, z1), P(x0, y1, z1)], skin[2], '#00000055');
  if (cube) {
    // rails and U divisions
    g.strokeStyle = dark ? '#5b606a' : '#e6ebf2'; g.lineWidth = 1.6;
    for (const [a, b] of [[[x0, y1, z0], [x0, y1, z1]], [[x1, y1, z0], [x1, y1, z1]], [[x1, y0, z0], [x1, y0, z1]]]) { g.beginPath(); g.moveTo(...P(...a)); g.lineTo(...P(...b)); g.stroke(); }
    g.lineWidth = 0.6; g.strokeStyle = '#00000088';
    for (let z = z0 + 1; z < z1 - 0.01; z += 1) { g.beginPath(); g.moveTo(...P(x0, y1, z)); g.lineTo(...P(x1, y1, z)); g.lineTo(...P(x1, y0, z)); g.stroke(); }
    if (d.power === 'pw_body' || !wing) { // body-mounted cells
      for (let z = z0; z < z1 - 0.01; z += 1) for (let x = x0; x < x1 - 0.01; x += 1) poly([P(x + 0.12, y1, z + 0.1), P(x + 0.88, y1, z + 0.1), P(x + 0.88, y1, z + 0.9), P(x + 0.12, y1, z + 0.9)], '#1c3466', '#4a6aa8');
      for (let z = z0; z < z1 - 0.01; z += 1) for (let y = y0; y < y1 - 0.01; y += 1) poly([P(x1, y + 0.12, z + 0.1), P(x1, y + 0.88, z + 0.1), P(x1, y + 0.88, z + 0.9), P(x1, y + 0.12, z + 0.9)], '#22407c', '#4a6aa8');
    }
  } else {
    // MLI wrinkles / panels
    g.strokeStyle = 'rgba(0,0,0,.18)'; g.lineWidth = 0.8;
    for (let i = 1; i < 5; i++) { const z = z0 + (bz * i) / 5; g.beginPath(); g.moveTo(...P(x0, y1, z)); g.lineTo(...P(x1, y1, z)); g.lineTo(...P(x1, y0, z)); g.stroke(); }
  }
  // radiator / cryocooler
  if (d.thermal === 'th_rad' || d.thermal === 'th_cryo') poly([P(x1 + 0.02, y0 + by * 0.15, z0 + bz * 0.15), P(x1 + 0.02, y0 + by * 0.6, z0 + bz * 0.15), P(x1 + 0.02, y0 + by * 0.6, z0 + bz * 0.55), P(x1 + 0.02, y0 + by * 0.15, z0 + bz * 0.55)], '#f4f6f9', '#b8c0cc');
  // star tracker baffles
  if (d.adcs === 'ad_st' || d.adcs === 'ad_cmg' || d.adcs === 'ad_fgs') for (const off of [0.25, 0.55]) { const b = P(x0 + bx * off, y0, z1); g.fillStyle = '#20242b'; g.beginPath(); g.ellipse(b[0], b[1] - 3, Math.max(2, s * 0.12 * (cube ? 1 : unit * 0.4)), Math.max(1.4, s * 0.07), 0, 0, 7); g.fill(); g.strokeStyle = '#8890a0'; g.stroke(); }
  // telescope on top
  if (so) {
    const rad = Math.min(Math.min(bx, by) * 0.45, (so.D / 1000) / (cube ? 0.1 : 1) / unit * 0.5 + 0.15);
    const len = Math.min(cube ? Math.max(0.6, so.focal / 1000) : Math.max(1, tubeL / unit), bz * 1.5);
    const top = P(0, 0, z1 + len), base = P(0, 0, z1);
    const rx = rad * s * 1.22, ry = rad * s * 0.7;
    g.fillStyle = so.type === 'lens' ? '#111' : dark ? '#3a3a40' : '#dfe4ea';
    g.beginPath(); g.ellipse(base[0], base[1], rx, ry, 0, 0, Math.PI); g.lineTo(top[0] - rx, top[1]); g.ellipse(top[0], top[1], rx, ry, 0, Math.PI, 0, true); g.closePath(); g.fill(); g.strokeStyle = '#00000066'; g.stroke();
    const tg = g.createLinearGradient(top[0] - rx, 0, top[0] + rx, 0); tg.addColorStop(0, 'rgba(0,0,0,.35)'); tg.addColorStop(0.45, 'rgba(255,255,255,.18)'); tg.addColorStop(1, 'rgba(0,0,0,.4)');
    g.fillStyle = tg; g.fillRect(top[0] - rx, top[1], rx * 2, base[1] - top[1]);
    g.fillStyle = '#05070a'; g.beginPath(); g.ellipse(top[0], top[1], rx * 0.92, ry * 0.92, 0, 0, 7); g.fill();
    if (so.obstruction) { g.fillStyle = '#4b5260'; g.beginPath(); g.ellipse(top[0], top[1] + 1, rx * so.obstruction, ry * so.obstruction, 0, 0, 7); g.fill(); g.strokeStyle = '#4b5260'; g.lineWidth = 0.8; for (const a of [0, Math.PI / 2, Math.PI, 1.5 * Math.PI]) { g.beginPath(); g.moveTo(top[0], top[1] + 1); g.lineTo(top[0] + Math.cos(a) * rx * 0.9, top[1] + 1 + Math.sin(a) * ry * 0.9); g.stroke(); } }
    else { const lg = g.createRadialGradient(top[0] - rx * 0.3, top[1] - ry * 0.3, 1, top[0], top[1], rx); lg.addColorStop(0, 'rgba(120,180,255,.6)'); lg.addColorStop(1, 'rgba(20,40,80,.2)'); g.fillStyle = lg; g.beginPath(); g.ellipse(top[0], top[1], rx * 0.8, ry * 0.8, 0, 0, 7); g.fill(); }
    if (!cube) { // open aperture door
      g.fillStyle = dark ? '#2d3036' : '#c9ced6'; g.beginPath(); g.moveTo(top[0] + rx, top[1]); g.lineTo(top[0] + rx * 1.1, top[1] - ry * 2.6); g.lineTo(top[0] - rx * 0.7, top[1] - ry * 2.3); g.lineTo(top[0] - rx * 0.9, top[1] - ry * 0.3); g.closePath(); g.fill(); g.strokeStyle = '#00000055'; g.stroke();
    }
  }
  // antennas
  const ant = P(x0 + bx * 0.2, y1, z0 + bz * 0.1);
  if (d.comms === 'co_uhf') { g.strokeStyle = '#d8d8d8'; g.lineWidth = 1; for (const [dx, dy] of [[-28, 18], [-30, -6], [12, 26]]) { g.beginPath(); g.moveTo(ant[0], ant[1]); g.lineTo(ant[0] + dx * Math.min(1, s / 30), ant[1] + dy * Math.min(1, s / 30)); g.stroke(); } }
  if (d.comms === 'co_s') { const p = P(x0 + bx * 0.5, y1, z0 + bz * 0.25); g.fillStyle = '#e9e2c7'; g.fillRect(p[0] - s * 0.18, p[1] - s * 0.18, s * 0.36, s * 0.3); }
  if (d.comms === 'co_x') { const p = P(x0 - 0.1, y1 - by * 0.2, z0 + bz * 0.25); g.strokeStyle = '#bbb'; g.beginPath(); g.moveTo(...P(x0, y1 - by * 0.2, z0 + bz * 0.25)); g.lineTo(p[0] - s * 0.5, p[1] + s * 0.2); g.stroke(); g.fillStyle = '#f2f2f2'; g.beginPath(); g.ellipse(p[0] - s * 0.6, p[1] + s * 0.25, s * 0.42, s * 0.28, -0.5, 0, 7); g.fill(); g.strokeStyle = '#999'; g.stroke(); }
  if (d.comms === 'co_laser') { const p = P(x0 + bx * 0.7, y0 + by * 0.3, z1); g.fillStyle = '#2b2f37'; g.beginPath(); g.arc(p[0], p[1] - s * 0.15, s * 0.2, Math.PI, 0); g.fill(); g.fillStyle = '#6cf'; g.beginPath(); g.arc(p[0] + s * 0.05, p[1] - s * 0.2, s * 0.05, 0, 7); g.fill(); }
  // thruster nozzle
  if (d.prop !== 'pr_none') { const p = P(0, 0, z0); g.fillStyle = d.prop === 'pr_elec' ? '#3b4252' : '#6a5844'; g.beginPath(); g.moveTo(p[0] - s * 0.12, p[1]); g.lineTo(p[0] + s * 0.12, p[1]); g.lineTo(p[0] + s * 0.22, p[1] + s * 0.3); g.lineTo(p[0] - s * 0.22, p[1] + s * 0.3); g.closePath(); g.fill(); if (d.prop === 'pr_elec') { g.fillStyle = 'rgba(140,120,255,.7)'; g.beginPath(); g.ellipse(p[0], p[1] + s * 0.35, s * 0.2, s * 0.08, 0, 0, 7); g.fill(); } }
  if (mit.has('mt_sail')) { const p = P(x0 + bx * 0.85, y1, z0 + 0.05); g.fillStyle = '#b48a2c'; g.fillRect(p[0] - s * 0.12, p[1] - s * 0.25, s * 0.24, s * 0.22); }
  if (mit.has('mt_visor')) { g.fillStyle = 'rgba(20,20,24,.85)'; poly([P(x0 - 0.05, y1 + 0.05, z1), P(x1 + 0.05, y1 + 0.05, z1), P(x1 + 0.05, y1 + by * 0.4, z1 - bz * 0.15), P(x0 - 0.05, y1 + by * 0.4, z1 - bz * 0.15)], 'rgba(18,18,22,.9)', '#555'); }
  if (wing) drawWing(1);
  // dimension label
  g.fillStyle = '#8fa3bd'; g.font = '11px system-ui';
  g.fillText(`${bus.name}${so ? ' · ' + so.name : ''}`, 10, H - 26);
  if (ev) g.fillText(`${SAT.fmtKg(ev.mass)} · ${SAT.fmtL(ev.vol)} · ${ev.gen.toFixed(ev.gen < 10 ? 1 : 0)} W · ~mag ${SAT.zenithMag(ev).toFixed(1)} overhead`, 10, H - 10);
}

// ---------------------------------------------------------------- launch webcast
function webcast(m) {
  return new Promise((resolve) => {
    const lv = SAT.LV[m.plan.lv]; const fail = m.status === 'failure' || m.status === 'partial';
    const cv = h('canvas', { class: 'mc-cast' }); const tl = h('div', { class: 'mc-tl' });
    const ov = h('div', { class: 'modal-ov' }); const box = h('div', { class: 'modal mc-castbox' }, h('div', { class: 'modal-title' }, `🔴 LIVE · ${lv.name} · ${m.name}`), cv, tl);
    const done = h('button', { class: 'btn primary', onclick: () => { ov.remove(); cancelAnimationFrame(raf); resolve(); } }, 'Close');
    const skip = h('button', { class: 'btn', onclick: () => { t = Math.max(t, fail ? failAt + 0.05 : 42.5); skip.disabled = true; } }, 'Skip to result');
    box.append(h('div', { class: 'modal-btns' }, skip, done)); ov.append(box); document.body.append(ov);
    const ev = [[0, 'Liftoff'], [8, 'Max-Q'], [16, 'Main engine cut-off'], [18, 'Stage separation'], [22, 'Fairing jettison'], [34, 'Second-stage cut-off — orbit'], [40, `Payload deploy${m.plan.n > 1 ? ` (${m.plan.n})` : ''}`]];
    const failAt = fail ? ev[Math.min(ev.length - 2, Math.max(0, m.failPhase))][0] + 1.5 : Infinity;
    let t = -6, last = performance.now(), raf = 0; const parts = []; const rng = mulberry32(hashStr(m.id));
    const shown = new Set();
    const step = () => {
      const now = performance.now(); t = Math.min(t + (now - last) / 1000 * (t < 0 ? 1.2 : 1.5), 46); last = now;
      const dpr = window.devicePixelRatio || 1, W = cv.clientWidth || 600, H = cv.clientHeight || 300; cv.width = W * dpr; cv.height = H * dpr;
      const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0);
      const tt = Math.min(t, failAt, 44); const alt = tt > 0 ? 0.5 * tt * tt * 0.22 : 0; // km-ish
      const sky = g.createLinearGradient(0, 0, 0, H); const k = Math.min(1, alt / 60);
      sky.addColorStop(0, `rgb(${Math.round(40 * (1 - k))},${Math.round(90 * (1 - k))},${Math.round(160 * (1 - k) + 8)})`); sky.addColorStop(1, `rgb(${Math.round(120 * (1 - k))},${Math.round(160 * (1 - k))},${Math.round(200 * (1 - k) + 10)})`);
      g.fillStyle = sky; g.fillRect(0, 0, W, H);
      if (k > 0.5) for (let i = 0; i < 60; i++) { const r = mulberry32(i * 31)(); g.fillStyle = `rgba(255,255,255,${(k - 0.5) * 1.6 * r})`; g.fillRect((i * 97) % W, (i * 53) % H, 1, 1); }
      // the camera follows the rocket once it climbs past the middle of the frame
      const worldY = H - 100 - alt * 6, cam = Math.max(0, H * 0.45 - worldY);
      const groundY = H - 30 + cam; if (groundY < H + 40) { g.fillStyle = '#3a4a32'; g.fillRect(0, groundY, W, H); g.fillStyle = '#777'; g.fillRect(W / 2 - 30, groundY - 70, 8, 70); }
      const rx = W / 2 + Math.min(W * 0.18, tt > 10 ? (tt - 10) * 3 : 0), ry = worldY + cam;
      const exploded = t > failAt;
      if (!exploded) {
        const stage2 = tt > 18; const len = stage2 ? 40 : 90;
        g.save(); g.translate(rx, ry); g.rotate(Math.min(0.5, tt > 10 ? (tt - 10) * 0.02 : 0));
        g.fillStyle = '#eef0f3'; g.fillRect(-6, -len, 12, len); g.fillStyle = tt > 22 ? '#ccd' : '#fff'; g.beginPath(); g.moveTo(-7, -len); g.quadraticCurveTo(0, -len - (tt > 22 ? 8 : 24), 7, -len); g.fill();
        if (!stage2) { g.fillStyle = '#222'; g.fillRect(-6, -30, 12, 4); }
        if (t > 0 && tt < 34) { for (let i = 0; i < 3; i++) parts.push({ x: rx + (rng() - 0.5) * 6, y: ry + 4 - cam, vx: (rng() - 0.5) * 30, vy: 60 + rng() * 80, life: 1 }); const fl = g.createLinearGradient(0, 0, 0, 50 + rng() * 15); fl.addColorStop(0, '#fff8d0'); fl.addColorStop(0.3, '#ffb347'); fl.addColorStop(1, 'rgba(255,90,20,0)'); g.fillStyle = fl; g.beginPath(); g.moveTo(-5, 0); g.lineTo(5, 0); g.lineTo(0, 55 + rng() * 15); g.fill(); }
        g.restore();
      } else if (!shown.has('boom')) { shown.add('boom'); for (let i = 0; i < 90; i++) parts.push({ x: rx, y: ry - cam, vx: (rng() - 0.5) * 220, vy: (rng() - 0.5) * 220, life: 1.4, fire: true }); }
      for (const p of parts) { p.x += p.vx / 60; p.y += p.vy / 60; p.life -= 1 / 60; g.fillStyle = p.fire ? `rgba(255,${Math.round(120 + 100 * p.life)},40,${Math.max(0, p.life)})` : `rgba(220,220,220,${Math.max(0, p.life * 0.35)})`; g.beginPath(); g.arc(p.x, p.y + cam, p.fire ? 3 : 5 * (2 - p.life), 0, 7); g.fill(); }
      for (let i = parts.length - 1; i >= 0; i--) if (parts[i].life <= 0) parts.splice(i, 1);
      g.fillStyle = 'rgba(0,0,0,.5)'; g.fillRect(8, 8, 200, 54); g.fillStyle = '#fff'; g.font = '12px ui-monospace, monospace';
      const tShow = Math.min(t, failAt, 44);
      g.fillText(`T${tShow < 0 ? '−' : '+'}${Math.abs(Math.floor(tShow)).toString().padStart(2, '0')} s`, 16, 26);
      g.fillText(`ALT ${(alt).toFixed(1)} km   VEL ${(tt > 0 ? Math.min(7.6, tt * tt * 0.006 + tt * 0.02) : 0).toFixed(2)} km/s`, 16, 44);
      for (const [te, lab] of ev) if (t >= te && !shown.has(te) && te < failAt) { shown.add(te); tl.prepend(h('div', { class: 'mc-tli' }, h('b', {}, `T+${te}s`), ' ', lab)); }
      if (exploded && !shown.has('x')) { shown.add('x'); tl.prepend(h('div', { class: 'mc-tli bad' }, h('b', {}, `T+${Math.round(failAt)}s`), ' Anomaly — vehicle lost.' + (m.status === 'partial' ? ' (Other launches of this contract succeeded.)' : ''))); skip.disabled = true; }
      if (!exploded && t > 42 && !shown.has('ok')) { shown.add('ok'); tl.prepend(h('div', { class: 'mc-tli good' }, h('b', {}, 'Nominal'), ` ${m.plan.n > 1 ? m.plan.n + ' satellites' : 'Spacecraft'} separated. Signal acquired.`)); skip.disabled = true; }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
  });
}
let castQueue = Promise.resolve();
on('space', () => { try { renderDock(); } catch { /* dock not built yet */ } });
on('launch', (m) => { if (document.querySelector('.mc-root')) castQueue = castQueue.then(() => webcast(m)); else toast(m.status === 'success' ? `🚀 ${m.name} launched successfully!` : m.status === 'partial' ? `🚀 ${m.name}: partial success.` : `💥 ${m.name}: launch failure.`, m.status === 'failure' ? 'bad' : 'good', 8000); });

// ---------------------------------------------------------------- the app
export const missionApp = {
  title: 'Mission Control', width: 1120, height: 740, minW: 760, minH: 480,
  icon: ICON,
  badge: () => { const s = G.s && G.s.space; return s && s.missions.length ? s.missions.length : 0; },
  open(body, win, arg) {
    let s = SAT.sp();
    let tab = arg && arg.tab ? arg.tab : (s.groups.length || s.missions.length ? 'overview' : 'overview');
    let selGroup = null, selDesign = s.designs[0] ? s.designs[0].id : null, draft = null, plan = null, teleId = null, timer = null, tickFn = null;
    let lastTab = null, selTech = null, treeScroll = { left: 0, top: 0 };
    const side = h('div', { class: 'mc-side' }), head = h('div', { class: 'mc-head' }), main = h('div', { class: 'mc-main' });
    body.append(h('div', { class: 'mc-root' }, side, h('div', { class: 'mc-right' }, head, main)));
    const TABS = [['overview', 'Overview', '◉'], ['rnd', 'Research', '⚗'], ['design', 'Design', '✎'], ['launch', 'Launch', '🚀'], ['fleet', 'Fleet', '🛰'], ['tracker', 'Tracker', '◎'], ['observe', 'Space telescope', '🔭'], ['jobs', 'Contracts', '📋'], ['log', 'Mission log', '☰']];
    const ro = () => G.guest && !s.coop; // co-op guests can run the programme once the host opens it
    function renderSide() {
      side.innerHTML = '';
      side.append(h('div', { class: 'mc-logo', html: ICON }), h('div', { class: 'mc-brand' }, 'Mission Control'));
      for (const [id, lab, ic] of TABS) side.append(h('div', { class: 'mc-tab' + (tab === id ? ' on' : ''), onclick: () => { tab = id; render(); } }, h('span', { class: 'mc-ti' }, ic), lab,
        id === 'launch' && s.missions.length ? h('span', { class: 'mc-badge' }, s.missions.length) : id === 'jobs' && (s.contracts || []).some((c) => SAT.contractProgress(c).done) ? h('span', { class: 'mc-badge' }, '✓') : null));
      const c = SAT.skyCount();
      side.append(h('div', { class: 'mc-sidefoot small muted' }, `Shared sky: ${c.total.toLocaleString()} object${c.total === 1 ? '' : 's'}`, h('br'), `${c.others.toLocaleString()} from other players`, h('br'), SAT.SKY.error === 'offline' ? '⚠ offline — cached' : SAT.SKY.fetched ? `synced ${Math.max(0, Math.round((Date.now() - SAT.SKY.fetched) / 60000))} min ago` : 'syncing…'));
    }
    function renderHead() {
      const eco = SAT.economy(); const c = SAT.skyCount();
      head.innerHTML = '';
      const chip = (k, v, cls = '') => h('div', { class: 'mc-chip ' + cls }, h('span', {}, k), h('b', {}, v));
      head.append(chip('Funds', isSandbox() ? '∞' : money(G.s.money)), chip('Your satellites', c.mine.toLocaleString()), chip('Net / day', signed(eco.net), Math.round(eco.net) > 0 ? 'good' : Math.round(eco.net) < 0 ? 'bad' : ''),
        chip('Researched', `${s.tech.length}/${SAT.TECH.length}`), chip('Sim date', fmtDate(G.s.time, LOC.backyard.tz)));
      if (G.guest) head.append(h('div', { class: 'mc-chip ' + (ro() ? 'warn' : 'good') }, h('span', {}, 'Co-op'), h('b', {}, ro() ? 'view only' : 'shared programme')));
      if (isSandbox()) head.append(h('div', { class: 'mc-chip' }, h('span', {}, 'Sandbox'), h('b', {}, 'local sky only')));
    }
    function render() {
      s = SAT.sp() || s; // a co-op guest's state can be replaced wholesale by the host
      clearInterval(timer); timer = null; tickFn = null;
      const keep = tab === lastTab ? main.scrollTop : 0; lastTab = tab;
      renderSide(); renderHead(); main.innerHTML = '';
      ({ overview, rnd, design, launch, fleet, tracker, observe, jobs, log })[tab](main);
      main.scrollTop = keep;
      if (tickFn) timer = setInterval(() => { try { tickFn(); } catch (e) { console.warn(e); } }, 1000);
    }
    const card = (title, ...kids) => h('div', { class: 'card mc-card' }, title ? h('h3', {}, title) : null, ...kids);
    const kv = (k, v, cls = '') => h('div', { class: 'kv ' + cls }, h('span', {}, k), h('b', {}, v));
    const meter = (frac, cls = '') => h('div', { class: 'mc-meter ' + cls }, h('div', { style: { width: Math.max(0, Math.min(100, frac * 100)) + '%' } }));

    // ------------------------------------------------ overview
    function overview(el) {
      const c = SAT.skyCount(), eco = SAT.economy();
      const live = s.groups.filter((g) => !g.reentered);
      const sats = live.filter((g) => g.kind !== 'debris'); const debrisN = live.filter((g) => g.kind === 'debris').reduce((a, g) => a + g.n - g.gone.length, 0);
      const inOrbit = sats.reduce((a, g) => a + g.n - g.gone.length, 0), dead = sats.reduce((a, g) => a + g.failed.filter((k) => !g.gone.includes(k)).length, 0);
      const map = h('canvas', { class: 'mc-map' });
      const next = [...s.missions].sort((a, b) => a.launchAt - b.launchAt);
      // tonight's dusk from the backyard
      const home = LOC.backyard; const noon = (() => { const d = new Date(G.s.time + home.tz * 3600000); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 12) - home.tz * 3600000; })();
      const nev = A.nightEvents(noon, home.lat, home.lon); const dusk = (nev.astroStart || nev.nautStart || noon + 8 * 3600000) - 30 * 60000;
      const vis = SAT.visibleFrom(home.lat, home.lon, dusk, 20000).filter((v) => v.el > 20 && v.mag < 12);
      const visMine = vis.filter((v) => v.mine).length, eye = vis.filter((v) => v.mag < 6).length;
      el.append(h('div', { class: 'mc-grid' },
        card('Your fleet', h('div', { class: 'mc-big' }, inOrbit.toLocaleString(), h('span', {}, inOrbit === 1 ? ' satellite in orbit' : ' satellites in orbit')),
          kv('Working', (inOrbit - dead).toLocaleString()), kv('Dead (still up there)', dead.toLocaleString(), dead ? 'warn' : ''), kv('Debris you created', debrisN.toLocaleString(), debrisN ? 'warn' : ''),
          kv('Launches', s.stats.launched), kv('Frames from orbit', s.stats.frames || 0),
          !s.designs.length ? h('button', { class: 'btn primary', onclick: () => { tab = 'design'; render(); } }, 'Design your first satellite →') : null),
        card('Upcoming launches', next.length ? h('div', {}, ...next.slice(0, 5).map((m) => h('div', { class: 'mc-mrow' }, h('b', {}, m.name), h('span', { class: 'muted small' }, ` ${m.plan.n}× · ${SAT.LV[m.plan.lv].name}`), h('div', { class: 'small' }, `T−${Math.max(0, (m.launchAt - G.s.time) / DAY).toFixed(1)} days · ${fmtDate(m.launchAt, home.tz)}`), meter(1 - (m.launchAt - G.s.time) / (m.launchAt - m.signed))))) : h('div', { class: 'muted small' }, 'Nothing on the manifest.'),
          h('button', { class: 'btn small', onclick: () => { tab = 'launch'; render(); } }, 'Launch manifest →')),
        card('Business', kv('Services revenue', money(eco.revenue) + '/day'), kv('Ground stations & ops', signed(-eco.ops) + '/day'), kv('Dark & Quiet Skies levy', signed(-eco.levy) + '/day', eco.levy > 0 ? 'warn' : ''), kv('Net', signed(eco.net) + '/day', Math.round(eco.net) > 0 ? 'good' : Math.round(eco.net) < 0 ? 'bad' : ''),
          eco.levy > 0 ? h('div', { class: 'small muted' }, `Every satellite brighter than mag ${SAT.LEVY_FREE_MAG} overhead pays a levy for the light it adds to the night sky. Dark coatings and visors shrink it.`) : null,
          (s.stats.contractPay || 0) ? kv('Contracts paid', money(s.stats.contractPay)) : null,
          ...eco.services.map((v) => h('div', { class: 'small muted' }, `${v.name}: ${v.sats} sats · coverage ${Math.round(v.cover * 100)}% → ${money(v.revenue)}/day${v.capped ? ' (market saturated)' : ''}`)),
          kv('Lifetime net', signed(s.stats.revenue || 0))),
        card('The sky we share', kv('Players’ objects in orbit', (c.total - c.real).toLocaleString()), kv('Yours', `${c.mine.toLocaleString()} (${c.total - c.real ? Math.round((c.mine / (c.total - c.real)) * 100) : 0}%)`), kv('Other players’', c.others.toLocaleString()), kv('Debris', c.debris.toLocaleString(), c.debris ? 'warn' : ''), kv('Real satellites (CelesTrak)', c.real ? c.real.toLocaleString() : SAT.realLevel() === 'off' ? 'off' : SAT.REAL.loading ? 'loading…' : '—'),
          h('div', { class: 'small', style: { marginTop: '6px' } }, `At dusk tonight from your backyard: `, h('b', {}, `${vis.length} sunlit satellites`), ` above 20° (${visMine} yours, ${eye} naked-eye).`),
          h('div', { class: 'small muted' }, 'Every career satellite orbits in every player’s sky and can streak through their exposures. Dark coatings and visors make yours fainter.'),
          h('div', { class: 'row', style: { marginTop: '6px' } }, h('button', { class: 'btn small', onclick: async () => { await SAT.syncSky(true); render(); } }, '⟳ Sync with other players'), h('button', { class: 'btn small', onclick: () => { tab = 'tracker'; render(); } }, 'Open tracker'))),
      ), card('Right now', map), leaderboard(), coopCard(),
      card('Recent events', ...(s.log.length ? s.log.slice(0, 8).map((e) => h('div', { class: 'mc-ev ' + e.kind }, h('span', { class: 'muted small' }, fmtDate(e.t, home.tz) + ' '), e.msg)) : [h('div', { class: 'muted small' }, 'No events yet.')])));
      const drawMap = () => { const dots = []; const ms = G.s.time; let n = 0; for (const g of SAT.allGroups()) { for (let k = 0; k < g.n && n < 4000; k++) { if (g.gone && g.gone.includes(k)) continue; const p = SAT.subPoint(g, k, ms); if (p.gone) break; dots.push({ lat: p.lat, lon: p.lon, lit: p.lit, mine: g.mine, debris: g.kind === 'debris' }); n++; } } drawWorld(map, ms, dots, [], LOC[G.s.location] || LOC.backyard); };
      requestAnimationFrame(drawMap); tickFn = drawMap;
    }

    // ------------------------------------------------ leaderboards (all players, from StarShare)
    let lbMode = 'sats';
    function leaderboard() {
      SAT.loadBoard();
      const box = h('div', {});
      const draw = () => {
        box.innerHTML = '';
        const rows = SAT.boardRows();
        const modes = [['sats', 'Most satellites'], ['dark', 'Darkest fleets'], ['clean', 'Cleanest operators']];
        box.append(h('div', { class: 'row wrap' }, ...modes.map(([k, l]) => h('button', { class: 'chipbtn' + (lbMode === k ? ' on' : ''), onclick: () => { lbMode = k; draw(); } }, l))));
        let list = rows.slice(); let cols;
        if (lbMode === 'sats') { list.sort((a, b) => b.sats - a.sats); cols = [['Satellites', (r) => r.sats.toLocaleString()], ['Debris', (r) => r.debris.toLocaleString()]]; }
        else if (lbMode === 'dark') { list = list.filter((r) => r.sats >= 3 && r.mag != null).sort((a, b) => b.mag - a.mag); cols = [['Satellites', (r) => r.sats.toLocaleString()], ['Std. magnitude', (r) => r.mag.toFixed(1)]]; }
        else { const sc = (r) => r.deorbited * 3 + r.removed - r.debris; list.sort((a, b) => sc(b) - sc(a)); cols = [['De-orbited', (r) => r.deorbited], ['Debris removed', (r) => r.removed], ['Debris left', (r) => r.debris]]; }
        box.append(h('table', { class: 'tbl' }, h('tr', {}, h('th', {}, '#'), h('th', {}, 'Operator'), ...cols.map(([t]) => h('th', {}, t))),
          ...list.slice(0, 12).map((r, i) => h('tr', { class: r.mine || r.name === 'You' ? 'active' : '' }, h('td', {}, i + 1), h('td', {}, r.name), ...cols.map(([, f]) => h('td', {}, f(r)))))));
        if (!list.length) box.append(h('div', { class: 'small muted' }, 'Nobody qualifies yet.'));
        box.append(h('div', { class: 'small muted' }, SAT.BOARD.rows ? 'All StarShare players, including satellites that already came down.' : SAT.BOARD.error === 'local' ? 'Showing satellites currently in the shared sky (the server leaderboard isn’t deployed yet).' : 'Offline — showing the cached shared sky.'));
      };
      draw(); return card('Leaderboards', box);
    }
    function coopCard() {
      if (G.guest) return card('Co-op', h('div', { class: 'small' }, ro() ? 'The host runs this space programme. Ask them to open it to guests (Overview → Co-op) and you can research, design, launch and observe with the shared funds.' : '✓ The host has opened the space programme: you can research, design, launch, service and observe — spending the shared funds. Your actions appear in the mission log with your name.'));
      return card('Co-op', h('label', { class: 'chk' }, h('input', { type: 'checkbox', checked: !!s.coop, onchange: (e) => { s.coop = e.target.checked; save(); emit('space'); } }), 'Let co-op guests run the space programme'),
        h('div', { class: 'small muted' }, 'Friends in your night can research, design, book launches and servicing, take contracts and run your space telescopes from their own laptops. Everything is paid from your funds and logged with their name.'));
    }

    // ------------------------------------------------ research
    function rnd(el) {
      const COLW = 172, ROWH = 64, PADX = 130;
      const rows = SAT.BRANCHES; const wrap = h('div', { class: 'mc-tree' }); const svgNS = 'http://www.w3.org/2000/svg';
      const W = PADX + 9 * COLW + 20, H = rows.length * ROWH + 20;
      const svg = document.createElementNS(svgNS, 'svg'); svg.setAttribute('width', W); svg.setAttribute('height', H); svg.classList.add('mc-links');
      const canvasEl = h('div', { class: 'mc-treein', style: { width: W + 'px', height: H + 'px' } }); canvasEl.append(svg);
      const pos = {}; const used = {};
      for (const t of SAT.TECH) { const r = rows.findIndex((b) => b[0] === t.branch); const key = r + ':' + t.tier; const off = used[key] = (used[key] || 0) + 1; pos[t.id] = { x: PADX + t.tier * COLW, y: 10 + r * ROWH + (off - 1) * 26 }; }
      rows.forEach(([, lab], i) => canvasEl.append(h('div', { class: 'mc-branch', style: { top: 10 + i * ROWH + 'px' } }, lab)));
      for (const t of SAT.TECH) for (const rq of t.req) {
        const a = pos[rq], b = pos[t.id]; if (!a || !b) continue;
        const p = document.createElementNS(svgNS, 'path'); const x0 = a.x + 150, y0 = a.y + 14, x1 = b.x, y1 = b.y + 14;
        p.setAttribute('d', `M${x0},${y0} C${x0 + 30},${y0} ${x1 - 30},${y1} ${x1},${y1}`); p.setAttribute('class', (SAT.has(rq) ? (SAT.has(t.id) ? 'done' : 'ready') : 'locked') + (SAT.TECHS[rq].branch !== t.branch ? ' cross' : '')); svg.append(p);
      }
      const detail = h('div', { class: 'card mc-detail' }, h('div', { class: 'muted small' }, 'Click a technology for details. Green = researched, blue = available now.'));
      wrap.addEventListener('scroll', () => { treeScroll = { left: wrap.scrollLeft, top: wrap.scrollTop }; });
      for (const t of SAT.TECH) {
        const done = SAT.has(t.id), avail = SAT.canResearch(t);
        const n = h('div', { class: 'mc-node' + (done ? ' done' : avail ? ' avail' : ' locked'), style: { left: pos[t.id].x + 'px', top: pos[t.id].y + 'px' }, title: SAT.TECH_DESC[t.id] || '', onclick: () => { selTech = t.id; showT(t); canvasEl.querySelectorAll('.mc-node.sel').forEach((x) => x.classList.remove('sel')); n.classList.add('sel'); } },
          h('div', { class: 'mc-nn' }, t.name), h('div', { class: 'mc-nc' }, done ? '✓ researched' : t.cost ? money(t.cost) : 'free'));
        if (t.id === selTech) n.classList.add('sel');
        canvasEl.append(n);
      }
      function showT(t) {
        detail.innerHTML = '';
        const done = SAT.has(t.id), avail = SAT.canResearch(t);
        const unlocks = [...SAT.BUSES.filter((b) => b.id === t.id), ...Object.values(SAT.SUBSYS).flat().filter((o) => o.tech === t.id), ...SAT.SAT_OPTICS.filter((o) => o.tech === t.id), ...SAT.COMMERCIAL.filter((o) => o.tech === t.id), ...SAT.MITIGATION.filter((o) => o.tech === t.id), ...SAT.LAUNCHERS.filter((o) => o.tech === t.id)];
        detail.append(h('h3', {}, t.name), h('div', { class: 'small' }, SAT.TECH_DESC[t.id] || ''),
          ...unlocks.map((u) => h('div', { class: 'small muted' }, '▸ ', h('b', {}, u.name), u.desc ? ' — ' + u.desc : '')),
          t.req.length ? h('div', { class: 'small' }, 'Requires: ', ...t.req.map((r, i) => h('span', { class: SAT.has(r) ? 'good' : 'warnline' }, (i ? ', ' : '') + SAT.TECHS[r].name))) : null,
          done ? h('div', { class: 'good' }, '✓ Researched') : h('button', { class: 'btn primary', disabled: !avail || ro() || (!isSandbox() && G.s.money < t.cost), onclick: async () => { const r = await act('research', t.id); if (r.error) toast(r.error, 'warn'); else { toast(`🔬 ${t.name} researched.`, 'good'); render(); } } }, `Research for ${money(t.cost)}`));
      }
      wrap.append(canvasEl);
      el.append(h('div', { class: 'mc-rnd' }, h('div', { class: 'mc-rndl' }, h('div', { class: 'mc-rndtop small muted' }, 'Every spacecraft part and rocket contract is a technology, paid for with money from your photos (and satellite services later). Blue ones can be researched now.'), wrap), detail));
      const first = (selTech && SAT.TECHS[selTech]) || SAT.TECH.find((t) => SAT.canResearch(t));
      if (first) showT(first);
      wrap.scrollLeft = treeScroll.left; wrap.scrollTop = treeScroll.top;
    }

    // ------------------------------------------------ design
    function design(el) {
      if (!draft) { const d0 = s.designs.find((d) => d.id === selDesign); draft = d0 ? JSON.parse(JSON.stringify(d0)) : SAT.newDesign(); }
      const d = draft; const ev = SAT.evalDesign(d); const bus = SAT.BUS[d.bus];
      const cv = h('canvas', { class: 'mc-schem' });
      const lockedLbl = (o) => (SAT.has(o.tech) ? '' : ' 🔒') + (o.minTier && bus.tier < o.minTier ? ` (needs ${SAT.BUSES[o.minTier].name}+)` : '');
      const sub = (cat, label) => {
        const sel = h('select', { class: 'inp', onchange: (e) => { d[cat] = e.target.value; render(); } });
        for (const o of SAT.SUBSYS[cat]) { const op = h('option', { value: o.id }, o.name + lockedLbl(o)); if (!SAT.has(o.tech) || (o.minTier && bus.tier < o.minTier)) op.disabled = true; if (o.id === d[cat]) op.selected = true; sel.append(op); }
        const o = SAT.SUBSYS[cat].find((x) => x.id === d[cat]);
        return h('div', { class: 'mc-f' }, h('label', {}, label), sel, h('div', { class: 'small muted' }, o.desc));
      };
      const busSel = h('select', { class: 'inp', onchange: (e) => { d.bus = e.target.value; const nb = SAT.BUS[d.bus]; for (const cat of Object.keys(SAT.SUBSYS)) { const o = SAT.SUBSYS[cat].find((x) => x.id === d[cat]); if (o.minTier && nb.tier < o.minTier) d[cat] = SAT.SUBSYS[cat][0].id; } if (d.optic && SAT.SAT_OPTIC[d.optic].D > nb.maxD) d.optic = null; render(); } });
      for (const b of SAT.BUSES) { const op = h('option', { value: b.id }, `${b.name} — ${SAT.fmtKg(b.maxMass)}, ${SAT.fmtL(b.vol)}${SAT.has(b.id) ? '' : ' 🔒'}`); if (!SAT.has(b.id)) op.disabled = true; if (b.id === d.bus) op.selected = true; busSel.append(op); }
      const optSel = h('select', { class: 'inp', onchange: (e) => { d.optic = e.target.value || null; render(); } }, h('option', { value: '' }, '— none —'));
      for (const o of SAT.SAT_OPTICS) { const op = h('option', { value: o.id }, `${o.name} · ${o.focal} mm${SAT.has(o.tech) ? '' : ' 🔒'}${o.D > bus.maxD ? ' (too big)' : ''}`); if (!SAT.has(o.tech) || o.D > bus.maxD) op.disabled = true; if (o.id === d.optic) op.selected = true; optSel.append(op); }
      const cams = SAT.flyableCameras(); const inRig = new Set(Object.values(G.s.rig).flat());
      const camSel = h('select', { class: 'inp', onchange: (e) => { d.camera = e.target.value || null; render(); } }, h('option', { value: '' }, '— none —'));
      for (const c of [...cams].sort((a, b) => (b.space ? 1 : 0) - (a.space ? 1 : 0))) { const op = h('option', { value: c.id }, `${c.space ? '🛰 ' : ''}${c.name}${inRig.has(c.id) ? ' (on your rig)' : ''}`); if (inRig.has(c.id)) op.disabled = true; if (c.id === d.camera) op.selected = true; camSel.append(op); }
      if (d.camera && !cams.find((c) => c.id === d.camera)) camSel.append(h('option', { value: d.camera, selected: true }, `${GEAR[d.camera].name} (not owned)`));
      const chk = (list, o, extra = '') => h('label', { class: 'chk small' + (SAT.has(o.tech) ? '' : ' muted') }, h('input', { type: 'checkbox', checked: (d[list] || []).includes(o.id), disabled: !SAT.has(o.tech), onchange: (e) => { d[list] = (d[list] || []).filter((x) => x !== o.id); if (e.target.checked) d[list].push(o.id); render(); } }), `${o.name}${SAT.has(o.tech) ? '' : ' 🔒'}${extra}`, h('div', { class: 'muted small mc-cd' }, o.desc));
      const so = d.optic ? SAT.SAT_OPTIC[d.optic] : null, cam = d.camera ? GEAR[d.camera] : null;
      const left = h('div', { class: 'mc-dform' },
        h('div', { class: 'mc-f' }, h('label', {}, 'Name'), h('input', { class: 'inp', value: d.name, onchange: (e) => { d.name = e.target.value.slice(0, 32) || 'Satellite'; render(); }, onkeydown: (e) => e.stopPropagation() })),
        h('div', { class: 'mc-f' }, h('label', {}, 'Bus'), busSel, h('div', { class: 'small muted' }, bus.desc)),
        h('div', { class: 'mc-sec' }, 'Subsystems'), sub('power', 'Power'), sub('adcs', 'Attitude control'), sub('comms', 'Communications'), sub('prop', 'Propulsion'), sub('thermal', 'Thermal'),
        h('div', { class: 'mc-sec' }, 'Telescope payload'),
        h('div', { class: 'mc-f' }, h('label', {}, 'Optics'), optSel, so ? h('div', { class: 'small muted' }, `${so.D} mm aperture · f/${(so.focal / so.D).toFixed(1)} · ${SAT.fmtKg(so.mass)}`) : null),
        h('div', { class: 'mc-f' }, h('label', {}, 'Camera (one you own)'), camSel, h('div', { class: 'small ' + (cam ? 'warnline' : 'muted') }, cam ? `Your ${cam.name} will be bolted into the spacecraft when you sign the launch contract — you won’t own it on the ground any more.${cam.space ? ' Space-qualified: cold-finger cooling, radiation-tolerant, on-chip cosmic-ray rejection.' : ''}` : 'Space telescopes use one of your own cameras. Flying it means giving it up. Space-qualified cameras (🛰, Research → Flight cameras, then AstroMart) work much better up there.')),
        cam && so ? h('div', { class: 'small muted' }, `Field of view ${(cam.w * cam.pix / so.focal * 0.0573).toFixed(2)}° × ${(cam.h * cam.pix / so.focal * 0.0573).toFixed(2)}° · ${(206.265 * cam.pix / so.focal).toFixed(2)}″/px · diffraction limit ${(116 / so.D).toFixed(2)}″`) : null,
        h('label', { class: 'chk small' + (SAT.has('pl_wheel') ? '' : ' muted') }, h('input', { type: 'checkbox', checked: !!d.wheel, disabled: !SAT.has('pl_wheel'), onchange: (e) => { d.wheel = e.target.checked; render(); } }), `Onboard filter wheel — L, R, G, B, Hα, OIII, SII${SAT.has('pl_wheel') ? '' : ' 🔒'}`),
        h('div', { class: 'mc-sec' }, 'Commercial payloads'), ...SAT.COMMERCIAL.map((c) => chk('commercial', c, ` · ~${money(c.revenue(bus.k))}/day each at full coverage`)),
        h('div', { class: 'mc-sec' }, 'Dark & clean skies'), ...SAT.MITIGATION.map((m) => chk('mitig', m)));
      const fr = (v, max) => Math.min(1.2, v / max);
      const budget = h('div', { class: 'mc-budget' },
        h('div', { class: 'mc-bl' }, h('span', {}, 'Mass'), h('b', {}, `${SAT.fmtKg(ev.mass)} / ${SAT.fmtKg(bus.maxMass)}`)), meter(fr(ev.mass, bus.maxMass), ev.mass > bus.maxMass ? 'bad' : ''),
        h('div', { class: 'mc-bl' }, h('span', {}, 'Volume'), h('b', {}, `${SAT.fmtL(ev.vol)} / ${SAT.fmtL(bus.vol)}`)), meter(fr(ev.vol, bus.vol), ev.vol > bus.vol ? 'bad' : ''),
        h('div', { class: 'mc-bl' }, h('span', {}, 'Power (orbit average)'), h('b', {}, `${ev.load.toFixed(ev.load < 10 ? 1 : 0)} W load / ${ev.gen.toFixed(ev.gen < 10 ? 1 : 0)} W`)), meter(fr(ev.load, ev.gen), ev.load > ev.gen ? 'bad' : ev.load > ev.gen * 0.85 ? 'warn' : ''),
        h('div', { class: 'mc-perf' },
          kv('Downlink', ev.mbDay >= 1e5 ? 'unlimited' : `${fmtBytes(ev.mbDay * 1e6)}/day`), kv('Pointing accuracy', fmtArc(ev.pointing.acc)), kv('Jitter', fmtArc(ev.pointing.jitter)), kv('Sensor temperature', `${ev.temp.toFixed(0)} °C`),
          kv('Design life', `${(ev.lifeDays / 365).toFixed(1)} years`), kv('Brightness', `mag ${SAT.zenithMag(ev).toFixed(1)} overhead at 550 km`, SAT.zenithMag(ev) < 6 ? 'warn' : ''), kv('Revenue', ev.revenue ? `~${money(ev.revenue)}/day each` : '—'), kv('Sky levy', ev.levy ? `${money(ev.levy)}/day each` : 'none (fainter than mag 7)', ev.levy ? 'warn' : 'good'), kv('Build', `${ev.buildDays} days`),
          h('div', { class: 'kv' }, h('span', {}, 'Unit cost'), h('b', { class: 'mc-cost' }, money(ev.cost)))),
        ...ev.errors.map((x) => h('div', { class: 'mc-err' }, '✕ ' + x)), ...ev.warnings.map((x) => h('div', { class: 'mc-warn' }, '⚠ ' + x)),
        h('details', { class: 'small' }, h('summary', {}, 'Parts list'), h('table', { class: 'tbl' }, h('tr', {}, h('th', {}, 'Part'), h('th', {}, 'Mass'), h('th', {}, 'Vol'), h('th', {}, 'Power'), h('th', {}, 'Cost')), ...ev.parts.map((p) => h('tr', {}, h('td', {}, p.name), h('td', {}, SAT.fmtKg(p.mass)), h('td', {}, SAT.fmtL(p.vol)), h('td', {}, p.load ? p.load.toFixed(1) + ' W' : '—'), h('td', {}, money(p.cost)))))));
      const existing = s.designs.find((x) => x.id === d.id);
      const actions = h('div', { class: 'row wrap' },
        h('button', { class: 'btn primary', disabled: ro(), onclick: async () => { const r = await act('saveDesign', JSON.parse(JSON.stringify(d))); if (r && r.error) { toast(r.error, 'warn'); return; } selDesign = d.id; toast(`Design “${d.name}” saved.`, 'good'); render(); } }, existing ? 'Save design' : 'Save new design'),
        h('button', { class: 'btn', disabled: !ev.ok || ro(), onclick: async () => { const r = await act('saveDesign', JSON.parse(JSON.stringify(d))); if (r && r.error) { toast(r.error, 'warn'); return; } selDesign = d.id; plan = null; tab = 'launch'; render(); } }, 'Save & go to launch →'),
        h('button', { class: 'btn', onclick: () => { draft = SAT.newDesign(); render(); } }, 'New'),
        existing ? h('button', { class: 'btn', onclick: () => { draft = { ...JSON.parse(JSON.stringify(d)), id: uid(), name: d.name + ' copy' }; render(); } }, 'Duplicate') : null,
        existing ? h('button', { class: 'btn danger', onclick: async () => { if (await confirmDlg('Delete design', `Delete “${d.name}”?`, 'Delete')) { await act('deleteDesign', d.id); draft = null; selDesign = s.designs[0] ? s.designs[0].id : null; render(); } } }, 'Delete') : null);
      const list = h('div', { class: 'mc-dlist' }, h('div', { class: 'mc-sec' }, 'Saved designs'), ...(s.designs.length ? s.designs.map((x) => { const e2 = SAT.evalDesign(x); return h('div', { class: 'mc-ditem' + (x.id === d.id ? ' on' : ''), onclick: () => { draft = JSON.parse(JSON.stringify(x)); selDesign = x.id; render(); } }, h('b', {}, x.name), h('div', { class: 'small muted' }, `${SAT.BUS[x.bus].name} · ${money(e2.cost)}${x.optic ? ' · 🔭' : ''}${(x.commercial || []).length ? ' · 💼' : ''}${e2.ok ? '' : ' · ✕'}`)); }) : [h('div', { class: 'muted small' }, 'None yet.')]));
      el.append(h('div', { class: 'mc-design' }, left, h('div', { class: 'mc-dright' }, cv, budget, actions, list)));
      requestAnimationFrame(() => drawSat(cv, d, ev));
    }

    // ------------------------------------------------ launch
    function launch(el) {
      const evs = new Map(s.designs.map((d) => [d.id, SAT.evalDesign(d)]));
      const designs = s.designs.filter((d) => evs.get(d.id).ok);
      const manifest = h('div', {}); let manKey = '';
      const renderManifest = () => {
        // redraw only when something visible changed, so its buttons stay clickable
        const key = [G.s.mode, Math.floor(G.s.time / 600000), (s.history || []).length, ...s.missions.map((m) => m.id)].join('|');
        if (key === manKey) return; manKey = key;
        manifest.innerHTML = '';
        manifest.append(h('div', { class: 'mc-sec' }, 'Launch manifest'));
        if (!s.missions.length) manifest.append(h('div', { class: 'muted small' }, 'No launches booked.'));
        for (const m of [...s.missions].sort((a, b) => a.launchAt - b.launchAt)) {
          const left = (m.launchAt - G.s.time) / DAY; const total = (m.launchAt - m.signed) / DAY;
          const stage = left > total * 0.45 ? 'Integration & test' : left > 1 ? 'Shipping to the launch site' : 'On the pad — fuelling';
          manifest.append(h('div', { class: 'mc-mrow' }, h('b', {}, m.name), h('span', { class: 'muted small' }, ` · ${m.plan.n}× · ${SAT.LV[m.plan.lv].name} · ${Math.round(m.plan.alt)} km`),
            h('div', { class: 'small' }, `${stage} · T−${Math.max(0, left).toFixed(1)} days (${fmtDate(m.launchAt, LOC.backyard.tz)} ${fmtTime(m.launchAt, LOC.backyard.tz)}) · ${(SAT.PAD[m.pad] || SAT.PAD.ksc).name}${m.plan.insure ? ' · insured' : ''}${m.by ? ` · booked by ${m.by}` : ''}`), meter(1 - left / total)));
        }
        const next = [...s.missions].sort((a, b) => a.launchAt - b.launchAt)[0];
        if (next && !ro()) {
          if (G.s.mode === 'day') manifest.append(h('button', { class: 'btn small', onclick: async () => {
            const days = Math.ceil((next.launchAt - G.s.time) / DAY);
            if (days > 1 && !(await confirmDlg('Skip ahead', `Stay home for ${days} days until ${next.name} launches?`, 'Skip ahead'))) return;
            for (let i = 0; i < 400 && G.s.mode === 'day' && G.s.time < next.launchAt; i++) S.skipDay();
            SAT.tick(true); render();
          } }, `⏭ Skip ahead to launch day (${Math.max(0, Math.ceil((next.launchAt - G.s.time) / DAY))} d)`));
          else manifest.append(h('div', { class: 'small muted' }, 'Launches happen as the nights go by.'));
        }
        const hist = (s.history || []).slice(0, 8);
        if (hist.length) { manifest.append(h('div', { class: 'mc-sec' }, 'Past launches')); for (const m of hist) manifest.append(h('div', { class: 'small mc-hist ' + m.status }, `${fmtDate(m.launchAt, LOC.backyard.tz)} · ${m.name} · ${m.plan.n}× · ${SAT.LV[m.plan.lv].name} — `, h('b', {}, m.status === 'success' ? 'success' : m.status === 'partial' ? 'partial failure' : 'failure'), m.status !== 'success' ? h('button', { class: 'btn tiny', onclick: () => webcast(m) }, 'Replay') : null)); }
      };
      renderManifest();
      if (!designs.length) {
        const why = s.designs.map((d) => h('div', { class: 'mc-mrow' }, h('b', {}, d.name), h('div', { class: 'mc-err' }, '✕ ' + evs.get(d.id).errors[0]),
          h('button', { class: 'btn tiny', onclick: () => { draft = JSON.parse(JSON.stringify(d)); selDesign = d.id; tab = 'design'; render(); } }, 'Fix in designer')));
        el.append(h('div', { class: 'mc-launch' }, card('Book a launch', h('div', { class: 'muted' }, s.designs.length ? 'None of your designs can fly as they are:' : 'Design a satellite first.'), ...why,
          h('button', { class: 'btn primary', onclick: () => { tab = 'design'; render(); } }, 'Open the designer →')), h('div', {}, manifest)));
        tickFn = renderManifest; return;
      }
      if (!plan || !designs.find((d) => d.id === plan.design)) plan = { design: (designs.find((d) => d.id === selDesign) || designs[0]).id, n: 1, lv: 'lv_ride', fixed: 'sso525', alt: 525, inc: 'sso', planes: 1, phasing: 1, ltan: 'day', insure: false, rush: false };
      const d = designs.find((x) => x.id === plan.design); const ev = SAT.evalDesign(d);
      if (d.camera) plan.n = 1;
      const lvOpts = SAT.launchOptions(d, ev);
      if (!lvOpts.find((o) => o.lv.id === plan.lv && o.ok)) { const f = lvOpts.find((o) => o.ok); if (f) plan.lv = f.lv.id; }
      const lv = SAT.LV[plan.lv];
      if (lv.fixed) { const fo = lv.fixed.find((f) => f[0] === plan.fixed) || lv.fixed[0]; plan.fixed = fo[0]; plan.alt = fo[2]; plan.inc = fo[3]; plan.planes = 1; }
      else if (plan.alt > lv.maxAlt) plan.alt = 550;
      const inc = SAT.resolveInc(plan.inc, plan.alt);
      const q = SAT.quote(d, ev, plan);
      const re = () => render();
      const lvCards = h('div', { class: 'mc-lvs' }, ...lvOpts.map(({ lv: L, ok, why }) => h('div', { class: 'mc-lv' + (L.id === plan.lv ? ' on' : '') + (ok ? '' : ' off'), onclick: () => { if (ok) { plan.lv = L.id; re(); } } },
        h('b', {}, L.name), h('div', { class: 'small muted' }, L.perKg ? `${money(L.perKg)}/kg (min ${money(L.min)}) per satellite` : `${money(L.price)} per launch · ${SAT.fmtKg(L.cap)} to LEO`),
        h('div', { class: 'small' }, `Reliability ${(L.rel * 100).toFixed(1)}% · ${L.lead}+ days lead`), ok ? h('div', { class: 'small muted' }, L.desc) : h('div', { class: 'small warnline' }, why.join(' · ')))));
      const orbitBox = lv.fixed
        ? h('div', { class: 'mc-f' }, h('label', {}, 'Orbit (rideshare destinations)'), select(lv.fixed.map((f) => [f[0], f[1]]), plan.fixed, (v) => { plan.fixed = v; re(); }))
        : h('div', { class: 'mc-orbit' },
          h('div', { class: 'mc-f' }, h('label', {}, 'Altitude'), select(SAT.ALTITUDES.filter((a) => a <= lv.maxAlt).map((a) => [a, a === 35786 ? '35,786 km — geostationary' : a === 20200 ? '20,200 km — MEO (GPS)' : `${a} km`]), plan.alt, (v) => { plan.alt = +v; if (plan.alt > 30000) plan.inc = 0; re(); })),
          h('div', { class: 'mc-f' }, h('label', {}, 'Inclination'), select(SAT.INCLINATIONS.map(([v, l]) => [v, v === 'sso' ? `${l} (${SAT.ssoInc(plan.alt).toFixed(1)}°)` : l]), plan.inc, (v) => { plan.inc = v === 'sso' ? 'sso' : +v; re(); })),
          plan.inc === 'sso' ? h('div', { class: 'mc-f' }, h('label', {}, 'Local time of node'), select([['day', '10:30 (morning orbit)'], ['dawn', '06:00 dawn–dusk (always sunlit!)']], plan.ltan, (v) => { plan.ltan = v; re(); })) : null,
          plan.n > 1 ? h('div', { class: 'mc-f' }, h('label', {}, 'Orbital planes'), h('input', { class: 'inp num', type: 'number', min: 1, max: plan.n, value: plan.planes, onchange: (e) => { plan.planes = Math.max(1, Math.min(plan.n, +e.target.value | 0)); re(); } })) : null,
          plan.n > 1 ? h('div', { class: 'mc-f' }, h('label', {}, 'Walker phasing F'), h('input', { class: 'inp num', type: 'number', min: 0, max: plan.planes, value: plan.phasing, onchange: (e) => { plan.phasing = Math.max(0, +e.target.value | 0); re(); } })) : null);
      const life = SAT.lifetimeDays(plan.alt, SAT.BUS[d.bus].tier < 4 ? 1.6 : 1);
      const zm = SAT.zenithMag(ev, Math.min(plan.alt, 2000)) + (plan.alt > 2000 ? 5 * Math.log10(plan.alt / 2000) : 0);
      const info = h('div', { class: 'mc-oinfo' },
        kv('Period', `${SAT.periodMin(plan.alt).toFixed(1)} min`), kv('Inclination', `${inc.toFixed(1)}°`), kv('Ground speed', `${(2 * Math.PI * SAT.RE / SAT.periodMin(plan.alt) / 60).toFixed(2)} km/s`),
        kv('Natural lifetime', life > 3.6e6 ? 'effectively forever' : life > 365 * 2 ? `~${Math.round(life / 365)} years` : `~${Math.round(life)} days`, life > 365 * 100 ? 'warn' : ''),
        kv('Brightness overhead', `mag ${zm.toFixed(1)}${zm < 6 ? ' — visible to the naked eye' : zm < 9 ? ' — binoculars' : ''}`, zm < 6 ? 'warn' : ''),
        plan.n > 1 ? h('div', { class: 'small muted' }, `Deploys as a bright “train”, then spreads into ${plan.planes} plane${plan.planes > 1 ? 's' : ''} of ~${Math.ceil(plan.n / plan.planes)} over ${ev.prop.id === 'pr_none' ? 40 : 14} days.`) : null,
        life > 365 * 100 && !(d.mitig || []).includes('mt_sail') && ev.prop.deorbit < 2 ? h('div', { class: 'small warnline' }, 'At this altitude it will stay up for centuries — space junk unless it can de-orbit itself.') : null,
        isSandbox() ? h('div', { class: 'small muted' }, 'Sandbox: satellites stay in your own sky.') : h('div', { class: 'small muted' }, 'Career: this launch is registered with every other player — it will cross their skies and photos.'));
      const qrow = (k, v, b) => h('div', { class: 'kv' + (b ? ' mc-total' : '') }, h('span', {}, k), h('b', {}, v));
      const pad = SAT.padFor(lv.id, inc); const home = G.s.night ? S.locNow() : LOC[G.s.location] || LOC.backyard;
      const padKm = A.sep(pad.lon, pad.lat, home.lon, home.lat) * A.D2R * SAT.RE;
      const launchAt = plan.night ? SAT.nightWindow(pad, G.s.time + q.days * DAY) : G.s.time + q.days * DAY;
      const padBox = h('div', { class: 'small' }, `Launch site: `, h('b', {}, pad.name), ` · ${Math.round(padKm).toLocaleString()} km from ${home.name.split(' (')[0]}`,
        h('label', { class: 'chk small' }, h('input', { type: 'checkbox', checked: !!plan.night, onchange: (e) => { plan.night = e.target.checked; re(); } }), 'Night launch (the rocket waits for darkness at the pad — spectacular to watch)'),
        (() => { const lvw = SAT.launchView({ pad: pad.id, plan: { inc: plan.inc, alt: plan.alt }, launchAt }, home);
          if (lvw.maxAlt > 2) return h('div', { class: 'small ' + (lvw.dark ? 'good' : 'muted') }, `Watchable from ${home.name.split(' (')[0]}: it climbs to ${Math.round(lvw.maxAlt)}° in the ${compass(lvw.az)} about ${Math.round(lvw.tau / 60)} min after liftoff (${fmtTime(launchAt, home.tz)} local)${lvw.dark ? '.' : ' — but it will be daylight or twilight there.'}`);
          return h('div', { class: 'small muted' }, padKm < 3000 ? 'It stays below your horizon from here — travel closer to the pad or downrange to watch it climb.' : 'Too far to watch from here — travel near the pad (Atlas) to see it climb.'); })());
      const quoteBox = card('Quote',
        qrow(`Build ${plan.n} × ${d.name}`, money(q.build)), plan.n > 1 ? h('div', { class: 'small muted' }, `${money(ev.cost)} → ${money(q.unit)} each (learning curve)`) : null,
        qrow(lv.perKg ? `Rideshare (${SAT.fmtKg(ev.mass)} each)` : `${q.launches} × ${lv.name}${q.launches > 1 ? ` (${q.perLaunch} per rocket)` : ''}`, money(q.launch)),
        plan.rush ? qrow('Expedite build', money(q.rush)) : null, plan.insure ? qrow('Launch insurance (9%)', money(q.insurance)) : null,
        qrow('Total', money(q.total), true), qrow('Launch', `${fmtDate(launchAt, LOC.backyard.tz)} ${fmtTime(launchAt, LOC.backyard.tz)} (in ${((launchAt - G.s.time) / DAY).toFixed(1)} days)`), padBox,
        h('label', { class: 'chk small' }, h('input', { type: 'checkbox', checked: plan.insure, onchange: (e) => { plan.insure = e.target.checked; re(); } }), 'Insure (refunds build & launch if the rocket fails)'),
        h('label', { class: 'chk small' }, h('input', { type: 'checkbox', checked: plan.rush, onchange: (e) => { plan.rush = e.target.checked; re(); } }), 'Expedite (+50% build cost, half the build time)'),
        d.camera ? h('div', { class: 'small warnline' }, `Signing gives up your ${GEAR[d.camera].name}: it flies with the satellite.`) : null,
        h('button', { class: 'btn primary big', disabled: ro() || (!isSandbox() && G.s.money < q.total), onclick: async () => {
          if (!(await confirmDlg('Sign launch contract', `${plan.n}× ${d.name} on ${q.launches > 1 ? q.launches + ' × ' : ''}${lv.name} for ${money(q.total)}. Launch in ${q.days} days.${d.camera ? ` Your ${GEAR[d.camera].name} goes with it.` : ''}`, 'Sign'))) return;
          const r = await act('sign', d, { ...plan, name: d.name }); if (r.error) toast(r.error, 'warn'); else { toast(`✍️ Contract signed — launch in ${q.days} days.`, 'good'); render(); }
        } }, `Sign contract — ${money(q.total)}`));
      el.append(h('div', { class: 'mc-launch' },
        h('div', {}, card('Payload', h('div', { class: 'mc-f' }, h('label', {}, 'Design'), select(designs.map((x) => [x.id, `${x.name} — ${money(evs.get(x.id).cost)}`]), plan.design, (v) => { plan.design = v; selDesign = v; re(); })),
          s.designs.length > designs.length ? h('div', { class: 'small muted' }, `${s.designs.length - designs.length} design${s.designs.length - designs.length > 1 ? 's' : ''} can’t fly right now (fix ${s.designs.length - designs.length > 1 ? 'them' : 'it'} in the designer).`) : null,
          h('div', { class: 'mc-f' }, h('label', {}, 'How many'), h('input', { class: 'inp num', type: 'number', min: 1, max: d.camera ? 1 : 400, value: plan.n, disabled: !!d.camera, onchange: (e) => { plan.n = Math.max(1, Math.min(d.camera ? 1 : 400, +e.target.value | 0)); plan.planes = Math.min(plan.planes, plan.n); re(); } }),
            h('div', { class: 'small muted' }, d.camera ? 'Carries your camera — just one.' : `${SAT.fmtKg(ev.mass)} each · ${SAT.fmtKg(ev.mass * plan.n)} total`))),
          card('Rocket', lvCards), card('Orbit', orbitBox, info)),
        h('div', {}, quoteBox, manifest)));
      tickFn = renderManifest;
    }

    // ------------------------------------------------ fleet
    function fleet(el) {
      const groups = s.groups.filter((g) => !g.reentered || G.s.time - g.reentered < 30 * DAY);
      if (!groups.length) { el.append(card('Fleet', h('div', { class: 'muted' }, 'Nothing in orbit yet. Design a satellite and book a launch.')), debrisCard()); return; }
      if (!selGroup || !groups.find((g) => g.id === selGroup)) selGroup = groups[0].id;
      const tbl = h('table', { class: 'tbl mc-fleet' }, h('tr', {}, ...['Name', 'Type', 'In orbit', 'Altitude', 'Status', 'Launched', 'Brightness'].map((x) => h('th', {}, x))));
      for (const g of groups) {
        const alive = g.n - g.gone.length; const alt = g.reentered ? 0 : SAT.groupAlt(g);
        tbl.append(h('tr', { class: g.id === selGroup ? 'active' : '', onclick: () => { selGroup = g.id; render(); } },
          h('td', {}, h('b', {}, g.name)), h('td', {}, g.kind === 'debris' ? 'debris' : SAT.BUS[g.design.bus].name), h('td', {}, `${alive}${g.failed.length ? ` (${g.failed.filter((k) => !g.gone.includes(k)).length} dead)` : ''}`),
          h('td', {}, g.reentered ? '—' : `${Math.round(alt)} km`), h('td', {}, g.reentered ? 'Re-entered' : SAT.groupPhase(g)), h('td', {}, fmtDate(g.launchSim, LOC.backyard.tz)), h('td', {}, `mag ${(g.magBase - SAT.VIS_BOOST + 5 * Math.log10(Math.max(alt, 200) * 1000) + 2.5 * Math.log10(Math.PI * 1.6)).toFixed(1)}`)));
      }
      const g = groups.find((x) => x.id === selGroup);
      const chart = h('canvas', { class: 'chart', style: { height: '170px' } });
      const det = card(g.name);
      const pr = g.kind === 'debris' ? null : SAT.SUBSYS.prop.find((o) => o.id === g.design.prop);
      det.append(h('div', { class: 'mc-2col' },
        h('div', {}, kv('Orbit', g.alt > 30000 ? 'Geostationary' : `${Math.round(SAT.groupAlt(g))} km × ${g.inc.toFixed(1)}°`), kv('Period', `${SAT.periodMin(SAT.groupAlt(g)).toFixed(1)} min`), kv('Planes', g.planes), kv('Phase', g.reentered ? 'Re-entered' : SAT.groupPhase(g)),
          kv('Age', `${Math.max(0, (G.s.time - g.launchSim) / DAY).toFixed(0)} days`), g.kind !== 'debris' ? kv('Design life', `${(g.life / 365).toFixed(1)} years`) : null,
          kv('Satellites', `${g.n - g.gone.length} in orbit · ${g.failed.filter((k) => !g.gone.includes(k)).length} dead · ${g.gone.length} gone`), g.gid ? kv('Registry', 'shared with all players') : kv('Registry', g.localOnly ? 'local (sandbox)' : 'pending upload…', 'warn'),
          g.kind !== 'debris' ? kv('Sky levy', SAT.levyPerSat(g.magBase) ? `${money(SAT.levyPerSat(g.magBase) * (g.n - g.gone.length))}/day` : 'none', SAT.levyPerSat(g.magBase) ? 'warn' : 'good') : null,
          g.camera ? kv('Camera', `${GEAR[g.camera].name}${g.camDead ? ' — ✕ dead (radiation latch-up)' : GEAR[g.camera].space ? ' · space-qualified' : ''}`, g.camDead ? 'bad' : '') : null,
          ...(s.ops || []).filter((o) => o.gid === g.id).map((o) => kv(o.kind === 'service' ? 'Servicing mission' : 'Chaser', `arrives ${fmtDate(o.at, LOC.backyard.tz)} · ${(o.items || []).join(', ')}`, 'good'))),
        h('div', {}, g.kind !== 'debris' ? h('div', { class: 'small muted' }, `${SAT.BUS[g.design.bus].name} · ${SAT.SUBSYS.adcs.find((o) => o.id === g.design.adcs).name} · ${SAT.SUBSYS.comms.find((o) => o.id === g.design.comms).name} · ${pr.name}${g.optic ? ' · ' + SAT.SAT_OPTIC[g.optic].name : ''}${g.camera ? ' · ' + GEAR[g.camera].name : ''}`) : h('div', { class: 'small muted' }, 'Fragments from a collision. They will rain down as drag pulls them in.'),
          h('div', { class: 'row wrap', style: { marginTop: '8px' } },
            h('button', { class: 'btn small', onclick: () => { tab = 'tracker'; render(); } }, '◎ Track'),
            g.camera && g.optic && !g.camDead ? h('button', { class: 'btn small primary', onclick: () => { teleId = g.id; tab = 'observe'; render(); } }, '🔭 Observe') : null,
            g.kind !== 'debris' && !g.reentered && g.n === 1 ? h('button', { class: 'btn small', disabled: ro(), title: 'Repair, swap the camera, add a filter wheel or re-boost', onclick: () => serviceDlg(g) }, '🛠 Service…') : null,
            g.kind !== 'debris' && !g.reentered ? h('button', { class: 'btn small', disabled: ro(), onclick: async () => { const nm = await promptDlg('Rename', 'New name', g.name); if (nm) { await act('rename', g.id, nm); render(); } } }, 'Rename') : null,
            g.kind !== 'debris' && !g.reentered && !g.deorbit ? h('button', { class: 'btn small danger', disabled: ro(), onclick: async () => { if (!(await confirmDlg('De-orbit', `Fire the thrusters and bring ${g.name}${g.n > 1 ? ` (all ${g.n - g.gone.length})` : ''} down to burn up? This can’t be undone.`, 'De-orbit'))) return; const r = await act('deorbit', g.id); if (r.error) toast(r.error, 'warn'); else { toast(`↘ De-orbiting. Re-entry in ~${r.days} days.`); render(); } } }, '↘ De-orbit') : null))), chart);
      el.append(card('Your satellites', tbl), det, debrisCard());
      requestAnimationFrame(() => {
        const past = [], fut = []; const t0 = g.launchSim, now = G.s.time; const span = Math.max(30, Math.min(3650, (now - t0) / DAY + 365));
        for (let i = 0; i <= 120; i++) { const t = t0 + (span * DAY * i) / 120; const a = SAT.groupAlt(g, t); (t <= now ? past : fut).push([(t - t0) / DAY, Math.max(0, a)]); if (a <= 0) break; }
        if (past.length && fut.length) fut.unshift(past[past.length - 1]);
        lineChart(chart, [{ data: past, color: '#5aa9ff', label: 'Altitude (km)' }, { data: fut, color: '#ffb547', label: 'Projected' }], { legend: true, ymin: 0, vlines: [{ x: (now - t0) / DAY, color: '#ff5050', label: 'now' }] });
      });
    }

    async function serviceDlg(g) {
      const info = SAT.serviceInfo(g);
      if (info.error) { toast(info.error, 'warn'); if (info.tech) { selTech = info.tech; tab = 'rnd'; render(); } return; }
      const o = { repair: g.failed.includes(0), camera: null, wheel: false, reboost: false };
      const quoteEl = h('div', { class: 'mc-total kv' }); const cams = SAT.flyableCameras();
      const upd = () => { const q = SAT.serviceQuote(g, o); quoteEl.innerHTML = ''; quoteEl.append(h('span', {}, q.items.length ? q.items.join(' · ') : 'Pick at least one task'), h('b', {}, money(q.cost))); };
      const ck = (k, label, dis) => h('div', {}, h('label', { class: 'chk' + (dis ? ' muted' : '') }, h('input', { type: 'checkbox', checked: o[k], disabled: !!dis, onchange: (e) => { o[k] = e.target.checked; upd(); } }), label));
      const camSel = h('select', { class: 'inp', onchange: (e) => { o.camera = e.target.value || null; upd(); } }, h('option', { value: '' }, '— keep the current camera —'),
        ...cams.filter((c) => !Object.values(G.s.rig).flat().includes(c.id)).sort((a, b) => (b.space ? 1 : 0) - (a.space ? 1 : 0)).map((c) => h('option', { value: c.id }, `${c.space ? '🛰 ' : ''}${c.name}`)));
      const altNow = SAT.groupAlt(g);
      const box = h('div', {}, h('div', { class: 'small muted' }, `${info.crew ? 'A crewed mission' : 'A robotic servicer'} to ${g.name} at ${Math.round(altNow)} km · ${info.days} days to rendezvous · small risk of a failed docking.`),
        ck('repair', 'Repair the spacecraft (revive a dead bus)', !g.failed.includes(0)),
        g.optic ? h('div', { class: 'mc-f' }, h('label', {}, `Camera${g.camDead ? ' (the current one is dead)' : ''}`), camSel, h('div', { class: 'small muted' }, 'The new camera is one you own and flies up with the servicer. A working old camera comes home to your inventory; the swap also resets radiation damage.')) : null,
        g.optic ? ck('wheel', `Add an onboard filter wheel${!SAT.has('pl_wheel') ? ' 🔒' : ''}`, g.wheel || !SAT.has('pl_wheel') || SAT.BUS[g.design.bus].tier < 2) : null,
        ck('reboost', `Re-boost to ${Math.round(g.alt)} km${altNow > g.alt - 3 ? ' (not needed yet)' : ` (now ${Math.round(altNow)} km)`}`, altNow > g.alt - 3),
        quoteEl);
      upd();
      const ok = await dialog({ title: `Service ${g.name}`, body: box, buttons: [{ label: 'Cancel', value: false }, { label: 'Book mission', value: true }], width: 520 });
      if (!ok) return;
      const r = await act('service', g.id, { ...o }); if (r.error) toast(r.error, 'warn'); else { toast(`🧑‍🚀 Servicing mission booked — arrives in ${r.days} days.`, 'good'); render(); }
    }
    function debrisCard() {
      const list = SAT.debrisTargets().sort((a, b) => b.n - a.n).slice(0, 12);
      const can = SAT.has('sv_adr');
      return card('Debris removal', h('div', { class: 'small muted' }, `Chaser spacecraft can capture fragments — yours or anyone’s — and drag them down to burn up. Cleaning other players’ debris earns a 30% Clean Space Fund grant.${s.stats.removed ? ` You have removed ${s.stats.removed} fragments so far.` : ''}`),
        !can ? h('button', { class: 'btn small', onclick: () => { selTech = 'sv_adr'; tab = 'rnd'; render(); } }, `🔒 Research ${SAT.TECHS.sv_adr.name}`) : null,
        list.length ? h('table', { class: 'tbl' }, h('tr', {}, ...['Debris cloud', 'Owner', 'Pieces', 'Altitude', ''].map((x) => h('th', {}, x))),
          ...list.map((t) => { const q = SAT.cleanupQuote(t.g, Math.min(t.n, 10)); return h('tr', {}, h('td', {}, t.g.name), h('td', {}, t.owner), h('td', {}, t.n), h('td', {}, `${Math.round(t.alt)} km`),
            h('td', {}, h('button', { class: 'btn tiny', disabled: !can || ro() || (s.ops || []).some((o) => o.gid === t.g.id), onclick: async () => {
              const n = Math.min(t.n, 10); const q2 = SAT.cleanupQuote(t.g, n);
              if (!(await confirmDlg('Debris removal', `Send a chaser to capture ${n} fragment${n > 1 ? 's' : ''} of ${t.g.name} (${t.owner}) for ${money(q2.total)}${q2.grant ? ` (minus a ${money(q2.grant)} grant)` : ''}? Arrives in ${q2.days} days.`, 'Launch chaser'))) return;
              const r = await act('cleanup', t.g.id, n); if (r.error) toast(r.error, 'warn'); else { toast(`🧹 Chaser booked — ${r.days} days.`, 'good'); render(); }
            } }, `Remove ${Math.min(t.n, 10)} · ${money(q.total)}`))); })) : h('div', { class: 'small muted' }, 'No debris in the shared sky right now. Keep it that way!'));
    }

    // ------------------------------------------------ tracker
    function tracker(el) {
      const site = G.s.night ? S.locNow() : LOC[G.s.location] || LOC.backyard;
      let offH = 0;
      const sky = h('canvas', { class: 'mc-sky' }), map = h('canvas', { class: 'mc-map small' });
      const sel = h('select', { class: 'inp' }); const passBox = h('div', {}); const info = h('div', { class: 'small muted' });
      const mineG = s.groups.filter((g) => !g.reentered);
      const marks = SAT.REAL.groups.filter((g) => g.landmark);
      const trackable = [...mineG, ...marks];
      sel.append(h('option', { value: '' }, '— all your satellites —'), ...mineG.map((g) => h('option', { value: g.id, selected: g.id === selGroup }, g.name)),
        marks.length ? h('optgroup', { label: 'Real satellites' }, ...marks.map((g) => h('option', { value: g.id, selected: g.id === selGroup }, g.name))) : null);
      sel.onchange = () => { selGroup = sel.value || null; drawAll(); renderPasses(); };
      const slider = h('input', { type: 'range', min: -6, max: 18, step: 0.25, value: 0, oninput: (e) => { offH = +e.target.value; drawAll(); } });
      const realSel = select(SAT.REAL_LEVELS, SAT.realLevel(), (v) => { SAT.setRealLevel(v); toast(v === 'full' ? 'Loading ~12,000 real satellites from CelesTrak…' : v === 'off' ? 'Real satellites hidden.' : 'Loading real satellites…'); });
      const huntBox = h('div', {}), flareBox = h('div', {});
      el.append(h('div', { class: 'mc-track' },
        h('div', {}, card(`Sky over ${site.name.split(' (')[0]}`, sky, h('div', { class: 'row' }, h('span', { class: 'small' }, 'Time'), slider, info)),
          card('Real satellites', h('div', { class: 'row' }, realSel), h('div', { class: 'small muted' }, `Orbits from CelesTrak, updated every few hours${SAT.REAL.error ? ' (offline — using the last copy)' : ''}. They cross your sky and your photos like everyone else’s — “Everything” makes dusk exposures realistically busy.`)),
          card('Satellite hunt', huntBox)),
        h('div', {}, card('Ground track', map, h('div', { class: 'row' }, h('span', { class: 'small' }, 'Satellite'), sel)), card('Passes (next 24 h, above 10°)', passBox), card('Flares tonight', flareBox))));
      function drawAll() {
        const ms = G.s.time + offH * 3600000; info.textContent = `${fmtDate(ms, site.tz)} ${fmtTime(ms, site.tz)} local · ${offH ? (offH > 0 ? '+' : '') + offH + ' h' : 'now'}`;
        const vis = SAT.visibleFrom(site.lat, site.lon, ms, 20000);
        // polar sky plot
        const dpr = window.devicePixelRatio || 1, W = sky.clientWidth || 420, H = sky.clientHeight || 420; sky.width = W * dpr; sky.height = H * dpr;
        const g = sky.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0);
        const sunA = A.sunAltAz(ms, site.lat, site.lon); const tw = Math.max(0, Math.min(1, (sunA.alt + 18) / 18));
        g.fillStyle = `rgb(${Math.round(4 + 40 * tw)},${Math.round(8 + 60 * tw)},${Math.round(20 + 110 * tw)})`; g.fillRect(0, 0, W, H);
        const R = Math.min(W, H) / 2 - 18, cx = W / 2, cy = H / 2;
        const P = (alt, az) => { const r = R * (1 - alt / 90); return [cx + r * Math.sin(az * A.D2R), cy - r * Math.cos(az * A.D2R)]; };
        g.strokeStyle = 'rgba(150,180,220,.25)'; for (const a of [0, 30, 60]) { g.beginPath(); g.arc(cx, cy, R * (1 - a / 90), 0, 7); g.stroke(); }
        g.fillStyle = '#8fa3bd'; g.font = '11px system-ui'; for (const [lab, az] of [['N', 0], ['E', 90], ['S', 180], ['W', 270]]) { const p = P(-6, az); g.fillText(lab, p[0] - 4, p[1] + 4); }
        // stars for orientation
        const L = A.lst(ms, site.lon);
        const bright = BRIGHT.length ? BRIGHT : (BRIGHT = cat.stars.filter((x) => x.mag < 4.3));
        for (const st of bright) { const aa = A.radec2altaz(st.ra, st.dec, L, site.lat); if (aa.alt < 0) continue; const p = P(aa.alt, aa.az); g.fillStyle = `rgba(255,255,255,${Math.min(0.8, 0.25 + (4 - st.mag) * 0.12) * (1 - tw)})`; g.fillRect(p[0], p[1], 1.4, 1.4); }
        if (sunA.alt > -18) { g.fillStyle = 'rgba(255,200,80,.7)'; const p = P(Math.max(-5, sunA.alt), sunA.az); g.beginPath(); g.arc(p[0], p[1], 5, 0, 7); g.fill(); }
        let nMine = 0;
        for (const v of vis) {
          const aa = A.radec2altaz(v.ra, v.dec, L, site.lat); const p = P(aa.alt, aa.az); const sz = Math.max(1, Math.min(4.5, (11 - v.mag) * 0.45));
          const hl = (v.mine && !selGroup) || v.g.id === selGroup;
          g.fillStyle = hl ? '#ffc65a' : v.debris ? 'rgba(255,130,100,.7)' : v.mag < 6 ? '#fff' : 'rgba(190,210,255,.55)';
          g.beginPath(); g.arc(p[0], p[1], sz, 0, 7); g.fill();
          if (hl) { nMine++; if (nMine < 25) { g.fillStyle = '#ffd98a'; g.fillText(v.g.n > 1 ? `${v.name} #${v.k + 1}` : v.name, p[0] + 6, p[1] - 4); } }
        }
        g.fillStyle = '#cfe0f5'; g.fillText(`${vis.length} sunlit satellites above the horizon · ${nMine} yours`, 10, H - 8);
        if (sunA.alt > -6) { g.fillStyle = '#ffd34d'; g.fillText('Daylight / twilight — satellites are hard to see', 10, 16); }
        // ground track
        const gsel = trackable.find((x) => x.id === selGroup) || mineG[0]; const track = []; const dots = [];
        if (gsel) { const P0 = SAT.periodMin(SAT.groupAlt(gsel, ms)) * 60000; for (let t = ms - P0 * 0.25; t <= ms + P0 * 2; t += P0 / 90) { const sp = SAT.subPoint(gsel, 0, t); if (sp.gone) break; track.push(sp); } }
        for (const g2 of mineG) for (let k = 0; k < Math.min(g2.n, 400); k++) { if (g2.gone.includes(k)) continue; const sp = SAT.subPoint(g2, k, ms); if (sp.gone) break; dots.push({ lat: sp.lat, lon: sp.lon, lit: sp.lit, mine: true }); }
        drawWorld(map, ms, dots, track, site);
      }
      function renderPasses() {
        passBox.innerHTML = '';
        const gsel = trackable.find((x) => x.id === selGroup) || mineG.find((x) => x.kind !== 'debris') || marks[0];
        if (!gsel) { passBox.append(h('div', { class: 'muted small' }, 'Launch something (or turn on real satellites) to predict passes.')); return; }
        const ps = SAT.passes(gsel, 0, site.lat, site.lon, G.s.time, G.s.time + DAY, 30000);
        if (!ps.length) { passBox.append(h('div', { class: 'muted small' }, gsel.alt > 30000 ? 'Geostationary: it never rises or sets — it hangs in the same spot all night.' : 'No passes above 10° in the next 24 hours from here.')); return; }
        passBox.append(h('table', { class: 'tbl' }, h('tr', {}, ...['Rise', 'Highest', 'Set', 'Max alt', 'Brightest'].map((x) => h('th', {}, x))),
          ...ps.map((p) => h('tr', {}, h('td', {}, fmtTime(p.rise, site.tz)), h('td', {}, fmtTime(p.top, site.tz)), h('td', {}, fmtTime(p.set, site.tz)), h('td', {}, `${p.maxEl.toFixed(0)}°`), h('td', {}, p.minMag > 30 ? 'in shadow' : `mag ${p.minMag.toFixed(1)}`)))));
        passBox.append(h('div', { class: 'small muted' }, `${gsel.name}${gsel.n > 1 ? ' #1' : ''} from ${site.name.split(' (')[0]}. Passes “in shadow” happen but the satellite isn’t lit by the Sun.`));
      }
      function renderHunt() {
        huntBox.innerHTML = ''; const H = s.hunt;
        const fresh = H && H.site === site.id && H.day === Math.floor(SAT.nightSpan(site).t0 / DAY);
        if (!fresh) { huntBox.append(h('div', { class: 'small muted' }, 'Each night the tracker posts a bounty: catch a named satellite crossing one of your light frames during its pass.'), h('button', { class: 'btn small primary', disabled: G.guest, onclick: () => { SAT.newHunt(site); renderHunt(); } }, '🎯 Find tonight’s target')); return; }
        if (H.none) { huntBox.append(h('div', { class: 'small muted' }, 'No good passes over this site tonight. Try another night or site.')); return; }
        const aa = (t) => { const g = SAT.allGroups().find((x) => x.id === H.key); if (!g) return null; const v = SAT.visibleFrom(site.lat, site.lon, t, 20000).find((x) => x.g === g && x.k === H.k); return v ? A.radec2altaz(v.ra, v.dec, A.lst(t, site.lon), site.lat) : null; };
        const top = aa(H.top);
        huntBox.append(...[h('div', {}, h('b', {}, `🎯 ${H.name}`), h('span', { class: 'muted small' }, ` (${H.real ? 'real satellite' : H.owner === 'you' ? 'yours' : H.owner})`)),
          h('div', { class: 'small' }, `Rises ${fmtTime(H.rise, site.tz)} · highest ${Math.round(H.maxEl)}° at ${fmtTime(H.top, site.tz)}${top ? ` in the ${compass(top.az)}` : ''} · sets ${fmtTime(H.set, site.tz)} · mag ${H.mag.toFixed(1)}`),
          H.done ? h('div', { class: 'good' }, `✓ Caught! +${money(H.reward)}`) : h('div', { class: 'small' }, `Bounty `, h('b', {}, money(H.reward)), ' — point a wide lens where it will pass and expose through the pass.'),
          !H.done && top ? h('button', { class: 'btn small', disabled: !S.canGoto || !S.canGoto(), title: 'Slew a GoTo mount to where it culminates', onclick: async () => { const rd = A.altaz2radec(top.alt, top.az, A.lst(H.top, site.lon), site.lat); const r = await S.gotoRaDec(rd.ra, rd.dec, H.name + ' pass'); if (r && r.error) toast(r.error, 'warn'); } }, 'Slew to the culmination point') : null,
          !H.done ? h('button', { class: 'btn small', disabled: G.guest, onclick: () => { SAT.rerollHunt(site); renderHunt(); } }, 'Another target') : null].filter(Boolean));
      }
      async function renderFlares(go) {
        flareBox.innerHTML = '';
        if (!go) { flareBox.append(h('div', { class: 'small muted' }, 'Solar panels glint like mirrors: a satellite can flash several magnitudes brighter for a second or two. Predict tonight’s brightest flares and try to catch one in a frame.'), h('button', { class: 'btn small', onclick: () => renderFlares(true) }, '✨ Predict tonight’s flares')); return; }
        flareBox.append(h('div', { class: 'small muted' }, 'Computing…'));
        const t0 = Math.max(G.s.time, SAT.nightSpan(site).t0 - 3600000);
        const list = (await SAT.predictFlares(site.lat, site.lon, t0, t0 + 10 * 3600000, { limit: 3.5 })).filter((f) => A.sunAltAz(f.t, site.lat, site.lon).alt < -6);
        flareBox.innerHTML = '';
        if (!list.length) { flareBox.append(h('div', { class: 'small muted' }, 'No bright flares predicted over this site tonight.')); return; }
        flareBox.append(h('table', { class: 'tbl' }, h('tr', {}, ...['Time', 'Satellite', 'Peak', 'Where'].map((x) => h('th', {}, x))),
          ...list.slice(0, 12).map((f) => h('tr', { class: f.mine ? 'active' : '' }, h('td', {}, fmtTime(f.t, site.tz)), h('td', {}, `${f.name}${f.mine ? '' : ` (${f.owner})`}`), h('td', {}, `mag ${f.mag.toFixed(1)}`), h('td', {}, `${Math.round(f.alt)}° ${compass(f.az)}`)))));
        flareBox.append(h('div', { class: 'small muted' }, 'Flares last a second or two: frame the spot and be exposing at that moment.'));
      }
      requestAnimationFrame(() => { drawAll(); renderPasses(); renderHunt(); renderFlares(false); }); tickFn = drawAll;
    }

    // ------------------------------------------------ space telescope
    function observe(el) {
      const teles = SAT.telescopes();
      const deadCams = SAT.telescopes(true).filter((g) => g.camDead || g.failed.includes(0));
      if (!teles.length) { el.append(card('Space telescope', h('div', {}, deadCams.length ? `Your space telescope${deadCams.length > 1 ? 's are' : ' is'} out of action (${deadCams.map((g) => g.name).join(', ')}). Book a servicing mission in Fleet to repair it or swap the camera.` : 'You don’t have a working space telescope yet.'), h('div', { class: 'small muted' }, 'Design a satellite with optics and one of your cameras (Research → Optics), give it good attitude control (a star tracker at least) and an S-band or better radio, then launch it. Up there: no clouds, no seeing, no light pollution, no Moon glow — just cosmic rays.'), h('button', { class: 'btn primary', onclick: () => { tab = 'design'; render(); } }, 'Open the designer →'))); return; }
      const g = teles.find((x) => x.id === teleId) || teles[0]; teleId = g.id;
      const cam = GEAR[g.camera], so = SAT.SAT_OPTIC[g.optic];
      const op = (OBS().obsPlan = OBS().obsPlan || {});
      const P = (op[g.id] = op[g.id] || { type: 'light', exp: 120, gain: cam.type === 'dslr' ? 800 : Math.min(cam.gainMax ?? 100, 100), count: 10, filter: g.wheel ? 'f_L' : null, bin: 1, dither: true });
      const tgt = OBS().obsTarget || (G.s.target ? { name: G.s.target.name || G.s.target.id, ra: G.s.target.ra, dec: G.s.target.dec } : null);
      const status = h('div', {}); const logEl = h('div', { class: 'mc-olog' }); const thumbs = h('div', { class: 'mc-thumbs' }); const prev = h('canvas', { class: 'mc-prev' });
      const fovW = cam.w * cam.pix / so.focal * 0.0573, fovH = cam.h * cam.pix / so.focal * 0.0573, scale = 206.265 * cam.pix / so.focal;
      const renderStatus = () => {
        status.innerHTML = ''; const t = SAT.satTime(g); const sp = SAT.subPoint(g, 0, t);
        const left = SAT.downlinkLeft(g); const used = g.ev.mbDay * 1e6 - left;
        status.append(kv('Spacecraft', `${g.name} · ${Math.round(sp.alt)} km`), kv('Over', `${Math.abs(sp.lat).toFixed(1)}°${sp.lat >= 0 ? 'N' : 'S'} ${Math.abs(sp.lon).toFixed(1)}°${sp.lon >= 0 ? 'E' : 'W'} · ${sp.lit ? 'sunlit' : 'in Earth’s shadow'}${sp.alt < 1500 && sp.lat > -50 && sp.lat < 0 && sp.lon > -90 && sp.lon < 40 ? ' · ⚠ South Atlantic Anomaly' : ''}`),
          kv('Instrument', `${so.name} + ${cam.name}`), kv('Field', `${fovW.toFixed(2)}° × ${fovH.toFixed(2)}° · ${scale.toFixed(2)}″/px`), kv('Sensor', `${g.ev.temp.toFixed(0)} °C`), kv('Downlink today', `${fmtBytes(used)} of ${g.ev.mbDay >= 1e5 ? '∞' : fmtBytes(g.ev.mbDay * 1e6)}`), meter(g.ev.mbDay >= 1e5 ? 0 : used / (g.ev.mbDay * 1e6)));
        const T0 = OBS().obsTarget || tgt;
        if (T0) { const pc = SAT.pointingCheck(g, T0.ra, T0.dec, t); const vm = SAT.visWindowMin(g, T0.ra, T0.dec, t); status.append(pc.error ? h('div', { class: 'mc-err' }, '✕ ' + pc.error) : h('div', { class: 'small good' }, `✓ Target clear of Sun (${pc.sSep.toFixed(0)}°) & Moon (${pc.mSep.toFixed(0)}°) · visible ${vm.toFixed(0)} of every ${SAT.periodMin(sp.alt).toFixed(0)} min (Earth blocks the rest)`)); }
      };
      const tIn = h('input', { class: 'inp', placeholder: 'Target: M51, NGC 7000, Jupiter…', value: tgt ? tgt.name : '', onkeydown: (e) => { e.stopPropagation(); if (e.key === 'Enter') resolveT(); } });
      async function resolveT() {
        const q = tIn.value.trim(); if (!q) return;
        let r = findLocal(q)[0]; if (!r) { try { r = await sesame(q); } catch { r = null; } }
        if (!r) { toast('Unknown object.', 'warn'); return; }
        OBS().obsTarget = { name: r.name || r.id, ra: r.ra, dec: r.dec }; save(); render();
      }
      const field = (lab, inp) => h('div', { class: 'mc-f' }, h('label', {}, lab), inp);
      const gainIn = cam.type === 'dslr' ? select(cam.isos.map((i) => [i, 'ISO ' + i]), P.gain, (v) => { P.gain = +v; save(); }) : h('input', { class: 'inp num', type: 'number', min: 0, max: cam.gainMax, step: 10, value: P.gain, onchange: (e) => { P.gain = Math.max(0, Math.min(cam.gainMax, +e.target.value | 0)); save(); } });
      const R = runOf(g.id);
      const runBtn = h('button', { class: 'btn primary big', disabled: ro(), onclick: async () => {
        if (R.running) { const r = await act('stop', g.id); if (r && r.error) toast(r.error, 'warn'); return; }
        const T = OBS().obsTarget || tgt; if (P.type === 'light' && !T) { toast('Pick a target first.', 'warn'); return; }
        const r = await act('observe', g.id, { ...P }, T ? { ...T } : null); if (r && r.error) toast(r.error, 'warn');
      } }, '▶ Uplink plan & expose');
      const fillLog = () => { logEl.innerHTML = ''; for (const [m, cls] of R.log || []) logEl.append(h('div', { class: 'small ' + cls }, m)); };
      fillLog();
      for (const url of R.thumbs) thumbs.append(h('img', { src: url }));
      R.ui = { logEl, thumbs, prev, runBtn, renderStatus, ro, refresh: () => { if (!logEl.isConnected) return; fillLog(); setRunBtn(g.id); } };
      if (R.preview) requestAnimationFrame(() => { try { rgbaToCanvas(R.preview, prev); } catch { /* optional */ } });
      const types = [['light', 'Light'], ['dark', 'Dark (aperture door shut)'], ['flat', 'Flat (onboard lamp)'], ['bias', 'Bias']];
      el.append(h('div', { class: 'mc-obs' },
        h('div', {},
          card('Spacecraft', teles.length > 1 ? select(teles.map((x) => [x.id, x.name]), g.id, (v) => { teleId = v; render(); }) : null, status),
          card('Target', h('div', { class: 'row' }, tIn, h('button', { class: 'btn', onclick: resolveT }, 'Find')), G.s.target ? h('button', { class: 'btn small', onclick: () => { OBS().obsTarget = { name: G.s.target.name || G.s.target.id, ra: G.s.target.ra, dec: G.s.target.dec }; save(); render(); } }, `Use current target (${G.s.target.name || G.s.target.id})`) : null,
            (OBS().obsTarget || tgt) ? h('div', { class: 'small muted' }, `${A.fmtRA((OBS().obsTarget || tgt).ra)} ${A.fmtDec((OBS().obsTarget || tgt).dec)}`) : null),
          card('Observation plan',
            h('div', { class: 'mc-form2' }, field('Frame type', select(types, P.type, (v) => { P.type = v; save(); })), field('Exposure (s)', h('input', { class: 'inp num', type: 'number', min: 0.001, max: 3600, step: 'any', value: P.exp, onchange: (e) => { P.exp = Math.max(0.001, Math.min(3600, +e.target.value || 1)); save(); } })),
              field(cam.type === 'dslr' ? 'ISO' : 'Gain', gainIn), field('Frames', h('input', { class: 'inp num', type: 'number', min: 1, max: 500, value: P.count, onchange: (e) => { P.count = Math.max(1, Math.min(500, +e.target.value | 0)); save(); } })),
              g.wheel ? field('Filter', select(SAT.WHEEL_FILTERS.map((f) => [f, filterLabel(f)]), P.filter, (v) => { P.filter = v; save(); })) : field('Filter', h('span', { class: 'small muted' }, 'none (no wheel)')),
              field('Binning', select([[1, '1×1'], [2, '2×2']], P.bin, (v) => { P.bin = +v; save(); }))),
            h('label', { class: 'chk small' }, h('input', { type: 'checkbox', checked: P.dither, onchange: (e) => { P.dither = e.target.checked; save(); } }), 'Dither between frames (helps reject cosmic rays & hot pixels)'),
            h('div', { class: 'small muted' }, `≈ ${fmtBytes(frameBytes({ type: P.type, cam: g.camera, bin: P.bin }))} per frame · sensor ${sensorAt(cam, P.gain).label}`), runBtn)),
        h('div', {}, card('Latest frame', prev, thumbs), card('Spacecraft log', logEl))));
      renderStatus(); setRunBtn(g.id); tickFn = () => { if (!R.running) renderStatus(); };
    }
    function fmtArc(a) { return a >= 3600 ? `${(a / 3600).toFixed(1)}°` : a >= 60 ? `${(a / 60).toFixed(1)}′` : a >= 0.1 ? `${a.toFixed(1)}″` : `${(a * 1000).toFixed(0)} mas`; }

    // ------------------------------------------------ contracts board
    function jobs(el) {
      const tz = LOC.backyard.tz; const active = s.contracts || []; const board = SAT.contractBoard();
      const teles = SAT.telescopes();
      const best = teles.map((g) => { const cam = GEAR[g.camera], so = SAT.SAT_OPTIC[g.optic]; return { g, D: so.D, scale: 206.265 * cam.pix / so.focal }; });
      const fits = (c) => best.find((b) => b.D >= c.minD && b.scale <= c.maxScale);
      const req = (c) => `${(c.minInt / 3600).toFixed(c.minInt % 3600 ? 1 : 0)} h${c.filter ? ` through ${filterLabel(c.filter)}` : ''} · ≤ ${c.maxScale}″/px${c.minD ? ` · ≥ ${c.minD >= 1000 ? (c.minD / 1000).toFixed(1) + ' m' : c.minD + ' mm'} aperture` : ''}`;
      const tierCls = { easy: 'good', medium: '', hard: 'warn', flagship: 'bad' };
      const act1 = (c) => {
        const p = SAT.contractProgress(c); const f = fits(c);
        return h('div', { class: 'mc-mrow' }, h('b', {}, `${c.target}`), h('span', { class: 'muted small' }, ` · ${c.what} for ${c.client}`), h('span', { class: 'tag ' + (tierCls[c.tier] || '') }, c.tier),
          h('div', { class: 'small' }, `${req(c)} · due ${fmtDate(c.deadline, tz)} · `, h('b', {}, money(c.reward))),
          meter(p.int / c.minInt, p.done ? 'good' : ''), h('div', { class: 'small muted' }, `${(p.int / 3600).toFixed(2)} of ${(c.minInt / 3600).toFixed(1)} h from orbit${p.wrongScale ? ` · ${p.wrongScale} frames too coarse` : ''}${p.wrongD ? ` · ${p.wrongD} frames from too small a telescope` : ''}`),
          h('div', { class: 'row wrap' },
            h('button', { class: 'btn small primary', disabled: !p.done || ro(), onclick: async () => { const r = await act('deliver', c.id); if (r.error) toast(r.error, 'warn'); else { toast(`✅ Delivered — +${money(r.reward)}`, 'good'); render(); } } }, p.done ? `Deliver · ${money(c.reward)}` : 'Deliver'),
            f && !p.done ? h('button', { class: 'btn small', onclick: () => { OBS().obsTarget = { name: c.target, ra: c.ra, dec: c.dec }; const op = (OBS().obsPlan = OBS().obsPlan || {}); const P = op[f.g.id]; if (P && c.filter && f.g.wheel) P.filter = c.filter; teleId = f.g.id; tab = 'observe'; save(); render(); } }, `🔭 Observe with ${f.g.name}`) : null,
            !f && !p.done ? h('span', { class: 'small warnline' }, 'None of your telescopes meets the requirements.') : null,
            h('button', { class: 'btn small danger', disabled: ro(), onclick: async () => { if (await confirmDlg('Drop job', `Give up the ${c.target} job for ${c.client}?`, 'Drop')) { await act('drop', c.id); render(); } } }, 'Drop')));
      };
      el.append(h('div', { class: 'mc-grid' },
        card(`Open jobs (${active.length}/4)`, ...(active.length ? active.map(act1) : [h('div', { class: 'muted small' }, 'No accepted jobs. Pick one from the board.')])),
        card('This week’s board', h('div', { class: 'small muted' }, 'Universities, museums and magazines pay for data only a space telescope can take. New jobs every week; 21 days to deliver once you accept.'),
          ...board.map((c) => { const f = fits(c); return h('div', { class: 'mc-mrow' }, h('b', {}, c.target), h('span', { class: 'muted small' }, ` · ${c.what} for ${c.client} `), h('span', { class: 'tag ' + (tierCls[c.tier] || '') }, c.tier),
            h('div', { class: 'small' }, req(c), ' · ', h('b', {}, money(c.reward))),
            h('div', { class: 'row' }, h('button', { class: 'btn small', disabled: ro() || active.length >= 4, onclick: async () => { const r = await act('accept', c.id); if (r.error) toast(r.error, 'warn'); else { toast('📝 Job accepted.', 'good'); render(); } } }, 'Accept'),
              h('span', { class: 'small ' + (f ? 'good' : 'muted') }, f ? `✓ ${f.g.name} can do it` : teles.length ? 'needs a bigger / sharper telescope' : 'needs a space telescope'))); }),
          !board.length ? h('div', { class: 'muted small' }, 'You took every job this week. More next week.') : null),
        card('Record', kv('Jobs delivered', s.stats.contracts || 0), kv('Earned', money(s.stats.contractPay || 0)), kv('Missed deadlines', s.stats.missed || 0, s.stats.missed ? 'warn' : ''))));
    }

    // ------------------------------------------------ log
    function log(el) {
      el.append(card('Mission log', ...(s.log.length ? s.log.map((e) => h('div', { class: 'mc-ev ' + e.kind }, h('span', { class: 'muted small' }, `${fmtDate(e.t, LOC.backyard.tz)} ${fmtTime(e.t, LOC.backyard.tz)}  `), e.msg)) : [h('div', { class: 'muted' }, 'Nothing yet.')])));
    }

    const rr = () => { if (!document.contains(main)) return; if (tab === 'observe' || tab === 'design' || tab === 'launch') { renderHead(); renderSide(); return; } render(); };
    const onRun = () => { for (const R of Object.values(RUNS)) if (R.mirror && R.ui && R.ui.refresh) R.ui.refresh(); };
    on('space', rr); on('money', renderHead); on('sky', rr); on('spacerun', onRun);
    render(); SAT.syncSky();
    return { onClose() { clearInterval(timer); off('space', rr); off('money', renderHead); off('sky', rr); off('spacerun', onRun); }, onArg(a) { if (a && a.tab) { tab = a.tab; render(); } }, onResize() { if (tickFn) tickFn(); } };
  },
};
void dialog;
