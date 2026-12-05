// Built-in Shadowsocks client: URL parsing, AEAD framing, and a SOCKS5 → SS tunnel against a fake SS server.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createCodec, describeAddress, evpBytesToKey, incrementNonce, parseShadowsocksUrl, startShadowsocksProxy } from '../src/lib/shadowsocks.js';
import { httpFetch } from '../src/lib/http.js';

test('parses plain, SIP002 and legacy ss:// forms', () => {
  const plain = parseShadowsocksUrl('ss://chacha20-ietf-poly1305:secret-pw@192.0.2.9:39796');
  assert.deepEqual(plain, { method: 'chacha20-ietf-poly1305', password: 'secret-pw', host: '192.0.2.9', port: 39796, tag: '' });
  const userinfo = Buffer.from('aes-256-gcm:p@ss:word').toString('base64url');
  const sip = parseShadowsocksUrl(`ss://${userinfo}@example.com:8388#US%20node`);
  assert.deepEqual(sip, { method: 'aes-256-gcm', password: 'p@ss:word', host: 'example.com', port: 8388, tag: 'US node' });
  const legacy = parseShadowsocksUrl('ss://' + Buffer.from('aes-128-gcm:pw@[2001:db8::1]:443').toString('base64'));
  assert.deepEqual(legacy, { method: 'aes-128-gcm', password: 'pw', host: '2001:db8::1', port: 443, tag: '' });
  assert.throws(() => parseShadowsocksUrl('ss://rc4-md5:pw@h:1'), /不支持的 Shadowsocks 加密方式/);
  assert.throws(() => parseShadowsocksUrl('ss://chacha20-ietf-poly1305:pw@h'), /缺少服务器地址或端口/);
});

test('EVP_BytesToKey matches the Shadowsocks reference vector', () => {
  // shadowsocks-libev: password "foobar" → 32-byte key (first MD5 block is md5("foobar"))
  const key = evpBytesToKey('foobar', 32);
  assert.equal(key.subarray(0, 16).toString('hex'), '3858f62230ac3c915f300c664312c63f');
  assert.equal(key.length, 32);
});

test('AEAD codec round-trips across chunk boundaries and rejects a wrong password', () => {
  const a = createCodec('chacha20-ietf-poly1305', 'pw'), b = createCodec('chacha20-ietf-poly1305', 'other');
  const enc = a.encryptor(), dec = a.decryptor();
  const big = Buffer.alloc(0x3fff * 2 + 17, 7);
  const wire = Buffer.concat([enc.head, enc.push(Buffer.from('hello ')), enc.push(big)]);
  const out = [];
  for (let i = 0; i < wire.length; i += 1000) out.push(...dec.push(wire.subarray(i, i + 1000))); // dribble in small pieces
  assert.equal(Buffer.concat(out).length, 6 + big.length);
  assert.equal(Buffer.concat(out).subarray(0, 6).toString(), 'hello ');
  assert.throws(() => b.decryptor().push(wire), /auth|Unsupported state|unable to authenticate/i);
});

test('nonce counter carries past 255 operations (many small chunks)', () => {
  // Little-endian carry: a real SS server does this, so a client that skips the carry breaks after 128 chunks.
  const nonce = Buffer.alloc(12);
  for (let i = 0; i < 256; i++) incrementNonce(nonce);
  assert.equal(nonce.toString('hex'), '000100000000000000000000');
  for (let i = 0; i < 65536 - 256; i++) incrementNonce(nonce);
  assert.equal(nonce.toString('hex'), '000001000000000000000000');
  const codec = createCodec('aes-256-gcm', 'pw');
  const enc = codec.encryptor(), dec = codec.decryptor();
  const pieces = Array.from({ length: 300 }, (_, i) => Buffer.from(`chunk-${i};`)); // 600 AEAD operations
  const wire = Buffer.concat([enc.head, ...pieces.map(p => enc.push(p))]);
  assert.equal(Buffer.concat(dec.push(wire)).toString(), pieces.map(String).join(''));
});

// A minimal SS server that decrypts the address header and tunnels to it, built on the same codec.
function fakeShadowsocksServer(method, password, seen) {
  const codec = createCodec(method, password);
  return net.createServer(sock => {
    const dec = codec.decryptor(), enc = codec.encryptor();
    let pending = Buffer.alloc(0), upstream = null;
    sock.on('data', d => {
      let plain;
      try { plain = Buffer.concat(dec.push(d)); } catch { return sock.destroy(); }
      if (!upstream) {
        pending = Buffer.concat([pending, plain]);
        if (pending.length < 4 || pending[0] !== 0x03 || pending.length < 4 + pending[1]) return;
        const n = 4 + pending[1], target = pending.subarray(0, n), body = pending.subarray(n);
        seen.push(describeAddress(target));
        upstream = net.connect({ host: target.subarray(2, 2 + target[1]).toString(), port: target.readUInt16BE(n - 2) });
        upstream.on('connect', () => { sock.write(enc.head); if (body.length) upstream.write(body); });
        upstream.on('data', b => sock.write(enc.push(b)));
        upstream.on('close', () => sock.end());
        upstream.on('error', () => sock.destroy());
        return;
      }
      upstream.write(plain);
    });
    sock.on('close', () => upstream?.destroy());
    sock.on('error', () => {});
  });
}

test('SOCKS5 CONNECT is tunnelled through a Shadowsocks node (domain resolved remotely)', async () => {
  const origin = http.createServer((req, res) => res.end(`ok ${req.headers.host} ${req.url}`));
  await new Promise(r => origin.listen(0, '127.0.0.1', r));
  const seen = [], ss = fakeShadowsocksServer('chacha20-ietf-poly1305', 'test-password', seen);
  await new Promise(r => ss.listen(0, '127.0.0.1', r));
  const proxy = await startShadowsocksProxy(`ss://chacha20-ietf-poly1305:test-password@127.0.0.1:${ss.address().port}`);
  try {
    assert.match(proxy.url, /^socks5h:\/\/127\.0\.0\.1:\d+$/);
    const res = await httpFetch(`http://localhost:${origin.address().port}/hello`, { proxy: proxy.url }); // same path the providers use
    assert.equal(await res.text(), `ok localhost:${origin.address().port} /hello`);
    assert.deepEqual(seen, [`localhost:${origin.address().port}`]); // hostname went to the node untouched
  } finally {
    await proxy.close(); ss.close(); origin.close();
  }
});

test('a node with the wrong password fails the SOCKS request instead of hanging', async () => {
  const seen = [], ss = fakeShadowsocksServer('chacha20-ietf-poly1305', 'right', seen);
  await new Promise(r => ss.listen(0, '127.0.0.1', r));
  const logs = [];
  const proxy = await startShadowsocksProxy(`ss://chacha20-ietf-poly1305:wrong@127.0.0.1:${ss.address().port}`, { log: l => logs.push(l) });
  try {
    await assert.rejects(httpFetch('http://example.invalid/', { proxy: proxy.url, timeout: 3000 }));
  } finally { await proxy.close(); ss.close(); }
});
