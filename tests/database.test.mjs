// Security rules and limits, checked against a real PostgreSQL database.  npm run test:db
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { ANON_KEY, createDatabase, startServer } from './local-supabase/server.mjs';

let srv; const mem = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) }; };
const client = () => createClient(srv.url, ANON_KEY, { auth: { storage: mem(), autoRefreshToken: false } });
const owner = async (email) => { const c = client(); const { error } = await c.auth.signUp({ email, password: 'secret1' }); assert.equal(error, null); return c; };
const guest = async () => { const c = client(); await c.auth.signInAnonymously(); return c; };
const list = async (c, title = 'L') => (await c.from('notes').insert({ type: 'checklist', title }).select().single()).data;
let A, B, L, code;

before(async () => {
  await createDatabase('wpt101d_db', 'supabase/migrations'); srv = await startServer({ database: 'wpt101d_db' });
  A = await owner('a@test.in'); B = await owner('b@test.in'); L = await list(A); code = (await A.rpc('start_sharing', { p_note_id: L.id })).data;
});
after(() => srv.close());

test('an owner cannot see, change, delete or share another owner\'s notes', async () => {
  assert.deepEqual((await B.from('notes').select()).data, []);
  assert.deepEqual((await B.from('notes').update({ title: 'x' }).eq('id', L.id).select()).data, []);
  assert.deepEqual((await B.from('notes').delete().eq('id', L.id).select()).data, []);
  assert.match((await B.rpc('start_sharing', { p_note_id: L.id })).error.message, /NOT_ALLOWED/);
  assert.match((await B.rpc('stop_sharing', { p_note_id: L.id })).error.message, /NOT_ALLOWED/);
  assert.equal((await A.from('notes').select()).data.length, 1);
});
test('signed-out visitors can read nothing and call nothing', async () => {
  const x = client();
  for (const t of ['notes', 'checklist_items', 'note_guests']) assert.ok((await x.from(t).select()).error);
  assert.ok((await x.rpc('join_shared_list', { p_code: code })).error);
});
test('share codes are 8 clear characters and stay the same while sharing is on', async () => {
  assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/);
  assert.equal((await A.rpc('start_sharing', { p_note_id: L.id })).data, code);
  const t = (await A.from('notes').insert({ type: 'text', title: 't' }).select().single()).data;
  assert.match((await A.rpc('start_sharing', { p_note_id: t.id })).error.message, /NOT_ALLOWED/);
});
test('the app cannot set the share code, the owner or a guest name directly', async () => {
  assert.ok((await A.from('notes').update({ share_code: 'AAAAAAAA' }).eq('id', L.id)).error);
  assert.ok((await A.from('notes').insert({ type: 'text', owner_id: (await B.auth.getUser()).data.user.id })).error);
  assert.ok((await A.from('checklist_items').insert({ note_id: L.id, text: 'x', added_by_name: 'Fake' })).error);
});
test('a guest sees nothing before joining, then only the shared list, and cannot create, tick or delete', async () => {
  const g = await guest();
  assert.deepEqual((await g.from('notes').select()).data, []);
  assert.match((await g.rpc('join_shared_list', { p_code: 'ZZZZZZZZ' })).error.message, /NOT_SHARED/);
  assert.equal((await g.rpc('join_shared_list', { p_code: ` ${code.toLowerCase()} ` })).data, L.id);
  assert.equal((await g.from('notes').select()).data.length, 1);
  assert.ok((await g.from('notes').insert({ type: 'text', title: 'no' })).error);
  assert.ok((await g.from('checklist_items').insert({ note_id: L.id, text: 'no' })).error);
  const item = (await A.from('checklist_items').insert({ note_id: L.id, text: 'milk' }).select().single()).data;
  assert.deepEqual((await g.from('checklist_items').update({ done: true }).eq('id', item.id).select()).data, []);
  assert.deepEqual((await g.from('checklist_items').delete().eq('id', item.id).select()).data, []);
});
test('guest limits: name, text, 10 items each (even when sent all at once)', async () => {
  const g = await guest(); const n = await list(A, 'limits'); const c = (await A.rpc('start_sharing', { p_note_id: n.id })).data;
  const add = (p_name, p_text) => g.rpc('add_shared_item', { p_code: c, p_name, p_text });
  assert.match((await add(' ', 'x')).error.message, /BAD_NAME/); assert.match((await add('x'.repeat(31), 'x')).error.message, /BAD_NAME/);
  assert.match((await add('Priya', '  ')).error.message, /BAD_TEXT/); assert.match((await add('Priya', 'x'.repeat(101))).error.message, /BAD_TEXT/);
  const r = await Promise.all(Array.from({ length: 14 }, (_, i) => add('Priya', `item ${i}`)));
  assert.equal(r.filter((x) => !x.error).length, 10); assert.ok(r.filter((x) => x.error).every((x) => /GUEST_LIMIT/.test(x.error.message)));
});
test('100 items per list, checklists only, blank items refused', async () => {
  const n = await list(A, 'full'); const rows = Array.from({ length: 100 }, (_, i) => ({ note_id: n.id, text: `i${i}` }));
  assert.equal((await A.from('checklist_items').insert(rows)).error, null);
  assert.match((await A.from('checklist_items').insert({ note_id: n.id, text: 'over' })).error.message, /LIST_FULL/);
  const t = (await A.from('notes').insert({ type: 'text', title: 't' }).select().single()).data;
  assert.match((await A.from('checklist_items').insert({ note_id: t.id, text: 'x' })).error.message, /NOT_CHECKLIST/);
  const e = await list(A, 'blank'); assert.ok((await A.from('checklist_items').insert({ note_id: e.id, text: '   ' })).error);
});
test('stop sharing cuts guests off at once; sharing again gives a new code', async () => {
  const g = await guest(); const n = await list(A, 'stop'); const c1 = (await A.rpc('start_sharing', { p_note_id: n.id })).data;
  await g.rpc('join_shared_list', { p_code: c1 }); await A.rpc('stop_sharing', { p_note_id: n.id });
  assert.deepEqual((await g.from('notes').select()).data, []); assert.deepEqual((await g.from('checklist_items').select()).data, []);
  assert.match((await g.rpc('add_shared_item', { p_code: c1, p_name: 'P', p_text: 'x' })).error.message, /NOT_SHARED/);
  const c2 = (await A.rpc('start_sharing', { p_note_id: n.id })).data; assert.notEqual(c2, c1);
  assert.deepEqual((await g.from('notes').select()).data, []);
});
test('any item change moves the note up; deleting a note deletes its items', async () => {
  const n = await list(A, 'touch'); await new Promise((r) => setTimeout(r, 15));
  const i = (await A.from('checklist_items').insert({ note_id: n.id, text: 'x' }).select().single()).data;
  assert.ok((await A.from('notes').select('updated_at').eq('id', n.id).single()).data.updated_at > n.updated_at);
  assert.equal((await A.from('notes').delete().eq('id', n.id)).error, null); assert.deepEqual((await A.from('checklist_items').select().eq('id', i.id)).data, []);
});
test('text limits are checked on the server', async () => {
  assert.ok((await A.from('notes').insert({ type: 'text', title: 'x'.repeat(101) })).error);
  assert.ok((await A.from('notes').insert({ type: 'text', body: 'x'.repeat(10001) })).error);
  assert.ok((await A.from('notes').insert({ type: 'text', colour: 'black' })).error);
});
