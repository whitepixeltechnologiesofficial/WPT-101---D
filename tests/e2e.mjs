// The PRD walked through in real browsers against a real database.  npm run test:e2e
// Phone, projector and guests are open together, and the site is served the way GitHub Pages serves it.
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright';
import { ANON_KEY, createDatabase, startServer } from './local-supabase/server.mjs';

const BASE = '/WPT-101---D'; const API = 54399; const WEB = 8099; const site = `http://localhost:${WEB}${BASE}`; const shots = 'tests/screenshots';
fs.rmSync(shots, { recursive: true, force: true }); fs.mkdirSync(shots, { recursive: true });
await createDatabase('wpt101d_e2e', 'supabase/migrations'); const srv = await startServer({ database: 'wpt101d_e2e', port: API });
if (!process.argv.includes('--no-build')) execSync('npm run build:web', { stdio: 'pipe', env: { ...process.env, EXPO_PUBLIC_SUPABASE_URL: `http://localhost:${API}`, EXPO_PUBLIC_SUPABASE_ANON_KEY: ANON_KEY, EXPO_PUBLIC_WEB_URL: '' } });
const types = { '.html': 'text/html', '.js': 'text/javascript', '.png': 'image/png', '.ttf': 'font/ttf', '.css': 'text/css', '.ico': 'image/x-icon' };
const web = http.createServer((q, r) => {
  const p = decodeURIComponent(new URL(q.url, 'http://x').pathname); let f = p.startsWith(BASE) ? path.join('dist', p.slice(BASE.length) || '/index.html') : ''; if (f.endsWith('/')) f += 'index.html';
  const ok = f && fs.existsSync(f) && fs.statSync(f).isFile(); r.writeHead(ok ? 200 : 404, { 'content-type': types[ok ? path.extname(f) : '.html'] ?? 'application/octet-stream' }); r.end(fs.readFileSync(ok ? f : 'dist/404.html'));
}).listen(WEB);
const browser = await chromium.launch(); const problems = [];
const open = async (label, viewport, url = '/') => {
  const ctx = await browser.newContext({ viewport, permissions: ['clipboard-read', 'clipboard-write'] }); const page = await ctx.newPage(); page.setDefaultTimeout(8000); page.label = label;
  page.on('pageerror', (e) => problems.push(`${label}: ${e.message}`)); page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|WebSocket|ERR_/.test(m.text())) problems.push(`${label} console: ${m.text().slice(0, 200)}`); });
  await page.goto(site + url); return page;
};
const see = (p, t, o = {}) => p.getByText(t, { exact: true, ...o }).filter({ visible: true }).first().waitFor();
const gone = async (p, t) => { for (let i = 0; i < 60; i++) { if (!(await p.getByText(t, { exact: true }).filter({ visible: true }).count())) return; await p.waitForTimeout(100); } throw new Error(`"${t}" still on ${p.label}`); };
const tap = (p, name, role = 'button') => p.getByRole(role, { name, exact: true }).filter({ visible: true }).last().click();
const shot = (p, n) => p.screenshot({ path: `${shots}/${n}.png` });
const PHONE = { width: 390, height: 844 }; const WIDE = { width: 1366, height: 768 }; let count = 0; const failed = [];
const step = async (name, fn) => { try { await fn(); count++; console.log(`  ✓ ${name}`); } catch (e) { failed.push(name); console.log(`  ✗ ${name}\n      ${String(e.message).split('\n').slice(0, 4).join('\n      ')}`); for (const c of browser.contexts()) for (const p of c.pages()) await shot(p, `FAIL-${failed.length}-${p.label}`).catch(() => {}); } };
const login = async (p, mail, pw, button) => { await p.getByPlaceholder('you@example.com').fill(mail); await p.locator('input[type=password]').fill(pw); await tap(p, button); };

const phone = await open('phone', PHONE); let big; let guest; let link;
await step('F-01 sign up: messages and success', async () => {
  await see(phone, 'Welcome back.'); await shot(phone, '01-login'); await phone.getByRole('link', { name: 'Create account' }).click();
  await login(phone, 'wrong', 'secret1', 'Create account'); await see(phone, 'Enter a valid email');
  await login(phone, 'demo@test.in', '123', 'Create account'); await see(phone, 'Password must be at least 6 characters'); await shot(phone, '02-signup-errors');
  await login(phone, 'demo@test.in', 'secret1', 'Create account'); await see(phone, 'No notes yet. Tap + to add one'); await shot(phone, '03-empty-list');
});
await step('F-01 an email already in use, F-02 a wrong password', async () => {
  const p = await open('other', PHONE, '/signup'); await login(p, 'demo@test.in', 'secret1', 'Create account'); await see(p, 'This email already has an account');
  await p.getByRole('link', { name: 'Log in' }).click(); await see(p, 'Welcome back.'); await login(p, 'demo@test.in', 'nope123', 'Log in'); await see(p, 'Wrong email or password'); await p.context().close();
});
await step('F-02 log in on the projector and stay logged in after refresh', async () => {
  big = await open('projector', WIDE); await login(big, 'demo@test.in', 'secret1', 'Log in'); await see(big, 'Select a note'); await big.reload(); await see(big, 'Select a note'); await shot(big, '04-projector-empty');
});
await step('F-04 an empty new note is not saved', async () => {
  await tap(phone, '+ New'); await see(phone, 'Text or Checklist?'); await phone.waitForTimeout(400); await shot(phone, '05-type-question'); await tap(phone, 'Text'); await phone.getByLabel('Title').waitFor(); await tap(phone, 'Back'); await see(phone, 'No notes yet. Tap + to add one');
  assert.equal((await srv.pool.query('select count(*)::int n from notes')).rows[0].n, 0);
});
await step('F-04 + F-06 a phone note is saved by itself and is on the projector within 2 seconds', async () => {
  await tap(phone, '+ New'); await tap(phone, 'Text'); await phone.getByLabel('Title').fill('Welcome'); await phone.getByLabel('Note text').fill('Hello from the phone\nSecond line'); const t0 = Date.now();
  await see(phone, 'Saved'); await see(big, 'Welcome'); await see(big, 'Hello from the phone'); const s = (Date.now() - t0) / 1000; assert.ok(s < 3, `took ${s}s including the 1s pause`); await shot(phone, '06-note');
});
await step('F-06 live both ways, and typing is never interrupted', async () => {
  await big.getByText('Welcome', { exact: true }).click(); await big.getByLabel('Note text').waitFor(); await big.getByLabel('Note text').fill('Changed on the projector');
  await phone.waitForFunction(() => [...document.querySelectorAll('textarea')].some((t) => t.value === 'Changed on the projector'));
  await phone.getByLabel('Note text').pressSequentially(' - typing on the phone', { delay: 60 });
  await big.waitForFunction(() => [...document.querySelectorAll('textarea')].some((t) => t.value.endsWith('- typing on the phone'))); await shot(big, '07-projector-note');
});
await step('F-10 pin, F-11 colour', async () => {
  await tap(phone, 'Note menu'); await phone.waitForTimeout(400); await shot(phone, '08-note-menu'); await tap(phone, 'Colour', 'menuitem'); await see(phone, 'Purple'); await phone.waitForTimeout(400); await shot(phone, '09-colours'); await tap(phone, 'Yellow'); await see(phone, 'Saved');
  await tap(phone, 'Note menu'); await tap(phone, 'Pin', 'menuitem'); await phone.waitForTimeout(500); await tap(phone, 'Back');
  await tap(phone, '+ New'); await tap(phone, 'Text'); await phone.getByLabel('Title').fill('Second'); await see(phone, 'Saved'); await tap(phone, 'Back'); await see(phone, 'Second');
  const y = async (t) => (await phone.getByText(t, { exact: true }).filter({ visible: true }).first().boundingBox()).y; assert.ok((await y('Welcome')) < (await y('Second')), 'pinned stays on top');
  const row = (await srv.pool.query(`select colour, pinned from notes where title='Welcome'`)).rows[0]; assert.deepEqual(row, { colour: 'yellow', pinned: true });
});
await step('F-12 search', async () => {
  await phone.getByPlaceholder('Search notes').fill('PROJECTOR'); await gone(phone, 'Second'); await see(phone, 'Welcome'); await phone.getByPlaceholder('Search notes').fill('zzz'); await see(phone, 'No notes found'); await tap(phone, 'Clear search'); await see(phone, 'Second');
});
const addItem = async (p, t) => { await p.getByPlaceholder('Add an item').filter({ visible: true }).fill(t); await tap(p, 'Add'); await see(p, t); };
await step('F-13 checklist: add, tick, untick, delete, ticked go to the bottom', async () => {
  await tap(big, '+ New'); await tap(big, 'Checklist'); await big.getByLabel('Title').fill('Suggestions for WPT'); await addItem(big, 'More events'); await addItem(big, 'Tea break'); await addItem(big, 'Remove me');
  await big.getByRole('checkbox', { name: 'More events' }).click(); await big.waitForTimeout(400); const y = async (t) => (await big.getByRole('checkbox', { name: t }).boundingBox()).y; assert.ok((await y('More events')) > (await y('Tea break')));
  await tap(big, 'Remove Remove me'); await gone(big, 'Remove me'); await see(big, 'Saved'); await see(phone, 'Suggestions for WPT'); await see(phone, 'Tea break');
});
await step('F-14 + F-15 share: QR code, clear code, public link, copy', async () => {
  await tap(big, 'Note menu'); await tap(big, 'Share', 'menuitem'); await see(big, 'Scan to add to this list'); await big.locator('svg').first().waitFor(); await tap(big, 'Copy link'); await see(big, 'Link copied'); await shot(big, '10-share-projector');
  link = await big.evaluate(() => navigator.clipboard.readText()); assert.match(link, new RegExp(`^${site.replace(/[-/]/g, '\\$&')}/guest\\?code=[A-HJ-NP-Z2-9]{8}$`)); await tap(big, 'Back');
});
await step('F-16 guest page opens straight from the link with no login', async () => {
  guest = await open('guest', PHONE, link.replace(site, '')); await see(guest, 'Suggestions for WPT'); await see(guest, 'Your name and items will be shown on screen'); await see(guest, 'Type your name first');
  if (!(await big.getByRole('checkbox').count())) await big.getByText('Suggestions for WPT', { exact: true }).filter({ visible: true }).first().click(); await big.getByRole('checkbox').first().waitFor(); await guest.getByPlaceholder('e.g. Priya').fill('Priya'); await guest.getByPlaceholder('Add an item').fill('Free coffee'); const t0 = Date.now(); await tap(guest, 'Add'); await see(guest, 'Free coffee');
  await see(big, 'Free coffee'); await see(big, 'added by Priya'); assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
  await shot(guest, '11-guest'); await shot(big, '12-projector-list'); await guest.reload(); await see(guest, 'Free coffee'); assert.equal(await guest.getByPlaceholder('e.g. Priya').inputValue(), 'Priya');
});
await step('F-16 the guest limit of 10 items', async () => { for (let i = 2; i <= 10; i++) { await guest.getByPlaceholder('Add an item').fill(`Idea ${i}`); await tap(guest, 'Add'); await see(guest, `Idea ${i}`); } await see(guest, "You've reached the limit for this list"); await see(big, 'Idea 10'); });
await step('F-17 owner deletes a guest item and it goes from every screen', async () => { await tap(big, 'Remove Idea 5'); await gone(big, 'Idea 5'); await gone(guest, 'Idea 5'); });
await step('F-09 offline: message shown, text kept, saved when back', async () => {
  await phone.getByText('Second', { exact: true }).filter({ visible: true }).first().click(); await phone.getByLabel('Note text').waitFor(); srv.goDown(); await phone.getByLabel('Note text').fill('Written offline'); await see(phone, "Not saved — you're offline. Keep this note open"); await shot(phone, '13-offline');
  assert.equal(await phone.getByLabel('Note text').inputValue(), 'Written offline'); await big.getByPlaceholder('Add an item').fill('offline item'); await tap(big, 'Add'); await see(big, "Couldn't add — you're offline"); srv.goUp(); await see(phone, 'Saved');
  assert.equal((await srv.pool.query(`select body from notes where title='Second'`)).rows[0].body, 'Written offline'); await big.getByPlaceholder('Add an item').fill('');
});
await step('after a lost connection, an open note and list catch up by themselves', async () => {
  srv.goDown(); await phone.waitForTimeout(300); await srv.pool.query(`update notes set body='Changed while disconnected' where title='Second'`); await srv.pool.query(`delete from checklist_items where text='Tea break'`); srv.goUp();
  await phone.waitForFunction(() => [...document.querySelectorAll('textarea')].some((t) => t.value === 'Changed while disconnected'), null, { timeout: 40000 }); for (let i = 0; i < 300 && (await big.getByRole('checkbox', { name: 'Tea break' }).count()); i++) await big.waitForTimeout(100); assert.equal(await big.getByRole('checkbox', { name: 'Tea break' }).count(), 0);
});
await step('F-17 stop sharing: the next try to add is refused; a wrong link says so', async () => {
  const g2 = await open('guest2', PHONE, link.replace(site, '')); await g2.getByPlaceholder('e.g. Priya').fill('Arun'); await tap(big, 'Note menu'); await tap(big, 'Share', 'menuitem'); await see(big, 'Scan to add to this list'); await tap(big, 'Stop sharing'); await see(big, 'Select a note').catch(() => see(big, 'Notes'));
  await g2.getByPlaceholder('Add an item').fill('late'); await tap(g2, 'Add'); await see(g2, 'This list is no longer shared'); await shot(g2, '14-not-shared'); await guest.reload(); await see(guest, 'This list is no longer shared'); await g2.context().close();
});
await step('guest page with no internet offers Try again, and it works', async () => {
  const c2 = (await srv.pool.query(`update notes set share_code='ABCDEFGH' where title like 'Sugg%' returning share_code`)).rows[0].share_code; const g3 = await open('guest3', PHONE, '/login'); srv.goDown(); await g3.goto(`${site}/guest?code=${c2}`); await see(g3, "Couldn't connect. Try again", {}).catch(async () => { await g3.waitForTimeout(20000); await see(g3, "Couldn't connect. Try again"); }); srv.goUp(); await tap(g3, 'Try again'); await see(g3, 'Suggestions for WPT');
  await srv.pool.query('delete from auth.users where is_anonymous'); await g3.reload(); await see(g3, 'Suggestions for WPT'); await g3.context().close();
});
await step('F-05 delete: asks first, and an open copy closes with a message', async () => {
  await big.getByText('Second', { exact: true }).filter({ visible: true }).first().click(); await big.getByLabel('Note text').waitFor(); await tap(big, 'Note menu'); await tap(big, 'Delete', 'menuitem'); await see(big, 'Delete this note?'); await big.waitForTimeout(400); await shot(big, '15-delete'); await tap(big, 'Delete'); await see(phone, 'This note was deleted'); await phone.waitForTimeout(400); await shot(phone, '16-deleted-elsewhere'); await tap(phone, 'OK'); await gone(phone, 'Second'); await gone(big, 'Second');
});
await step('F-08 About shows the company name, email, website and logo', async () => { for (const [p, n] of [[phone, '17-about-phone'], [big, '18-about-wide']]) { await tap(p, 'Menu'); await tap(p, 'About', 'menuitem'); await see(p, 'White Pixel Technologies'); await see(p, 'contactus@whitepixeltechnologies.in'); await see(p, 'www.whitepixeltechnologies.in'); await p.getByLabel('White Pixel Technologies logo').filter({ visible: true }).first().waitFor(); await shot(p, n); await tap(p, 'Back'); } });
await step('another user sees none of these notes', async () => { const p = await open('stranger', PHONE, '/signup'); await login(p, 'other@test.in', 'secret1', 'Create account'); await see(p, 'No notes yet. Tap + to add one'); await p.context().close(); });
await step('F-02 log out, even with no internet', async () => { srv.goDown(); await tap(phone, 'Menu'); await tap(phone, 'Log out', 'menuitem'); await see(phone, 'Welcome back.'); srv.goUp(); await phone.reload(); await see(phone, 'Welcome back.'); });
await step('no errors in any browser', async () => assert.deepEqual(problems, []));
console.log(`\n${count} passed, ${failed.length} failed`); await browser.close(); web.close(); await srv.close(); process.exit(failed.length ? 1 : 0);
