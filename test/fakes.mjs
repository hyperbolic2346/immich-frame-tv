// A pretend Immich server and a pretend Frame TV, so the whole job can be tested without either.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

const listen = (server, port = 0) => new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', () => resolve(server.address().port)));

// `photos` is a list of { id, body, time, make }.
export async function fakeImmich(photos) {
  const calls = [];
  const items = photos.map((p) => ({ id: p.id, localDateTime: p.time, exifInfo: { make: p.make } }));
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const url = req.url.split('?')[0];
    calls.push({ url, key: req.headers['x-api-key'], body: body && JSON.parse(body) });
    const answer = (data) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(data)); };
    if (url === '/api/people') return answer({ people: [{ id: 'p1', name: 'Someone' }, { id: 'p2', name: '' }], hasNextPage: false });
    if (url === '/api/albums') return answer([{ id: 'veto', albumName: 'Not on TV' }, { id: 'other', albumName: 'Other' }]);
    if (url === '/api/search/random') return answer(items);
    if (url === '/api/search/metadata' || url === '/api/search/smart') return answer({ assets: { items: [] } });
    const photo = photos.find((p) => url === `/api/assets/${p.id}/original`);
    if (photo) return res.end(photo.body);
    res.statusCode = 404; res.end('not found');
  });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}`, calls, close: () => server.close() };
}

function certificate() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frame-cert-'));
  const [keyOut, out] = [path.join(dir, 'key.pem'), path.join(dir, 'cert.pem')];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=fake-tv', '-keyout', keyOut, '-out', out], { stdio: 'ignore', env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
  const pair = { key: fs.readFileSync(keyOut), cert: fs.readFileSync(out) };
  fs.rmSync(dir, { recursive: true });
  return pair;
}

// Speaks just enough of the art service on port 8002, the port every Frame TV uses.
export async function fakeTv() {
  const tv = { photos: new Map([['MY_F0001', { image_date: '2020:01:01 00:00:00' }]]), slideshow: { value: 'off', category_id: 'MY-C0002' }, connections: 0, uploads: 0, failUpload: 0 };
  let next = 2;
  const handle = async (request, reply) => {
    const id = request.request_id;
    if (request.request === 'get_slideshow_status') return reply({ request_id: id, event: 'slideshow_status', ...tv.slideshow });
    if (request.request === 'set_slideshow_status') { tv.slideshow = { value: request.value, category_id: request.category_id, type: request.type }; return reply({ request_id: id, event: 'slideshow_changed' }); }
    if (request.request === 'get_content_list') return reply({ request_id: id, event: 'content_list', content_list: JSON.stringify([{ content_id: 'SAM-1', category_id: 'MY-C0004' }, ...[...tv.photos].map(([content_id, p]) => ({ content_id, category_id: 'MY-C0002', image_date: p.image_date }))]) });
    if (request.request === 'delete_image_list') { for (const { content_id } of request.content_id_list) tv.photos.delete(content_id); return reply({ request_id: id, event: 'image_deleted' }); }
    if (request.request === 'send_image') {
      if (++tv.uploads === tv.failUpload) return reply({ request_id: id, event: 'error', error_code: '-1' });
      const key = crypto.randomUUID();
      const transfer = net.createServer(async (socket) => {
        const chunks = [];
        for await (const chunk of socket) chunks.push(chunk);
        transfer.close();
        const all = Buffer.concat(chunks), size = all.readUInt32BE(0);
        const header = JSON.parse(all.subarray(4, 4 + size)), jpeg = all.subarray(4 + size);
        if (header.secKey !== key || header.fileLength !== jpeg.length || jpeg.length !== request.file_size) return reply({ event: 'error', error_code: 'bad transfer' });
        const content_id = `MY_F${String(next++).padStart(4, '0')}`;
        tv.photos.set(content_id, { image_date: request.image_date, jpeg });
        reply({ event: 'image_added', content_id });
      });
      const port = await listen(transfer);
      return reply({ request_id: id, event: 'ready_to_use', conn_info: JSON.stringify({ ip: '127.0.0.1', port: String(port), key, secured: false }) });
    }
    reply({ request_id: id, event: 'error', error_code: 'unknown request' });
  };
  const open = new Set();
  const server = tls.createServer(certificate(), (socket) => {
    open.add(socket); socket.on('close', () => open.delete(socket));
    let buffer = Buffer.alloc(0), upgraded = false;
    const send = (message) => {
      const data = Buffer.from(JSON.stringify(message));
      const head = data.length < 126 ? Buffer.from([0x81, data.length]) : Buffer.from([0x81, 126, data.length >> 8, data.length & 255]);
      if (!socket.destroyed) socket.write(Buffer.concat([head, data]));
    };
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const end = buffer.indexOf('\r\n\r\n');
        if (end < 0) return;
        upgraded = true; tv.connections++;
        buffer = buffer.subarray(end + 4);
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
        send({ event: 'ms.channel.connect' }); send({ event: 'ms.channel.ready' });
      }
      while (buffer.length >= 6) {
        let size = buffer[1] & 127, at = 2;
        if (size === 126) { if (buffer.length < 8) return; size = buffer.readUInt16BE(2); at = 4; }
        if (buffer.length < at + 4 + size) return;
        const mask = buffer.subarray(at, at + 4), data = Buffer.from(buffer.subarray(at + 4, at + 4 + size)), opcode = buffer[0] & 15;
        for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
        buffer = buffer.subarray(at + 4 + size);
        if (opcode === 8) { socket.end(); return; }
        if (opcode === 1) handle(JSON.parse(JSON.parse(data).params.data), (d) => send({ event: 'd2d_service_message', data: JSON.stringify(d) }));
      }
    });
  });
  await listen(server, 8002);
  // Off means nothing listens on the port, so connections are refused.
  tv.off = () => { for (const socket of open) socket.destroy(); return new Promise((done) => server.close(done)); };
  tv.on = () => listen(server, 8002);
  tv.close = () => server.close();
  return tv;
}
