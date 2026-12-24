'use strict'
// Smoke tests for /import's resumable, paginated loop: a fake ctx records every call, and
// runImport() replays the client's round loop (importOneTarget() in client/index.html) with the
// same windowing rules. Pins the regressions CLAUDE.md lists: the stepOffset ReferenceError,
// the journal-only indexing bug, the day-range "fallback instead of extend" revert, a journey
// re-created per round, and items re-processed (duplicated) after a resume.
const test = require('node:test')
const assert = require('node:assert/strict')
const loadServer = require('./load-server')

const { call } = loadServer({
  fakeClock: true,
  fetch: async () => ({ ok: true, json: async () => ({ address: { city: 'Testville' } }) }),
})

function fakeCtx() {
  let nextId = 1
  const calls = []
  const days = {} // tripId -> [{id, date}]
  const rec = (name, ret) => async (...args) => { calls.push({ name, args }); return typeof ret === 'function' ? ret(...args) : ret }
  const newId = () => ({ id: nextId++ })
  const ctx = {
    log: { info() {}, warn() {}, error() {} },
    trips: {
      create: rec('trips.create', newId),
      getDays: rec('trips.getDays', t => (days[t] || []).slice()),
      getById: rec('trips.getById', {}),
      listMine: rec('trips.listMine', []),
      update: rec('trips.update', {}),
    },
    days: { create: rec('days.create', (t, { date }) => { const d = { id: nextId++, date }; (days[t] = days[t] || []).push(d); return d }) },
    journal: {
      createJourney: rec('journal.createJourney', newId),
      createEntry: rec('journal.createEntry', newId),
      addEntryPhoto: rec('journal.addEntryPhoto', () => ({ id: nextId++, file_path: 'journey/abc.jpg' })),
      deleteJourney: rec('journal.deleteJourney', { deleted: true }),
    },
    places: { create: rec('places.create', newId) },
    itinerary: { assign: rec('itinerary.assign', {}) },
    daynotes: { create: rec('daynotes.create', newId) },
    reservations: { create: rec('reservations.create', newId) },
    accommodations: { create: rec('accommodations.create', newId) },
    costs: { create: rec('costs.create', newId) },
    meta: { get: rec('meta.get', undefined), set: rec('meta.set', {}) },
  }
  const of = name => calls.filter(c => c.name === name)
  const dayDate = id => Object.values(days).flat().find(d => d.id === id)?.date
  return { ctx, calls, of, dayDate }
}

// Mirrors importOneTarget()'s round loop: windows each source larger than PER_ROUND from the
// returned progress index, switches to {mode:'existing'} after round 1, stops on progress.done.
async function runImport(ctx, target, options, PER_ROUND = 3, STEPS_PER_ROUND = PER_ROUND, callFn = call) {
  const allSteps = target.polarsteps?.steps || []
  const meta = target.polarsteps ? { ...target.polarsteps, steps: [] } : undefined
  const win = (all, off) => all.length > PER_ROUND ? all.slice(off, off + PER_ROUND) : all
  const offset = (all, off) => all?.length > PER_ROUND ? off || 0 : 0 // a source sent whole has no offset
  let tripConfig = target.tripConfig
  let progress, result, rounds = 0
  const allErrors = []
  do {
    if (++rounds > 50) throw new Error('import never finished')
    const body = {
      tripConfig, progress, options,
      totalBookings: (target.bookings || []).length,
      totalExpenses: (target.expenses || []).length,
      totalPlaces: (target.places || []).length,
      bookings: win(target.bookings || [], progress?.bookings || 0), bookingsOffset: offset(target.bookings, progress?.bookings),
      expenses: win(target.expenses || [], progress?.costs || 0), expensesOffset: offset(target.expenses, progress?.costs),
      places: win(target.places || [], progress?.places || 0), placesOffset: offset(target.places, progress?.places),
    }
    if (meta) {
      const off = progress?.journal || 0
      body.polarsteps = allSteps.length > STEPS_PER_ROUND
        ? { ...meta, steps: allSteps.slice(off, off + STEPS_PER_ROUND), _stepOffset: off, _totalSteps: allSteps.length }
        : target.polarsteps
    }
    result = await callFn('/import', body, ctx)
    assert.equal(result.error, undefined, 'round ' + rounds + ': ' + result.error)
    allErrors.push(...(result.errors || []))
    progress = result.progress
    if (result.tripId) tripConfig = { mode: 'existing', tripId: result.tripId }
  } while (!progress.done)
  return { result, rounds, errors: allErrors }
}

// No comma in the location name, so every step place is reverse-geocoded (~1.2s simulated each):
// with 6 steps per window the 6s budget runs out mid-window, exercising the budget-break resume.
const step = (n, date, extra) => ({
  id: 's' + n, name: 'Stop ' + n, description: 'Story ' + n, date,
  location: { name: 'Place ' + n, lat: 55 + n / 10, lon: 12 + n / 10 }, ...extra,
})

test('/import: paginated Polarsteps trip with every source, resumed over many rounds', async () => {
  const f = fakeCtx()
  const target = {
    tripConfig: { mode: 'new', title: 'Test trip' },
    polarsteps: {
      name: 'Test trip', startDate: '2026-07-10', endDate: '2026-07-16', uuid: 'u-1', summary: 'Overview',
      steps: [
        step(1, '2026-07-10'), step(2, '2026-07-11'), step(3, '2026-07-12', { endDate: '2026-07-14' }),
        step(4, '2026-07-14'), step(5, '2026-07-15'), step(6, '2026-07-15'), step(7, '2026-07-16'),
      ],
    },
    // Pre-clustered by the client (computeTargetPlaces); nameless, so each is reverse-geocoded.
    places: [{ lat: 56.5, lng: 13.5, date: '2026-07-13' }, { lat: 57, lng: 14, date: '2026-07-16' }],
    bookings: [
      { type: 'train', title: 'SJ 442', from: 'Stockholm', to: 'Göteborg', from_date: '2026-07-12', from_time: '08:12', price: 300, currency: 'SEK' },
      { type: 'hotel', title: 'Hotel Aurora', operator: 'Hotel Aurora', from_date: '2026-07-11', to_date: '2026-07-13' },
    ],
    // 2026-07-18 is outside the Polarsteps window: a day row must still be created for it.
    expenses: [
      { name: 'Lunch', amount: 20, currency: 'DKK', date: '2026-07-10', category: 'food' },
      { name: 'Taxi', amount: 15, date: '2026-07-11', category: 'transport' },
      { name: 'Souvenir', amount: 9, currency: 'SEK', date: '2026-07-18', category: 'shopping' },
      { name: 'Museum', amount: 12, currency: 'SEK', date: '2026-07-16', category: 'activities' },
    ],
  }
  const options = { importJournal: true, importPlaces: true, importDayNotes: true, importBookings: true, importCosts: true, defaultCurrency: 'EUR' }
  const { result, rounds, errors } = await runImport(f.ctx, target, options, 3, 6)

  assert.deepEqual(errors, [])
  assert.ok(rounds > 2, 'expected several resumed rounds, got ' + rounds)
  assert.equal(f.of('trips.create').length, 1)
  assert.equal(f.of('journal.createJourney').length, 1, 'journey must be created once, not per round')

  // Day rows: 07-10..07-18 (extended past the Polarsteps end for the expense), no duplicates.
  const dayDates = f.of('days.create').map(c => c.args[1].date)
  assert.equal(new Set(dayDates).size, dayDates.length)
  assert.equal(dayDates[0], '2026-07-10')
  assert.equal(dayDates[dayDates.length - 1], '2026-07-18')
  assert.equal(dayDates.length, 9)

  // Every step processed exactly once despite pagination + budget breaks.
  const entryTitles = f.of('journal.createEntry').map(c => c.args[1].title)
  assert.deepEqual(entryTitles, ['Trip overview', ...target.polarsteps.steps.map(s => s.name)])
  assert.equal(Object.keys(result.progress.stepPlaceIds).length, 7)
  assert.equal(Object.keys(result.progress.stepEntryIds).length, 7)
  assert.equal(f.of('daynotes.create').length, 7)

  // 7 step places + 2 GPS places + 1 hotel place, each created once.
  const placeNames = f.of('places.create').map(c => c.args[1].name)
  assert.equal(placeNames.length, 10)
  assert.equal(placeNames.filter(n => n === 'Testville').length, 9) // geocoded steps + GPS places

  // Every step and GPS place lands on its day; the multi-day step covers 07-12..07-14.
  const assigned = f.of('itinerary.assign').map(c => [c.args[2], f.dayDate(c.args[1])])
  const datesFor = placeId => assigned.filter(a => a[0] === placeId).map(a => a[1])
  assert.deepEqual(datesFor(result.progress.stepPlaceIds.s3), ['2026-07-12', '2026-07-13', '2026-07-14'])
  for (const s of target.polarsteps.steps) assert.ok(datesFor(result.progress.stepPlaceIds[s.id]).includes(s.date), s.id)
  assert.ok(assigned.some(a => a[1] === '2026-07-13' && !Object.values(result.progress.stepPlaceIds).includes(a[0])))

  assert.equal(f.of('reservations.create').length, 1)
  assert.equal(f.of('accommodations.create').length, 1)
  const costs = f.of('costs.create').map(c => c.args[1])
  assert.equal(costs.length, 4)
  assert.equal(costs.find(c => c.name === 'Taxi').currency, 'EUR') // defaultCurrency fallback

  const refIds = result.progress.createdRefs.map(r => r.type + r.id)
  assert.equal(new Set(refIds).size, refIds.length)
  assert.equal(result.progress.journal, 7)
})

test('/import: day rows finish (retrying a rate-limited day) before any step is assigned', async () => {
  // A host rate-limit error stops day creation early with budget left over. Steps must still
  // wait for the remaining days, or the late-dated step finds no day row and is never
  // reassigned; and the rate-limited day itself must be retried, not skipped.
  const f = fakeCtx()
  const createDay = f.ctx.days.create
  let failed = false
  f.ctx.days.create = async (...a) => {
    if (!failed && a[1].date === '2026-02-19') { failed = true; throw new Error('rate limit exceeded') }
    return createDay(...a)
  }
  const steps = [step(1, '2026-01-01'), step(2, '2026-04-30')]
  const { result, rounds, errors } = await runImport(f.ctx,
    { tripConfig: { mode: 'new', title: 'Long' }, polarsteps: { name: 'Long', startDate: '2026-01-01', endDate: '2026-04-30', steps } },
    { importPlaces: true })
  assert.ok(rounds > 1)
  assert.equal(f.of('days.create').length, 120)
  assert.deepEqual(errors, []) // the retry worked, so nothing failed
  assert.deepEqual([...f.of('meta.set').find(c => c.args[2] === 'last_import_errors').args[3]], [])
  const lastPlace = result.progress.stepPlaceIds.s2
  assert.ok(f.of('itinerary.assign').some(c => c.args[2] === lastPlace && f.dayDate(c.args[1]) === '2026-04-30'))
})

test('/import: journal-only mode, paginated, creates no trip', async () => {
  const f = fakeCtx()
  const steps = [1, 2, 3, 4, 5].map(n => step(n, '2026-08-0' + n))
  const { result } = await runImport(f.ctx,
    { tripConfig: { mode: 'new' }, polarsteps: { name: 'Story', startDate: '2026-08-01', steps } },
    { journalOnly: true, importJournal: true }, 2)
  assert.equal(result.tripId, null)
  assert.equal(f.of('trips.create').length, 0)
  assert.equal(f.of('days.create').length, 0)
  assert.equal(f.of('journal.createJourney').length, 1)
  assert.deepEqual(f.of('journal.createEntry').map(c => c.args[1].title), steps.map(s => s.name))
})

test('/import: journal-only with nothing to import still finishes', async () => {
  const f = fakeCtx()
  const { rounds } = await runImport(f.ctx, { tripConfig: { mode: 'new' } }, { journalOnly: true })
  assert.equal(rounds, 1)
})

test('/import: without a journal, the Polarsteps cover is set by its https URL, never downloaded (#16)', async () => {
  const cover = 'https://media.prod.polarsteps.com/u_1/cover.jpg'
  let fetched = 0
  const s = loadServer({ fakeClock: true, fetch: async () => { fetched++; throw new Error('no network in tests') } })
  const f = fakeCtx()
  const r = await s.call('/import', {
    tripConfig: { mode: 'new', title: 'T' },
    polarsteps: { name: 'T', startDate: '2026-07-01', endDate: '2026-07-01', coverPhotoUrl: cover, steps: [] },
    options: {},
  }, f.ctx)
  assert.deepEqual(f.of('trips.update').map(c => c.args[1].cover_image), [cover]) // vm-realm objects: compare values
  assert.equal(fetched, 0)
  assert.ok(!r.errors.some(e => e.startsWith('Cover photo')))

  const g = fakeCtx()
  const r2 = await s.call('/import', {
    tripConfig: { mode: 'new', title: 'T' },
    polarsteps: { name: 'T', coverPhotoUrl: 'http://insecure.example/c.jpg', steps: [] },
    options: {},
  }, g.ctx)
  assert.equal(g.of('trips.update').length, 0) // mixed content would not render on an https TREK
  assert.ok(r2.errors.includes('Cover photo: not a usable https URL'))
})

test('/import: with a journal, the cover is stored in TREK before the journey, so the journey inherits it', async () => {
  const image = { ok: true, status: 200, headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => new Uint8Array([0xff, 0xd8, 0xff]).buffer }
  const s = loadServer({ fakeClock: true, fetch: async () => image })
  const f = fakeCtx()
  const r = await s.call('/import', {
    tripConfig: { mode: 'new', title: 'T' },
    polarsteps: { name: 'T', startDate: '2026-07-01', endDate: '2026-07-01', coverPhotoUrl: 'https://media.prod.polarsteps.com/c.jpg', steps: [step(1, '2026-07-01')] },
    options: { importJournal: true },
  }, f.ctx)
  assert.deepEqual(r.errors, [])
  const journeys = f.of('journal.createJourney')
  assert.equal(journeys.length, 2) // the temporary one, then the real one
  assert.equal(journeys[0].args[0].trip_ids, undefined) // temporary: linked to nothing
  assert.deepEqual([...journeys[1].args[0].trip_ids], [r.tripId])
  assert.equal(f.of('journal.addEntryPhoto')[0].args[1].name, 'cover.jpg')
  assert.deepEqual(f.of('trips.update').map(c => c.args[1].cover_image), ['/uploads/journey/abc.jpg'])
  // trip cover set, then the temporary journey deleted, then the real journey created
  const at = name => f.calls.findIndex(c => c.name === name)
  const realJourney = f.calls.lastIndexOf(journeys[1])
  assert.ok(at('trips.update') < at('journal.deleteJourney') && at('journal.deleteJourney') < realJourney)
  assert.equal(f.of('journal.deleteJourney').length, 1)
  assert.notEqual(f.of('journal.deleteJourney')[0].args[0], r.progress.journeyId) // the real journey stays
})

test('/import: if storing the cover fails, the URL is set after the journey exists, so the journey never inherits it', async () => {
  // The module-level fetch stub returns no image, so the stored copy fails and the URL
  // fallback runs. createJourney copies the trip's cover and renders it as /uploads/<value>:
  // an external URL inherited that way is a broken image on the journey.
  const f = fakeCtx()
  const { result, errors } = await runImport(f.ctx, {
    tripConfig: { mode: 'new', title: 'T' },
    polarsteps: { name: 'T', startDate: '2026-07-01', endDate: '2026-07-01', coverPhotoUrl: 'https://media.prod.polarsteps.com/c.jpg', steps: [step(1, '2026-07-01')] },
  }, { importJournal: true })
  const order = f.calls.map(c => c.name)
  assert.equal(f.of('trips.update').length, 1)
  assert.equal(f.of('trips.update')[0].args[1].cover_image, 'https://media.prod.polarsteps.com/c.jpg')
  assert.ok(order.lastIndexOf('journal.createJourney') < order.indexOf('trips.update'))
  assert.equal(result.progress.pendingCover, null)
  assert.equal(f.of('journal.deleteJourney').length, 0) // no temporary journey was ever created
  assert.ok(errors.some(e => e.startsWith('Cover photo (stored copy')))
})

test('/import: journal-only puts the cover into the first entry\'s gallery, once, across rounds', async () => {
  const image = { ok: true, status: 200, headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => new Uint8Array([0xff, 0xd8, 0xff]).buffer }
  const s = loadServer({ fakeClock: true, fetch: async () => image })
  const cover = 'https://polarsteps.s3.amazonaws.com/c.jpg'
  for (const summary of [null, 'Overview']) {
    const f = fakeCtx()
    const steps = [1, 2, 3, 4, 5].map(n => step(n, '2026-08-0' + n))
    let progress, rounds = 0, log
    do { // 2 steps per round, like the client's windowing
      const off = progress?.journal || 0
      const r = await s.call('/import', {
        tripConfig: { mode: 'new' }, progress, options: { journalOnly: true, importJournal: true },
        polarsteps: { name: 'Story', startDate: '2026-08-01', summary, coverPhotoUrl: cover, steps: steps.slice(off, off + 2), _stepOffset: off, _totalSteps: 5 },
      }, f.ctx)
      assert.deepEqual(r.errors, [])
      progress = r.progress; log = r.log
    } while (!progress.done && ++rounds < 10)
    assert.ok(rounds > 1)
    const photos = f.of('journal.addEntryPhoto')
    assert.equal(photos.length, 1, 'cover added exactly once')
    const entries = f.of('journal.createEntry')
    const firstEntryId = progress.createdRefs.find(r => r.type === 'journalEntry').id
    assert.equal(photos[0].args[0], firstEntryId)
    assert.equal(entries[0].args[1].title, summary ? 'Trip overview' : 'Stop 1')
    assert.equal(f.calls.filter(c => c.name.startsWith('trips.')).length, 0) // no trip in this mode
    assert.ok(log.some(l => l.message.startsWith('Added the Polarsteps cover photo')), 'message survives later rounds')
  }
})

// TREK's browser client aborts a plugin call after 8s (#24). Geocoding and the cover download
// advance the fake clock here, as a slow network would.
function slowServer() {
  const s = loadServer({ fakeClock: true, fetch: async url => {
    for (let i = 0; i < 2; i++) s.fn.setTimeout(() => {}, 1200) // under load-server's 2s abort-timer cutoff
    return /nominatim/.test(url)
      ? { ok: true, json: async () => ({ address: { city: 'Testville' } }) }
      : { ok: true, status: 200, headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => new Uint8Array([0xff, 0xd8, 0xff]).buffer }
  } })
  const elapsed = []
  const timedCall = async (...a) => {
    const t0 = s.fn.Date.now()
    const r = await s.call(...a)
    elapsed.push(s.fn.Date.now() - t0)
    return r
  }
  const wait = ms => s.fn.setTimeout(() => {}, ms)
  return { elapsed, timedCall, wait }
}

test('/import: no round outlasts the 8s client timeout with slow geocoding, a cover and long stays (#24)', async () => {
  const { elapsed, timedCall } = slowServer()
  const f = fakeCtx()
  const steps = [
    step(1, '2026-01-01'), step(2, '2026-01-02', { endDate: '2026-03-02' }), step(3, '2026-03-03'),
    step(4, '2026-03-04', { endDate: '2026-03-30' }), step(5, '2026-03-31'), step(6, '2026-04-01'),
  ]
  const { result, errors } = await runImport(f.ctx, {
    tripConfig: { mode: 'new', title: 'Slow' },
    polarsteps: { name: 'Slow', startDate: '2026-01-01', endDate: '2026-04-05', coverPhotoUrl: 'https://media.prod.polarsteps.com/c.jpg', summary: 'S', steps },
    places: [{ lat: 1, lng: 1, date: '2026-01-05' }, { lat: 2, lng: 2, date: '2026-01-06' }, { lat: 3, lng: 3, date: '2026-01-07' }],
  }, { importJournal: true, importPlaces: true }, 40, 40, timedCall)
  assert.deepEqual(errors, [])
  assert.ok(Math.max(...elapsed) <= 6500, 'slowest round took ' + Math.max(...elapsed) + 'ms')
  assert.equal(f.of('journal.createJourney').length, 2) // temporary cover journey + the real one
  assert.equal(f.of('journal.createEntry').length, 8) // cover holder, overview, 6 steps
  assert.equal(f.of('places.create').length, 9)
  assert.ok(f.of('places.create').every(c => c.args[1].name === 'Testville'))
  // Every day of the long stays is assigned exactly once, even when queued across rounds.
  const daysOf = id => f.of('itinerary.assign').filter(c => c.args[2] === result.progress.stepPlaceIds[id]).map(c => f.dayDate(c.args[1]))
  assert.equal(daysOf('s2').length, 60)
  assert.equal(new Set(daysOf('s2')).size, 60)
  assert.equal(daysOf('s4').length, 27)
})

test('/import-collection: no round outlasts the 8s client timeout with slow geocoding (#24)', async () => {
  const { elapsed, timedCall } = slowServer()
  const saved = []
  const ctx = { log: { info() {}, warn() {}, error() {} }, collections: { create: async () => ({ id: 1 }), savePlace: async p => { saved.push(p.name); return { place: { id: saved.length } } } } }
  const places = [1, 2, 3, 4, 5].map(n => ({ lat: n, lng: n }))
  let progress
  do {
    const r = await timedCall('/import-collection', { collectionConfig: { mode: 'new' }, places, progress }, ctx)
    assert.equal(r.error, undefined)
    progress = r.progress
  } while (!progress.done && elapsed.length < 50)
  assert.deepEqual(saved, Array(5).fill('Testville'))
  assert.ok(Math.max(...elapsed) <= 6500, 'slowest round took ' + Math.max(...elapsed) + 'ms')
})

test('/import: still progresses when a slow server spends most of each round before the first item (#24)', async () => {
  const { elapsed, timedCall, wait } = slowServer()
  const f = fakeCtx()
  const getDays = f.ctx.trips.getDays
  f.ctx.trips.getDays = async (...a) => { wait(1300); wait(1300); return getDays(...a) }
  const { errors } = await runImport(f.ctx, {
    tripConfig: { mode: 'new', title: 'NAS' },
    polarsteps: { name: 'NAS', startDate: '2026-07-01', endDate: '2026-07-03', steps: [step(1, '2026-07-01'), step(2, '2026-07-02'), step(3, '2026-07-03')] },
    places: [{ lat: 1, lng: 1, date: '2026-07-01' }],
  }, { importJournal: true, importPlaces: true }, 40, 40, timedCall)
  assert.deepEqual(errors, [])
  assert.equal(f.of('journal.createEntry').length, 3)
  assert.equal(f.of('places.create').length, 4)
  assert.ok(Math.max(...elapsed) < 8000, 'slowest round took ' + Math.max(...elapsed) + 'ms')
})

test('/import: a stop starting on the last day of a long stay is listed after that stay', async () => {
  const f = fakeCtx()
  const steps = [step(1, '2026-07-01', { endDate: '2026-08-10' }), step(2, '2026-08-10'), step(3, '2026-08-11')]
  const { result } = await runImport(f.ctx, {
    tripConfig: { mode: 'new', title: 'Stay' }, polarsteps: { name: 'Stay', startDate: '2026-07-01', endDate: '2026-08-11', steps },
  }, { importPlaces: true, importJournal: true })
  const { s1, s2 } = result.progress.stepPlaceIds
  const onDay = f.of('itinerary.assign').filter(c => f.dayDate(c.args[1]) === '2026-08-10').map(c => c.args[2])
  assert.deepEqual(onDay, [s1, s2])
})

test('/import: errors from a round that ends early still reach the saved trip warnings', async () => {
  const f = fakeCtx()
  const createDay = f.ctx.days.create
  f.ctx.days.create = async (...a) => { if (/-0[12]-05$/.test(a[1].date)) throw new Error('boom'); return createDay(...a) }
  // 60 days (~3.6s): the first round ends before journey setup, with the day errors in it.
  await runImport(f.ctx, {
    tripConfig: { mode: 'new', title: 'E' }, polarsteps: { name: 'E', startDate: '2026-01-01', endDate: '2026-03-01', steps: [step(1, '2026-01-01')] },
  }, { importJournal: true })
  const saved = f.of('meta.set').find(c => c.args[2] === 'last_import_errors').args[3]
  assert.deepEqual([...saved], ['Day 2026-01-05: boom', 'Day 2026-02-05: boom'])
})
