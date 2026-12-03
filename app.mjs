import { createServer } from 'node:http'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const { Pool } = pg
const appOrigin = process.env.PUBLIC_ORIGIN || process.env.RENDER_EXTERNAL_URL
if (appOrigin && !process.env.DATABASE_URL) throw new Error('Hosted mode requires DATABASE_URL')
const database = new URL(process.env.DATABASE_URL || 'postgresql://slot:local-demo@127.0.0.1:7544/slot')
if (appOrigin) {
  for (const param of ['sslmode','sslcert','sslkey','sslrootcert','uselibpqcompat']) database.searchParams.delete(param)
}
const databaseTls = appOrigin ? { rejectUnauthorized: true } : undefined
if (databaseTls && database.hostname.endsWith('.pooler.supabase.com')) {
  databaseTls.ca = await readFile(new URL('./supabase-root-2021-ca.crt', import.meta.url), 'utf8')
}
const pool = new Pool({
  connectionString: database.href,
  ssl: databaseTls,
  connectionTimeoutMillis: 6000,
  max: 8,
})
const venues = new Map([['library', 'Library Room'], ['studio', 'Community Studio']])
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/
const projection = 'id, venue, guest, starts_at, ends_at, state'
const sha = value => createHash('sha256').update(value).digest('hex')

class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status }
}

function parseInterval(data) {
  const { venue, start, end } = data
  const guest = typeof data.guest === 'string' ? data.guest.trim() : ''
  const a = Date.parse(start), b = Date.parse(end)
  const canonical = (value, time) => Number.isFinite(time) &&
    new Date(time).toISOString() === value.replace(/(?<!\.\d{3})Z$/, '.000Z')
  if (!venues.has(venue) || !guest || guest.length > 80 || !timestamp.test(start) || !timestamp.test(end)
      || !canonical(start, a) || !canonical(end, b) || b - a < 15 * 60000 || b - a > 8 * 3600000) {
    throw new RequestError(422, 'Choose a venue, enter a name, and select a 15-minute to 8-hour interval.')
  }
  return { venue, guest, start: new Date(a).toISOString(), end: new Date(b).toISOString() }
}

async function transaction(operation) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await operation(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally { client.release() }
}

async function lockWorkspace(client, id) {
  await client.query('SELECT id FROM workspace WHERE id=$1 FOR UPDATE', [id])
}

async function available(client, workspace, venue, start, end) {
  const { rowCount } = await client.query(
    "SELECT 1 FROM booking WHERE workspace=$1 AND venue=$2 AND state='confirmed' AND tstzrange(starts_at,ends_at,'[)') && tstzrange($3,$4,'[)') LIMIT 1",
    [workspace, venue, start, end])
  return rowCount === 0
}

async function reserve(id, key, input) {
  const { venue, guest, start, end } = parseInterval(input)
  if (!UUID.test(key)) throw new RequestError(400, 'A valid Idempotency-Key header is required.')
  const fingerprint = sha(JSON.stringify({ venue, guest, start, end }))
  return transaction(async client => {
    await lockWorkspace(client, id)
    const prior = await client.query(`SELECT ${projection}, fingerprint FROM booking WHERE workspace=$1 AND request_key=$2`, [id, key])
    if (prior.rowCount) {
      const { fingerprint: existing, ...row } = prior.rows[0]
      if (existing !== fingerprint) throw new RequestError(409, 'That request key already belongs to another booking.')
      return { replayed: true, booking: row }
    }
    const { rows: [quota] } = await client.query('SELECT count(*)::integer AS used FROM booking WHERE workspace=$1', [id])
    if (quota.used >= 200) throw new RequestError(422, 'This demo workspace has reached its reservation limit.')
    const state = await available(client, id, venue, start, end) ? 'confirmed' : 'waiting'
    const { rows: [row] } = await client.query(
      `INSERT INTO booking(id,workspace,venue,guest,starts_at,ends_at,state,request_key,fingerprint)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${projection}`,
      [randomUUID(), id, venue, guest, start, end, state, key, fingerprint])
    return { replayed: false, booking: row }
  })
}

async function cancel(workspace, booking) {
  return transaction(async client => {
    await lockWorkspace(client, workspace)
    const { rows: [row] } = await client.query(
      'SELECT state, venue FROM booking WHERE workspace=$1 AND id=$2', [workspace, booking])
    if (!row) throw new RequestError(404, 'Booking was not found.')
    if (row.state === 'cancelled') return { cancelled: booking, promoted: [] }
    await client.query("UPDATE booking SET state='cancelled' WHERE workspace=$1 AND id=$2", [workspace, booking])
    const promoted = []
    if (row.state === 'confirmed') {
      const { rows } = await client.query(
        "SELECT id,starts_at,ends_at FROM booking WHERE workspace=$1 AND venue=$2 AND state='waiting' ORDER BY created_at,id",
        [workspace, row.venue])
      for (const candidate of rows) {
        if (await available(client, workspace, row.venue, candidate.starts_at, candidate.ends_at)) {
          await client.query("UPDATE booking SET state='confirmed' WHERE workspace=$1 AND id=$2", [workspace, candidate.id])
          promoted.push(candidate.id)
        }
      }
    }
    return { cancelled: booking, promoted }
  })
}

const page = await readFile(new URL('./index.html', import.meta.url), 'utf8')
const script = page.match(/<script>([\s\S]+?)<\/script>/)[1]
const style = page.match(/<style>([\s\S]+?)<\/style>/)[1]
const fingerprint = value => createHash('sha256').update(value).digest('base64')
const security = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': `default-src 'self'; script-src 'sha256-${fingerprint(script)}'; style-src 'sha256-${fingerprint(style)}'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
}
const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8')

function reply(res, code, object) {
  res.writeHead(code, {'Content-Type':'application/json','Cache-Control':'no-store',...security})
  res.end(JSON.stringify(object))
}

async function readJson(req) {
  if (req.headers['content-type'] !== 'application/json') throw new RequestError(415, 'Send application/json.')
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > 4096) throw new RequestError(413, 'Request is too large.')
    chunks.push(chunk)
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error()
    return data
  } catch { throw new RequestError(400, 'Invalid JSON object.') }
}

async function createWorkspace(token) {
  await transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(803612)')
    await client.query("DELETE FROM workspace WHERE created_at <= now() - interval '4 hours'")
    const { rows: [capacity] } = await client.query('SELECT count(*)::integer AS active FROM workspace')
    if (capacity.active >= 200) throw new RequestError(429, 'The public demo is full. Try again later.')
    await client.query('INSERT INTO workspace(id,token_hash) VALUES($1,$2)', [randomUUID(), sha(token)])
  })
}

export async function createApp({publicOrigin = appOrigin ?? null} = {}) {
  if (publicOrigin && new URL(publicOrigin).protocol !== 'https:') throw new Error('Public origin must use HTTPS')
  const origin = publicOrigin ? new URL(publicOrigin).origin : null
  await pool.query(schema)
  return createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost')
    try {
      if (pathname === '/' && req.method === 'GET') {
        res.writeHead(200, {'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store',...security})
        res.end(page)
        return
      }
      if (pathname === '/health' && req.method === 'GET') {
        await pool.query('SELECT 1')
        return reply(res, 200, {status:'ok'})
      }
      if (req.method !== 'GET' && (req.headers['x-slotcouncil'] !== 'demo' ||
          (origin && req.headers.origin !== origin))) {
        throw new RequestError(403, 'Open the demo from the same site.')
      }
      if (pathname === '/api/session' && req.method === 'POST') {
        const token = randomBytes(32).toString('hex')
        await createWorkspace(token)
        const secure = origin ? '; Secure' : ''
        res.setHeader('Set-Cookie', `slotcouncil=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=14400${secure}`)
        return reply(res, 201, {venues:[...venues]})
      }
      const token = /(?:^|;\s*)slotcouncil=([0-9a-f]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1]
      const { rows: [workspace] } = token
        ? await pool.query("SELECT id FROM workspace WHERE token_hash=$1 AND created_at > now() - interval '4 hours'", [sha(token)])
        : { rows: [] }
      if (!workspace) throw new RequestError(401, 'Start your demo workspace first.')
      if (pathname === '/api/bookings' && req.method === 'GET') {
        const { rows } = await pool.query(
          `SELECT ${projection} FROM booking WHERE workspace=$1 ORDER BY created_at,id LIMIT 200`, [workspace.id])
        return reply(res, 200, {bookings:rows})
      }
      if (pathname === '/api/bookings' && req.method === 'POST') {
        const result = await reserve(workspace.id, req.headers['idempotency-key'], await readJson(req))
        return reply(res, result.replayed ? 200 : 201, result)
      }
      const target = /^\/api\/bookings\/([0-9a-f-]+)\/cancel$/i.exec(pathname)
      if (req.method === 'POST' && target && UUID.test(target[1])) {
        return reply(res, 200, await cancel(workspace.id, target[1]))
      }
      throw new RequestError(404, 'Not found.')
    } catch (error) {
      if (error instanceof RequestError) return reply(res, error.status, {error:error.message})
      console.error(error.code || error.name)
      return reply(res, 500, {error:'The demo service could not complete the request.'})
    }
  })
}

export function closePool() { return pool.end() }

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const host = process.env.HOST || '127.0.0.1'
  const port = Number(process.env.PORT || 8762)
  const app = await createApp()
  app.listen(port, host, () => console.log(`SlotCouncil listening on ${host}:${port}`))
}
