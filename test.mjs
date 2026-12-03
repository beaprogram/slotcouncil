import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { test } from 'node:test'
import { closePool, createApp } from './app.mjs'

test('parallel overlapping reservations, idempotency, promotion, adjacency, and isolation', async () => {
  const server = await createApp()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port
  const headers = { 'x-slotcouncil': 'demo', 'content-type':'application/json' }
  async function newClient() {
    const session = await fetch(url+'/api/session', {method:'POST',headers})
    assert.equal(session.status, 201)
    const cookie = session.headers.get('set-cookie').split(';',1)[0]
    return (path, data, key = randomUUID()) => fetch(url+path, {
      method: data === undefined ? 'GET' : 'POST',
      headers:{...headers, cookie, 'idempotency-key':key},
      body: data === undefined ? undefined : JSON.stringify(data),
    })
  }
  try {
    const client = await newClient()
    const other = await newClient()
    const request = guest => ({guest,venue:'library',start:'2030-01-21T11:00:00Z',end:'2030-01-21T12:00:00Z'})
    const invalid = await client('/api/bookings', {...request('Invalid'),start:'2030-02-30T11:00:00Z',end:'2030-02-30T12:00:00Z'})
    assert.equal(invalid.status,422)
    const key = randomUUID()
    const arrivals = await Promise.all([
      client('/api/bookings', request('Avery'), key),
      client('/api/bookings', request('Maya')),
      client('/api/bookings', request('Kai')),
      client('/api/bookings', request('Avery'), key),
    ])
    assert.deepEqual(arrivals.map(r=>r.status).sort(), [200,201,201,201])
    const records = await Promise.all(arrivals.map(r=>r.json()))
    assert.equal(records[0].booking.id, records[3].booking.id)
    assert.equal((await client('/api/bookings', request('Changed'), key)).status, 409)
    const {bookings} = await (await client('/api/bookings')).json()
    assert.deepEqual(bookings.map(x=>x.state).sort(), ['confirmed','waiting','waiting'])
    const confirmed = bookings.find(row=>row.state==='confirmed')
    const firstWaiting = bookings.find(row=>row.state==='waiting')
    assert.equal((await other('/api/bookings/'+confirmed.id+'/cancel',{})).status, 404)
    assert.deepEqual((await (await other('/api/bookings')).json()).bookings, [])
    const cancel = await (await client('/api/bookings/'+confirmed.id+'/cancel',{})).json()
    assert.deepEqual(cancel.promoted, [firstWaiting.id])
    const nextSlot = await (await client('/api/bookings', {...request('Robin'),start:'2030-01-21T12:00:00Z',end:'2030-01-21T13:00:00Z'})).json()
    assert.equal(nextSlot.booking.state,'confirmed')
    const publicServer = await createApp({publicOrigin:'https://slot.example'})
    publicServer.listen(0, '127.0.0.1')
    await once(publicServer, 'listening')
    try {
      const publicUrl = 'http://127.0.0.1:' + publicServer.address().port + '/api/session'
      const rejected = await fetch(publicUrl, {method:'POST',headers:{...headers, origin:'https://other.example'}})
      assert.equal(rejected.status,403)
      const allowed = await fetch(publicUrl, {method:'POST',headers:{...headers, origin:'https://slot.example'}})
      assert.equal(allowed.status,201)
      assert.match(allowed.headers.get('set-cookie'),/HttpOnly; SameSite=Strict; Max-Age=14400; Secure/)
    } finally { await new Promise(resolve => publicServer.close(resolve)) }
  } finally {
    await new Promise(resolve => server.close(resolve))
    await closePool()
  }
})
