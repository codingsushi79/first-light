// Persistent game state + IndexedDB storage + event bus
import { LOC } from './gear.js';

// ---- tiny IndexedDB key/value store ----
let dbp = null;
function db() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open('astrophoto-sim', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  return dbp;
}
export async function idbGet(key) {
  const d = await db();
  return new Promise((res, rej) => { const t = d.transaction('kv').objectStore('kv').get(key); t.onsuccess = () => res(t.result); t.onerror = () => rej(t.error); });
}
export async function idbSet(key, val) {
  const d = await db();
  return new Promise((res, rej) => { const t = d.transaction('kv', 'readwrite'); t.objectStore('kv').put(val, key); t.oncomplete = () => res(); t.onerror = () => rej(t.error); });
}
export async function idbDel(key) {
  const d = await db();
  return new Promise((res) => { const t = d.transaction('kv', 'readwrite'); t.objectStore('kv').delete(key); t.oncomplete = () => res(); });
}

// ---- event bus ----
const listeners = {};
export function on(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); return () => off(ev, fn); }
export function off(ev, fn) { listeners[ev] = (listeners[ev] || []).filter((f) => f !== fn); }
export function emit(ev, data) { for (const f of listeners[ev] || []) { try { f(data); } catch (e) { console.error(e); } } }

// ---- local-time helpers ----
// Sim time is stored as UTC ms. "Local" uses the location's fixed UTC offset.
export function localParts(ms, tz) {
  const d = new Date(ms + tz * 3600000);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth(), d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds(), dow: d.getUTCDay() };
}
export function localMs(y, mo, d, h, mi, tz) { return Date.UTC(y, mo, d, h, mi) - tz * 3600000; }
export function dayIndexOf(ms, tz) { return Math.floor((ms + tz * 3600000 - 12 * 3600000) / 86400000); } // evening date index
export function fmtTime(ms, tz, sec = false) {
  const p = localParts(ms, tz);
  return `${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}${sec ? ':' + String(p.s).padStart(2, '0') : ''}`;
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export function fmtDate(ms, tz) { const p = localParts(ms, tz); return `${DOW[p.dow]} ${MONTHS[p.mo]} ${p.d}`; }
export function fmtDateLong(ms, tz) { const p = localParts(ms, tz); return `${DOW[p.dow]}, ${MONTHS[p.mo]} ${p.d} ${p.y}`; }
export function fmtDur(sec) {
  sec = Math.round(sec);
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, '0')}s`;
  return `${Math.floor(sec / 3600)}h ${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}m`;
}

// ---- the game state ----
export function newGame(gameMode = 'career') {
  const tz = LOC.backyard.tz;
  return {
    version: 3, gameMode, created: Date.now(), saveName: '',
    money: 300,
    rep: 0,
    time: localMs(2026, 9, 13, 13, 0, tz), // Oct 13 2026, 1pm local
    mode: 'day',                            // 'day' | 'night'
    location: 'backyard',
    inventory: ['tripod', 'dslr_stock', 'lens_kit'],
    rig: { mount: 'tripod', optic: 'lens_kit', camera: 'dslr_stock', corrector: null, filter: null, wheel: [], acc: [], zoom: 18, fstop: 3.5 },
    camSerial: Math.floor(Math.random() * 1e6),
    dustSeed: Math.floor(Math.random() * 1e6),
    sessions: [],   // {id, date, location, start}
    frames: [],     // frame metadata (recipes) — pixel data is re-rendered deterministically
    stacks: [],     // stacked masters metadata; data in IDB
    finals: [],     // processed images metadata; jpeg in IDB
    posts: [],      // StarShare uploads
    mail: [],
    quests: {},
    stats: { nights: 0, frames: 0, integration: 0, uploads: 0 },
    settings: { nightMode: false, quality: 2048, linked: false, sound: true },
    night: null,
    tutorialDone: false,
  };
}

export const G = { s: null, slot: null, guest: false };

// ---- save slots ----
// IDB: 'slots' -> [{id, name, gameMode, created, updated, money, nights, frames, location}], 'save:<id>' -> state
export async function listSlots() {
  let slots = (await idbGet('slots')) || [];
  if (!slots.length) {
    const legacy = await idbGet('save'); // pre-slots save
    if (legacy && legacy.version === 3) {
      const id = 'slot_' + Date.now().toString(36);
      legacy.gameMode = legacy.gameMode || 'career'; legacy.saveName = legacy.saveName || 'Career 1';
      await idbSet('save:' + id, legacy);
      slots = [slotMeta(id, legacy)]; await idbSet('slots', slots); await idbDel('save');
    }
  }
  return slots.sort((a, b) => b.updated - a.updated);
}
function slotMeta(id, s) {
  return { id, name: s.saveName || 'Untitled', gameMode: s.gameMode || 'career', created: s.created || Date.now(), updated: Date.now(), money: s.money, nights: s.stats ? s.stats.nights : 0, frames: s.frames ? s.frames.length : 0, location: s.location, gameTime: s.time };
}
export async function createSlot(name, gameMode) {
  const s = newGame(gameMode);
  s.saveName = name || (gameMode === 'sandbox' ? 'Sandbox' : 'Career');
  const id = 'slot_' + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);
  G.s = s; G.slot = id; G.guest = false;
  await save(true);
  return id;
}
export async function loadSlot(id) {
  const s = await idbGet('save:' + id);
  if (!s || s.version !== 3) return false;
  G.s = s; G.slot = id; G.guest = false;
  if (s.gameMode === 'sandbox') applySandbox(s);
  return true;
}
export async function deleteSlot(id) {
  const slots = ((await idbGet('slots')) || []).filter((x) => x.id !== id);
  await idbSet('slots', slots); await idbDel('save:' + id);
}
let saveTimer = null;
export function save(immediate = false) {
  if (!G.s || !G.slot || G.guest) return Promise.resolve();
  clearTimeout(saveTimer);
  const doIt = async () => {
    try {
      await idbSet('save:' + G.slot, JSON.parse(JSON.stringify(G.s)));
      const slots = ((await idbGet('slots')) || []).filter((x) => x.id !== G.slot);
      slots.push(slotMeta(G.slot, G.s)); await idbSet('slots', slots);
    } catch (e) { console.warn('save failed', e); }
  };
  if (immediate) return doIt();
  saveTimer = setTimeout(doIt, 1500);
  return Promise.resolve();
}
export const isSandbox = () => !!(G.s && G.s.gameMode === 'sandbox');
// Sandbox: unlimited money and every piece of gear
let ALL_GEAR_IDS = [];
export function setAllGearIds(ids) { ALL_GEAR_IDS = ids; }
export function applySandbox(s) {
  s.money = 1e9;
  const inOrbit = new Set((s.space && s.space.lostCams) || []); // cameras bolted into satellites stay gone
  for (const id of ALL_GEAR_IDS) if (!s.inventory.includes(id) && !inOrbit.has(id)) s.inventory.push(id);
  s.sandbox = s.sandbox || { clearSkies: false };
}
export function addMoney(n, why) {
  if (isSandbox()) { emit('money', { delta: 0, why }); return; }
  G.s.money += n;
  emit('money', { delta: n, why });
  save();
}
export function owns(id) { return G.s.inventory.includes(id); }
export function loc() { return LOC[G.s.location]; }
