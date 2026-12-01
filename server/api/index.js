// StarShare global API — players post their final images, everyone can browse, like, comment and
// buy prints (paid in in-game money, credited to the author). Postgres via Neon's serverless driver.
import { neon } from '@neondatabase/serverless';
import crypto from 'node:crypto';

const sql = neon(process.env.DATABASE_URL);
let migrated = null;
function migrate() {
  return (migrated ||= (async () => {
    await sql`create extension if not exists pgcrypto`;
    await sql`create table if not exists players (id uuid primary key default gen_random_uuid(), name text not null, token_hash text unique not null, ip_hash text, created timestamptz default now())`;
    await sql`create table if not exists posts (id uuid primary key default gen_random_uuid(), player_id uuid references players(id) on delete cascade, title text not null, target text, image bytea not null, thumb bytea not null, score int, meta jsonb, likes int default 0, comments int default 0, prints int default 0, reports int default 0, hidden boolean default false, created timestamptz default now())`;
    await sql`create index if not exists posts_created on posts (created desc)`;
    await sql`create table if not exists likes (post_id uuid references posts(id) on delete cascade, player_id uuid references players(id) on delete cascade, created timestamptz default now(), primary key (post_id, player_id))`;
    await sql`create table if not exists comments (id bigserial primary key, post_id uuid references posts(id) on delete cascade, player_id uuid references players(id) on delete cascade, text text not null, created timestamptz default now())`;
    await sql`create table if not exists prints (id bigserial primary key, post_id uuid references posts(id) on delete cascade, buyer_id uuid references players(id) on delete cascade, size text not null, price int not null, created timestamptz default now(), unique (post_id, buyer_id, size))`;
    await sql`create table if not exists reports (post_id uuid references posts(id) on delete cascade, player_id uuid references players(id) on delete cascade, primary key (post_id, player_id))`;
    await sql`create table if not exists like_credits (post_id uuid references posts(id) on delete cascade, player_id uuid references players(id) on delete cascade, primary key (post_id, player_id))`;
    await sql`create table if not exists ledger (id bigserial primary key, player_id uuid references players(id) on delete cascade, amount int not null, reason text, claimed boolean default false, created timestamptz default now())`;
    // satellites launched by players: one row per launch group (a constellation batch or a debris cloud).
    // Kept non-fatal so a problem here can never take down the image routes.
    try { await sql`create table if not exists satellites (id uuid primary key default gen_random_uuid(), player_id uuid references players(id) on delete cascade, name text not null, cls text not null, n int not null, planes int default 1, phasing int default 1, alt real not null, inc real not null, raan real not null, u0 real not null, area real not null, albedo real not null, bstar real default 1, insert_alt real, raise_days real default 0, spread_days real default 1, life_days real default 1000, keep real default 0, sail boolean default false, panels real default 0, gone jsonb default '[]'::jsonb, deorbit_real timestamptz, deorbit_alt real, deorbit_days real, created timestamptz default now(), expires timestamptz not null)`;
    await sql`create index if not exists satellites_expires on satellites (expires)`; } catch (e) { console.error('satellites migration', e); }
    // 0.6: debris removal by any player, for the cleanest-operator leaderboard
    try { await sql`create table if not exists sat_cleanups (id bigserial primary key, player_id uuid references players(id) on delete cascade, sat_id uuid references satellites(id) on delete cascade, n int not null, created timestamptz default now())`; } catch (e) { console.error('cleanups migration', e); }
  })().catch((e) => { migrated = null; throw e; }));
}

const PRINT_SIZES = { '8x10': 40, '16x20': 90, '24x36': 180 };
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
class HttpError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const bad = (msg, code = 400) => { throw new HttpError(code, msg); };

function ipHash(req) { return sha((String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown') + ':fl'); }
async function auth(req) {
  const h = String(req.headers.authorization || ''); const tok = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!tok) bad('Not signed in', 401);
  const rows = await sql`select id, name from players where token_hash = ${sha(tok)}`;
  if (!rows.length) bad('Unknown player', 401);
  return rows[0];
}
function jpeg(b64, max, what) {
  const m = /^data:image\/jpeg;base64,(.+)$/.exec(String(b64 || '')); if (!m) bad(`${what} must be a JPEG`);
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > max) bad(`${what} too large`); if (!(buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)) bad(`${what} is not a JPEG`);
  return buf;
}
const postRow = (p) => ({ id: p.id, title: p.title, target: p.target, author: p.author, authorId: p.player_id, score: p.score, meta: p.meta, likes: p.likes, comments: p.comments, prints: p.prints, created: p.created, liked: !!p.liked });

async function route(req, res, path) {
  const method = req.method;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  // --- images (cacheable) ---
  let m;
  if (method === 'GET' && (m = /^\/(image|thumb)\/([0-9a-f-]{36})$/.exec(path))) {
    const rows = m[1] === 'image' ? await sql`select image as b from posts where id = ${m[2]} and not hidden` : await sql`select thumb as b from posts where id = ${m[2]} and not hidden`;
    if (!rows.length) bad('Not found', 404);
    res.setHeader('Content-Type', 'image/jpeg'); res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    const v = rows[0].b; const buf = typeof v === 'string' ? Buffer.from(v.replace(/^\\x/, ''), 'hex') : Buffer.from(v);
    return res.status(200).send(buf);
  }
  if (method === 'GET' && path === '/health') return { ok: true };
  if (method === 'POST' && path === '/register') {
    const name = clean(body.name, 24) || 'Observer'; const ip = ipHash(req);
    const recent = await sql`select count(*)::int as n from players where ip_hash = ${ip} and created > now() - interval '1 hour'`;
    if (recent[0].n >= 5) bad('Too many new players from this network — try again later', 429);
    const token = crypto.randomBytes(32).toString('base64url');
    const rows = await sql`insert into players (name, token_hash, ip_hash) values (${name}, ${sha(token)}, ${ip}) returning id, name`;
    return { id: rows[0].id, name: rows[0].name, token };
  }
  if (method === 'GET' && path === '/posts') {
    const q = req.query || {}; const sort = q.sort === 'top' ? 'top' : 'new'; const limit = Math.min(48, Math.max(1, +q.limit || 24)); const before = q.before ? new Date(q.before) : null;
    let me = null; try { me = req.headers.authorization ? await auth(req) : null; } catch { me = null; }
    const mid = me ? me.id : '00000000-0000-0000-0000-000000000000';
    const rows = sort === 'top'
      ? await sql`select p.id, p.title, p.target, p.player_id, p.score, p.meta, p.likes, p.comments, p.prints, p.created, pl.name as author, exists(select 1 from likes l where l.post_id = p.id and l.player_id = ${mid}) as liked from posts p join players pl on pl.id = p.player_id where not p.hidden and p.created > now() - interval '30 days' order by p.likes desc, p.created desc limit ${limit}`
      : await sql`select p.id, p.title, p.target, p.player_id, p.score, p.meta, p.likes, p.comments, p.prints, p.created, pl.name as author, exists(select 1 from likes l where l.post_id = p.id and l.player_id = ${mid}) as liked from posts p join players pl on pl.id = p.player_id where not p.hidden and (${before}::timestamptz is null or p.created < ${before}) order by p.created desc limit ${limit}`;
    return { posts: rows.map(postRow) };
  }
  if (method === 'POST' && path === '/posts') {
    const me = await auth(req);
    const n = await sql`select count(*)::int as n from posts where player_id = ${me.id} and created > now() - interval '1 day'`;
    if (n[0].n >= 12) bad('Daily posting limit reached (12)', 429);
    const image = jpeg(body.image, 1_600_000, 'Image'), thumb = jpeg(body.thumb, 120_000, 'Thumbnail');
    const meta = body.meta && typeof body.meta === 'object' ? JSON.parse(JSON.stringify(body.meta).slice(0, 4000)) : {};
    const rows = await sql`insert into posts (player_id, title, target, image, thumb, score, meta) values (${me.id}, ${clean(body.title, 80) || 'Untitled'}, ${clean(body.target, 60)}, ${image}, ${thumb}, ${Math.max(0, Math.min(100, +body.score || 0))}, ${meta}) returning id, created`;
    return { id: rows[0].id, created: rows[0].created };
  }
  if ((m = /^\/posts\/([0-9a-f-]{36})(?:\/(like|comment|print|report|delete))?$/.exec(path))) {
    const id = m[1], action = m[2];
    if (method === 'GET' && !action) {
      let me = null; try { me = req.headers.authorization ? await auth(req) : null; } catch { me = null; }
      const mid = me ? me.id : '00000000-0000-0000-0000-000000000000';
      const p = await sql`select p.id, p.title, p.target, p.player_id, p.score, p.meta, p.likes, p.comments, p.prints, p.created, pl.name as author, exists(select 1 from likes l where l.post_id = p.id and l.player_id = ${mid}) as liked from posts p join players pl on pl.id = p.player_id where p.id = ${id} and not p.hidden`;
      if (!p.length) bad('Not found', 404);
      const c = await sql`select c.id, c.text, c.created, pl.name as author from comments c join players pl on pl.id = c.player_id where c.post_id = ${id} order by c.created asc limit 200`;
      const bought = me ? await sql`select size from prints where post_id = ${id} and buyer_id = ${me.id}` : [];
      return { post: postRow(p[0]), comments: c, bought: bought.map((b) => b.size), printSizes: PRINT_SIZES };
    }
    if (method !== 'POST') bad('Method not allowed', 405);
    const me = await auth(req);
    const post = await sql`select id, player_id, title from posts where id = ${id} and not hidden`;
    if (!post.length) bad('Not found', 404);
    const author = post[0].player_id;
    if (action === 'like') {
      const own = author === me.id;
      const ins = await sql`insert into likes (post_id, player_id) values (${id}, ${me.id}) on conflict do nothing returning post_id`;
      if (ins.length) {
        await sql`update posts set likes = likes + 1 where id = ${id}`;
        // pay the author once per liker (un-liking and re-liking doesn't farm money)
        const first = own ? [] : await sql`insert into like_credits (post_id, player_id) values (${id}, ${me.id}) on conflict do nothing returning post_id`;
        if (first.length) await sql`insert into ledger (player_id, amount, reason) values (${author}, 3, ${'Like on “' + post[0].title + '”'})`;
        return { liked: true };
      }
      await sql`delete from likes where post_id = ${id} and player_id = ${me.id}`;
      await sql`update posts set likes = greatest(0, likes - 1) where id = ${id}`;
      return { liked: false };
    }
    if (action === 'comment') {
      const text = clean(body.text, 280); if (!text) bad('Empty comment');
      const n = await sql`select count(*)::int as n from comments where player_id = ${me.id} and created > now() - interval '1 hour'`;
      if (n[0].n >= 40) bad('Slow down a little', 429);
      const rows = await sql`insert into comments (post_id, player_id, text) values (${id}, ${me.id}, ${text}) returning id, created`;
      await sql`update posts set comments = comments + 1 where id = ${id}`;
      return { id: rows[0].id, created: rows[0].created, text, author: me.name };
    }
    if (action === 'print') {
      const size = String(body.size); const price = PRINT_SIZES[size]; if (!price) bad('Unknown print size');
      if (author === me.id) bad('You can’t buy prints of your own image');
      const ins = await sql`insert into prints (post_id, buyer_id, size, price) values (${id}, ${me.id}, ${size}, ${price}) on conflict do nothing returning id`;
      if (!ins.length) bad('You already own this print');
      await sql`update posts set prints = prints + 1 where id = ${id}`;
      await sql`insert into ledger (player_id, amount, reason) values (${author}, ${Math.round(price * 0.6)}, ${size + ' print of “' + post[0].title + '” sold'})`;
      return { ok: true, price };
    }
    if (action === 'delete') {
      if (author !== me.id) bad('Only the author can delete a post', 403);
      await sql`delete from posts where id = ${id}`;
      return { ok: true };
    }
    if (action === 'report') {
      const ins = await sql`insert into reports (post_id, player_id) values (${id}, ${me.id}) on conflict do nothing returning post_id`;
      if (ins.length) await sql`update posts set reports = reports + 1, hidden = (reports + 1 >= 3) where id = ${id}`;
      return { ok: true };
    }
  }
  // --- satellites: everyone's launches orbit in everyone's sky ---
  if (method === 'GET' && path === '/satellites') {
    const rows = await sql`select s.id, s.player_id, pl.name as author, s.name, s.cls, s.n, s.planes, s.phasing, s.alt, s.inc, s.raan, s.u0, s.area, s.albedo, s.bstar, s.insert_alt, s.raise_days, s.spread_days, s.life_days, s.keep, s.sail, s.panels, s.gone, s.deorbit_real, s.deorbit_alt, s.deorbit_days, s.created from satellites s join players pl on pl.id = s.player_id where s.expires > now() order by s.created desc limit 3000`;
    res.setHeader('Cache-Control', 'public, max-age=60');
    return { satellites: rows, now: new Date().toISOString() };
  }
  if (method === 'POST' && path === '/satellites') {
    const me = await auth(req);
    const num = (v, lo, hi, d) => { const x = Number(v); return Number.isFinite(x) ? Math.max(lo, Math.min(hi, x)) : d; };
    const cls = ['cube', 'small', 'medium', 'large', 'flagship', 'debris'].includes(body.cls) ? body.cls : 'cube';
    const n = Math.round(num(body.n, 1, 400, 1));
    const active = await sql`select coalesce(sum(n - jsonb_array_length(gone)), 0)::int as n, (count(*) filter (where created > now() - interval '1 day'))::int as today from satellites where player_id = ${me.id} and expires > now()`;
    if (active[0].n + n > 3000) bad('Traffic control: at most 3000 satellites per operator', 429);
    if (active[0].today >= 30) bad('Range safety: at most 30 launches per day', 429);
    const alt = num(body.alt, 150, 36000, 550), life = num(body.life_days, 1, 1e7, 1000), bstar = num(body.bstar, 0.1, 20, 1);
    // one simulated day per real hour; long-lived orbits stay up for a (real) year at most
    const natural = alt > 2000 ? 1e7 : (1.2 * 365.25 * Math.exp((alt - 400) / 58)) / bstar;
    const hours = Math.min(24 * 365, Math.max(6, Math.min(1e7, (body.keep ? life * num(body.keep, 0, 1, 0) : 0) + natural)));
    const rows = await sql`insert into satellites (player_id, name, cls, n, planes, phasing, alt, inc, raan, u0, area, albedo, bstar, insert_alt, raise_days, spread_days, life_days, keep, sail, panels, expires)
      values (${me.id}, ${clean(body.name, 40) || 'Satellite'}, ${cls}, ${n}, ${Math.round(num(body.planes, 1, 400, 1))}, ${Math.round(num(body.phasing, 0, 400, 1))}, ${alt}, ${num(body.inc, 0, 180, 53)}, ${num(body.raan, 0, 360, 0)}, ${num(body.u0, -1e6, 1e6, 0)},
        ${num(body.area, 0.001, 400, 0.1)}, ${num(body.albedo, 0.01, 1, 0.3)}, ${bstar}, ${num(body.insert_alt, 150, 36000, alt)}, ${num(body.raise_days, 0, 365, 0)}, ${num(body.spread_days, 0.1, 365, 1)}, ${life}, ${num(body.keep, 0, 1, 0)}, ${!!body.sail}, ${num(body.panels, 0, 3, 0)},
        now() + make_interval(hours => ${Math.round(hours)}))
      returning id, created`;
    return { id: rows[0].id, created: rows[0].created };
  }
  if (method === 'GET' && path === '/satellites/leaderboard') {
    // per operator: what's up now, what they launched in total, how many groups they de-orbited and how much debris they cleaned up
    const rows = await sql`select pl.name,
        (coalesce(sum(s.n - jsonb_array_length(s.gone)) filter (where s.expires > now() and s.cls <> 'debris'), 0))::int as in_orbit,
        (coalesce(sum(s.n - jsonb_array_length(s.gone)) filter (where s.expires > now() and s.cls = 'debris'), 0))::int as debris,
        (coalesce(sum(s.n) filter (where s.cls <> 'debris'), 0))::int as launched,
        (count(*) filter (where s.deorbit_real is not null))::int as deorbited,
        (coalesce(sum(s.n * s.area * s.albedo) filter (where s.expires > now() and s.cls <> 'debris'), 0) / nullif(sum(s.n) filter (where s.expires > now() and s.cls <> 'debris'), 0))::real as area_albedo,
        (select coalesce(sum(c.n), 0)::int from sat_cleanups c where c.player_id = pl.id) as removed
      from players pl left join satellites s on s.player_id = pl.id and s.created > now() - interval '120 days'
      where s.id is not null or exists (select 1 from sat_cleanups c where c.player_id = pl.id)
      group by pl.id, pl.name order by in_orbit desc limit 100`;
    res.setHeader('Cache-Control', 'public, max-age=120');
    return { players: rows };
  }
  if ((m = /^\/satellites\/([0-9a-f-]{36})\/cleanup$/.exec(path)) && method === 'POST') {
    // anyone may drag someone else's debris down (it only ever removes fragments)
    const me = await auth(req);
    const row = await sql`select id, n, cls, gone from satellites where id = ${m[1]} and expires > now()`;
    if (!row.length) bad('Not found', 404);
    if (row[0].cls !== 'debris') bad('Only debris can be removed', 403);
    const add = Array.isArray(body.gone) ? body.gone.map((x) => Math.round(Number(x))).filter((x) => x >= 0 && x < row[0].n) : [];
    const before = new Set(row[0].gone || []); const merged = [...new Set([...before, ...add])].slice(0, 400);
    const fresh = merged.length - before.size; if (fresh <= 0) return { ok: true, removed: 0 };
    await sql`update satellites set gone = ${JSON.stringify(merged)}::jsonb, expires = case when ${merged.length} >= n then now() else expires end where id = ${m[1]}`;
    await sql`insert into sat_cleanups (player_id, sat_id, n) values (${me.id}, ${m[1]}, ${fresh})`;
    return { ok: true, removed: fresh };
  }
  if ((m = /^\/satellites\/([0-9a-f-]{36})$/.exec(path)) && method === 'POST') {
    const me = await auth(req);
    const row = await sql`select id, player_id, n, alt from satellites where id = ${m[1]}`;
    if (!row.length) bad('Not found', 404);
    if (row[0].player_id !== me.id) bad('Not your satellite', 403);
    if (body.gone === 'all') { await sql`update satellites set expires = now() where id = ${m[1]}`; return { ok: true }; }
    const gone = Array.isArray(body.gone) ? [...new Set(body.gone.map((x) => Math.round(Number(x))).filter((x) => x >= 0 && x < row[0].n))].slice(0, 400) : null;
    if (gone) await sql`update satellites set gone = ${JSON.stringify(gone)}::jsonb where id = ${m[1]}`;
    if (body.deorbit_days) {
      const days = Number(body.deorbit_days) || 10, dalt = Number(body.deorbit_alt) || row[0].alt;
      await sql`update satellites set deorbit_real = coalesce(deorbit_real, now()), deorbit_alt = ${dalt}, deorbit_days = ${days}, expires = least(expires, now() + make_interval(hours => ${Math.ceil(days) + 1})) where id = ${m[1]}`;
    }
    return { ok: true };
  }
  if (method === 'GET' && path === '/me') {
    const me = await auth(req);
    const u = await sql`select coalesce(sum(amount), 0)::int as total from ledger where player_id = ${me.id} and not claimed`;
    const recent = await sql`select amount, reason, created from ledger where player_id = ${me.id} and not claimed order by created desc limit 20`;
    const posts = await sql`select count(*)::int as n, coalesce(sum(likes), 0)::int as likes from posts where player_id = ${me.id}`;
    return { id: me.id, name: me.name, unclaimed: u[0].total, recent, posts: posts[0].n, likes: posts[0].likes };
  }
  if (method === 'POST' && path === '/claim') {
    const me = await auth(req);
    const rows = await sql`update ledger set claimed = true where player_id = ${me.id} and not claimed returning amount, reason`;
    return { amount: rows.reduce((a, r) => a + r.amount, 0), items: rows };
  }
  if (method === 'POST' && path === '/rename') {
    const me = await auth(req); const name = clean(body.name, 24); if (!name) bad('Empty name');
    await sql`update players set name = ${name} where id = ${me.id}`; return { name };
  }
  bad('Not found', 404);
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  const path = (String(req.url || '').split('?')[0].replace(/^\/api/, '') || '/').replace(/\/+$/, '') || '/';
  try {
    await migrate();
    const out = await route(req, res, path);
    if (out !== undefined && !res.headersSent) res.status(200).json(out);
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.code).json({ error: e.message });
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
}
