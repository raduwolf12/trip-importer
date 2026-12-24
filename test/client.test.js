'use strict'
// client/index.html has no module system: pull the function under test out of the file itself.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const html = fs.readFileSync(path.join(__dirname, '..', 'client', 'index.html'), 'utf8')
const extract = (name, ...args) => new Function('setTimeout', html.match(new RegExp('function ' + name + '[\\s\\S]*?\\r?\\n}'))[0] + '\nreturn ' + name)(...args)
const groupStepPhotos = extract('groupStepPhotos')

test('an import stops only after repeated rounds without progress, pausing between them', async () => {
  const waits = []
  const isStuck = extract('makeStuckCheck', (fn, ms) => { waits.push(ms); fn() })()
  assert.equal(await isStuck({ days: 1 }), false)
  assert.equal(await isStuck({ days: 2 }), false)
  assert.deepEqual(waits, []) // no delay while it progresses
  assert.equal(await isStuck({ days: 2, errors: ['x'] }), false)
  assert.equal(await isStuck({ days: 3 }), false) // progress resets the count
  for (let i = 0; i < 4; i++) assert.equal(await isStuck({ days: 3 }), false)
  assert.equal(await isStuck({ days: 3 }), true)
  assert.ok(waits.length && waits.every(ms => ms === 1000)) // lets TREK's rate limiter refill
})

test('ZIP step photos are matched to their step at any folder depth (#25)', () => {
  const trips = [{ steps: [{ id: '123' }, { id: '456' }] }]
  const photo = p => ({ path: p, entry: p, name: p.split('/').pop() })
  const { byStep, rest } = groupStepPhotos([
    photo('paris_123/photos/a.jpg'),               // one trip's folder contents, zipped
    photo('trip/france_99/paris_123/photos/b.jpg'), // full Polarsteps export
    photo('france_99/lyon_456/photos/c.jpg'),
    photo('france_99/photos/d.jpg'),               // 99 is the trip, not a step
    photo('holiday/e.jpg'),
  ], trips)
  assert.deepEqual(byStep['123'].map(f => f.name), ['a.jpg', 'b.jpg'])
  assert.deepEqual(byStep['456'].map(f => f.name), ['c.jpg'])
  assert.deepEqual(rest.map(f => f.name), ['d.jpg', 'e.jpg']) // still imported as ordinary photos
})
