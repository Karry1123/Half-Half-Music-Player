// 内置 Shadowsocks（AEAD）客户端：把 ss:// 节点变成本机的 SOCKS5 代理。
//
// yt-dlp 和 undici 只会说 http / socks5，不会说 Shadowsocks。以前要走 SS 节点必须在旁边跑一个
// Clash / sslocal，服务器上（Northflank 容器）没有这种东西。这里用 Node 自带的 crypto 实现
// SS AEAD 的 TCP 部分（chacha20-ietf-poly1305 / aes-256-gcm / aes-128-gcm），在 127.0.0.1 开一个
// 只接受 CONNECT 的 SOCKS5 端口，PROXY_URL 填 ss:// 时服务启动后自动把它换成 socks5h://127.0.0.1:端口。
//
// 支持的 URL 写法（SIP002 / 旧式 / 明文三种都行）：
//   ss://chacha20-ietf-poly1305:密码@1.2.3.4:8388
//   ss://BASE64(method:password)@1.2.3.4:8388#备注
//   ss://BASE64(method:password@1.2.3.4:8388)
// 只实现 TCP（yt-dlp 下载只用 TCP），域名交给远端解析（等价于 socks5h），不做 UDP。
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import net from 'node:net';

export const CIPHERS = {
  'chacha20-ietf-poly1305': { node: 'chacha20-poly1305', keyLen: 32, saltLen: 32 },
  'aes-256-gcm': { node: 'aes-256-gcm', keyLen: 32, saltLen: 32 },
  'aes-128-gcm': { node: 'aes-128-gcm', keyLen: 16, saltLen: 16 },
};
const NONCE_LEN = 12, TAG_LEN = 16, MAX_PAYLOAD = 0x3fff;

export const isShadowsocksUrl = url => /^ss:\/\//i.test(String(url || ''));

const b64 = s => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');

/** 解析 ss:// 为 { method, password, host, port, tag } */
export function parseShadowsocksUrl(url) {
  const m = /^ss:\/\/([^#]+)(?:#(.*))?$/i.exec(String(url || '').trim());
  if (!m) throw new Error('不是 ss:// 链接');
  let body = m[1], tag = m[2] ? decodeURIComponent(m[2]) : '';
  if (!body.includes('@')) body = b64(body); // 旧式：整段 base64
  const at = body.lastIndexOf('@');
  let userinfo = decodeURIComponent(body.slice(0, at)), hostport = body.slice(at + 1);
  if (!userinfo.includes(':')) userinfo = b64(userinfo); // SIP002：method:password 做了 base64
  const colon = userinfo.indexOf(':');
  const method = userinfo.slice(0, colon).toLowerCase(), password = userinfo.slice(colon + 1);
  const hp = /^(\[[^\]]+\]|[^:]+):(\d+)\/?$/.exec(hostport);
  if (!hp) throw new Error('ss:// 缺少服务器地址或端口');
  if (!CIPHERS[method]) throw new Error(`不支持的 Shadowsocks 加密方式 ${method || '(空)'}（支持 ${Object.keys(CIPHERS).join(' / ')}）`);
  if (!password) throw new Error('ss:// 缺少密码');
  return { method, password, host: hp[1].replace(/^\[|\]$/g, ''), port: Number(hp[2]), tag };
}

/** OpenSSL EVP_BytesToKey（MD5，无 salt）：Shadowsocks 从密码派生主密钥的方式 */
export function evpBytesToKey(password, keyLen) {
  const parts = [];
  let prev = Buffer.alloc(0), total = 0;
  const pwd = Buffer.from(password, 'utf8');
  while (total < keyLen) {
    prev = createHash('md5').update(Buffer.concat([prev, pwd])).digest();
    parts.push(prev); total += prev.length;
  }
  return Buffer.concat(parts).subarray(0, keyLen);
}

/** 小端递增计数器。注意不能写 ++nonce[i] !== 0：Buffer 元素自增到 256 时表达式值是 256（存进去才回绕成 0），进位会被跳过 */
export function incrementNonce(nonce) {
  for (let i = 0; i < nonce.length; i++) { nonce[i] = (nonce[i] + 1) & 0xff; if (nonce[i] !== 0) break; }
  return nonce;
}

/** 一条连接一个方向的 AEAD 状态：子密钥 = HKDF-SHA1(主密钥, salt, "ss-subkey")，nonce 是小端递增计数器 */
function aead(spec, key, salt) {
  const subkey = Buffer.from(hkdfSync('sha1', key, salt, 'ss-subkey', spec.keyLen));
  const nonce = Buffer.alloc(NONCE_LEN);
  const bump = () => incrementNonce(nonce);
  const opts = { authTagLength: TAG_LEN };
  return {
    seal(plain) {
      const c = createCipheriv(spec.node, subkey, nonce, opts);
      const out = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
      bump();
      return out;
    },
    open(sealed) {
      const d = createDecipheriv(spec.node, subkey, nonce, opts);
      d.setAuthTag(sealed.subarray(sealed.length - TAG_LEN));
      const out = Buffer.concat([d.update(sealed.subarray(0, sealed.length - TAG_LEN)), d.final()]);
      bump();
      return out;
    },
  };
}

/**
 * 创建 SS 加解密器（客户端和测试用的假服务器共用）。
 *   encryptor()：返回 { head: salt, push(plain) → 密文 }；decryptor()：返回 { push(bytes) → 明文[] }（自动攒包）
 */
export function createCodec(method, password) {
  const spec = CIPHERS[method];
  if (!spec) throw new Error(`不支持的加密方式 ${method}`);
  const key = evpBytesToKey(password, spec.keyLen);
  return {
    saltLen: spec.saltLen,
    encryptor() {
      const salt = randomBytes(spec.saltLen), e = aead(spec, key, salt);
      return {
        head: salt,
        push(plain) {
          const out = [];
          for (let i = 0; i < plain.length; i += MAX_PAYLOAD) {
            const chunk = plain.subarray(i, i + MAX_PAYLOAD), len = Buffer.alloc(2);
            len.writeUInt16BE(chunk.length);
            out.push(e.seal(len), e.seal(chunk));
          }
          return Buffer.concat(out);
        },
      };
    },
    decryptor() {
      let buf = Buffer.alloc(0), d = null, want = null; // want：正在等待的 payload 长度
      return {
        push(bytes) {
          buf = buf.length ? Buffer.concat([buf, bytes]) : bytes;
          const out = [];
          for (;;) {
            if (!d) {
              if (buf.length < spec.saltLen) break;
              d = aead(spec, key, buf.subarray(0, spec.saltLen)); buf = buf.subarray(spec.saltLen);
            }
            if (want == null) {
              if (buf.length < 2 + TAG_LEN) break;
              want = d.open(buf.subarray(0, 2 + TAG_LEN)).readUInt16BE(0) & MAX_PAYLOAD; buf = buf.subarray(2 + TAG_LEN);
            }
            if (buf.length < want + TAG_LEN) break;
            out.push(d.open(buf.subarray(0, want + TAG_LEN))); buf = buf.subarray(want + TAG_LEN); want = null;
          }
          return out;
        },
      };
    },
  };
}

/** SOCKS5 请求里的地址段（ATYP + 地址 + 端口）长度；不够时返回 0 */
function addressLength(b) {
  if (b.length < 1) return 0;
  if (b[0] === 0x01) return b.length >= 7 ? 7 : 0;
  if (b[0] === 0x04) return b.length >= 19 ? 19 : 0;
  if (b[0] === 0x03) return b.length >= 2 && b.length >= 4 + b[1] ? 4 + b[1] : 0;
  return -1;
}

export function describeAddress(b) {
  const port = b.readUInt16BE(b.length - 2);
  if (b[0] === 0x01) return `${[...b.subarray(1, 5)].join('.')}:${port}`;
  if (b[0] === 0x03) return `${b.subarray(2, 2 + b[1]).toString('utf8')}:${port}`;
  return `[ipv6]:${port}`;
}

/**
 * 在 127.0.0.1 起一个 SOCKS5（无认证，仅 CONNECT）端口，把连接转成 Shadowsocks 发往节点。
 * 返回 { url: 'socks5h://127.0.0.1:port', server, node, close() }。
 */
export async function startShadowsocksProxy(ssUrl, { port = 0, host = '127.0.0.1', log = () => {}, connectTimeoutMs = 10_000 } = {}) {
  const node = parseShadowsocksUrl(ssUrl);
  const codec = createCodec(node.method, node.password);
  const server = net.createServer(client => {
    client.setNoDelay(true);
    let stage = 0, buf = Buffer.alloc(0), remote = null;
    const fail = (reply, why) => { if (reply && !client.destroyed) client.end(Buffer.from([0x05, reply, 0x00, 0x01, 0, 0, 0, 0, 0, 0])); if (why) log(`[ss] ${why}`); client.destroy(); remote?.destroy(); };
    client.on('error', () => fail());
    client.on('data', data => {
      if (stage === 2) return; // 已接管，由 pipe 处理
      buf = Buffer.concat([buf, data]);
      if (stage === 0) { // 握手：VER NMETHODS METHODS…
        if (buf.length < 2 || buf.length < 2 + buf[1]) return;
        if (buf[0] !== 0x05) return fail(0, '不是 SOCKS5 握手');
        buf = buf.subarray(2 + buf[1]); stage = 1;
        client.write(Buffer.from([0x05, 0x00]));
        if (!buf.length) return;
      }
      if (stage === 1) { // 请求：VER CMD RSV ATYP ADDR PORT
        if (buf.length < 4) return;
        if (buf[0] !== 0x05 || buf[1] !== 0x01) return fail(0x07, '只支持 CONNECT');
        const n = addressLength(buf.subarray(3));
        if (n < 0) return fail(0x08, '未知地址类型');
        if (!n) return;
        const target = Buffer.from(buf.subarray(3, 3 + n)), rest = buf.subarray(3 + n);
        buf = Buffer.alloc(0); stage = 2;
        tunnel(target, rest);
      }
    });
    function tunnel(target, early) {
      const enc = codec.encryptor(), dec = codec.decryptor();
      remote = net.connect({ host: node.host, port: node.port });
      remote.setNoDelay(true);
      remote.setTimeout(connectTimeoutMs, () => fail(0x04, `节点 ${node.host}:${node.port} 连接超时`));
      remote.once('connect', () => {
        remote.setTimeout(0);
        remote.write(Buffer.concat([enc.head, enc.push(Buffer.concat([target, early]))]));
        client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        client.on('data', d => { if (!remote.write(enc.push(d))) client.pause(); });
        remote.on('drain', () => client.resume());
        client.on('end', () => remote.end());
      });
      remote.on('data', d => {
        let plain;
        try { plain = dec.push(d); } catch { return fail(0, `来自 ${node.host} 的数据无法解密（密码或加密方式不对？）`); }
        for (const p of plain) if (!client.write(p)) remote.pause();
      });
      client.on('drain', () => remote.resume());
      remote.on('end', () => client.end());
      remote.on('close', () => client.destroy());
      remote.on('error', e => fail(0x05, `节点 ${node.host}:${node.port} 出错：${e.code || e.message}（目标 ${describeAddress(target)}）`));
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  server.unref();
  const url = `socks5h://${host}:${server.address().port}`;
  return { url, server, node, close: () => new Promise(resolve => server.close(resolve)) };
}
