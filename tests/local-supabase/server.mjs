// Test only. A small stand-in for Supabase on top of a REAL PostgreSQL database, so the project's
// own tables, triggers, functions, grants and row-level security rules are what is being tested.
// Supports the parts of the API the app uses: auth, rest, rpc, storage and realtime.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { WebSocketServer } from 'ws';

pg.types.setTypeParser(20, Number);
const SECRET = 'local-test-secret';
const b64 = (v) => Buffer.from(v).toString('base64url');
const q = (id) => '"' + id.replace(/"/g, '""') + '"';
export const pgConfig = (database) => ({ host: '/var/run/postgresql', user: process.env.PGUSER ?? os.userInfo().username, ...(process.env.PGHOST ? { host: process.env.PGHOST, password: process.env.PGPASSWORD } : {}), database });

export function signJwt(claims, ttl = 3600) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64(JSON.stringify({ aud: 'authenticated', iat: now, exp: now + ttl, ...claims }));
  return `${head}.${body}.${crypto.createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url')}`;
}
function readJwt(token) {
  const [h, b, s] = (token ?? '').split('.');
  if (!s || crypto.createHmac('sha256', SECRET).update(`${h}.${b}`).digest('base64url') !== s) return null;
  const c = JSON.parse(Buffer.from(b, 'base64url'));
  return c.exp * 1000 > Date.now() ? c : null;
}
export const ANON_KEY = signJwt({ role: 'anon', aud: 'anon' }, 1e8);
export const SERVICE_KEY = signJwt({ role: 'service_role' }, 1e8);

export async function createDatabase(name, migrationsDir, { before = [], skip = [] } = {}) {
  const admin = new pg.Client(pgConfig('postgres')); await admin.connect();
  await admin.query(`drop database if exists ${q(name)} with (force)`); await admin.query(`create database ${q(name)}`); await admin.end();
  const db = new pg.Client(pgConfig(name)); await db.connect();
  await db.query(fs.readFileSync(new URL('./bootstrap.sql', import.meta.url), 'utf8'));
  for (const sql of before) await db.query(sql);
  for (const f of fs.readdirSync(migrationsDir).filter((x) => x.endsWith('.sql') && !skip.includes(x)).sort()) {
    try { await db.query(fs.readFileSync(path.join(migrationsDir, f), 'utf8')); }
    catch (e) { await db.end(); throw new Error(`Migration ${f} failed: ${e.message} (at ${e.position ?? '?'}) ${e.where ?? ''}`); }
  }
  // Live updates: tell the server which row changed; it then reads that row as each subscriber
  await db.query(`create function public.__rt() returns trigger language plpgsql security definer set search_path='' as $f$
    declare r jsonb := to_jsonb(case when tg_op='DELETE' then old else new end); begin
    perform pg_notify('rt', json_build_object('schema',tg_table_schema,'table',tg_table_name,'type',tg_op,'id',r->>'id')::text); return null; end $f$`);
  const { rows } = await db.query(`select schemaname s, tablename t from pg_publication_tables where pubname='supabase_realtime'`);
  for (const r of rows) await db.query(`create trigger zz_rt after insert or update or delete on ${q(r.s)}.${q(r.t)} for each row execute function public.__rt()`);
  await db.end();
}

// ---- query building (the subset of PostgREST the app uses) ----
function splitTop(s, sep = ',') {
  const out = []; let d = 0, cur = '', quoted = false;
  for (const ch of s) {
    if (ch === '"') quoted = !quoted;
    if (!quoted && ch === '(') d++; if (!quoted && ch === ')') d--;
    if (ch === sep && !d && !quoted) { out.push(cur); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur); return out.map((x) => x.trim());
}
class Bad extends Error { constructor(status, body) { super(body.message); this.status = status; this.body = body; } }

async function fks(c) {
  return (c.__fks ??= (await c.query(`select con.conname name, a.relname child, b.relname parent,
    (select array_agg(attname::text order by k.o) from unnest(con.conkey) with ordinality k(n,o) join pg_attribute on attrelid=con.conrelid and attnum=k.n) ccols,
    (select array_agg(attname::text order by k.o) from unnest(con.confkey) with ordinality k(n,o) join pg_attribute on attrelid=con.confrelid and attnum=k.n) pcols
    from pg_constraint con join pg_class a on a.oid=con.conrelid join pg_class b on b.oid=con.confrelid
    where contype='f' and a.relnamespace='public'::regnamespace and b.relnamespace='public'::regnamespace`)).rows);
}
async function selectList(c, table, alias, select, joins) {
  const cols = [];
  for (const part of splitTop(select || '*')) {
    const m = part.match(/^(?:([\w]+):)?([\w]+)((?:![\w]+)*)\((.*)\)$/s);
    if (m) {
      const [, as, rel, hints, inner] = m; const hs = hints.split('!').filter(Boolean); const hint = hs.find((h) => h !== 'inner' && h !== 'left');
      const found = (await fks(c)).filter((f) => (f.child === table && f.parent === rel) || (f.parent === table && f.child === rel) || (f.child === table && f.name === rel))
        .filter((f) => !hint || f.name === hint || f.ccols.includes(hint));
      if (found.length !== 1) throw new Bad(found.length ? 300 : 400, { code: found.length ? 'PGRST201' : 'PGRST200', message: `Could not embed ${rel} in ${table} (${found.length} relationships)` });
      const f = found[0]; const one = f.child === table; const other = one ? f.parent : f.child; const a2 = `${alias}_${cols.length}`;
      const on = f.ccols.map((cc, i) => (one ? `${a2}.${q(f.pcols[i])} = ${alias}.${q(cc)}` : `${a2}.${q(cc)} = ${alias}.${q(f.pcols[i])}`)).join(' and ');
      const sub = await selectList(c, other, a2, inner, joins);
      const body = `select ${sub} from public.${q(other)} ${a2} where ${on}`;
      cols.push(one ? `(select row_to_json(x) from (${body} limit 1) x) as ${q(as ?? rel)}` : `(select coalesce(json_agg(x),'[]') from (${body}) x) as ${q(as ?? rel)}`);
      if (hs.includes('inner')) joins.push(`exists (${body})`);
    } else if (part === '*') cols.push(`${alias}.*`);
    else { const [, as, col, cast] = part.match(/^(?:(\w+):)?(\w+)(?:::(\w+))?$/); cols.push(`${alias}.${q(col)}${cast ? `::${cast}` : ''} as ${q(as ?? col)}`); }
  }
  return cols.join(', ');
}
const OPS = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=', like: 'like', ilike: 'ilike' };
function cond(alias, col, expr, params) {
  let not = ''; if (expr.startsWith('not.')) { not = 'not '; expr = expr.slice(4); }
  const i = expr.indexOf('.'); const op = expr.slice(0, i); const val = expr.slice(i + 1); const c = `${alias}.${q(col)}`;
  if (op === 'is') { if (!/^(null|true|false)$/.test(val)) throw new Bad(400, { message: 'bad is' }); return `${not}(${c} is ${val})`; }
  if (op === 'in') { params.push(splitTop(val.slice(1, -1)).map((v) => v.replace(/^"|"$/g, ''))); return `${not}(${c} = any($${params.length}))`; }
  if (!OPS[op]) throw new Bad(400, { message: `operator ${op}` });
  params.push(op.includes('like') ? val.replace(/\*/g, '%') : val); return `${not}(${c} ${OPS[op]} $${params.length})`;
}
function logic(alias, kind, inner, params) {
  return '(' + splitTop(inner).map((p) => {
    const g = p.match(/^(and|or)\((.*)\)$/s); if (g) return logic(alias, g[1], g[2], params);
    const i = p.indexOf('.'); return cond(alias, p.slice(0, i), p.slice(i + 1), params);
  }).join(` ${kind} `) + ')';
}
const RESERVED = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'columns', 'apikey']);
function where(alias, sp, params) {
  const w = [];
  for (const [k, v] of sp) { if (k === 'or' || k === 'and') w.push(logic(alias, k, v.slice(1, -1), params)); else if (!RESERVED.has(k) && !k.includes('.')) w.push(cond(alias, k, v, params)); }
  return w;
}
function tail(alias, sp) {
  let s = ''; if (sp.get('order')) s += ' order by ' + sp.get('order').split(',').map((o) => { const [c, ...m] = o.split('.'); return `${alias}.${q(c)} ${m.includes('desc') ? 'desc' : 'asc'}${m.includes('nullsfirst') ? ' nulls first' : m.includes('nullslast') ? ' nulls last' : ''}`; }).join(', ');
  if (sp.get('limit')) s += ` limit ${Number(sp.get('limit'))}`; if (sp.get('offset')) s += ` offset ${Number(sp.get('offset'))}`; return s;
}

export async function startServer({ database, port = 0, functions = {}, storageDir = null, log = false }) {
  const pool = new pg.Pool({ ...pgConfig(database), max: 12 }); pool.on('error', () => {});
  const files = new Map(); const state = { down: false, requests: [], pool, files };
  const sockets = new Set();
  const fkCache = {};

  async function asUser(claims, fn) {
    const c = await pool.connect(); Object.defineProperty(c, '__fks', { get: () => fkCache.v, set: (v) => { fkCache.v = v; }, configurable: true });
    try {
      await fks(c); await c.query('begin');
      await c.query(`select set_config('request.jwt.claims',$1,true)`, [JSON.stringify(claims ?? { role: 'anon' })]);
      await c.query(`set local role ${{ authenticated: 'authenticated', service_role: 'service_role' }[claims?.role] ?? 'anon'}`);
      const r = await fn(c); await c.query('commit'); return r;
    } catch (e) { await c.query('rollback').catch(() => {}); throw e; } finally { c.release(); }
  }
  state.asUser = asUser;
  const session = (u) => {
    const user = { id: u.id, aud: 'authenticated', role: 'authenticated', email: u.email ?? '', is_anonymous: u.is_anonymous, app_metadata: u.raw_app_meta_data ?? {}, user_metadata: u.raw_user_meta_data ?? {}, identities: u.email ? [{ id: u.id, provider: 'email' }] : [], created_at: u.created_at };
    return { access_token: signJwt({ sub: u.id, role: 'authenticated', email: u.email, is_anonymous: u.is_anonymous, app_metadata: u.raw_app_meta_data }), token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: `r.${u.id}`, user };
  };
  const authErr = (status, code, msg) => { throw new Bad(status, { code: status, error_code: code, msg, message: msg }); };

  async function auth(p, sp, body, claims, method) {
    const db = (t, v) => pool.query(t, v).then((r) => r.rows[0]);
    if (p === '/signup') {
      if (!body.email) return session(await db(`insert into auth.users (is_anonymous) values (true) returning *`));
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) authErr(400, 'validation_failed', 'Unable to validate email address: invalid format');
      if (body.password.length < 6) authErr(422, 'weak_password', 'Password should be at least 6 characters.');
      if (await db(`select 1 from auth.users where email=lower($1)`, [body.email])) authErr(422, 'user_already_exists', 'User already registered');
      return session(await db(`insert into auth.users (email,encrypted_password,raw_app_meta_data) values (lower($1),extensions.crypt($2,extensions.gen_salt('bf',4)),'{"provider":"email"}') returning *`, [body.email, body.password]));
    }
    if (p === '/token') {
      if (sp.get('grant_type') === 'refresh_token') { const u = await db(`select * from auth.users where id=$1`, [body.refresh_token?.slice(2)]); if (!u) authErr(400, 'refresh_token_not_found', 'Invalid Refresh Token: Refresh Token Not Found'); return session(u); }
      if (sp.get('grant_type') === 'id_token') {      // tests only: the token is "test:<email>"
        const email = /^test:(.+)$/.exec(body.id_token ?? '')?.[1]; if (!email) authErr(400, 'bad_jwt', 'Bad ID token');
        return session(await db(`select * from auth.users where email=lower($1)`, [email]) ?? await db(`insert into auth.users (email,raw_app_meta_data) values (lower($1), jsonb_build_object('provider',$2::text)) returning *`, [email, body.provider]));
      }
      const u = await db(`select * from auth.users where email=lower($1) and encrypted_password=extensions.crypt($2,encrypted_password)`, [body.email, body.password]);
      if (!u) authErr(400, 'invalid_credentials', 'Invalid login credentials'); return session(u);
    }
    if (p === '/user') { const u = claims?.sub && (await db(`select * from auth.users where id=$1`, [claims.sub])); if (!u) authErr(403, 'user_not_found', 'User from sub claim in JWT does not exist'); return session(u).user; }
    if (p === '/admin/users') {
      if (claims?.role !== 'service_role') authErr(403, 'not_admin', 'User not allowed');
      if (method === 'POST') return session(await db(`insert into auth.users (email, encrypted_password) values (lower($1), extensions.crypt($2, extensions.gen_salt('bf', 4))) returning *`, [body.email, body.password])).user;
      return { aud: 'authenticated', users: (await pool.query('select * from auth.users')).rows.map((u) => session(u).user) };
    }
    if (p.startsWith('/admin/users/')) {
      if (claims?.role !== 'service_role') authErr(403, 'not_admin', 'User not allowed');
      if (method === 'DELETE') { await pool.query(`delete from auth.users where id=$1`, [p.split('/')[3]]); return {}; }
      const u = await db(`select * from auth.users where id=$1`, [p.split('/')[3]]); if (!u) authErr(404, 'user_not_found', 'User not found'); return session(u).user;
    }
    return {};
  }

  async function rest(req, url, body, claims, res) {
    const sp = url.searchParams; const prefer = req.headers.prefer ?? ''; const single = (req.headers.accept ?? '').includes('pgrst.object');
    const name = url.pathname.replace('/rest/v1/', '');
    return asUser(claims, async (c) => {
      const run = (t, v) => c.query(t, v);
      if (name.startsWith('rpc/')) {
        const fn = name.slice(4);
        const { rows: [p] } = await run(`select p.proretset, t.typname, t.typtype, p.proargnames, array(select format_type(x,null) from unnest(p.proargtypes) x) types from pg_proc p join pg_type t on t.oid=p.prorettype where p.pronamespace='public'::regnamespace and p.proname=$1`, [fn]);
        if (!p) throw new Bad(404, { code: 'PGRST202', message: `Could not find the function public.${fn}` });
        const keys = Object.keys(body ?? {});
        const vals = keys.map((k) => { const i = (p.proargnames ?? []).indexOf(k); if (i < 0) throw new Bad(404, { code: 'PGRST202', message: `no parameter ${k} on ${fn}` }); return /json/.test(p.types[i]) ? JSON.stringify(body[k]) : body[k]; });
        const call = `public.${q(fn)}(${keys.map((k, i) => `${q(k)} := $${i + 1}::${p.types[p.proargnames.indexOf(k)]}`).join(', ')})`;
        if (p.typname === 'void') { await run(`select ${call}`, vals); return { status: 204 }; }
        const isRow = p.proretset || p.typtype === 'c' || p.typname === 'record';
        const { rows } = await run(isRow ? `select row_to_json(x) j from ${call} x` : `select to_json(${call}) j`, vals);
        if (!p.proretset) return { status: 200, body: rows[0]?.j ?? null };
        const list = rows.map((r) => r.j); return shape(list, single);
      }
      const params = []; const joins = []; const cols = await selectList(c, name, 't', sp.get('select'), joins);
      if (req.method === 'GET' || req.method === 'HEAD') {
        const w = [...where('t', sp, params), ...joins]; const ws = w.length ? ' where ' + w.join(' and ') : '';
        const { rows } = await run(`select row_to_json(x) j from (select ${cols} from public.${q(name)} t${ws}${tail('t', sp)}) x`, params);
        if (prefer.includes('count=')) { const n = (await run(`select count(*)::int n from public.${q(name)} t${ws}`, params)).rows[0].n; res.setHeader('content-range', `${rows.length ? `0-${rows.length - 1}` : '*'}/${n}`); }
        return req.method === 'HEAD' ? { status: 200 } : shape(rows.map((r) => r.j), single);
      }
      const back = prefer.includes('return=representation'); let sql;
      const pv = async () => (await run(`select attname, format_type(atttypid,atttypmod) t from pg_attribute where attrelid=$1::regclass and attnum>0 and not attisdropped`, [`public.${name}`])).rows;
      if (req.method === 'POST') {
        const list = Array.isArray(body) ? body : [body]; const keys = [...new Set(list.flatMap(Object.keys))]; const types = Object.fromEntries((await pv()).map((r) => [r.attname, r.t]));
        for (const k of keys) if (!types[k]) throw new Bad(400, { code: 'PGRST204', message: `Could not find the '${k}' column of '${name}'` });
        const vals = list.map((r) => '(' + keys.map((k) => { if (!(k in r)) return 'default'; params.push(r[k]); return `$${params.length}::${types[k]}`; }).join(',') + ')').join(',');
        sql = `insert into public.${q(name)} as t ${keys.length ? `(${keys.map(q)}) values ${vals}` : 'default values'}`;
        if (prefer.includes('resolution=')) {
          const target = sp.get('on_conflict') ?? (await run(`select string_agg(attname,',') k from pg_index i join pg_attribute a on a.attrelid=i.indrelid and a.attnum=any(i.indkey) where i.indrelid=$1::regclass and indisprimary`, [`public.${name}`])).rows[0].k;
          sql += ` on conflict (${target.split(',').map((x) => q(x.trim()))}) ` + (prefer.includes('merge-duplicates') ? `do update set ${keys.map((k) => `${q(k)}=excluded.${q(k)}`)}` : 'do nothing');
        }
      } else if (req.method === 'PATCH') {
        const types = Object.fromEntries((await pv()).map((r) => [r.attname, r.t]));
        const set = Object.entries(body).map(([k, v]) => { params.push(v); return `${q(k)}=$${params.length}::${types[k]}`; });
        const w = where('t', sp, params); if (!w.length) throw new Bad(400, { message: 'UPDATE requires a WHERE clause' });
        sql = `update public.${q(name)} t set ${set} where ${w.join(' and ')}`;
      } else if (req.method === 'DELETE') { const w = where('t', sp, params); if (!w.length) throw new Bad(400, { message: 'DELETE requires a WHERE clause' }); sql = `delete from public.${q(name)} t where ${w.join(' and ')}`; }
      else throw new Bad(405, { message: 'method' });
      if (!back) { await run(sql, params); return { status: req.method === 'POST' ? 201 : 204 }; }
      const { rows } = await run(`with t as (${sql} returning t.*) select row_to_json(x) j from (select ${cols} from t) x`, params);
      return shape(rows.map((r) => r.j), single, req.method === 'POST' ? 201 : 200);
    });
  }
  const shape = (list, single, status = 200) => {
    if (!single) return { status, body: list };
    if (list.length !== 1) throw new Bad(406, { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: `The result contains ${list.length} rows`, hint: null });
    return { status, body: list[0] };
  };

  async function storage(req, url, raw, claims) {
    const p = decodeURIComponent(url.pathname.replace('/storage/v1/object/', '')); const json = () => JSON.parse(raw.toString() || '{}');
    const get = (b, n) => asUser(claims, async (c) => (await c.query(`select 1 from storage.objects where bucket_id=$1 and name=$2`, [b, n])).rowCount);
    const sign = p.match(/^sign\/([^/]+)(?:\/(.+))?$/);
    if (sign && req.method === 'POST') {
      const [, b, n] = sign; const one = async (x) => ((await get(b, x)) ? { path: x, error: null, signedURL: `/object/sign/${b}/${x}?token=t` } : { path: x, error: 'Either the object does not exist or you do not have access to it', signedURL: null });
      if (n) { const r = await one(n); if (r.error) throw new Bad(400, { statusCode: '404', error: 'not_found', message: 'Object not found' }); return { status: 200, body: r }; }
      return { status: 200, body: await Promise.all(json().paths.map(one)) };
    }
    if (sign || p.startsWith('public/') || p.startsWith('authenticated/')) { const f = files.get(sign ? `${sign[1]}/${sign[2]}` : p.replace(/^\w+\//, '')); if (!f) throw new Bad(404, { message: 'not found' }); return { status: 200, raw: f, type: 'image/jpeg' }; }
    if (p.startsWith('list/')) { const { prefix, limit = 100, offset = 0 } = json(); const b = p.slice(5); const base = prefix ? prefix.replace(/\/$/, '') + '/' : ''; return { status: 200, body: await asUser(claims, async (c) => (await c.query(`select id, substr(name,length($2)+1) as name from storage.objects where bucket_id=$1 and left(name,length($2))=$2 order by name limit $3 offset $4`, [b, base, limit, offset])).rows) }; }
    const i = p.indexOf('/'); const b = i < 0 ? p : p.slice(0, i); const n = i < 0 ? '' : p.slice(i + 1);
    if (req.method === 'DELETE') { const list = n ? [n] : json().prefixes; const rows = await asUser(claims, async (c) => (await c.query(`delete from storage.objects where bucket_id=$1 and name=any($2) returning name`, [b, list])).rows); rows.forEach((r) => files.delete(`${b}/${r.name}`)); return { status: 200, body: rows }; }
    if (req.method === 'GET') { if (!(await get(b, n))) throw new Bad(400, { statusCode: '404', error: 'not_found', message: 'Object not found' }); return { status: 200, raw: files.get(p), type: 'image/jpeg' }; }
    let data = raw; let type = req.headers['content-type'] ?? '';
    if (type.startsWith('multipart/')) { const bd = '--' + type.split('boundary=')[1]; const parts = raw.toString('latin1').split(bd).filter((x) => /filename=|name=""/.test(x)); const f = parts.at(-1); const h = f.indexOf('\r\n\r\n'); type = f.slice(0, h).match(/content-type: *([^\r\n]+)/i)?.[1] ?? ''; data = Buffer.from(f.slice(h + 4, -2), 'latin1'); }
    const bk = (await pool.query(`select * from storage.buckets where id=$1`, [b])).rows[0]; if (!bk) throw new Bad(404, { message: 'Bucket not found' });
    if (bk.allowed_mime_types && !bk.allowed_mime_types.includes(type.split(';')[0])) throw new Bad(415, { message: `mime type ${type} is not supported` });
    if (bk.file_size_limit && data.length > bk.file_size_limit) throw new Bad(413, { message: 'The object exceeded the maximum allowed size' });
    await asUser(claims, (c) => c.query(`insert into storage.objects (bucket_id,name,owner,owner_id) values ($1,$2,$3,$4)` + (req.headers['x-upsert'] === 'true' || req.method === 'PUT' ? ` on conflict (bucket_id,name) do update set updated_at=now()` : ''), [b, n, claims?.sub ?? null, claims?.sub ?? null]));
    files.set(`${b}/${n}`, data); return { status: 200, body: { Key: `${b}/${n}`, Id: crypto.randomUUID(), path: n } };
  }

  const server = http.createServer(async (req, res) => {
    if (state.down) return req.socket.destroy();
    const url = new URL(req.url, 'http://x'); const chunks = []; for await (const ch of req) chunks.push(ch); const raw = Buffer.concat(chunks);
    res.setHeader('access-control-allow-origin', '*'); res.setHeader('access-control-allow-headers', '*'); res.setHeader('access-control-allow-methods', '*'); res.setHeader('access-control-expose-headers', '*');
    if (req.method === 'OPTIONS') { res.setHeader('access-control-allow-headers', req.headers['access-control-request-headers'] ?? '*'); return res.writeHead(204).end(); }
    let out;
    try {
      const token = (req.headers.authorization ?? '').replace(/^Bearer /, ''); const claims = readJwt(token);
      if (token && !claims) throw new Bad(401, { code: 'PGRST301', message: 'JWT expired' });
      const isJson = (req.headers['content-type'] ?? '').includes('json'); const body = isJson && raw.length ? JSON.parse(raw) : null;
      state.requests.push({ method: req.method, path: url.pathname, body });
      if (url.pathname.startsWith('/auth/v1')) out = { status: 200, body: await auth(url.pathname.slice(8), url.searchParams, body ?? {}, claims, req.method) };
      else if (url.pathname.startsWith('/rest/v1/')) out = await rest(req, url, body, claims, res);
      else if (url.pathname.startsWith('/storage/v1/')) out = await storage(req, url, raw, claims);
      else if (url.pathname.startsWith('/functions/v1/')) { const f = functions[url.pathname.slice(14)]; if (!f) throw new Bad(404, { message: 'function not found' }); out = await f({ req, body, claims, token, state }); }
      else throw new Bad(404, { message: 'not found' });
    } catch (e) {
      if (e instanceof Bad) out = { status: e.status, body: e.body };
      else { out = { status: { 42501: 403, 23505: 409, 23503: 409 }[e.code] ?? 400, body: { code: e.code ?? 'XX000', message: e.message, details: e.detail ?? null, hint: e.hint ?? null } }; }
      if (log || !e.code && !(e instanceof Bad)) console.error('[local-supabase]', req.method, req.url, out.status, e.message, e instanceof Bad || e.code ? '' : e.stack);
    }
    if (out.raw) { res.writeHead(out.status, { 'content-type': out.type }); return res.end(out.raw); }
    res.writeHead(out.status, { 'content-type': 'application/json' }); res.end(out.body === undefined ? '' : JSON.stringify(out.body));
  });

  // ---- realtime ----
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, s, h) => { if (state.down) return s.destroy(); wss.handleUpgrade(req, s, h, (ws) => wss.emit('connection', ws)); });
  let subId = 1;
  wss.on('connection', (ws) => {
    ws.topics = new Map(); sockets.add(ws); ws.on('close', () => sockets.delete(ws)); ws.on('error', () => {});
    ws.on('message', (buf) => {
      const msg = JSON.parse(buf.toString()); const arr = Array.isArray(msg);
      const [join_ref, ref, topic, event, payload] = arr ? msg : [msg.join_ref, msg.ref, msg.topic, msg.event, msg.payload];
      const send = (ev, pl, r = null) => ws.readyState === 1 && ws.send(JSON.stringify(arr ? [join_ref, r, topic, ev, pl] : { topic, event: ev, payload: pl, ref: r, join_ref }));
      if (event === 'phx_join') {
        const claims = readJwt(payload.access_token); const changes = (payload.config?.postgres_changes ?? []).map((c) => ({ ...c, id: subId++ }));
        ws.topics.set(topic, { claims, changes, send }); send('phx_reply', { status: 'ok', response: { postgres_changes: changes } }, ref);
        if (changes.length) send('system', { status: 'ok', message: 'Subscribed to PostgreSQL', extension: 'postgres_changes', channel: topic.replace('realtime:', '') });
      } else if (event === 'phx_leave') { ws.topics.delete(topic); send('phx_reply', { status: 'ok', response: {} }, ref); }
      else if (event === 'access_token') { const t = ws.topics.get(topic); if (t) t.claims = readJwt(payload.access_token); }
      else send('phx_reply', { status: 'ok', response: {} }, ref);
    });
  });
  const listener = new pg.Client(pgConfig(database)); listener.on('error', () => {}); await listener.connect(); await listener.query('listen rt');
  listener.on('notification', async (n) => {
    const ch = JSON.parse(n.payload);
    for (const ws of sockets) for (const t of ws.topics.values()) {
      const subs = t.changes.filter((c) => c.schema === ch.schema && (!c.table || c.table === ch.table) && (c.event === '*' || c.event === ch.type)); if (!subs.length) continue;
      let record = {};
      if (ch.type !== 'DELETE') { try { record = await asUser(t.claims, async (c) => (await c.query(`select row_to_json(x) j from ${q(ch.schema)}.${q(ch.table)} x where id::text=$1`, [ch.id])).rows[0]?.j); } catch { record = null; } if (!record) continue; }
      const ids = subs.filter((c) => { if (!c.filter || ch.type === 'DELETE') return true; const [col, ex] = c.filter.split('='); return String(record[col]) === ex.replace(/^eq\./, ''); }).map((c) => c.id);
      if (ids.length) t.send('postgres_changes', { ids, data: { schema: ch.schema, table: ch.table, commit_timestamp: new Date().toISOString(), type: ch.type, columns: Object.keys(record).map((name) => ({ name, type: 'text' })), record, ...(ch.type === 'DELETE' ? { old_record: { id: ch.id } } : ch.type === 'UPDATE' ? { old_record: { id: ch.id } } : {}), errors: null } });
    }
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  state.url = `http://127.0.0.1:${server.address().port}`;
  state.goDown = () => { state.down = true; for (const ws of sockets) ws.terminate(); };
  state.goUp = () => { state.down = false; };
  state.close = async () => { for (const ws of sockets) ws.terminate(); server.closeAllConnections(); server.close(); await listener.end(); await pool.end(); };
  return state;
}
