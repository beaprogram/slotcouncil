import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'

const site = new URL(process.argv[2] ?? 'http://127.0.0.1:8762')
if (site.pathname !== '/' || site.username || site.password || site.search || site.hash) {
  throw new Error('Supply the app origin, for example https://your-service.onrender.com')
}
const hosted = site.protocol === 'https:'
if (!hosted && !['127.0.0.1','localhost'].includes(site.hostname)) {
  throw new Error('A public deployment must use HTTPS.')
}

async function check(path, {body, token, id = randomUUID()} = {}) {
  return fetch(new URL(path, site), {
    ...(body === undefined ? {} : {method:'POST',body:JSON.stringify(body)}),
    headers:{
      'Content-Type':'application/json',
      'X-SlotCouncil':'demo',
      'Idempotency-Key':id,
      Origin:site.origin,
      ...(token ? {Cookie:token} : {}),
    },
    signal:AbortSignal.timeout(12000),
  })
}

async function waitForHealth() {
  for (let round=0; round<6; round++) {
    try {
      const response = await check('/health')
      if (response.ok && (await response.json()).status === 'ok') return
    } catch {}
    await wait(5000)
  }
  throw new Error('The app or database did not become ready.')
}

async function newWorkspace() {
  const response = await check('/api/session',{body:{}})
  assert.equal(response.status,201)
  const cookie = response.headers.get('set-cookie')
  assert.ok(cookie)
  assert.match(cookie,/HttpOnly; SameSite=Strict/)
  if (hosted) assert.match(cookie,/; Secure(?:;|$)/)
  return cookie.split(';')[0]
}

await waitForHealth()
const page = await check('/')
assert.equal(page.status,200)
assert.match(await page.text(),/<title>SlotCouncil/)
assert.match(page.headers.get('content-security-policy'),/frame-ancestors 'none'/)
const token = await newWorkspace()
const other = await newWorkspace()
const date = new Date(Date.now()+86_400_000).toISOString().slice(0,10)
const booking = name => ({venue:'library',guest:name,start:date+'T17:00:00Z',end:date+'T18:00:00Z'})
const key = randomUUID()
const create = await check('/api/bookings',{body:booking('Avery Smoke'),token,id:key})
assert.equal(create.status,201)
const first = (await create.json()).booking
assert.equal(first.state,'confirmed')
const replay = await check('/api/bookings',{body:booking('Avery Smoke'),token,id:key})
assert.equal(replay.status,200)
assert.equal((await replay.json()).booking.id,first.id)
const waiting = (await (await check('/api/bookings',{body:booking('Morgan Smoke'),token})).json()).booking
assert.equal(waiting.state,'waiting')
const denied = await check('/api/bookings/'+first.id+'/cancel',{body:{},token:other})
assert.equal(denied.status,404)
const cancel = await check('/api/bookings/'+first.id+'/cancel',{body:{},token})
assert.equal(cancel.status,200)
assert.deepEqual((await cancel.json()).promoted,[waiting.id])
const refreshed = (await (await check('/api/bookings',{token})).json()).bookings
assert.equal(refreshed.find(row=>row.id===waiting.id).state,'confirmed')
console.log('SlotCouncil passed page, database readiness, secure session, overlap, replay, isolation, and promotion checks.')
