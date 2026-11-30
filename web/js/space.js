// The space programme: research a tech tree, design spacecraft from 1U CubeSats to observatory-class
// telescopes, buy launches and operate a fleet. Career satellites are registered on the global
// StarShare server, so they orbit in *everyone's* sky: they cross other players' 3D skies and leave
// trails in their exposures (and other players' satellites trail through yours).
//
// Physics: circular orbits with J2 nodal precession (sun-synchronous orbits really are), Walker
// constellations deployed as a "train" that spreads out, atmospheric decay vs altitude, Earth's
// shadow, Lambert-sphere brightness vs range & phase angle, specular glints, debris clouds.
import * as A from './astro.js';
import { G, emit, save, addMoney, isSandbox } from './state.js';
import { GEAR, LOC, money, sensorAt, horizonAlt } from './gear.js';
import { mulberry32, hashStr, uid } from './util.js';
import { apiReq } from './starshare-net.js';

export const RE = 6378.137, MU = 398600.4418, J2 = 1.08263e-3;
const D2R = A.D2R, R2D = A.R2D, DAY = 86400000;
const EPOCH = Date.UTC(2026, 0, 1);
const REAL_MS_PER_DAY = 3600000; // other players' satellites age one day per real hour
export const MAX_GLOBAL_PER_PLAYER = 3000;

// A pseudo-site for frames taken from orbit (Files, DeepStack & the logbook look sites up by id)
LOC.orbit = { id: 'orbit', name: 'Low Earth orbit', lat: 0, lon: 0, tz: 0, bortle: 1, sqm: 22.6, lpStrength: 0, lpAz: 0, travel: 0, horizon: [[0, -90], [360, -90]], desc: 'Above the atmosphere.', biome: 'space' };

// ------------------------------------------------------------------ catalog
// Buses: k = size scale used by subsystem masses/powers. vol in litres (1U = 1 L).
export const BUSES = [
  { id: 'bus_1u', tier: 0, k: 1, cls: 'cube', name: '1U CubeSat', maxMass: 1.33, vol: 0.85, struct: 0.22, body: 0.01, cost: 1500, days: 2, maxD: 35, life: 730, ops: 1, dims: [1, 1, 1], desc: '10 × 10 × 10 cm. A first satellite: a radio, a battery and a dream.' },
  { id: 'bus_3u', tier: 1, k: 3, cls: 'cube', name: '3U CubeSat', maxMass: 4.0, vol: 2.6, struct: 0.5, body: 0.03, cost: 4000, days: 3, maxD: 92, life: 900, ops: 2, dims: [1, 1, 3], desc: 'The workhorse form factor. Room for a small lens or a 90 mm telescope.' },
  { id: 'bus_6u', tier: 2, k: 6, cls: 'cube', name: '6U CubeSat', maxMass: 12, vol: 5.6, struct: 1.3, body: 0.06, cost: 9000, days: 4, maxD: 100, life: 1100, ops: 3, dims: [2, 1, 3], desc: '10 × 20 × 34 cm. Real attitude control and real science.' },
  { id: 'bus_12u', tier: 3, k: 12, cls: 'cube', name: '12U CubeSat', maxMass: 24, vol: 11, struct: 2.5, body: 0.09, cost: 18000, days: 6, maxD: 180, life: 1460, ops: 5, dims: [2, 2, 3], desc: 'The biggest CubeSat standard — a 15 cm Ritchey–Chrétien fits.' },
  { id: 'bus_small', tier: 4, k: 150, cls: 'small', name: 'ESPA-class SmallSat', maxMass: 180, vol: 300, struct: 42, body: 0.8, cost: 45000, days: 10, maxD: 330, life: 1825, ops: 60, dims: [6, 6, 7], desc: '180 kg, rides on an ESPA ring. Broadband constellations are built from these.' },
  { id: 'bus_med', tier: 5, k: 600, cls: 'medium', name: 'Medium bus (800 kg)', maxMass: 800, vol: 2200, struct: 180, body: 3, cost: 140000, days: 16, maxD: 650, life: 2920, ops: 200, dims: [12, 12, 15], desc: 'A real spacecraft: hydrazine tanks, redundant computers, deployable radiators.' },
  { id: 'bus_large', tier: 6, k: 2000, cls: 'large', name: 'Large bus (2.5 t)', maxMass: 2500, vol: 9000, struct: 560, body: 9, cost: 400000, days: 24, maxD: 1300, life: 4380, ops: 500, dims: [18, 18, 30], desc: 'Flagship-mission heritage. Carries a 1.2 m telescope.' },
  { id: 'bus_flag', tier: 7, k: 8000, cls: 'flagship', name: 'Observatory bus (11 t)', maxMass: 11000, vol: 45000, struct: 2500, body: 28, cost: 1100000, days: 36, maxD: 2450, life: 7300, ops: 1200, dims: [30, 30, 130], desc: 'Bus-sized space telescope: a Hubble-class 2.4 m mirror, aft shroud and light shield.' },
  { id: 'bus_giant', tier: 8, k: 20000, cls: 'flagship', name: 'Great Observatory bus (30 t)', maxMass: 30000, vol: 140000, struct: 6800, body: 60, cost: 2800000, days: 48, maxD: 4050, life: 7300, ops: 2500, dims: [42, 42, 170], desc: 'Only a super heavy-lift rocket can loft it. A 4 m monolithic mirror.' },
];
export const BUS = Object.fromEntries(BUSES.map((b) => [b.id, b]));

const kp = (k, e) => Math.pow(k, e);
// Subsystem options. Functions of the bus scale k. power > 0 is a load (W).
export const SUBSYS = {
  power: [
    { id: 'pw_body', tech: 'pw_body', name: 'Body-mounted cells', gen: (k) => 2.4 * kp(k, 0.67), mass: (k) => 0.05 * kp(k, 0.9), vol: () => 0, cost: (k) => 300 * kp(k, 0.55), panel: 0, desc: 'Solar cells glued to the outside. No extra glint, little power.' },
    { id: 'pw_deploy', tech: 'pw_deploy', name: 'Deployable arrays', gen: (k) => 7 * kp(k, 0.85), mass: (k) => 0.12 * kp(k, 0.9), vol: (k) => 0.08 * k, cost: (k) => 900 * kp(k, 0.55), panel: 1, desc: 'Hinged wings that unfold after launch. Much more power — and a much bigger mirror for sunlight.' },
    { id: 'pw_tj', tech: 'pw_tj', name: 'Triple-junction GaAs wings', gen: (k) => 9.5 * kp(k, 0.85), mass: (k) => 0.11 * kp(k, 0.9), vol: (k) => 0.07 * k, cost: (k) => 2600 * kp(k, 0.55), panel: 0.8, desc: '30% efficient cells: the same power from smaller wings.' },
    { id: 'pw_rosa', tech: 'pw_rosa', minTier: 5, name: 'Roll-out arrays (ROSA)', gen: (k) => 16 * kp(k, 0.85), mass: (k) => 0.1 * kp(k, 0.9), vol: (k) => 0.03 * k, cost: (k) => 4000 * kp(k, 0.55), panel: 1.5, desc: 'Flexible blankets unrolled like a carpet. Enormous power, enormous glint.' },
  ],
  adcs: [
    { id: 'ad_mtq', tech: 'ad_mtq', name: 'Magnetorquers', load: (k) => 0.15 * kp(k, 0.6), mass: (k) => 0.05 * kp(k, 0.9), vol: (k) => 0.04 * k, cost: (k) => 250 * kp(k, 0.55), acc: 10800, jitter: 40, drift: 30, desc: 'Coils that push against Earth’s magnetic field. Points to within a few degrees — and wobbles.' },
    { id: 'ad_rw', tech: 'ad_rw', name: 'Reaction wheels + sun sensors', load: (k) => 0.9 * kp(k, 0.6), mass: (k) => 0.12 * kp(k, 0.9), vol: (k) => 0.1 * k, cost: (k) => 1300 * kp(k, 0.55), acc: 300, jitter: 5, drift: 0.6, desc: 'Three spinning flywheels. Holds an attitude to a few arcminutes.' },
    { id: 'ad_st', tech: 'ad_st', name: 'Star tracker + reaction wheels', load: (k) => 1.6 * kp(k, 0.6), mass: (k) => 0.16 * kp(k, 0.9), vol: (k) => 0.1 * k, cost: (k) => 3000 * kp(k, 0.55), acc: 12, jitter: 1.3, drift: 0.05, desc: 'A small camera that recognises star patterns: arcsecond-class pointing for long exposures.' },
    { id: 'ad_cmg', tech: 'ad_cmg', minTier: 5, name: 'Control moment gyros', load: (k) => 2.4 * kp(k, 0.6), mass: (k) => 0.2 * kp(k, 0.9), vol: (k) => 0.15 * k, cost: (k) => 7000 * kp(k, 0.55), acc: 4, jitter: 0.5, drift: 0.02, desc: 'Gimballed gyros with huge torque: agile, steady, heavy.' },
    { id: 'ad_fgs', tech: 'ad_fgs', minTier: 6, name: 'Fine Guidance Sensors', load: (k) => 3 * kp(k, 0.6), mass: (k) => 0.22 * kp(k, 0.9), vol: (k) => 0.15 * k, cost: (k) => 12000 * kp(k, 0.55), acc: 0.5, jitter: 0.008, drift: 0, desc: 'Interferometric guide sensors in the telescope’s focal plane. Hubble-grade: 7 milli-arcseconds of jitter.' },
  ],
  comms: [
    { id: 'co_uhf', tech: 'co_uhf', name: 'UHF radio (9.6 kbit/s)', load: () => 0.45, mass: () => 0.08, vol: () => 0.1, cost: () => 400, mbDay: 8, desc: 'Amateur-band radio and a tape-measure antenna. Telemetry fine, pictures no.' },
    { id: 'co_s', tech: 'co_s', name: 'S-band (2 Mbit/s)', load: (k) => 1.6 * kp(k, 0.3), mass: (k) => 0.2 * kp(k, 0.5), vol: (k) => 0.2 * kp(k, 0.6), cost: (k) => 2500 * kp(k, 0.5), mbDay: 450, desc: 'Patch antennas and a ground-station network: a few hundred MB per day.' },
    { id: 'co_x', tech: 'co_x', name: 'X-band (150 Mbit/s)', load: (k) => 7 * kp(k, 0.4), mass: (k) => 0.4 * kp(k, 0.55), vol: (k) => 0.3 * kp(k, 0.6), cost: (k) => 9000 * kp(k, 0.5), mbDay: 26000, minTier: 2, desc: 'A steerable high-gain dish. Tens of gigabytes a day.' },
    { id: 'co_laser', tech: 'co_laser', name: 'Optical laser terminal (10 Gbit/s)', load: (k) => 16 * kp(k, 0.4), mass: (k) => 0.6 * kp(k, 0.55), vol: (k) => 0.3 * kp(k, 0.6), cost: (k) => 40000 * kp(k, 0.5), mbDay: 2.5e6, minTier: 4, desc: 'Laser links through relay satellites. Effectively unlimited data.' },
  ],
  prop: [
    { id: 'pr_none', tech: 'pr_none', name: 'No propulsion', load: () => 0, mass: () => 0, vol: () => 0, cost: () => 0, keep: 0, deorbit: 0, raise: false, desc: 'Goes where the rocket leaves it, then drag slowly brings it down.' },
    { id: 'pr_cold', tech: 'pr_cold', name: 'Cold-gas thrusters', load: () => 0.3, mass: (k) => 0.18 * kp(k, 0.95), vol: (k) => 0.15 * k, cost: (k) => 1600 * kp(k, 0.55), keep: 0.5, deorbit: 1, raise: false, desc: 'Puffs of butane. Station-keeping for half the mission and a small de-orbit burn.' },
    { id: 'pr_elec', tech: 'pr_elec', name: 'Hall-effect thrusters', minTier: 2, load: (k) => 1.4 * kp(k, 0.7), mass: (k) => 0.15 * kp(k, 0.95), vol: (k) => 0.1 * k, cost: (k) => 3000 * kp(k, 0.55), keep: 1, deorbit: 2, raise: true, desc: 'Krypton ions at 15 km/s. Spirals up from the drop-off orbit and holds altitude for life.' },
    { id: 'pr_chem', tech: 'pr_chem', name: 'Bipropellant engine', minTier: 4, load: (k) => 0.5 * kp(k, 0.5), mass: (k) => 0.3 * kp(k, 0.95), vol: (k) => 0.25 * k, cost: (k) => 9000 * kp(k, 0.55), keep: 1, deorbit: 3, raise: true, desc: 'Hydrazine & MON: quick orbit raising and a controlled de-orbit in days.' },
  ],
  thermal: [
    { id: 'th_passive', tech: 'th_passive', name: 'Passive (paint & tape)', load: () => 0, mass: () => 0, vol: () => 0, cost: () => 0, temp: 18, desc: 'The sensor swings between sunlight and shadow — warm and noisy.' },
    { id: 'th_mli', tech: 'th_mli', name: 'Multi-layer insulation', load: () => 0.2, mass: (k) => 0.03 * kp(k, 0.9), vol: (k) => 0.02 * k, cost: (k) => 600 * kp(k, 0.55), temp: 4, desc: 'Gold-foil blankets keep temperatures steady.' },
    { id: 'th_rad', tech: 'th_rad', minTier: 2, name: 'Deep-space radiator', load: () => 0.5, mass: (k) => 0.06 * kp(k, 0.9), vol: (k) => 0.04 * k, cost: (k) => 1500 * kp(k, 0.55), temp: -32, desc: 'A white panel facing cold space, strapped to the sensor. −30 °C for free.' },
    { id: 'th_cryo', tech: 'th_cryo', minTier: 4, name: 'Stirling cryocooler', load: (k) => 12 * kp(k, 0.5), mass: (k) => 0.05 * kp(k, 0.9), vol: (k) => 0.04 * k, cost: (k) => 9000 * kp(k, 0.55), temp: -85, desc: 'A mechanical cooler: −85 °C, dark current vanishes.' },
  ],
};
// Telescope payloads (built in-house once researched)
export const SAT_OPTICS = [
  { id: 'so_50', tech: 'op_50', name: '50 mm f/2 lens', type: 'lens', D: 25, focal: 50, obstruction: 0, mass: 0.18, vol: 0.2, cost: 900, vig: 0.35, ab: 3.5, edgeAb: 9, ca: 4, spikes: 0 },
  { id: 'so_135', tech: 'op_135', name: '135 mm f/2.8 telephoto', type: 'lens', D: 48, focal: 135, obstruction: 0, mass: 0.45, vol: 0.6, cost: 2600, vig: 0.3, ab: 2.5, edgeAb: 6, ca: 3, spikes: 0 },
  { id: 'so_mak90', tech: 'op_mak90', name: '90 mm Maksutov (f/13)', type: 'mak', D: 90, focal: 1170, obstruction: 0.3, mass: 0.7, vol: 1.1, cost: 6000, vig: 0.12, ab: 1.2, edgeAb: 2, ca: 0.4, spikes: 0 },
  { id: 'so_rc150', tech: 'op_rc150', name: '150 mm Ritchey–Chrétien (f/8)', type: 'rc', D: 150, focal: 1200, obstruction: 0.38, mass: 2.4, vol: 4.2, cost: 18000, vig: 0.1, ab: 0.6, edgeAb: 1.2, ca: 0, spikes: 4 },
  { id: 'so_rc300', tech: 'op_rc300', name: '300 mm Ritchey–Chrétien (f/8)', type: 'rc', D: 300, focal: 2400, obstruction: 0.36, mass: 22, vol: 60, cost: 70000, vig: 0.08, ab: 0.4, edgeAb: 0.9, ca: 0, spikes: 4 },
  { id: 'so_c600', tech: 'op_c600', name: '0.6 m Cassegrain (f/10)', type: 'rc', D: 600, focal: 6000, obstruction: 0.33, mass: 140, vol: 600, cost: 260000, vig: 0.06, ab: 0.3, edgeAb: 0.7, ca: 0, spikes: 4 },
  { id: 'so_rc1200', tech: 'op_rc1200', name: '1.2 m Ritchey–Chrétien (f/12)', type: 'rc', D: 1200, focal: 14400, obstruction: 0.33, mass: 620, vol: 3800, cost: 900000, vig: 0.05, ab: 0.2, edgeAb: 0.5, ca: 0, spikes: 4 },
  { id: 'so_rc2400', tech: 'op_rc2400', name: '2.4 m Ritchey–Chrétien (f/24)', type: 'rc', D: 2400, focal: 57600, obstruction: 0.33, mass: 3200, vol: 26000, cost: 2600000, vig: 0.04, ab: 0.15, edgeAb: 0.4, ca: 0, spikes: 4 },
  { id: 'so_rc4000', tech: 'op_rc4000', name: '4.0 m Ritchey–Chrétien (f/15)', type: 'rc', D: 4000, focal: 60000, obstruction: 0.3, mass: 9500, vol: 90000, cost: 6500000, vig: 0.04, ab: 0.12, edgeAb: 0.35, ca: 0, spikes: 4 },
];
export const SAT_OPTIC = Object.fromEntries(SAT_OPTICS.map((o) => [o.id, o]));
// flight optics are looked up like gear in Files / FITS headers / DeepStack (never sold in AstroMart)
for (const o of SAT_OPTICS) GEAR[o.id] = { ...o, kind: 'satoptic', brand: 'Flight hardware', price: 0, weight: o.mass, fMin: +(o.focal / o.D).toFixed(1), desc: 'Space telescope optics.' };
export const WHEEL_FILTERS = ['f_L', 'f_R', 'f_G', 'f_B', 'f_ha', 'f_oiii', 'f_sii'];
// Commercial payloads earn money every day (more with bigger constellations)
export const COMMERCIAL = [
  { id: 'iot', tech: 'pl_iot', name: 'IoT / ship-tracking (AIS) receiver', minTier: 0, mass: () => 0.12, vol: () => 0.15, load: () => 1.2, cost: () => 1500, revenue: () => 40, cover: 8, cap: 1500, needMB: 5, desc: 'Store-and-forward messages from buoys, tractors and ships. Coverage improves with more satellites.' },
  { id: 'eo', tech: 'pl_eo', name: 'Earth-observation imager', minTier: 1, mass: (k) => 0.35 * kp(k, 0.9), vol: (k) => 0.3 * k, load: (k) => 3 * kp(k, 0.7), cost: (k) => 2800 * kp(k, 0.8), revenue: (k) => 30 * kp(k, 0.75), cover: 4, cap: 14000, needMB: 200, desc: 'Sells pictures of fields, ports and forests. More satellites = more revisits = more customers.' },
  { id: 'bb', tech: 'pl_bb', name: 'Broadband Ku/Ka transponders', minTier: 4, mass: (k) => 0.3 * k, vol: (k) => 0.25 * k, load: (k) => 3.5 * k, cost: (k) => 160 * k, revenue: (k) => 6 * k, cover: 60, cap: 90000, needMB: 0, desc: 'Internet from orbit. Worthless alone, a gold mine with full coverage — which takes hundreds of satellites.' },
];
export const MITIGATION = [
  { id: 'mt_dark', tech: 'mt_dark', name: 'Dark coating', albedo: 0.45, massF: 0.01, costF: 0.08, desc: 'Black paint on sunlit surfaces: about a magnitude fainter (and a bit warmer).' },
  { id: 'mt_visor', tech: 'mt_visor', minTier: 4, name: 'Sunshade visors', albedo: 0.42, massF: 0.03, costF: 0.06, desc: 'Deployable visors shade the bright antennas from sunlight, like the astronomer-friendly “VisorSat”.' },
  { id: 'mt_sail', tech: 'mt_sail', name: 'Drag sail', massF: 0.02, costF: 0.03, desc: 'Unfurls at end of life to burn up within a few years instead of centuries.' },
  { id: 'mt_avoid', tech: 'mt_avoid', name: 'Autonomous collision avoidance', massF: 0.005, costF: 0.05, needProp: true, desc: 'Dodges conjunctions on its own: 95% fewer collisions (needs propulsion).' },
];

export const LAUNCHERS = [
  { id: 'lv_ride', tech: null, name: 'Rideshare slot', perKg: 900, min: 2500, maxSatMass: 250, rel: 0.975, lead: 5, fixed: [['sso525', 'Sun-synchronous 525 km', 525, 'sso'], ['i53', '53° · 550 km', 550, 53], ['iss', 'ISS orbit · 51.6° · 415 km', 415, 51.6], ['sso575', 'Sun-synchronous 575 km', 575, 'sso']], desc: 'Share a ride to a fixed orbit in a dispenser with dozens of other payloads. Cheap, but you go where everyone goes.' },
  { id: 'lv_small', tech: 'lv_small', name: 'Small launcher', price: 42000, cap: 300, rel: 0.94, lead: 4, maxAlt: 1200, desc: 'A dedicated 18 m rocket: your orbit, your schedule.' },
  { id: 'lv_med', tech: 'lv_med', name: 'Medium-lift rocket', price: 160000, cap: 15000, rel: 0.985, lead: 8, maxAlt: 36000, desc: 'Reusable first stage, 15 t to low orbit. Stacks of 60 smallsats or a geostationary satellite.' },
  { id: 'lv_heavy', tech: 'lv_heavy', name: 'Heavy-lift rocket', price: 420000, cap: 50000, rel: 0.975, lead: 14, maxAlt: 36000, desc: 'Three cores strapped together. Observatories and giant batches.' },
  { id: 'lv_super', tech: 'lv_super', name: 'Super heavy-lift', price: 900000, cap: 120000, rel: 0.95, lead: 20, maxAlt: 36000, desc: 'Fully reusable mega-rocket. The only way to lift a 4 m observatory — or 400 satellites at once.' },
];
export const LV = Object.fromEntries(LAUNCHERS.map((l) => [l.id, l]));
export const ALTITUDES = [350, 415, 500, 525, 550, 600, 700, 800, 1000, 1200, 20200, 35786];
export const INCLINATIONS = [['sso', 'Sun-synchronous'], [53, '53°'], [70, '70°'], [87.9, '87.9° (polar)'], [51.6, '51.6°'], [28.5, '28.5°'], [0, '0° (equatorial)']];

// The tech tree: branch, tier (column position), requirements
export const BRANCHES = [['bus', 'Structures'], ['power', 'Power'], ['adcs', 'Attitude control'], ['comms', 'Communications'], ['prop', 'Propulsion'], ['thermal', 'Thermal'], ['optics', 'Optics'], ['payload', 'Payloads'], ['mitig', 'Dark & clean skies'], ['launch', 'Launch']];
export const TECH = [
  // structures
  ['bus_1u', 'bus', 0, 0, [], '1U CubeSat bus'], ['bus_3u', 'bus', 1, 3500, ['bus_1u'], '3U CubeSat bus'], ['bus_6u', 'bus', 2, 9000, ['bus_3u', 'ad_rw'], '6U CubeSat bus'],
  ['bus_12u', 'bus', 3, 22000, ['bus_6u'], '12U CubeSat bus'], ['bus_small', 'bus', 4, 70000, ['bus_12u', 'pw_deploy'], 'ESPA SmallSat bus'],
  ['bus_med', 'bus', 5, 220000, ['bus_small', 'co_x'], 'Medium spacecraft bus'], ['bus_large', 'bus', 6, 600000, ['bus_med', 'ad_cmg'], 'Large spacecraft bus'],
  ['bus_flag', 'bus', 7, 1500000, ['bus_large', 'th_cryo'], 'Observatory bus'], ['bus_giant', 'bus', 8, 3500000, ['bus_flag', 'lv_super'], 'Great Observatory bus'],
  // power
  ['pw_body', 'power', 0, 0, [], 'Body-mounted solar cells'], ['pw_deploy', 'power', 1, 4500, ['pw_body'], 'Deployable solar arrays'], ['pw_tj', 'power', 3, 18000, ['pw_deploy'], 'Triple-junction cells'], ['pw_rosa', 'power', 5, 160000, ['pw_tj', 'bus_med'], 'Roll-out solar arrays'],
  // adcs
  ['ad_mtq', 'adcs', 0, 0, [], 'Magnetorquers'], ['ad_rw', 'adcs', 1, 6000, ['ad_mtq'], 'Reaction wheels'], ['ad_st', 'adcs', 2, 20000, ['ad_rw'], 'Star tracker'],
  ['ad_cmg', 'adcs', 5, 240000, ['ad_st', 'bus_small'], 'Control moment gyros'], ['ad_fgs', 'adcs', 6, 900000, ['ad_cmg', 'op_c600'], 'Fine Guidance Sensors'],
  // comms
  ['co_uhf', 'comms', 0, 0, [], 'UHF radio'], ['co_s', 'comms', 1, 5000, ['co_uhf'], 'S-band transceiver'], ['co_x', 'comms', 3, 45000, ['co_s'], 'X-band downlink'], ['co_laser', 'comms', 5, 450000, ['co_x', 'ad_st'], 'Optical laser comms'],
  // propulsion
  ['pr_none', 'prop', 0, 0, [], 'No propulsion'], ['pr_cold', 'prop', 1, 5000, ['pr_none'], 'Cold-gas thrusters'], ['pr_elec', 'prop', 2, 38000, ['pr_cold'], 'Hall-effect thrusters'], ['pr_chem', 'prop', 4, 140000, ['pr_cold', 'bus_small'], 'Bipropellant engine'],
  // thermal
  ['th_passive', 'thermal', 0, 0, [], 'Passive thermal control'], ['th_mli', 'thermal', 1, 2500, ['th_passive'], 'Multi-layer insulation'], ['th_rad', 'thermal', 2, 20000, ['th_mli'], 'Deep-space radiators'], ['th_cryo', 'thermal', 4, 300000, ['th_rad', 'bus_small'], 'Stirling cryocooler'],
  // optics
  ['op_50', 'optics', 0, 1500, ['bus_1u'], '50 mm space lens'], ['op_135', 'optics', 1, 6000, ['op_50', 'bus_3u'], '135 mm telephoto'], ['op_mak90', 'optics', 2, 16000, ['op_135'], '90 mm Maksutov'],
  ['op_rc150', 'optics', 3, 48000, ['op_mak90', 'ad_st'], '150 mm Ritchey–Chrétien'], ['op_rc300', 'optics', 4, 180000, ['op_rc150', 'bus_small'], '300 mm Ritchey–Chrétien'],
  ['op_c600', 'optics', 5, 600000, ['op_rc300', 'bus_med'], '0.6 m Cassegrain'], ['op_rc1200', 'optics', 6, 1500000, ['op_c600', 'bus_large'], '1.2 m Ritchey–Chrétien'],
  ['op_rc2400', 'optics', 7, 3800000, ['op_rc1200', 'bus_flag'], '2.4 m Ritchey–Chrétien'], ['op_rc4000', 'optics', 8, 8000000, ['op_rc2400', 'bus_giant'], '4 m Ritchey–Chrétien'],
  // payloads
  ['pl_iot', 'payload', 0, 2500, ['co_uhf'], 'IoT receiver'], ['pl_wheel', 'payload', 2, 15000, ['op_mak90'], 'Onboard filter wheel'], ['pl_eo', 'payload', 1, 9000, ['bus_3u', 'co_s'], 'Earth-observation imager'], ['pl_bb', 'payload', 4, 260000, ['bus_small', 'co_x'], 'Broadband transponders'],
  // mitigation
  ['mt_sail', 'mitig', 0, 1800, ['bus_1u'], 'Drag sail'], ['mt_dark', 'mitig', 1, 7000, ['bus_3u'], 'Dark coating'], ['mt_avoid', 'mitig', 3, 30000, ['pr_cold'], 'Collision avoidance'], ['mt_visor', 'mitig', 4, 60000, ['mt_dark', 'bus_small'], 'Sunshade visors'],
  // launch access
  ['lv_small', 'launch', 2, 12000, ['bus_3u'], 'Dedicated small launch'], ['lv_med', 'launch', 4, 90000, ['lv_small', 'bus_small'], 'Medium-lift contracts'], ['lv_heavy', 'launch', 6, 350000, ['lv_med', 'bus_large'], 'Heavy-lift contracts'], ['lv_super', 'launch', 7, 1000000, ['lv_heavy'], 'Super heavy-lift contracts'],
].map(([id, branch, tier, cost, req, name]) => ({ id, branch, tier, cost, req, name }));
export const TECHS = Object.fromEntries(TECH.map((t) => [t.id, t]));
export const TECH_DESC = {
  bus_1u: 'The 10 cm cube that started the NewSpace revolution.', bus_3u: 'Three units long: room for a lens.', bus_6u: 'Double-width CubeSats need real attitude control.', bus_12u: 'The largest CubeSat standard.',
  bus_small: 'Leave CubeSats behind: a 180 kg spacecraft.', bus_med: 'Redundant avionics, big tanks.', bus_large: 'Two and a half tonnes of spacecraft.', bus_flag: 'Build a Hubble.', bus_giant: 'Build something bigger than Hubble.',
  pw_body: 'Cells on every face.', pw_deploy: 'Wings that unfold in orbit.', pw_tj: 'Gallium-arsenide cells, 30% efficient.', pw_rosa: 'Roll-out blanket arrays.',
  ad_mtq: 'Steer against the geomagnetic field.', ad_rw: 'Flywheels for precise pointing.', ad_st: 'Pattern-match the stars to know exactly where you point.', ad_cmg: 'Gyroscopes with huge torque.', ad_fgs: 'Guide on stars in the focal plane.',
  co_uhf: 'Beacons & telemetry.', co_s: 'Megabits per second.', co_x: 'High-rate science downlink.', co_laser: 'Gigabits through laser relays.',
  pr_none: 'Ballistic.', pr_cold: 'Small manoeuvres.', pr_elec: 'Efficient orbit raising and station-keeping.', pr_chem: 'Fast, powerful manoeuvres.',
  th_passive: 'Paint and tape.', th_mli: 'Gold blankets.', th_rad: 'Radiators to cold space.', th_cryo: 'Mechanical coolers.',
  op_50: 'A rugged wide-field lens.', op_135: 'Telephoto for small CubeSats.', op_mak90: 'A folded telescope in 3U.', op_rc150: 'A real astrograph in a 12U.', op_rc300: 'Smallsat telescope.', op_c600: 'A 60 cm primary mirror.', op_rc1200: '1.2 m lightweighted mirror.', op_rc2400: 'Hubble-class mirror.', op_rc4000: 'The biggest monolith a rocket can carry.',
  pl_iot: 'Sell connectivity to things.', pl_wheel: 'LRGB + Hα/OIII/SII filters in orbit.', pl_eo: 'Sell pictures of Earth.', pl_bb: 'Sell internet. Needs a constellation.',
  mt_sail: 'Clean up after yourself.', mt_dark: 'Be kind to astronomers: about 1 mag fainter.', mt_avoid: 'Dodge debris automatically.', mt_visor: 'Shade the brightest parts: another magnitude fainter.',
  lv_small: 'Book your own rocket.', lv_med: 'Medium-lift launches.', lv_heavy: 'Heavy-lift launches.', lv_super: 'Super heavy-lift launches.',
};

// ------------------------------------------------------------------ state
export function sp() {
  const s = G.s; if (!s) return null;
  if (!s.space) s.space = { tech: TECH.filter((t) => t.cost === 0).map((t) => t.id), designs: [], missions: [], groups: [], log: [], day: Math.floor(s.time / DAY), down: { day: -1, used: {} }, stats: { launched: 0, sats: 0, failed: 0, collisions: 0, frames: 0, revenue: 0 }, seq: 1, v: 2 };
  if (!s.space.v) { // 0.5.0 saves: single satellites were wrongly dropped low and left "raising orbit"
    for (const g of s.space.groups) if (g.n === 1 && g.insertAlt < g.alt) { g.insertAlt = g.alt; g.raiseDays = 0; }
    s.space.v = 2;
  }
  return s.space;
}
export const has = (id) => !id || (sp() && sp().tech.includes(id));
export function canResearch(t) { return !has(t.id) && t.req.every(has); }
export function research(id) {
  const t = TECHS[id], s = sp(); if (!t || !s) return { error: 'Unknown technology' };
  if (G.guest) return { error: 'Only the host runs the space programme.' };
  if (has(id)) return { error: 'Already researched' };
  if (!t.req.every(has)) return { error: 'Research the prerequisites first: ' + t.req.filter((r) => !has(r)).map((r) => TECHS[r].name).join(', ') };
  if (!isSandbox() && G.s.money < t.cost) return { error: `You need ${money(t.cost)}.` };
  addMoney(-t.cost, `R&D: ${t.name}`); s.tech.push(id); logEv(`🔬 Researched ${t.name}.`); save(true); emit('space');
  return { ok: true };
}
export function logEv(msg, kind = 'info') { const s = sp(); if (!s) return; s.log.unshift({ t: G.s.time, msg, kind }); if (s.log.length > 200) s.log.length = 200; }

// ------------------------------------------------------------------ design evaluation
export function newDesign() {
  return { id: uid(), name: 'New satellite', bus: 'bus_1u', power: 'pw_body', adcs: 'ad_mtq', comms: 'co_uhf', prop: 'pr_none', thermal: 'th_passive', optic: null, camera: null, wheel: false, commercial: [], mitig: [] };
}
const opt = (cat, id) => SUBSYS[cat].find((o) => o.id === id);
// Cameras that can fly: owned, not a guide camera, not mounted on the rig, not already in a pending mission
export function flyableCameras() {
  const s = sp(); const pending = new Set((s ? s.missions : []).map((m) => m.design.camera).filter(Boolean));
  return G.s.inventory.map((id) => GEAR[id]).filter((g) => g && g.kind === 'camera' && !g.guideOnly && !pending.has(g.id));
}
export function evalDesign(d) {
  const bus = BUS[d.bus], k = bus.k, e = [], w = [];
  const pw = opt('power', d.power), ad = opt('adcs', d.adcs), co = opt('comms', d.comms), pr = opt('prop', d.prop), th = opt('thermal', d.thermal);
  const parts = [];
  const add = (name, mass, vol, load, cost) => parts.push({ name, mass, vol, load, cost });
  add(`${bus.name} structure & avionics`, bus.struct, 0, 0.3 * kp(k, 0.7), bus.cost);
  add(pw.name, pw.mass(k), pw.vol(k), 0, pw.cost(k));
  add(ad.name, ad.mass(k), ad.vol(k), ad.load(k), ad.cost(k));
  add(co.name, co.mass(k), co.vol(k), co.load(k), co.cost(k));
  if (pr.id !== 'pr_none') add(pr.name, pr.mass(k), pr.vol(k), pr.load(k), pr.cost(k));
  if (th.id !== 'th_passive') add(th.name, th.mass(k), th.vol(k), th.load(k), th.cost(k));
  for (const [cat, o] of [['power', pw], ['adcs', ad], ['comms', co], ['prop', pr], ['thermal', th]]) {
    if (!has(o.tech)) e.push(`${o.name}: not researched.`);
    if (o.minTier && bus.tier < o.minTier) e.push(`${o.name} needs a ${BUSES[o.minTier].name} or bigger.`); void cat;
  }
  const so = d.optic ? SAT_OPTIC[d.optic] : null; const cam = d.camera ? GEAR[d.camera] : null;
  if (so) { add(so.name, so.mass, so.vol, 0.5, so.cost); if (!has(so.tech)) e.push(`${so.name}: not researched.`); if (so.D > bus.maxD) e.push(`A ${so.D} mm aperture doesn’t fit a ${bus.name} (max ${bus.maxD} mm).`); }
  if (cam) {
    const camLoad = cam.type === 'dslr' ? 3.5 : 2 + (cam.cooled ? 6 : 0);
    add(`${cam.name} (your camera)`, cam.weight, cam.weight * 1.3, camLoad, 600);
    if (!G.s.inventory.includes(cam.id)) e.push(`You no longer own the ${cam.name}.`);
    if (Object.values(G.s.rig).flat().includes(cam.id)) e.push(`The ${cam.name} is mounted on your rig — swap it out first (Field view → Change gear).`);
  }
  if (so && !cam) e.push('A telescope needs a camera: pick one you own.');
  if (cam && !so) e.push('A camera needs optics: pick a telescope or lens.');
  if (d.wheel) { add('Onboard filter wheel (L R G B Hα OIII SII)', 0.45 * kp(k, 0.2), 0.5 * kp(k, 0.2), 1, 3500); if (!has('pl_wheel')) e.push('Filter wheel: not researched.'); if (!cam || !cam.mono) w.push('A filter wheel only helps a mono camera.'); if (bus.tier < 2) e.push('The filter wheel needs a 6U or bigger.'); }
  let revenue = 0; const com = [];
  for (const cid of d.commercial || []) {
    const c = COMMERCIAL.find((x) => x.id === cid); if (!c) continue;
    add(c.name, c.mass(k), c.vol(k), c.load(k), c.cost(k)); com.push(c); revenue += c.revenue(k);
    if (!has(c.tech)) e.push(`${c.name}: not researched.`);
    if (bus.tier < c.minTier) e.push(`${c.name} needs a ${BUSES[c.minTier].name} or bigger.`);
    if (c.needMB > co.mbDay) e.push(`${c.name} needs at least ${c.needMB} MB/day of downlink — upgrade the radio.`);
  }
  if (cam && co.mbDay < 30) w.push('UHF can’t downlink a single raw frame — space photos need S-band or better.');
  let albedo = 0.28, massF = 0, costF = 0;
  for (const mid of d.mitig || []) {
    const m = MITIGATION.find((x) => x.id === mid); if (!m) continue;
    if (!has(m.tech)) e.push(`${m.name}: not researched.`);
    if (m.minTier && bus.tier < m.minTier) e.push(`${m.name} needs a ${BUSES[m.minTier].name} or bigger.`);
    if (m.needProp && pr.id === 'pr_none') e.push(`${m.name} needs propulsion.`);
    if (m.albedo) albedo *= m.albedo; massF += m.massF; costF += m.costF;
  }
  let mass = parts.reduce((a, p) => a + p.mass, 0); mass *= 1 + massF;
  const vol = parts.reduce((a, p) => a + p.vol, 0);
  let load = parts.reduce((a, p) => a + p.load, 0);
  let cost = parts.reduce((a, p) => a + p.cost, 0); cost *= 1 + costF;
  const gen = pw.gen(k) * 0.62; // orbit-average: ~35% eclipse, cosine losses
  // brightness: body + deployed arrays (~180 W/m²)
  const panelArea = pw.panel * pw.gen(k) / 180 + (d.commercial || []).includes('bb') * 0.012 * k;
  const area = bus.body + panelArea + (so ? (so.D / 1000) ** 2 * 1.5 : 0);
  const mit = new Set(d.mitig || []);
  const temp = th.temp + (mit.has('mt_dark') ? 3 : 0) + (cam && cam.cooled && th.id !== 'th_passive' ? -8 : 0) + (cam && cam.type === 'dslr' ? 6 : 0);
  if (mass > bus.maxMass) e.push(`Too heavy: ${fmtKg(mass)} > ${fmtKg(bus.maxMass)} limit of a ${bus.name}.`);
  if (vol > bus.vol) e.push(`Doesn’t fit: ${fmtL(vol)} of parts in ${fmtL(bus.vol)} of usable volume.`);
  if (load > gen) e.push(`Power-negative: ${load.toFixed(load < 10 ? 1 : 0)} W of loads vs ${gen.toFixed(gen < 10 ? 1 : 0)} W orbit-average generation.`);
  else if (load > gen * 0.85) w.push('Less than 15% power margin — batteries will run flat in long eclipses.');
  if (so && ad.acc > 3600) w.push('Magnetorquers can’t hold a telescope still: expect smeared, randomly pointed frames.');
  if (so && so.focal > 800 && ad.id === 'ad_rw') w.push('Reaction wheels alone jitter by several arcseconds — stars will be soft at this focal length.');
  const lifeDays = bus.life * (pr.keep >= 1 ? 1.2 : 1);
  const stdMag = magBaseOf(area, albedo) - VIS_BOOST + 5 * Math.log10(1000e3) + 2.5 * Math.log10(Math.PI); // 1000 km, phase 90°
  return { bus, parts, mass, vol, load, gen, cost, area, albedo, stdMag, temp, mbDay: co.mbDay, pointing: { acc: ad.acc, jitter: ad.jitter, drift: ad.drift }, lifeDays, revenue, commercial: com, prop: pr, errors: e, warnings: w, ok: !e.length, buildDays: bus.days + (so ? Math.ceil(so.D / 300) : 0) };
}
export const fmtKg = (m) => (m >= 1000 ? `${(m / 1000).toFixed(m >= 10000 ? 0 : 1)} t` : m >= 10 ? `${Math.round(m)} kg` : `${m.toFixed(2)} kg`);
export const fmtL = (v) => (v >= 1000 ? `${(v / 1000).toFixed(1)} m³` : `${v < 10 ? v.toFixed(2) : Math.round(v)} L`);
// Gameplay brightness boost (magnitudes) on top of the physical model, so satellites — even CubeSats — show up
// in photos often enough to matter. Applied at look-time, so it covers everyone's satellites already in orbit.
export const VIS_BOOST = 3;
export function magBaseOf(area, albedo) { return -26.74 - 2.5 * Math.log10((2 / 3) * albedo * area / Math.PI); }
// Magnitude seen from 550 km straight up at a typical twilight phase angle
export function zenithMag(ev, alt = 550) { return ev.stdMag - 5 * Math.log10(1000 / alt) - 2.5 * Math.log10(phaseFn(60 * D2R) / phaseFn(90 * D2R)); }
function phaseFn(ph) { return (Math.sin(ph) + (Math.PI - ph) * Math.cos(ph)) / Math.PI; }

// ------------------------------------------------------------------ orbits
export const meanMotion = (alt) => { const a = RE + alt; return Math.sqrt(MU / (a * a * a)); }; // rad/s
export const periodMin = (alt) => (2 * Math.PI) / meanMotion(alt) / 60;
export function ssoInc(alt) { const a = RE + alt, n = meanMotion(alt); const need = (2 * Math.PI) / (365.2422 * 86400); return Math.acos(Math.max(-1, Math.min(1, -need / (1.5 * n * J2 * (RE / a) ** 2)))) * R2D; }
// natural orbital lifetime (days) from a circular altitude; bstar >1 = draggier (more area per mass)
export function lifetimeDays(alt, bstar = 1) { if (alt > 2000) return 1e7; return (1.2 * 365.25 * Math.exp((alt - 400) / 58)) / bstar; }
export function altAfter(alt0, days, bstar = 1) { if (alt0 > 2000) return alt0; const rem = lifetimeDays(alt0, bstar) - days; if (rem <= 0) return 0; return Math.min(alt0, 400 + 58 * Math.log((rem * bstar) / (1.2 * 365.25))); }
const REENTRY = 160;
// mean motion with J2 secular drifts of the node and of the argument of latitude (rad/s)
export function rates(alt, inc) {
  const a = RE + Math.max(alt, 100), n = Math.sqrt(MU / (a * a * a)), ci = Math.cos(inc * D2R), f = J2 * (RE / a) ** 2;
  return { n, raanDot: -1.5 * n * f * ci, uDot: n * (1 + 0.75 * f * (3 * ci * ci - 1)) + 0.75 * n * f * (5 * ci * ci - 1) };
}

export function ageDays(g, ms) { return g.mine ? (ms - g.launchSim) / DAY : (Date.now() - g.launchReal) / REAL_MS_PER_DAY; }
// orbital state of a group at an age (whole days, so speeds are continuous within a day)
function groupState(g, ms) {
  const age = ageDays(g, ms), day = Math.floor(Math.max(0, age));
  let alt = g.alt, phase = 0;
  const raise = g.insertAlt < g.alt && g.raiseDays > 0;
  if (raise && day < g.raiseDays) { alt = g.insertAlt + (g.alt - g.insertAlt) * (day / g.raiseDays); phase = 1; }
  else {
    const keepUntil = g.keep ? g.life * g.keep : (raise ? g.raiseDays : 0);
    if (g.deorbit) {
      const dd = (g.mine ? (ms - g.deorbit.t) / DAY : (Date.now() - g.deorbit.real) / REAL_MS_PER_DAY);
      const d0 = Math.max(0, Math.floor(dd)); alt = Math.max(0, g.deorbit.alt - (g.deorbit.alt - 120) * (d0 / g.deorbit.days)); phase = 2;
    } else if (day > keepUntil) { alt = altAfter(g.alt, day - keepUntil, g.bstar * (g.sail && day > g.life ? 12 : 1)); phase = alt < g.alt - 0.5 ? 2 : 0; }
  }
  const { n, raanDot, uDot } = rates(alt, g.inc);
  const spread = g.kind === 'debris' ? 1 : Math.min(1, Math.max(0, age) / Math.max(0.5, g.spreadDays));
  // a re-phasing offset each day the orbit changes (raising/decaying), shared by the whole group
  const offU = phase ? mulberry32(hashStr(g.id + ':' + day))() * 2 * Math.PI : 0;
  return { age, alt, n, raanDot, uDot, spread, offU, gone: alt < REENTRY };
}
// ECI position (km) of satellite k of group g at sim time ms
const tmpV = [0, 0, 0];
function satECI(g, k, ms, st, out = tmpV) {
  const N = g.n, P = Math.max(1, Math.min(g.planes || 1, N)), per = Math.ceil(N / P);
  let dRaan, dU;
  if (g.kind === 'debris') {
    const r = mulberry32(hashStr(g.id + '#' + k)); const a = r(), b = r();
    const sp_ = Math.min(360, 4 + st.age * 9); dU = (a - 0.5) * sp_ * D2R; dRaan = (b - 0.5) * Math.min(6, 0.3 + st.age * 0.05) * D2R;
  } else {
    const p = k % P, s = Math.floor(k / P);
    const opRaan = (p * 360) / P, opU = (s * 360) / per + (p * (g.phasing || 0) * 360) / N;
    const trainU = -k * 0.32; // a "string of pearls" right after deployment
    dRaan = opRaan * st.spread * D2R; dU = (trainU * (1 - st.spread) + opU * st.spread) * D2R;
  }
  const t = (ms - EPOCH) / 1000;
  const raan = g.raan * D2R + dRaan + st.raanDot * t, u = g.u0 * D2R + dU + st.uDot * t + st.offU;
  const a = RE + st.alt, ci = Math.cos(g.inc * D2R), si = Math.sin(g.inc * D2R);
  const cu = Math.cos(u), su = Math.sin(u), cO = Math.cos(raan), sO = Math.sin(raan);
  out[0] = a * (cO * cu - sO * su * ci); out[1] = a * (sO * cu + cO * su * ci); out[2] = a * su * si;
  return out;
}
export function sunVec(ms) { const s = A.sunRaDec(ms), r = s.ra * D2R, d = s.dec * D2R; return [Math.cos(d) * Math.cos(r), Math.cos(d) * Math.sin(r), Math.sin(d)]; }
export function siteECI(lat, lon, ms, out = [0, 0, 0]) { const th = A.lst(ms, lon) * D2R, la = lat * D2R; out[0] = RE * Math.cos(la) * Math.cos(th); out[1] = RE * Math.cos(la) * Math.sin(th); out[2] = RE * Math.sin(la); return out; }
// 0 = in Earth's shadow, 1 = sunlit (soft penumbra/refraction edge)
function litFrac(p, sun) {
  const d = p[0] * sun[0] + p[1] * sun[1] + p[2] * sun[2]; if (d >= 0) return 1;
  const px = p[0] - d * sun[0], py = p[1] - d * sun[1], pz = p[2] - d * sun[2];
  const perp = Math.sqrt(px * px + py * py + pz * pz); const x = (perp - (RE - 15)) / 60;
  return x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x);
}
// deterministic specular glints (solar panels catching the Sun): ~1.5 s flashes, a few % of the time
function glint(g, k, ms) {
  if (!g.panels) return 0; const bin = Math.floor(ms / 120000); const r = mulberry32(hashStr(g.id + k + ':' + bin)); if (r() > 0.05 * g.panels) return 0;
  const tc = bin * 120000 + r() * 120000, dt = (ms - tc) / 1500; return -(2 + r() * 4) * Math.exp(-dt * dt);
}
// Look at one satellite from an observer: returns {ra, dec, range, el, mag}
function lookAt(g, k, ms, st, obs, up, sun, out) {
  const p = satECI(g, k, ms, st);
  const dx = p[0] - obs[0], dy = p[1] - obs[1], dz = p[2] - obs[2]; const r = Math.sqrt(dx * dx + dy * dy + dz * dz);
  let el;
  if (up) el = Math.asin((dx * up[0] + dy * up[1] + dz * up[2]) / r) * R2D;
  else { // observer in orbit: blocked if the line of sight grazes the atmosphere
    const t = -(obs[0] * dx + obs[1] * dy + obs[2] * dz) / (r * r);
    if (t > 0 && t < 1) { const cx = obs[0] + dx * t, cy = obs[1] + dy * t, cz = obs[2] + dz * t; el = Math.sqrt(cx * cx + cy * cy + cz * cz) > RE + 100 ? 45 : -1; } else el = 45;
  }
  out.ra = A.norm360(Math.atan2(dy, dx) * R2D); out.dec = Math.asin(dz / r) * R2D; out.range = r; out.el = el;
  const lit = litFrac(p, sun);
  if (lit <= 0.001) { out.mag = 99; return out; }
  // phase angle at the satellite between the Sun and the observer
  const cph = -(dx * sun[0] + dy * sun[1] + dz * sun[2]) / r; const ph = Math.acos(Math.max(-1, Math.min(1, cph)));
  let m = g.magBase - VIS_BOOST + 5 * Math.log10(r * 1000) - 2.5 * Math.log10(Math.max(1e-4, phaseFn(ph)) * lit) + glint(g, k, ms);
  if (st.spread < 1 && g.kind !== 'debris') m -= 1.6 * (1 - st.spread); // "open-book" attitude while raising
  if (up) m += 0.2 * A.airmass(Math.max(el, 0.5));
  out.mag = m; return out;
}

// ------------------------------------------------------------------ the global sky
export const SKY = { remote: [], fetched: 0, error: '', loading: false };
const CACHE = 'fl-sat-cache';
try { const c = JSON.parse(localStorage.getItem(CACHE) || 'null'); if (c && Array.isArray(c.rows)) { SKY.remote = c.rows.map(fromRow).filter(Boolean); SKY.fetched = 0; } } catch { /* ignore */ }
function fromRow(r) {
  if (!r || !r.id) return null;
  const g = { id: 'g:' + r.id, gid: r.id, mine: false, owner: r.author || 'Someone', ownerId: r.player_id, name: r.name, cls: r.cls, kind: r.cls === 'debris' ? 'debris' : 'sat',
    n: r.n | 0, planes: r.planes | 0, phasing: r.phasing | 0, alt: +r.alt, inc: +r.inc, raan: +r.raan, u0: +r.u0, area: +r.area, albedo: +r.albedo, bstar: +r.bstar || 1,
    insertAlt: +r.insert_alt || +r.alt, raiseDays: +r.raise_days || 0, spreadDays: +r.spread_days || 1, life: +r.life_days || 1000, keep: +r.keep || 0, sail: !!r.sail, panels: +r.panels || 0,
    launchReal: new Date(r.created).getTime(), gone: Array.isArray(r.gone) ? r.gone : [], deorbit: r.deorbit_real ? { real: new Date(r.deorbit_real).getTime(), alt: +r.deorbit_alt || +r.alt, days: +r.deorbit_days || 10 } : null };
  g.magBase = magBaseOf(Math.max(1e-4, g.area), Math.max(0.01, g.albedo));
  return g;
}
export async function syncSky(force = false) {
  if (SKY.loading || (!force && Date.now() - SKY.fetched < 8 * 60000)) return;
  SKY.loading = true;
  try {
    const r = await apiReq('GET', '/satellites', null, false);
    const rows = r.satellites || [];
    SKY.remote = rows.map(fromRow).filter(Boolean); SKY.fetched = Date.now(); SKY.error = '';
    try { localStorage.setItem(CACHE, JSON.stringify({ at: Date.now(), rows })); } catch { /* quota */ }
    emit('sky');
  } catch (e) { SKY.error = /fetch|network/i.test(e.message) ? 'offline' : e.message; SKY.fetched = Date.now() - 6 * 60000; }
  SKY.loading = false;
}
// every group in the sky: mine (local, authoritative) + everyone else's
export function allGroups() {
  const s = G.s && G.s.space; const mine = s ? s.groups.filter((g) => !g.reentered) : [];
  const myIds = new Set((s ? s.groups : []).map((g) => g.gid).filter(Boolean));
  return [...mine, ...SKY.remote.filter((g) => !myIds.has(g.gid))];
}
export function skyCount() {
  let mine = 0, others = 0, debris = 0;
  for (const g of allGroups()) { const n = g.n - (g.gone ? g.gone.length : 0); if (g.kind === 'debris') debris += n; else if (g.mine) mine += n; else others += n; }
  return { mine, others, debris, total: mine + others + debris };
}
function* eachSat(groups, ms, cap = 30000) {
  let c = 0;
  for (const g of groups) {
    const st = groupState(g, ms); if (st.gone) continue;
    const gone = g.gone && g.gone.length ? new Set(g.gone) : null;
    for (let k = 0; k < g.n; k++) { if (gone && gone.has(k)) continue; if (++c > cap) return; yield [g, k, st]; }
  }
}

// Visible satellites for the 3D sky: [ra, dec, mag, mine] for every sunlit satellite above the horizon
const lk = {};
export function visibleFrom(lat, lon, ms, limit = 6000) {
  const obs = siteECI(lat, lon, ms), up = [obs[0] / RE, obs[1] / RE, obs[2] / RE], sun = sunVec(ms), out = [];
  for (const [g, k, st] of eachSat(allGroups(), ms)) {
    lookAt(g, k, ms, st, obs, up, sun, lk);
    if (lk.el < 0 || lk.mag > 14) continue;
    out.push({ ra: lk.ra, dec: lk.dec, mag: lk.mag, mine: g.mine, el: lk.el, name: g.name, owner: g.mine ? 'you' : g.owner, debris: g.kind === 'debris', g, k });
    if (out.length >= limit) break;
  }
  return out;
}

// Satellites that crossed a frame during an exposure. obs: {lat, lon} on the ground or {sat: [group, k]} in orbit.
// Returns polylines in RA/Dec with magnitudes and the time fraction of the exposure: [{name, mine, pts: [[ra, dec, mag, f], ...]}]
export function streaksFor(obsSpec, t0, exp, ra, dec, radDeg, opts = {}) {
  const groups = allGroups(); if (!groups.length) return [];
  const t1 = t0 + exp * 1000, dtC = Math.max(1, Math.min(8, exp / 60)), nC = Math.max(1, Math.ceil(exp / dtC));
  const sun = sunVec(t0 + exp * 500);
  const c = radec2vec(ra, dec), e = norm3([-Math.sin(ra * D2R), Math.cos(ra * D2R), 0]), nn = cross3(c, e);
  const tanR = Math.tan(Math.min(radDeg, 60) * D2R);
  const obsAt = (ms) => {
    if (obsSpec.sat) { const [og, ok] = obsSpec.sat; const st = groupState(og, ms); const p = satECI(og, ok, ms, st, [0, 0, 0]); return { obs: p, up: null }; }
    const o = siteECI(obsSpec.lat, obsSpec.lon, ms); return { obs: o, up: [o[0] / RE, o[1] / RE, o[2] / RE] };
  };
  const coarse = []; for (let j = 0; j <= nC; j++) { const ms = Math.min(t1, t0 + j * dtC * 1000); coarse.push({ ms, ...obsAt(ms) }); }
  const proj = (v) => { const z = v[0] * c[0] + v[1] * c[1] + v[2] * c[2]; if (z < 0.2) return null; return [(v[0] * e[0] + v[1] * e[1] + v[2] * e[2]) / z, (v[0] * nn[0] + v[1] * nn[1] + v[2] * nn[2]) / z]; };
  const out = []; const look = {};
  for (const [g, k, st] of eachSat(groups, t0)) {
    if (obsSpec.sat && obsSpec.sat[0] === g && obsSpec.sat[1] === k) continue;
    let prev = null, hitJ = [];
    for (let j = 0; j <= nC; j++) {
      const C = coarse[j]; lookAt(g, k, C.ms, st, C.obs, C.up, sun, look);
      const v = look.el > -2 ? radec2vec(look.ra, look.dec) : null; const p = v ? proj(v) : null;
      if (prev && p) { if (segDist(prev, p) < tanR) hitJ.push(j); } else if (p && Math.hypot(p[0], p[1]) < tanR) hitJ.push(j);
      prev = p;
    }
    if (!hitJ.length) continue;
    // refine the crossing at fine time steps
    const ja = Math.max(0, hitJ[0] - 1), jb = Math.min(nC, hitJ[hitJ.length - 1] + 1);
    const ta = coarse[ja].ms, tb = coarse[jb].ms;
    lookAt(g, k, ta, st, coarse[ja].obs, coarse[ja].up, sun, look); const va = radec2vec(look.ra, look.dec);
    lookAt(g, k, tb, st, coarse[jb].obs, coarse[jb].up, sun, look); const vb = radec2vec(look.ra, look.dec);
    const angRate = Math.acos(Math.max(-1, Math.min(1, dot3(va, vb)))) * R2D / Math.max(1e-3, (tb - ta) / 1000);
    const stepS = Math.max(0.01, Math.min(2, Math.min(radDeg / 25, 0.15) / Math.max(angRate, 1e-4)));
    const nF = Math.min(900, Math.ceil((tb - ta) / 1000 / stepS)); const pts = [];
    for (let i = 0; i <= nF; i++) {
      const ms = ta + (tb - ta) * (i / nF); const O = obsAt(ms); lookAt(g, k, ms, st, O.obs, O.up, sun, look);
      const p = look.el > -1 ? proj(radec2vec(look.ra, look.dec)) : null;
      if (!p || Math.hypot(p[0], p[1]) > tanR * 1.6) { if (pts.length && pts[pts.length - 1] !== null) pts.push(null); continue; }
      pts.push([+look.ra.toFixed(6), +look.dec.toFixed(6), look.mag > 30 ? 99 : +look.mag.toFixed(2), +((ms - t0) / (exp * 1000)).toFixed(5)]);
    }
    // split into runs (gaps when out of view)
    let run = [];
    for (const q of [...pts, null]) { if (q) run.push(q); else { if (run.length >= 2 && run.some((x) => x[2] < 16)) out.push({ name: g.name, owner: g.mine ? 'you' : g.owner, mine: !!g.mine, debris: g.kind === 'debris', pts: run }); run = []; } }
    if (out.length >= (opts.max || 40)) break;
  }
  return out;
}
const radec2vec = (ra, dec) => { const a = ra * D2R, d = dec * D2R; return [Math.cos(d) * Math.cos(a), Math.cos(d) * Math.sin(a), Math.sin(d)]; };
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm3 = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
function segDist(a, b) { const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy; let t = l2 ? -(a[0] * dx + a[1] * dy) / l2 : 0; t = Math.max(0, Math.min(1, t)); return Math.hypot(a[0] + dx * t, a[1] + dy * t); }

// Passes of one satellite over a site between t0 and t1: [{rise, top, set, maxEl, minMag, lit}]
export function passes(g, k, lat, lon, t0, t1, step = 30000) {
  const out = []; let cur = null; const look = {};
  for (let ms = t0; ms <= t1; ms += step) {
    const st = groupState(g, ms); if (st.gone) break;
    const obs = siteECI(lat, lon, ms), up = [obs[0] / RE, obs[1] / RE, obs[2] / RE];
    lookAt(g, k, ms, st, obs, up, sunVec(ms), look);
    if (look.el > 10) {
      if (!cur) cur = { rise: ms, top: ms, maxEl: look.el, minMag: 99, az0: 0 };
      if (look.el > cur.maxEl) { cur.maxEl = look.el; cur.top = ms; }
      cur.minMag = Math.min(cur.minMag, look.mag);
    } else if (cur) { cur.set = ms; out.push(cur); cur = null; if (out.length > 12) break; }
  }
  if (cur) { cur.set = t1; out.push(cur); }
  return out;
}
// sub-satellite point (lat, lon) & altitude for ground tracks
export function subPoint(g, k, ms) {
  const st = groupState(g, ms); const p = satECI(g, k, ms, st, [0, 0, 0]); const r = Math.hypot(p[0], p[1], p[2]);
  const lat = Math.asin(p[2] / r) * R2D; const lon = A.norm180(Math.atan2(p[1], p[0]) * R2D - A.lst(ms, 0));
  return { lat, lon, alt: st.alt, lit: litFrac(p, sunVec(ms)) > 0.5, gone: st.gone, st };
}
export function groupAlt(g, ms = G.s.time) { return groupState(g, ms).alt; }
export function groupPhase(g, ms = G.s.time) {
  const st = groupState(g, ms); const raise = g.insertAlt < g.alt && st.age < g.raiseDays;
  if (st.gone) return 'Re-entered'; if (g.deorbit) return 'De-orbiting'; if (raise) return 'Raising orbit'; if (st.spread < 1 && g.n > 1) return 'Deploying (train)';
  if (st.alt < g.alt - 1) return 'Decaying'; return 'Operational';
}

// ------------------------------------------------------------------ launch & costs
export function launchOptions(design, ev) {
  const out = [];
  for (const lv of LAUNCHERS) {
    const ok = !lv.tech || has(lv.tech); const why = [];
    if (!ok) why.push(`Research ${TECHS[lv.tech].name}`);
    if (lv.maxSatMass && ev.mass > lv.maxSatMass) why.push(`Rideshare slots take ≤ ${lv.maxSatMass} kg`);
    if (lv.cap && ev.mass > lv.cap) why.push(`${fmtKg(ev.mass)} is beyond its ${fmtKg(lv.cap)} capacity`);
    out.push({ lv, ok: ok && !why.length, why });
  }
  return out;
}
export function capacityTo(lv, alt, inc) { if (!lv.cap) return Infinity; let c = lv.cap * Math.max(0.3, 1 - (Math.min(alt, 2000) - 300) / 3500); if (alt > 2000) c = lv.cap * (alt > 30000 ? 0.28 : 0.35); if (inc === 'sso' || Math.abs(+inc) > 60) c *= 0.8; return c; }
export function quote(design, ev, plan) {
  const lv = LV[plan.lv], N = Math.max(1, plan.n | 0);
  const learning = Math.pow(N, Math.log2(0.88)); // 88% learning curve: each doubling costs 12% less per unit
  const unit = ev.cost * learning, build = unit * N;
  let launch = 0, launches = 1, perLaunch = N;
  if (lv.perKg) launch = N * Math.max(lv.min, lv.perKg * ev.mass);
  else { const cap = capacityTo(lv, plan.alt, plan.inc); perLaunch = Math.max(1, Math.floor(cap / (ev.mass * 1.08))); launches = Math.ceil(N / perLaunch); launch = launches * lv.price; }
  const rush = plan.rush ? 0.5 * build : 0;
  const insurance = plan.insure ? 0.09 * (build + launch) : 0;
  const days = Math.max(lv.lead, Math.ceil(ev.buildDays * (plan.rush ? 0.5 : 1) * (1 + Math.log2(N) * 0.25)));
  return { unit, build, launch, launches, perLaunch, rush, insurance, total: build + launch + rush + insurance, days, learning };
}
export function resolveInc(inc, alt) { return inc === 'sso' ? ssoInc(alt) : +inc; }
export function signContract(design, plan) {
  const s = sp(); if (!s) return { error: 'No game' };
  if (G.guest) return { error: 'Only the host runs the space programme.' };
  const ev = evalDesign(design); if (!ev.ok) return { error: ev.errors[0] };
  const lv = LV[plan.lv]; if (!lv) return { error: 'Pick a launch vehicle' };
  if (lv.tech && !has(lv.tech)) return { error: `Research ${TECHS[lv.tech].name} first.` };
  if (design.camera && plan.n > 1) return { error: 'You own one of that camera — a camera can fly on just one satellite.' };
  if (plan.alt > (lv.maxAlt || 1200) && !lv.perKg) return { error: `${lv.name} can’t reach ${plan.alt} km.` };
  if (plan.alt > 2000 && ev.prop.id === 'pr_none') return { error: 'High orbits need onboard propulsion to circularize.' };
  if (!isSandbox()) { const mineN = s.groups.filter((g) => !g.reentered).reduce((a, g) => a + g.n - g.gone.length, 0) + s.missions.reduce((a, m) => a + m.plan.n, 0); if (mineN + plan.n > MAX_GLOBAL_PER_PLAYER) return { error: `Traffic control limits each operator to ${MAX_GLOBAL_PER_PLAYER} satellites in orbit.` }; }
  const q = quote(design, ev, plan);
  if (!isSandbox() && G.s.money < q.total) return { error: `This contract costs ${money(q.total)}.` };
  if (design.camera) {
    if (!G.s.inventory.includes(design.camera)) return { error: 'You no longer own that camera.' };
    if (Object.values(G.s.rig).flat().includes(design.camera)) return { error: 'That camera is on your rig — swap it out first.' };
    G.s.inventory = G.s.inventory.filter((x) => x !== design.camera); // it's bolted into the spacecraft now
    s.lostCams = [...new Set([...(s.lostCams || []), design.camera])];
  }
  addMoney(-q.total, `Space: ${plan.n}× ${design.name} on ${lv.name}`);
  const m = { id: uid(), design: JSON.parse(JSON.stringify(design)), ev: { mass: ev.mass, area: ev.area, albedo: ev.albedo, lifeDays: ev.lifeDays, temp: ev.temp, mbDay: ev.mbDay, pointing: ev.pointing, revenue: ev.revenue }, plan: { ...plan, n: plan.n | 0 }, quote: q, signed: G.s.time, launchAt: G.s.time + q.days * DAY, name: plan.name || design.name, status: 'integration' };
  s.missions.push(m); logEv(`✍️ Contract signed: ${m.plan.n}× ${m.name} on a ${lv.name}, launch in ${q.days} days.`);
  save(true); emit('space');
  return { ok: true, mission: m };
}

// Launch a mission whose date has come: roll the dice, deploy the group, register it globally
function doLaunch(m) {
  const s = sp(); const lv = LV[m.plan.lv]; const q = m.quote; const N = m.plan.n;
  const r = mulberry32(hashStr(m.id + 'launch'));
  let ok = 0; const results = [];
  for (let i = 0; i < q.launches; i++) { const pass = r() < lv.rel; results.push(pass); }
  const per = Math.ceil(N / q.launches); for (let i = 0; i < q.launches; i++) if (results[i]) ok += Math.min(per, N - i * per);
  const failIdx = results.findIndex((x) => !x);
  m.status = ok === N ? 'success' : ok > 0 ? 'partial' : 'failure'; m.launched = m.launchAt; m.failPhase = failIdx >= 0 ? Math.floor(r() * 6) : -1;
  s.stats.launched += q.launches;
  if (failIdx >= 0 && m.plan.insure) { const lost = (N - ok) / N; const pay = (q.build + q.launch) * lost; addMoney(pay, 'Launch insurance payout'); }
  if (ok > 0) {
    const d = m.design, ev = m.ev, pr = opt('prop', d.prop), alt = m.plan.alt, inc = resolveInc(m.plan.inc, alt);
    const sun = A.sunRaDec(m.launchAt);
    let raan = m.plan.inc === 'sso' ? A.norm360(sun.ra + (m.plan.ltan === 'dawn' ? 90 : -30 + r() * 60) * 1) : r() * 360;
    let u0 = r() * 360;
    if (alt > 30000) { // geostationary: park over the home longitude
      const t = (m.launchAt - EPOCH) / 1000; const rt = rates(alt, 0);
      raan = 0; u0 = A.norm360(A.lst(m.launchAt, LOC.backyard.lon) - (rt.uDot + rt.raanDot) * t * R2D);
    }
    const raise = pr.raise && ok > 1 && !lv.perKg && lv.id !== 'lv_small' && alt > 450 && alt < 2000;
    const g = {
      id: uid(), mine: true, owner: 'you', name: m.name, design: d, cls: BUS[d.bus].cls, kind: 'sat', n: ok, planes: Math.max(1, Math.min(ok, m.plan.planes || 1)), phasing: m.plan.phasing || 1,
      alt, inc, raan, u0, insertAlt: raise ? Math.max(300, alt - 220) : alt, raiseDays: raise ? (pr.id === 'pr_chem' ? 3 : 12 + Math.round((alt - 300) / 40)) : 0,
      spreadDays: ok > 1 ? (pr.id === 'pr_none' ? 40 : pr.id === 'pr_cold' ? 22 : 14) : 0.5, life: ev.lifeDays, keep: pr.keep, sail: (d.mitig || []).includes('mt_sail'), avoid: (d.mitig || []).includes('mt_avoid'),
      panels: SUBSYS.power.find((o) => o.id === d.power).panel, area: ev.area, albedo: ev.albedo, bstar: BUS[d.bus].tier < 4 ? 1.6 : 1,
      launchSim: m.launchAt, launchReal: Date.now(), gone: [], failed: [], deorbit: null, camSerial: Math.floor(r() * 1e6), dustSeed: Math.floor(r() * 1e6), ev, mission: m.id,
      camera: d.camera, optic: d.optic, wheel: d.wheel, clock: 0, frames: 0,
    };
    g.magBase = magBaseOf(g.area, g.albedo);
    s.groups.push(g); s.stats.sats += ok;
    m.group = g.id;
    logEv(`🚀 ${lv.name} lifted off: ${ok}/${N} ${m.name} deployed into ${Math.round(alt)} km × ${inc.toFixed(1)}°.`, 'good');
    publishGroup(g);
  } else logEv(`💥 ${lv.name} failed — ${m.name} ${N > 1 ? `(all ${N})` : ''} lost.${m.plan.insure ? ' Insurance paid out.' : ''}`, 'bad');
  if (ok < N && m.design.camera) logEv(`Your ${GEAR[m.design.camera].name} was lost with the rocket.`, 'bad');
  emit('launch', m); emit('space'); save(true);
}

// ------------------------------------------------------------------ operations (run as sim time passes)
let lastCheck = 0;
export function tick(force = false) {
  const s = G.s && G.s.space; if (!s || G.guest) return;
  if (!force && Math.abs(G.s.time - lastCheck) < 1000) return; lastCheck = G.s.time;
  for (const m of s.missions.slice()) if (G.s.time >= m.launchAt && m.status === 'integration') { s.missions = s.missions.filter((x) => x !== m); (s.history = s.history || []).unshift(m); if (s.history.length > 60) s.history.length = 60; doLaunch(m); }
  const today = Math.floor(G.s.time / DAY);
  if (today > s.day) { const from = s.day + 1; s.day = today; for (let d = Math.max(from, today - 2000); d <= today; d++) daily(d); emit('space'); save(); }
}
// how many objects share an altitude shell (±30 km): a 10 km histogram built once per simulated day
function shellHist(ms) {
  const hist = new Map();
  for (const g of allGroups()) { const a = g.mine ? groupAlt(g, ms) : g.alt; const b = Math.round(a / 10); hist.set(b, (hist.get(b) || 0) + g.n - (g.gone ? g.gone.length : 0)); }
  return (alt) => { const b = Math.round(alt / 10); let n = 0; for (let i = -3; i <= 3; i++) n += hist.get(b + i) || 0; return n; };
}
let dayMoney = 0, dayNotes = [];
function daily(day) {
  const s = sp(); const ms = (day + 0.5) * DAY; const r = mulberry32(hashStr('day' + day + (G.slot || '')));
  let income = 0, ops = 0; const svc = {}; const shellCount = shellHist(ms);
  for (const g of s.groups) {
    if (g.reentered) continue;
    const st = groupState(g, ms);
    if (st.gone) { g.reentered = ms; logEv(`🔥 ${g.name}${g.n > 1 ? ` (${g.n - g.gone.length} satellites)` : ''} re-entered and burned up.`, 'info'); pushUpdate(g); continue; }
    if (g.kind === 'debris') continue;
    const alive = []; for (let k = 0; k < g.n; k++) if (!g.gone.includes(k) && !g.failed.includes(k)) alive.push(k);
    // random failures: infant mortality, then wear-out after the design life
    const age = st.age, cube = BUS[g.design.bus].tier < 4;
    const hz = (age < 30 ? (cube ? 0.0025 : 0.0006) : (cube ? 0.0003 : 0.00006)) + (age > g.life ? 0.002 * (age / g.life) : 0);
    const died = []; for (const k of alive) if (r() < hz) { g.failed.push(k); s.stats.failed++; died.push(k + 1); }
    if (died.length) logEv(`⚠ ${g.name}${g.n > 1 ? ` #${died.join(', #')}` : ''} stopped responding — dead in orbit, still reflecting sunlight.`, 'warn');
    // conjunctions & collisions: risk grows with how crowded the shell is
    const crowd = shellCount(st.alt);
    const pc = 4e-8 * crowd * (1 + g.area) * (g.avoid ? 0.05 : 1);
    for (const k of alive) if (!g.failed.includes(k) && r() < pc) { collide(g, k, ms, r); break; }
    // money
    const working = alive.filter((k) => !g.failed.includes(k)).length;
    ops += working * BUS[g.design.bus].ops;
    if (g.deorbit || st.spread < 1 || (g.insertAlt < g.alt && st.age < g.raiseDays)) continue;
    for (const cid of g.design.commercial || []) { const c = COMMERCIAL.find((x) => x.id === cid); (svc[cid] = svc[cid] || { c, sats: 0, rev: 0 }); svc[cid].sats += working; svc[cid].rev += working * c.revenue(BUS[g.design.bus].k); }
  }
  for (const v of Object.values(svc)) { const cover = 1 - Math.exp(-v.sats / v.c.cover); income += Math.min(v.c.cap, v.rev * cover); }
  const net = Math.round(income - ops);
  if (net) { s.stats.revenue += net; dayMoney += net; }
  if (day === s.day) flushMoney();
}
function flushMoney() {
  if (!dayMoney) return; const n = dayMoney; dayMoney = 0;
  addMoney(n, n > 0 ? 'Satellite services (net of operations)' : 'Satellite operations (ground stations)');
  if (Math.abs(n) >= 20) emit('toast', { msg: `🛰 Satellites: ${n > 0 ? '+' : '−'}${money(Math.abs(n))} ${n > 0 ? 'from services, net of operations' : 'in ground-station fees'}`, kind: n > 0 ? 'good' : 'info' });
}
void dayNotes;
function collide(g, k, ms, r) {
  const s = sp(); g.gone.push(k); s.stats.collisions++;
  const frag = 25 + Math.floor(r() * 70);
  const st = groupState(g, ms); const deb = {
    id: uid(), mine: true, owner: 'you', name: `${g.name} debris`, cls: 'debris', kind: 'debris', n: frag, planes: 1, phasing: 0,
    alt: st.alt, inc: g.inc, raan: g.raan + (360 * ((k % Math.max(1, g.planes)) / Math.max(1, g.planes))) * Math.min(1, st.spread), u0: g.u0 + r() * 360,
    insertAlt: st.alt, raiseDays: 0, spreadDays: 1, life: 1, keep: 0, sail: false, panels: 0, area: 0.03, albedo: 0.18, bstar: 3,
    launchSim: ms, launchReal: Date.now(), gone: [], failed: [], deorbit: null, design: { bus: g.design.bus, commercial: [] },
  };
  deb.magBase = magBaseOf(deb.area, deb.albedo);
  s.groups.push(deb); publishGroup(deb); pushUpdate(g);
  logEv(`💥 Collision! ${g.name}${g.n > 1 ? ' #' + (k + 1) : ''} was hit by debris at ${Math.round(st.alt)} km and shattered into ${frag} fragments.`, 'bad');
  emit('toast', { msg: `💥 ${g.name} destroyed in a collision — ${frag} new pieces of debris`, kind: 'bad' });
}
export function deorbit(g) {
  const pr = opt('prop', g.design.prop); const st = groupState(g, G.s.time);
  if (g.deorbit) return { error: 'Already de-orbiting.' };
  if (!pr.deorbit) return { error: g.design.mitig && g.design.mitig.includes('mt_sail') ? 'No thrusters — the drag sail opens automatically at end of life.' : 'No propulsion: it will stay up until drag brings it down.' };
  if (pr.deorbit === 1 && st.alt > 520) return { error: 'Cold gas can only de-orbit from below ~520 km.' };
  const days = pr.deorbit === 3 ? 2 : pr.deorbit === 2 ? Math.round(20 + (st.alt - 300) / 20) : 40;
  g.deorbit = { t: G.s.time, real: Date.now(), alt: st.alt, days };
  logEv(`↘ ${g.name}: de-orbit burn started. Re-entry in about ${days} days.`); pushUpdate(g); save(true); emit('space');
  return { ok: true, days };
}

// ------------------------------------------------------------------ global registry
function canPublish() { return !isSandbox() && !G.guest; }
async function publishGroup(g) {
  if (!canPublish()) { g.localOnly = true; return; }
  try {
    const body = { name: g.name, cls: g.cls, n: g.n, planes: g.planes, phasing: g.phasing, alt: g.alt, inc: g.inc, raan: g.raan, u0: g.u0, area: g.area, albedo: g.albedo, bstar: g.bstar,
      insert_alt: g.insertAlt, raise_days: g.raiseDays, spread_days: g.spreadDays, life_days: g.life, keep: g.keep, sail: g.sail, panels: g.panels };
    const r = await apiReq('POST', '/satellites', body);
    g.gid = r.id; if (r.created) g.launchRealServer = new Date(r.created).getTime(); save();
  } catch (e) { g.pendingPublish = true; console.warn('satellite publish failed', e); }
}
async function pushUpdate(g) {
  if (!canPublish() || !g.gid) return;
  try { await apiReq('POST', `/satellites/${g.gid}`, { gone: g.reentered ? 'all' : g.gone, deorbit_alt: g.deorbit ? g.deorbit.alt : null, deorbit_days: g.deorbit ? g.deorbit.days : null }); }
  catch (e) { g.pendingUpdate = true; console.warn(e); }
}
// retry anything that failed while offline
export async function flushPending() {
  const s = G.s && G.s.space; if (!s || !canPublish()) return;
  for (const g of s.groups) {
    if (g.pendingPublish && !g.gid && !g.reentered) { g.pendingPublish = false; await publishGroup(g); }
    else if (g.pendingUpdate && g.gid) { g.pendingUpdate = false; await pushUpdate(g); }
  }
}

// ------------------------------------------------------------------ space telescope
export function telescopes() { const s = sp(); return s ? s.groups.filter((g) => g.camera && g.optic && !g.reentered && !g.failed.includes(0) && !g.gone.includes(0)) : []; }
export function downlinkLeft(g) {
  const s = sp(); const day = Math.floor(G.s.time / DAY); if (s.down.day !== day) s.down = { day, used: {} };
  return Math.max(0, g.ev.mbDay * 1e6 - (s.down.used[g.id] || 0));
}
export function useDownlink(g, bytes) { const s = sp(); downlinkLeft(g); s.down.used[g.id] = (s.down.used[g.id] || 0) + bytes; }
// Where can it point right now? Sun/Moon/Earth-limb avoidance
export function pointingCheck(g, ra, dec, ms) {
  const sun = A.sunRaDec(ms), moon = A.moonRaDec(ms);
  const sSep = A.sep(ra, dec, sun.ra, sun.dec), mSep = A.sep(ra, dec, moon.ra, moon.dec);
  const avoid = BUS[g.design.bus].tier >= 5 ? 50 : 40;
  if (sSep < avoid) return { error: `Too close to the Sun (${sSep.toFixed(0)}°; the baffle needs ${avoid}°).` };
  if (mSep < 8) return { error: `Too close to the Moon (${mSep.toFixed(1)}°).` };
  return { ok: true, sSep, mSep };
}
// Is the target hidden by the Earth from the satellite at ms? (+ the time until it rises)
export function earthBlocked(g, ra, dec, ms) {
  const st = groupState(g, ms); const p = satECI(g, 0, ms, st, [0, 0, 0]); const r = Math.hypot(p[0], p[1], p[2]);
  const v = radec2vec(ra, dec); const cosZ = -(p[0] * v[0] + p[1] * v[1] + p[2] * v[2]) / r; // cos of angle between target and nadir
  const limb = Math.asin(Math.min(1, (RE + 120) / r)); // angular radius of Earth + atmosphere
  return Math.acos(Math.max(-1, Math.min(1, cosZ))) < limb + 10 * D2R;
}
function inSAA(g, ms) { const p = subPoint(g, 0, ms); return p.alt < 1500 && p.lat > -50 && p.lat < 0 && p.lon > -90 && p.lon < 40; }
// Build a render recipe for an exposure taken by a space telescope
export function spaceRecipe(g, params, frameT0, rng) {
  const cam = { ...GEAR[g.camera] }; const so = SAT_OPTIC[g.optic]; const ev = g.ev;
  const ageY = Math.max(0, (frameT0 - g.launchSim) / DAY / 365.25);
  cam.hot = (cam.hot || 0.0005) * (1 + ageY * 4); // radiation damage: hot pixels accumulate
  const sens = sensorAt(cam, params.gain);
  const pt = ev.pointing; const gauss = () => { let u = 0; for (let i = 0; i < 6; i++) u += rng(); return (u - 3) * 1.414; };
  // initial pointing error, then drift + jitter random walk during the exposure
  const errE = gauss() * pt.acc / 1.4, errN = gauss() * pt.acc / 1.4;
  const dith = params.dither ? [gauss() * params.dither, gauss() * params.dither] : [0, 0];
  const c0 = A.offsetPA(params.ra, params.dec, Math.hypot(errE + dith[0], errN + dith[1]) / 3600, Math.atan2(errE + dith[0], errN + dith[1]) * R2D);
  const steps = 24, th = rng() * 2 * Math.PI, path = []; let rwE = 0, rwN = 0;
  for (let i = 0; i < steps; i++) { const tau = (params.exp * i) / (steps - 1); rwE += gauss() * pt.jitter * 0.3; rwN += gauss() * pt.jitter * 0.3; path.push([Math.cos(th) * pt.drift * tau + rwE, Math.sin(th) * pt.drift * tau + rwN, 0]); }
  const saa = inSAA(g, frameT0);
  const st = groupState(g, frameT0); const pos = satECI(g, 0, frameT0, st, [0, 0, 0]); const lit = litFrac(pos, sunVec(frameT0)) > 0.5;
  const sun = A.sunRaDec(frameT0), moon = A.moonRaDec(frameT0), mph = A.moonPhase(frameT0);
  // zodiacal light: brighter toward the Sun & the ecliptic; scattered earthshine when sunlit near the limb
  const elat = Math.abs(eclLat(params.ra, params.dec)), sSep = A.sep(params.ra, params.dec, sun.ra, sun.dec);
  const zodi = 23.3 - 1.1 * Math.exp(-elat / 25) - 0.9 * Math.exp(-(sSep - 40) / 35);
  const filt = params.filter ? GEAR[params.filter] : null;
  const r = {
    id: params.id, type: params.type, t0: frameT0, exp: params.exp, ra: c0.ra, dec: c0.dec, rot: params.rot || 0, path, jitter: pt.jitter,
    cam, camSerial: g.camSerial, dustSeed: g.dustSeed, gain: params.gain, offset: cam.offset, bin: params.bin || 1,
    sensor: { ...sens, offsetADU: 0 }, sensorTemp: ev.temp + (lit ? 4 : -4),
    opt: { id: so.id, type: so.type === 'lens' ? 'lens' : 'rc', focal: so.focal, D: so.D, obstruction: so.obstruction, vig: so.vig, ab: so.ab, edgeAb: so.edgeAb, ca: so.ca, spikes: so.spikes, blades: 0 },
    filter: filt ? { id: filt.id, cont: filt.cont, skyCont: filt.skyCont, ha: filt.ha, oiii: filt.oiii, sii: filt.sii } : null,
    focusDelta: (ev.temp > 0 ? 6 : 2) * gauss(), capOn: params.type === 'dark' || params.type === 'bias', bahtinov: false,
    env: { lat: 0, lon: 0, loc: { ...LOC.orbit, sqm: zodi }, sunAlt: -90, sunAz: 0, moonAlt: -90, moonAz: 0, moonRa: moon.ra, moonDec: moon.dec, moonPhase: mph.phaseAngle, moonIllum: mph.illum,
      clouds: 0, transp: 1, seeing: 0, temp: ev.temp, dewPoint: -100, hum: 0, wind: 0, cloudSeed: 1, cloudDrift: 0, windDir: 0, dew: 0, smudge: 0, kp: 0, aurora: null },
    flatSrc: params.type === 'flat' ? 'panel' : 'sky', panelLevel: 1, roi: null, quality: params.quality, seed: hashStr(params.id + 'sp'),
    target: params.target || '', label: params.label || '', bodies: params.bodies || [], adc: false,
    space: { cosmic: saa ? 30 : 1.2, saa, sat: g.name },
  };
  return r;
}
function eclLat(ra, dec) { const e = 23.439 * D2R, a = ra * D2R, d = dec * D2R; return Math.asin(Math.sin(d) * Math.cos(e) - Math.cos(d) * Math.sin(e) * Math.sin(a)) * R2D; }
export function satTime(g) { return Math.max(G.s.time, g.clock || 0); }
export function advanceSatTime(g, ms) { g.clock = ms; }
// when (from t) does the target next clear the Earth's limb? (null if never within an orbit)
export function nextVisible(g, ra, dec, t, needSec) {
  const P = periodMin(groupAlt(g, t)) * 60000;
  for (let dt = 0; dt < P * 1.5; dt += 20000) {
    const a = t + dt; if (earthBlocked(g, ra, dec, a)) continue;
    let okAll = true; for (let s = 0; s <= needSec * 1000; s += Math.max(20000, needSec * 100)) if (earthBlocked(g, ra, dec, a + s)) { okAll = false; break; }
    if (okAll) return a;
  }
  return null;
}
export function visWindowMin(g, ra, dec, t) { const P = periodMin(groupAlt(g, t)); let vis = 0; for (let i = 0; i < 90; i++) if (!earthBlocked(g, ra, dec, t + (i / 90) * P * 60000)) vis++; return (vis / 90) * P; }

// Expected daily economics of the fleet right now (no random events)
export function economy() {
  const s = sp(); const out = { revenue: 0, ops: 0, net: 0, services: [] }; if (!s) return out;
  const svc = {};
  for (const g of s.groups) {
    if (g.reentered || g.kind === 'debris') continue;
    const st = groupState(g, G.s.time); if (st.gone) continue;
    const working = g.n - g.gone.length - g.failed.filter((k) => !g.gone.includes(k)).length;
    out.ops += working * BUS[g.design.bus].ops;
    if (g.deorbit || st.spread < 1 || (g.insertAlt < g.alt && st.age < g.raiseDays)) continue;
    for (const cid of g.design.commercial || []) { const c = COMMERCIAL.find((x) => x.id === cid); const v = (svc[cid] = svc[cid] || { c, sats: 0, rev: 0 }); v.sats += working; v.rev += working * c.revenue(BUS[g.design.bus].k); }
  }
  for (const v of Object.values(svc)) { const cover = 1 - Math.exp(-v.sats / v.c.cover); const r = Math.min(v.c.cap, v.rev * cover); out.revenue += r; out.services.push({ name: v.c.name, sats: v.sats, cover, revenue: r, capped: v.rev * cover > v.c.cap }); }
  out.net = out.revenue - out.ops; return out;
}
// Satellites per operator in the shared sky (for the leaderboard)
export function operators() {
  const m = new Map();
  for (const g of allGroups()) { const who = g.mine ? 'You' : g.owner; const e = m.get(who) || { who, sats: 0, debris: 0, mine: !!g.mine }; const n = g.n - (g.gone ? g.gone.length : 0); if (g.kind === 'debris') e.debris += n; else e.sats += n; m.set(who, e); }
  return [...m.values()].sort((a, b) => b.sats + b.debris - a.sats - a.debris);
}
