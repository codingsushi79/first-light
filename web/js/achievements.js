// Observing log & achievements: which Messier objects, planets and sites you have captured,
// personal records, and achievements (cash rewards in career mode).
import * as A from './astro.js';
import { G, on, emit, save, addMoney, isSandbox } from './state.js';
import { cat } from './catalog.js';
import { LOC, GEAR, money } from './gear.js';
import { toast } from './wm.js';
import * as SAT from './space.js';

export function logbook() {
  const l = G.s.logbook || (G.s.logbook = { messier: {}, bodies: {}, sites: {}, aurora: 0, nights: {}, ach: {}, seenFrames: 0 });
  l.messier ||= {}; l.bodies ||= {}; l.sites ||= {}; l.nights ||= {}; l.ach ||= {};
  return l;
}
export function messierList() {
  const out = [];
  for (let i = 1; i <= 110; i++) { const d = cat.dsos.find((x) => x.id === 'M' + i || x.id === 'M ' + i); if (d) out.push(d); }
  return out;
}

const PLANETS5 = ['Mercury', 'Venus', 'Mars', 'Jupiter', 'Saturn'];
// id, title, description, reward, check(log, state)
export const ACHIEVEMENTS = [
  ['first-light', 'First Light', 'Save your first light frame.', 0, (l, s) => s.stats.frames > 0],
  ['m10', 'Messier Novice', 'Capture 10 Messier objects.', 250, (l) => Object.keys(l.messier).length >= 10],
  ['m25', 'Messier Hunter', 'Capture 25 Messier objects.', 600, (l) => Object.keys(l.messier).length >= 25],
  ['m50', 'Half Marathon', 'Capture 50 Messier objects.', 1500, (l) => Object.keys(l.messier).length >= 50],
  ['m110', 'Messier Master', 'Capture all 110 Messier objects.', 6000, (l) => Object.keys(l.messier).length >= 110],
  ['marathon', 'Messier Marathon', 'Capture 20 different Messier objects in a single night.', 1200, (l) => Object.values(l.nights).some((a) => a.length >= 20)],
  ['moon', 'Terminator', 'Image the Moon.', 150, (l) => !!l.bodies.Moon],
  ['jupiter', 'King of Planets', 'Image Jupiter.', 250, (l) => !!l.bodies.Jupiter],
  ['saturn', 'Lord of the Rings', 'Image Saturn.', 250, (l) => !!l.bodies.Saturn],
  ['planets5', 'Wanderers', 'Image all five naked-eye planets.', 900, (l) => PLANETS5.every((p) => l.bodies[p])],
  ['ice-giants', 'Ice Giants', 'Image Uranus and Neptune.', 400, (l) => l.bodies.Uranus && l.bodies.Neptune],
  ['lucky', 'Lucky Imager', 'Lucky-stack a planetary video.', 150, (l, s) => s.stacks.some((x) => x.planetary)],
  ['aurora', 'Northern Lights', 'Photograph an aurora.', 400, (l) => !!l.aurora],
  ['meteor', 'Shooting Star', 'Catch a meteor in a saved light frame.', 250, (l) => !!l.meteor],
  ['sites5', 'Globetrotter', 'Observe from 5 different sites.', 500, (l) => Object.keys(l.sites).length >= 5],
  ['bortle1', 'Dark Sky Pilgrim', 'Observe under a Bortle 1 sky.', 300, (l) => Object.keys(l.sites).some((id) => id !== 'orbit' && LOC[id] && LOC[id].bortle <= 1)],
  ['south', 'Southern Skies', 'Observe from south of latitude −20°.', 300, (l) => Object.keys(l.sites).some((id) => LOC[id] && LOC[id].lat < -20)],
  ['int10', 'Photon Collector', '10 hours of total light-frame integration.', 400, (l, s) => s.stats.integration >= 36000],
  ['int50', 'Photon Hoarder', '50 hours of total integration.', 1500, (l, s) => s.stats.integration >= 180000],
  ['score90', 'Masterpiece', 'Save a final image scoring 90+.', 800, (l, s) => s.finals.some((f) => f.score && f.score.total >= 90)],
  ['iotd', 'Image of the Day', 'Win Image of the Day on StarShare.', 0, (l, s) => s.posts.some((p) => p.award === 'Image of the Day')],
  ['nb', 'Hubble Palette', 'Save an SHO narrowband image.', 400, (l, s) => s.finals.some((f) => (f.filter || []).some((x) => x === 'f_sii' || x === 'f_sii3' || x === 'SHO'))],
  ['nights10', 'Regular', 'Spend 10 nights observing.', 300, (l, s) => s.stats.nights >= 10],
  ['sat-first', 'Ground Control', 'Launch your first satellite.', 500, (l, s) => !!(s.space && s.space.stats.sats > 0)],
  ['sat-tele', 'Above the Weather', 'Take a light frame with your own space telescope.', 1500, (l) => !!l.spaceFrame],
  ['sat-photobomb', 'Photobombed', 'Catch one of your own satellites crossing one of your frames.', 300, (l) => !!l.ownTrail],
  ['sat-50', 'Constellation', 'Have 50 working satellites in orbit at once.', 3000, (l, s) => !!(s.space && s.space.groups.filter((g) => !g.reentered && g.kind !== 'debris').reduce((a, g) => a + g.n - g.gone.length - g.failed.length, 0) >= 50)],
  ['sat-hubble', 'Hubble’s Heir', 'Launch a 2.4 m (or larger) space telescope.', 20000, (l, s) => !!(s.space && s.space.groups.some((g) => g.optic === 'so_rc2400' || g.optic === 'so_rc4000'))],
  ['sat-clean', 'Leave No Trace', 'De-orbit one of your satellites on purpose.', 400, (l, s) => !!(s.space && s.space.groups.some((g) => g.deorbit))],
  ['sat-iss', 'Station Spotter', 'Catch the International Space Station crossing one of your frames.', 300, (l) => !!l.iss],
  ['sat-hubble-trail', 'Telescope in a Telescope', 'Catch the Hubble Space Telescope crossing one of your frames.', 400, (l) => !!l.hubble],
  ['sat-flare', 'Flare Catcher', 'Catch a satellite flare (a panel glinting in the Sun) in a light frame.', 500, (l) => !!l.flare],
  ['sat-neighbour', 'Neighbours', 'Catch another player’s satellite in one of your frames.', 250, (l) => !!l.otherTrail],
  ['sat-hunt', 'Satellite Hunter', 'Win a satellite-hunt bounty from the Tracker.', 300, (l, s) => !!(s.space && (s.space.stats.hunts || 0) >= 1)],
  ['sat-hunt10', 'Big-Game Hunter', 'Win 10 satellite-hunt bounties.', 2500, (l, s) => !!(s.space && (s.space.stats.hunts || 0) >= 10)],
  ['sat-contract', 'For Hire', 'Deliver a space-telescope job from the contracts board.', 1000, (l, s) => !!(s.space && (s.space.stats.contracts || 0) >= 1)],
  ['sat-contract-big', 'Observatory for Hire', 'Deliver a hard or flagship job from the contracts board.', 25000, (l, s) => !!(s.space && (s.space.stats.bigContracts || 0) >= 1)],
  ['sat-service', 'House Call', 'Service one of your satellites in orbit.', 2000, (l, s) => !!(s.space && (s.space.stats.serviced || 0) >= 1)],
  ['sat-janitor', 'Space Janitor', 'Remove 25 pieces of orbital debris.', 3000, (l, s) => !!(s.space && (s.space.stats.removed || 0) >= 25)],
  ['sat-dark', 'Astronomer-Friendly', 'Fly a constellation of 20+ SmallSats (or bigger) that pays no sky levy — fainter than mag 7.', 1500, (l, s) => !!(s.space && s.space.groups.some((g) => !g.reentered && g.kind !== 'debris' && g.design && (g.cls !== 'cube') && g.n - g.gone.length >= 20 && SAT.levyPerSat(g.magBase) === 0))],
  ['sat-spacecam', 'Flight Hardware', 'Launch a space telescope with a space-qualified camera.', 1000, (l, s) => !!(s.space && s.space.groups.some((g) => g.camera && GEAR[g.camera] && GEAR[g.camera].space))],
];

// Which Messier objects / planets a frame captured
function framesTargets(meta) {
  const r = meta.recipe; if (!r || !r.cam) return { m: [], b: [] };
  const fovW = (r.cam.w * r.cam.pix / r.opt.focal) * 206.265 / 3600, fovH = (r.cam.h * r.cam.pix / r.opt.focal) * 206.265 / 3600;
  const half = (r.roi ? Math.min(r.roi.w, r.roi.h) / Math.max(r.cam.w, r.cam.h) : 1) * Math.min(fovW, fovH) / 2;
  const m = [];
  for (const d of messierList()) if (A.sep(r.ra, r.dec, d.ra, d.dec) < half * 0.9 + (d.size || 5) / 60 * 0.2) m.push(d.id.replace(' ', ''));
  const b = (meta.bodies || []).slice();
  for (const bd of r.bodies || []) if (A.sep(r.ra, r.dec, bd.ra, bd.dec) < half && !b.includes(bd.name)) b.push(bd.name);
  return { m, b };
}

export function initAchievements() {
  const onFrame = (fr) => {
    const meta = fr && fr.meta; if (!meta || !meta.id) return;
    if (meta.type !== 'light' && meta.type !== 'video') return;
    const site = meta.loc || (G.s.night && G.s.night.loc); if (!site) return;
    const l = logbook(); const n = { loc: site, id: meta.session || (G.s.night && G.s.night.id) || 'x' };
    l.sites[n.loc] = l.sites[n.loc] || G.s.time;
    if (site === 'orbit' && meta.type === 'light') l.spaceFrame = l.spaceFrame || G.s.time;
    if ((meta.sats || []).some((x) => x.startsWith('★'))) l.ownTrail = l.ownTrail || G.s.time;
    const hits = meta.satHits || [];
    if (meta.type === 'light' && hits.length) {
      if (hits.some((x) => x.flare)) l.flare = l.flare || G.s.time;
      if (hits.some((x) => x.real && x.name === 'ISS')) l.iss = l.iss || G.s.time;
      if (hits.some((x) => x.real && /^Hubble/.test(x.name))) l.hubble = l.hubble || G.s.time;
      if (hits.some((x) => !x.mine && !x.real)) l.otherTrail = l.otherTrail || G.s.time;
      l.trails = (l.trails || 0) + hits.length;
      if (!G.guest) SAT.checkHunt(meta, hits);
    }
    const { m, b } = framesTargets(meta);
    const tonight = l.nights[n.id] || (l.nights[n.id] = []);
    for (const id of m) { if (!l.messier[id]) l.messier[id] = { t: G.s.time, loc: n.loc }; if (!tonight.includes(id)) tonight.push(id); }
    for (const nm of b) if (!l.bodies[nm]) l.bodies[nm] = { t: G.s.time, loc: n.loc };
    const au = meta.recipe.env && meta.recipe.env.aurora;
    if (au && au.strength > 0.2 && meta.type === 'light' && meta.recipe.opt.focal < 60) l.aurora = l.aurora || G.s.time;
    if (meta.meteors > 0 && meta.type === 'light') l.meteor = l.meteor || G.s.time;
    // prune per-night lists to the last 40 nights
    const keys = Object.keys(l.nights); if (keys.length > 40) delete l.nights[keys[0]];
    check();
  };
  on('frame', onFrame); on('spaceframe', onFrame);
  for (const ev of ['stacked', 'final', 'posted', 'award', 'newday', 'night', 'launch', 'space']) on(ev, () => setTimeout(check, 50));
}
export function check() {
  if (!G.s || G.guest) return;
  const l = logbook(); let changed = false;
  for (const [id, title, desc, reward, fn] of ACHIEVEMENTS) {
    if (l.ach[id]) continue;
    let ok = false; try { ok = fn(l, G.s); } catch { ok = false; }
    if (!ok) continue;
    l.ach[id] = G.s.time; changed = true;
    window.dispatchEvent(new CustomEvent('fl-sfx', { detail: { name: 'chime' } }));
    const pay = reward && !isSandbox();
    if (pay) addMoney(reward, `Achievement: ${title}`);
    toast(`🏅 Achievement unlocked — ${title}${pay ? ` · +${money(reward)}` : ''}`, 'good', 7000);
    emit('achievement', { id, title, desc });
  }
  if (changed) save();
}
