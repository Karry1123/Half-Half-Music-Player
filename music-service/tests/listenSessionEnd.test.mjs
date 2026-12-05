// The signaling server tells the other party when a co-listening session ends:
// explicitly (LISTEN_LEAVE) or after one side's sockets stay gone past the grace period.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import WebSocket from 'ws';
import { Accounts } from '../src/accounts.js';
import { attachSignaling } from '../../server/signaling.js';

async function harness(options) {
  const a = await Accounts.memory(), server = http.createServer(), logs = [];
  const wss = attachSignaling(server, '/ws', token => a.user(token, true), a, { log: line => logs.push(line), ...options });
  const clients = [];
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  async function open(token) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
    const messages = [];
    ws.on('message', data => messages.push(JSON.parse(data)));
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    const client = { ws, token, messages, send: data => ws.send(JSON.stringify(data)) };
    clients.push(client); return client;
  }
  async function connect(name) {
    const session = await a.register(name, 'correct horse battery staple');
    await a.activate(session.token, await a.invite());
    return Object.assign(await open(session.token), { id: session.user.id });
  }
  async function take(client, type, timeout = 3000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const index = client.messages.findIndex(message => message.type === type);
      if (index >= 0) return client.messages.splice(index, 1)[0];
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('Timed out awaiting ' + type);
  }
  async function startSession(host, guest) {
    await a.requestFriend(host.id, guest.id); await a.respondFriend(guest.id, host.id, true);
    host.send({ type: 'INVITE_LISTEN_REQUEST', userId: guest.id });
    const invitation = await take(guest, 'INVITE_LISTEN_REQUEST');
    guest.send({ type: 'INVITE_LISTEN_RESPONSE', inviteId: invitation.inviteId, accept: true });
    const session = await take(host, 'LISTEN_SESSION'); await take(guest, 'LISTEN_SESSION');
    host.send({ type: 'LISTEN_SESSION_READY', sessionId: session.sessionId });
    await take(guest, 'LISTEN_SESSION_READY');
    return session.sessionId;
  }
  async function close() {
    const closed = [...wss.clients].map(ws => new Promise(resolve => ws.once('close', resolve)));
    for (const client of clients) client.ws.terminate();
    for (const ws of wss.clients) ws.terminate();
    await Promise.all(closed);
    wss.close(); await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => setImmediate(resolve)); await a.close();
  }
  return { a, logs, open, connect, take, startSession, close };
}

test('an explicit leave is relayed to the other party and logged', async () => {
  const h = await harness();
  try {
    const host = await h.connect('leave-host'), guest = await h.connect('leave-guest'), other = await h.connect('leave-other');
    const sessionId = await h.startSession(host, guest);
    other.send({ type: 'LISTEN_LEAVE', sessionId }); // not a participant: ignored
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(host.messages.some(m => m.type === 'LISTEN_SESSION_ENDED'), false);
    host.send({ type: 'LISTEN_LEAVE', sessionId });
    const ended = await h.take(guest, 'LISTEN_SESSION_ENDED');
    assert.equal(ended.sessionId, sessionId); assert.equal(ended.userId, host.id); assert.equal(ended.reason, 'left');
    guest.send({ type: 'LISTEN_LEAVE', sessionId }); // already over: no echo back to the host
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(host.messages.some(m => m.type === 'LISTEN_SESSION_ENDED'), false);
    assert.ok(h.logs.some(line => line.startsWith('[listen] ready ')));
    assert.ok(h.logs.some(line => line.startsWith('[listen] ended ') && line.includes('reason=left')));
    assert.ok(h.logs.some(line => line.startsWith('[signal] connect ')));
    assert.ok(h.logs.every(line => !line.includes(host.token) && !line.includes(guest.token)));
  } finally { await h.close(); }
});

test('a party whose sockets stay gone past the grace period ends the session; a quick reconnect does not', async () => {
  const h = await harness({ leaveGraceMs: 300 });
  try {
    const host = await h.connect('grace-host'), guest = await h.connect('grace-guest');
    const sessionId = await h.startSession(host, guest);
    // Guest's websocket drops and comes back within the grace period: nothing happens.
    guest.ws.terminate();
    await new Promise(resolve => setTimeout(resolve, 100));
    const again = await h.open(guest.token);
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.equal(host.messages.some(m => m.type === 'LISTEN_SESSION_ENDED'), false);
    // Host disappears for good: the guest's live socket hears about it.
    host.ws.terminate();
    const ended = await h.take(again, 'LISTEN_SESSION_ENDED', 2000);
    assert.equal(ended.sessionId, sessionId); assert.equal(ended.reason, 'offline'); assert.equal(ended.userId, host.id);
  } finally { await h.close(); }
});

test('answers application-level PING with PONG (phones use it to spot dead sockets)', async () => {
  const h = await harness();
  try {
    const a = await h.connect('pinger');
    a.send({ type: 'PING' });
    await h.take(a, 'PONG');
  } finally { await h.close(); }
});
