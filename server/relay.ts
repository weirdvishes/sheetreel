// A tiny in-memory relay that lives inside the local dev/preview server, so a
// phone on the same Wi-Fi can hand photos to the computer. Nothing is stored on
// disk and nothing leaves your network.
import type { Plugin, Connect } from 'vite';
import type { ServerResponse } from 'node:http';
import { networkInterfaces } from 'node:os';
import { randomBytes } from 'node:crypto';

type Role = 'desk' | 'phone';
interface Room {
  photos: Map<string, { data: Buffer; type: string }>;
  listeners: Map<Role, Set<ServerResponse>>;
  touched: number;
}

const rooms = new Map<string, Room>();
const MAX_PHOTO = 40 * 1024 * 1024;
const ROOM_RE = /^[A-Z0-9]{4,12}$/;

function room(id: string): Room {
  let r = rooms.get(id);
  if (!r) {
    r = { photos: new Map(), listeners: new Map([['desk', new Set()], ['phone', new Set()]]), touched: Date.now() };
    rooms.set(id, r);
  }
  r.touched = Date.now();
  return r;
}

function send(r: Room, to: Role, event: string, data: unknown) {
  for (const res of r.listeners.get(to)!) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(body));
}

function readBody(req: Connect.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces()))
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  return out;
}

const handler: Connect.NextHandleFunction = async (req, res, next) => {
  const url = new URL(req.url ?? '/', 'http://x');
  if (!url.pathname.startsWith('/api/')) return next();

  if (url.pathname === '/api/info') return json(res, 200, { relay: true, lan: lanAddresses() });

  const m = url.pathname.match(/^\/api\/relay\/([^/]+)\/(events|photo|message)(?:\/([a-z0-9]+))?$/);
  if (!m || !ROOM_RE.test(m[1])) return json(res, 404, { error: 'not found' });
  const r = room(m[1]);
  const action = m[2];

  // Server-sent events for one side of the room
  if (action === 'events' && req.method === 'GET') {
    const role = (url.searchParams.get('role') === 'phone' ? 'phone' : 'desk') as Role;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(`event: hello\ndata: {}\n\n`);
    r.listeners.get(role)!.add(res);
    send(r, role === 'phone' ? 'desk' : 'phone', 'peer', { role, connected: true });
    // tell the newcomer whether the other side is already here
    if (r.listeners.get(role === 'phone' ? 'desk' : 'phone')!.size) res.write(`event: peer\ndata: ${JSON.stringify({ role: role === 'phone' ? 'desk' : 'phone', connected: true })}\n\n`);
    const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
    req.on('close', () => {
      clearInterval(ping);
      r.listeners.get(role)!.delete(res);
      send(r, role === 'phone' ? 'desk' : 'phone', 'peer', { role, connected: r.listeners.get(role)!.size > 0 });
    });
    return;
  }

  // Phone uploads a photo; desk is told about it
  if (action === 'photo' && req.method === 'POST') {
    try {
      const data = await readBody(req, MAX_PHOTO);
      const id = randomBytes(6).toString('hex');
      r.photos.set(id, { data, type: String(req.headers['content-type'] || 'image/jpeg') });
      const hint = Number(req.headers['x-sheet-hint']);
      send(r, 'desk', 'photo', { id, size: data.length, sheetHint: Number.isFinite(hint) && hint >= 0 ? hint : null });
      return json(res, 200, { id, delivered: r.listeners.get('desk')!.size > 0 });
    } catch {
      return json(res, 413, { error: 'photo too large' });
    }
  }

  // Desk fetches a photo once
  if (action === 'photo' && req.method === 'GET' && m[3]) {
    const p = r.photos.get(m[3]);
    if (!p) return json(res, 404, { error: 'gone' });
    r.photos.delete(m[3]);
    res.statusCode = 200;
    res.setHeader('content-type', p.type);
    res.setHeader('cache-control', 'no-store');
    return res.end(p.data);
  }

  // Small JSON messages between the two sides (e.g. scan results back to the phone)
  if (action === 'message' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8'));
      const to: Role = body.to === 'desk' ? 'desk' : 'phone';
      send(r, to, 'message', body.data ?? null);
      return json(res, 200, { ok: true });
    } catch {
      return json(res, 400, { error: 'bad message' });
    }
  }
  return json(res, 405, { error: 'method not allowed' });
};

// Forget rooms nobody has used for two hours
setInterval(() => {
  const cutoff = Date.now() - 2 * 3600_000;
  for (const [id, r] of rooms) if (r.touched < cutoff && !r.listeners.get('desk')!.size && !r.listeners.get('phone')!.size) rooms.delete(id);
}, 600_000).unref();

export function relayPlugin(): Plugin {
  return {
    name: 'sheetreel-relay',
    configureServer(server) { server.middlewares.use(handler); },
    configurePreviewServer(server) { server.middlewares.use(handler); },
  };
}
