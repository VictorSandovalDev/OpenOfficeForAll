import { test as base } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { startServer } from '../server/index.mjs';

const test = (name, run) => base(name, { concurrency: true, timeout: 15_000 }, run);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function fixture(t, options = {}, files = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'open-office-security-'));
  for (const [name, content] of Object.entries(files)) await writeFile(join(dataDir, name), content);
  const server = await startServer({ port: 0, dataDir, ...options });
  t.after(async () => { await server.close(); await rm(dataDir, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${server.port}`;
  const post = async (path, body, headers = {}) => { const response = await fetch(url + path, { method: 'POST', headers, body: JSON.stringify(body) }); return { status: response.status, ...await response.json() }; };
  const enter = async (payload, room = 'demo') => {
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws?room=${room}`), inbox = [];
    socket.on('message', (raw) => inbox.push(JSON.parse(raw)));
    await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
    const send = (message) => socket.send(JSON.stringify(message));
    const next = async (type) => { for (let i = 0; i < 150; i++) { const found = inbox.find((message) => message.type === type); if (found) return found; await wait(20); } assert.fail(`No ${type}`); };
    send({ type: 'join', ...payload });
    return { socket, inbox, send, next };
  };
  return { dataDir, url, post, enter };
}
const person = (name, letter) => ({ name, userId: `${name.toLowerCase()}-12345678`, userSecret: letter.repeat(40) });
const account = (email) => ({ email, password: 'a-long-password', name: 'Ana' });

test('malformed addresses and bodies never stop the server', async (t) => {
  const { url } = await fixture(t);
  for (const method of ['GET', 'PATCH', 'DELETE']) assert.equal((await fetch(`${url}/api/workspaces/%`, { method, body: method === 'GET' ? undefined : '{"name":"Name"}' })).status, 400);
  assert.equal((await fetch(`${url}/api/workspaces`, { method: 'POST', body: 'null' })).status, 400);
  assert.equal((await fetch(`${url}/health`)).status, 200);
});

test('without the invite key: no relay credentials, no names and no accounts', async (t) => {
  const iceServers = [{ urls: 'turn:turn.example.org', username: 'u', credential: 'private' }];
  const { url, post, enter } = await fixture(t, { accessKey: 'invite', accounts: 'optional', iceServers });
  assert.deepEqual((await (await fetch(`${url}/config`)).json()).iceServers, []);
  assert.equal((await (await fetch(`${url}/api/workspaces/demo`)).json()).name, undefined);
  assert.equal((await (await fetch(`${url}/api/workspaces/demo`, { headers: { 'X-Office-Key': 'invite' } })).json()).name, 'Demo');
  assert.equal((await post('/api/register', account('a@example.org'))).status, 403);
  assert.equal((await post('/api/register', { ...account('a@example.org'), key: 'invite' })).status, 200);
  assert.deepEqual((await (await enter({ name: 'Ana', accessKey: 'invite' })).next('welcome')).iceServers, iceServers);
});

test('required accounts also protect the workspace list and creation', async (t) => {
  const { url, post } = await fixture(t, { accounts: 'required' });
  assert.equal((await fetch(`${url}/api/workspaces`)).status, 403);
  assert.equal((await post('/api/workspaces', { name: 'Space' })).status, 403);
  const { token } = await post('/api/register', account('a@example.org'));
  assert.equal((await fetch(`${url}/api/workspaces`, { headers: { 'X-Office-Session': token } })).status, 200);
  assert.equal((await post('/api/workspaces', { name: 'Space' }, { 'X-Office-Session': token })).status, 201);
});

test('nobody can take the identity of an account or a guest to read direct messages', async (t) => {
  const { post, enter } = await fixture(t, { accounts: 'optional' });
  const { token, user } = await post('/api/register', account('a@example.org'));
  await (await enter({ name: 'Ana', sessionToken: token })).next('welcome');
  const guest = await enter(person('Bea', 'b')); await guest.next('welcome');
  const other = await enter(person('Carl', 'c')); await other.next('welcome');
  for (const to of [`acct-${user.id}`, 'carl-12345678']) guest.send({ type: 'chat', channel: 'dm', to, text: 'private' });
  await other.next('chat');
  for (const userId of [`acct-${user.id}`, 'carl-12345678', 'bea-12345678']) for (const userSecret of [undefined, 'x'.repeat(40)]) {
    const welcome = await (await enter({ name: 'Thief', userId, userSecret })).next('welcome');
    assert.notEqual(welcome.userId, userId);
    assert.equal(welcome.messages.filter((message) => message.channel === 'dm').length, 0);
  }
  const back = await (await enter(person('Bea', 'b'))).next('welcome');
  assert.equal(back.messages.filter((message) => message.channel === 'dm').length, 2, 'the owner keeps the history');
  assert.ok(!JSON.stringify(back).includes('guestKeys'));
});

test('special words are ordinary keys', async (t) => {
  const { enter } = await fixture(t);
  const ana = await enter(person('Ana', 'a')); await ana.next('welcome');
  ana.send({ type: 'chat', channel: 'dm', to: '__proto__', text: 'x' });
  assert.equal((await ana.next('error')).code, 'invalid_chat');
  ana.send({ type: 'channel:create', name: 'constructor' }); await ana.next('channels');
  ana.send({ type: 'chat', channel: 'channel', channelId: 'constructor', text: 'works' });
  assert.equal((await ana.next('chat')).message.text, 'works');
});

test('one e-mail makes one account, even when registered twice at once', async (t) => {
  const { post } = await fixture(t, { accounts: 'optional' });
  const results = await Promise.all([1, 2, 3].map(() => post('/api/register', account('a@example.org'))));
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 400, 400]);
});

test('attempts are counted per visitor behind a trusted proxy, and the header is ignored otherwise', async (t) => {
  const attempts = async (post) => { const seen = []; for (let i = 0; i < 12; i++) seen.push((await post('/api/login', { email: 'a@example.org', password: 'x' }, { 'X-Forwarded-For': `203.0.113.${i}` })).status); return seen.includes(429); };
  const [proxied, direct] = await Promise.all([fixture(t, { accounts: 'optional', trustProxy: true }), fixture(t, { accounts: 'optional' })]);
  assert.deepEqual(await Promise.all([attempts(proxied.post), attempts(direct.post)]), [false, true]);
});

test('empty offices make room for others and keep their data', async (t) => {
  const { enter } = await fixture(t, { maxRooms: 2 });
  for (const room of ['one', 'two', 'three', 'one']) {
    const ana = await enter(person('Ana', 'a'), room); const welcome = await ana.next('welcome');
    if (room === 'one' && welcome.messages.length) return assert.equal(welcome.messages[0].text, 'kept');
    ana.send({ type: 'chat', channel: 'channel', channelId: 'general', text: 'kept' }); await ana.next('chat');
    ana.socket.close(); await wait(60);
  }
  assert.fail('The first office lost its messages');
});

test('unreadable files are kept aside, and long histories load', async (t) => {
  const general = Array.from({ length: 200 }, (_, i) => ({ id: `m${i}`, text: 'x'.repeat(4000), name: 'Ana', createdAt: '2026-01-01' }));
  const channels = Array.from({ length: 6 }, (_, i) => ({ id: `c${i}`, name: `c${i}` }));
  const chat = JSON.stringify({ channels, history: Object.fromEntries([['general', general], ...channels.map(({ id }) => [id, general])]) });
  const { dataDir, post, enter } = await fixture(t, { accounts: 'optional' }, { 'accounts.json': '{broken', 'demo.json': '{broken', 'demo.chat.json': chat });
  await post('/api/register', account('a@example.org'));
  assert.equal((await (await enter(person('Ana', 'a'))).next('welcome')).messages.length, 1400);
  const kept = (await readdir(dataDir)).filter((name) => name.includes('.unreadable-'));
  assert.equal(kept.length, 2);
  for (const name of kept) assert.equal(await readFile(join(dataDir, name), 'utf8'), '{broken');
});

test('a public office rejects pages on localhost, example secrets and framing', async (t) => {
  const { url } = await fixture(t);
  const http = await import('node:http');
  const status = (host) => new Promise((resolve, reject) => { const request = http.request(`${url}/api/workspaces`, { method: 'POST', headers: { Host: host, Origin: 'http://localhost:9999' } }, (response) => { response.resume(); resolve(response.statusCode); }); request.on('error', reject); request.end('{"name":"Space"}'); });
  assert.equal(await status('office.example.org'), 403);
  assert.equal(await status('localhost:3001'), 201);
  assert.match((await fetch(`${url}/config`)).headers.get('content-security-policy'), /frame-ancestors 'none'/);
  await assert.rejects(startServer({ port: 0, adminKey: 'change-me-long-random-admin-key' }), /example value/);
});
