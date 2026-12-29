// Når kan du? Liten server for avstemninger. Ingen npm-pakker: bare Node 24 og SQLite.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? '127.0.0.1';
const DATA = process.env.DATA_DIR ?? './data';
const ORIGIN = process.env.ALLOW_ORIGIN ?? ''; // f.eks. https://navn.github.io hvis siden ligger der
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const KEEP_DAYS = 30;

const MAX = { body: 20_000, title: 80, name: 60, slots: 60, answers: 300 };

mkdirSync(join(DATA, 'backup'), { recursive: true });
const db = new DatabaseSync(join(DATA, 'avstemning.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA secure_delete = ON;
  CREATE TABLE IF NOT EXISTS poll (
    id TEXT PRIMARY KEY, key_hash TEXT NOT NULL, title TEXT NOT NULL, minutes INTEGER NOT NULL,
    slots TEXT NOT NULL, last_day TEXT NOT NULL, won INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS answer (
    id INTEGER PRIMARY KEY, poll_id TEXT NOT NULL REFERENCES poll(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL, name TEXT NOT NULL, picks TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS answer_poll ON answer(poll_id);
`);

type Slot = { d: string; t: string };
type Poll = { id: string; key_hash: string; title: string; minutes: number; slots: string; last_day: string; won: number | null };
type Answer = { id: number; name: string; picks: string };

class Fail extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const token = (bytes: number) => randomBytes(bytes).toString('base64url');
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const same = (a: string, b: string) => timingSafeEqual(Buffer.from(a), Buffer.from(b));
const isoDay = (offset: number) => new Date(Date.now() + offset * 864e5).toISOString().slice(0, 10);

function text(v: unknown, max: number, what: string): string {
  const s = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
  if (!s || s.length > max) throw new Fail(400, `${what} mangler eller er for lang.`);
  return s;
}

function readSlots(v: unknown): Slot[] {
  if (!Array.isArray(v) || !v.length || v.length > MAX.slots) throw new Fail(400, `Velg mellom 1 og ${MAX.slots} tidspunkter.`);
  const seen = new Map<string, Slot>();
  for (const s of v as Partial<Slot>[]) {
    const d = String(s?.d), t = String(s?.t);
    const real = /^\d{4}-\d\d-\d\d$/.test(d) && !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().startsWith(d);
    if (!real || !/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) throw new Fail(400, 'Et av tidspunktene er ugyldig.');
    if (d < isoDay(-1) || d > isoDay(730)) throw new Fail(400, 'Tidspunktene må være fram i tid, og innen to år.');
    seen.set(d + t, { d, t });
  }
  return [...seen.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, s]) => s);
}

function readPicks(v: unknown, count: number): number[] {
  if (!Array.isArray(v) || v.some(i => !Number.isInteger(i) || i < 0 || i >= count)) throw new Fail(400, 'Svaret er ugyldig.');
  return [...new Set(v as number[])].sort((a, b) => a - b);
}

function getPoll(id: string): Poll {
  const p = db.prepare('SELECT * FROM poll WHERE id = ?').get(id) as Poll | undefined;
  if (!p) throw new Fail(404, 'Fant ikke avstemningen. Den kan være slettet.');
  return p;
}
const bearer = (req: IncomingMessage) => /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
function requireOwner(req: IncomingMessage, p: Poll) {
  const k = bearer(req);
  if (!k || !same(hash(k), p.key_hash)) throw new Fail(403, 'Denne lenken gir ikke tilgang til resultatet.');
}

// Enkel bremse per IP-adresse, bare i minnet. Adressene lagres aldri i databasen.
let hits = new Map<string, number>();
setInterval(() => { hits = new Map(); }, 3600e3).unref();
function limit(req: IncomingMessage, kind: string, max: number) {
  const fwd = TRUST_PROXY ? String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1)?.trim() : '';
  const k = kind + (fwd || req.socket.remoteAddress);
  const n = (hits.get(k) ?? 0) + 1;
  hits.set(k, n);
  if (n > max) throw new Fail(429, 'For mange forsøk. Vent litt og prøv igjen.');
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX.body) throw new Fail(413, 'For mye data.');
    parts.push(c as Buffer);
  }
  try {
    const v = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch { /* faller gjennom */ }
  throw new Fail(400, 'Ugyldig forespørsel.');
}

async function api(req: IncomingMessage, path: string[]): Promise<unknown> {
  const [id, part, sub] = path;
  const m = req.method;

  if (!id && m === 'POST') {
    limit(req, 'ny', 30);
    const b = await body(req);
    const title = text(b.title, MAX.title, 'Tittelen');
    const minutes = Number(b.minutes);
    if (!Number.isInteger(minutes) || minutes < 15 || minutes > 720) throw new Fail(400, 'Varigheten er ugyldig.');
    const slots = readSlots(b.slots);
    const poll = { id: token(9), key: token(24) };
    db.prepare('INSERT INTO poll (id, key_hash, title, minutes, slots, last_day) VALUES (?, ?, ?, ?, ?, ?)')
      .run(poll.id, hash(poll.key), title, minutes, JSON.stringify(slots), slots.at(-1)!.d);
    return poll;
  }
  if (!id) throw new Fail(404, 'Fant ikke siden.');
  const p = getPoll(id);
  const slots = JSON.parse(p.slots) as Slot[];

  if (!part && m === 'GET') {
    const open = { title: p.title, minutes: p.minutes, slots, won: p.won };
    if (!bearer(req)) return open; // de som svarer, ser ikke andres navn
    requireOwner(req, p);
    const rows = db.prepare('SELECT id, name, picks FROM answer WHERE poll_id = ? ORDER BY id').all(id) as Answer[];
    return { ...open, answers: rows.map(a => ({ id: a.id, name: a.name, picks: JSON.parse(a.picks) })) };
  }
  if (!part && m === 'DELETE') {
    requireOwner(req, p);
    db.prepare('DELETE FROM poll WHERE id = ?').run(id);
    return {};
  }
  if (part === 'won' && m === 'PUT') {
    requireOwner(req, p);
    const { won } = await body(req);
    if (won !== null && !(Number.isInteger(won) && (won as number) >= 0 && (won as number) < slots.length)) throw new Fail(400, 'Ugyldig valg.');
    db.prepare('UPDATE poll SET won = ? WHERE id = ?').run(won as number | null, id);
    return {};
  }
  if (part === 'answers' && !sub && m === 'POST') {
    limit(req, 'svar', 400);
    const b = await body(req);
    const name = text(b.name, MAX.name, 'Navnet');
    const picks = JSON.stringify(readPicks(b.picks, slots.length));
    if (getPoll(id).won !== null) throw new Fail(409, 'Tidspunktet er allerede bestemt.');
    if (typeof b.token === 'string') {
      const r = db.prepare('UPDATE answer SET name = ?, picks = ? WHERE poll_id = ? AND token_hash = ?').run(name, picks, id, hash(b.token));
      if (r.changes) return { token: b.token };
    }
    const { n } = db.prepare('SELECT count(*) AS n FROM answer WHERE poll_id = ?').get(id) as { n: number };
    if (n >= MAX.answers) throw new Fail(409, 'Avstemningen er full.');
    const t = token(24);
    db.prepare('INSERT INTO answer (poll_id, token_hash, name, picks) VALUES (?, ?, ?, ?)').run(id, hash(t), name, picks);
    return { token: t };
  }
  if (part === 'answers' && sub && m === 'DELETE') {
    requireOwner(req, p);
    db.prepare('DELETE FROM answer WHERE poll_id = ? AND id = ?').run(id, Number(sub) || 0);
    return {};
  }
  throw new Fail(404, 'Fant ikke siden.');
}

const page = readFileSync(join(import.meta.dirname, 'index.html'));

async function handle(req: IncomingMessage, res: ServerResponse) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex');
  res.setHeader('X-Frame-Options', 'DENY');
  if (ORIGIN) {
    res.setHeader('Access-Control-Allow-Origin', ORIGIN);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE');
    res.setHeader('Vary', 'Origin');
  }
  const path = (req.url ?? '/').split('?')[0];
  if (path.startsWith('/api/polls')) {
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
    let status = 200, out: unknown;
    try {
      out = await api(req, path.split('/').slice(3).filter(Boolean));
    } catch (e) {
      status = e instanceof Fail ? e.status : 500;
      out = { error: e instanceof Fail ? e.message : 'Noe gikk galt på serveren.' };
      if (status === 500) console.error(e);
    }
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(out));
    return;
  }
  if (path === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }).end(page);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Fant ikke siden.');
}

// Sletter gamle avstemninger, og tar én sikkerhetskopi per dag (de sju siste beholdes).
function tidy() {
  try {
    db.prepare('DELETE FROM poll WHERE last_day < ?').run(isoDay(-KEEP_DAYS));
    const dir = join(DATA, 'backup'), name = `${isoDay(0)}.db`;
    if (!readdirSync(dir).includes(name)) db.prepare('VACUUM INTO ?').run(join(dir, name));
    for (const f of readdirSync(dir).filter(f => f.endsWith('.db')).sort().slice(0, -7)) rmSync(join(dir, f));
  } catch (e) { console.error('Opprydding feilet', e); }
}
tidy();
setInterval(tidy, 3600e3).unref();

const server = createServer((req, res) => { void handle(req, res); });
server.listen(PORT, HOST, () => console.log(`Kjører på http://${HOST}:${PORT}`));
for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => { server.close(); db.close(); process.exit(0); });
