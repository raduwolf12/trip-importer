'use strict'
const { definePlugin } = require('trek-plugin-sdk')

function safeJson(status, obj) {
  try { return { status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj) } }
  catch (e) { return { status: 500, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: String(e) }) } }
}
async function tryAttempt(fn) {
  try { return await fn() } catch (e) {
    // Node's undici wraps every low-level fetch failure (DNS, connection refused, TLS, blocked
    // egress) in a generic top-level "fetch failed" — the actual reason lives in e.cause and was
    // getting silently dropped, making a real failure (e.g. an egress host not yet granted after
    // a permissions bump) indistinguishable from any other fetch problem in the client-visible error.
    let msg = e?.message || String(e)
    if (e?.cause?.message) msg += ' (' + e.cause.message + ')'
    return { error: msg }
  }
}
// For optional/best-effort ctx calls (meta, trips.update cover_image, …) that must never break
// the surrounding import — swallows both a thrown rejection and the synchronous property-access
// throw some ctx namespaces raise when unavailable on a given host (hence the thunk: fn must be
// a closure, not an already-evaluated ctx.foo.bar(...) call, or the throw happens before this
// runs at all).
async function attempt(fn, fallback) {
  try { return await fn() } catch (_e) { return fallback }
}
// Every user-facing URL/key setting this plugin has (trek_base_url, immich_base_url,
// immich_api_key) is scope:'user' by design — see the comments at each call site for why. But a
// single-tenant/family instance where every user actually shares the same TREK URL or the same
// Immich server was left with no way to avoid re-typing the same value into every account's own
// Settings page. This adds an admin-set instance-scoped fallback for each: a personal
// scope:'user' value, when present, always wins (nothing here overrides a user's own choice);
// only when it's unset does this fall back to the matching scope:'instance' default, read via
// ctx.config (frozen at activation, per manifest.md) rather than ctx.settings.get (which only
// ever surfaces the acting user's own scope:'user' values).
async function settingWithInstanceFallback(ctx, userKey, instanceKey) {
  const userVal = await attempt(() => ctx.settings.get(userKey))
  if (userVal) return userVal
  return (ctx.config && ctx.config[instanceKey]) || ''
}
// A trip_files row's created_at format isn't pinned down by the plugin-sdk's loosely-typed
// TripFile (`[k: string]: unknown`) — could be an epoch-ms number or a SQL-style timestamp
// string depending on the column. takenAt is purely decorative on a Photo, so never surface
// "Invalid Date" — just omit it if parsing didn't produce a real date.
function safeIsoDate(raw) {
  if (!raw) return undefined
  const d = new Date(raw)
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
// Worst case for one reverse geocode: its 2.5s abort plus the 1.1s Nominatim spacing. Checked
// before an item starts, because a started item can't be interrupted.
const GEOCODE_MS = 3600

function unixToDate(ts) {
  if (!ts) return null
  return new Date(ts * 1000).toISOString().slice(0, 10)
}

// Polarsteps timestamps are Unix epoch seconds (UTC), but each step also carries its own
// IANA timezone_id (e.g. "Asia/Shanghai"). Converting straight to UTC via unixToDate() silently
// puts a late-night/early-morning step on the WRONG calendar day whenever the step's local time
// and UTC fall on different dates — which then cascades into the wrong day-row/itinerary
// assignment for that step's place and journal entry. en-CA locale formats as YYYY-MM-DD
// directly, so no manual reassembly is needed. Falls back to plain UTC if tz is missing/invalid
// (an unrecognized IANA name throws in Intl.DateTimeFormat's constructor).
function unixToDateInTz(ts, tz) {
  if (!ts) return null
  if (!tz) return unixToDate(ts)
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts * 1000))
  } catch (_e) { return unixToDate(ts) }
}

// Maps raw Polarsteps step objects (trip.all_steps entries) to the shape /import consumes.
// Extracted out of /parse-polarsteps's handler so the SAME mapping runs whether steps arrive as
// part of a full trip.json (small trips, single request) or as one `stepsChunk` of a large trip
// split across several requests to stay under the plugin-route proxy's body-size ceiling.
// startIndex offsets the "Stop N" fallback name (used only when a step has neither name nor
// display_name) so numbering stays globally correct across chunked calls instead of restarting
// at "Stop 1" for every chunk.
function mapPolarstepsSteps(steps, startIndex) {
  startIndex = startIndex || 0
  return steps.map((s, i) => {
    i += startIndex
    const tz = s.timezone_id || null
    const date = unixToDateInTz(s.start_time || s.creation_time, tz)
    // A step can span multiple calendar days (e.g. a week-long stay) — end_time was
    // previously never read at all, so every day after the start date showed nothing
    // on the itinerary for that stay. Only set when it's a genuinely later day, so a
    // same-day end_time doesn't trigger the multi-day assignment path in /import for no reason.
    const endDate = unixToDateInTz(s.end_time, tz)
    return {
      // Polarsteps' own step id — trip.json itself carries no LOCAL photo path (photos
      // live in a sibling ZIP folder named "<slug>_<id>/photos/*", confirmed against the
      // community polarsteps-data-parser project's folder-matching logic) — but it CAN
      // carry a direct CDN url for the step's own designated cover photo
      // (main_media_item_path, mediaUrl below), which /import uses as a fallback when no
      // local ZIP photo was found for this step (e.g. a bare trip.json with no full ZIP
      // export). The client uses this id to find the ZIP's sibling photo folder and
      // upload its photos once /import has created this step's place — see
      // doAnalyze()/doImport() in client/index.html.
      id: s.id != null ? String(s.id) : (s.uuid != null ? String(s.uuid) : null),
      name: (s.name && s.name.trim()) || s.display_name || ('Stop ' + (i + 1)),
      description: (s.description && s.description.trim()) || null,
      date,
      endDate: endDate && endDate > date ? endDate : null,
      weather: s.weather_condition ? { condition: s.weather_condition, tempC: s.weather_temperature ?? null } : null,
      mediaUrl: s.main_media_item_path || null,
      location: s.location ? {
        name: s.location.full_detail || s.location.name || null,
        lat: typeof s.location.lat === 'number' ? s.location.lat : null,
        lon: typeof s.location.lon === 'number' ? s.location.lon : null,
      } : null,
    }
  })
}

function mapPolarstepsWeather(condition) {
  const c = String(condition || '').toLowerCase()
  if (!c) return null
  if (c.includes('thunder') || c.includes('storm')) return 'stormy'
  if (c.includes('rain') || c.includes('drizzle') || c.includes('sleet')) return 'rainy'
  if (c.includes('snow') || c.includes('hail')) return 'cold'
  if (c.includes('partly') || c.includes('mostly') || c.includes('few-clouds')) return 'partly'
  if (c.includes('cloud') || c.includes('fog') || c.includes('overcast')) return 'cloudy'
  if (c.includes('clear') || c.includes('sun')) return 'sunny'
  return null
}

function mapPolarstepsEntryLocation(step, fallbackName) {
  if (!step?.location || typeof step.location.lat !== 'number' || typeof step.location.lon !== 'number') return {}
  return {
    location_name: step.location.name || fallbackName || step.name || null,
    location_lat: step.location.lat,
    location_lng: step.location.lon,
  }
}

// Normalize a loose date string (various separators/field orders, as found in expense CSVs)
// to YYYY-MM-DD, or null if it can't be parsed. Mirrors the disambiguation already used for
// booking-text date extraction below: a 4-digit first field is YYYY-MM-DD; a 4-digit last
// field assumes day-first (this plugin's exports skew European); a 2-digit last field assumes
// day-first with a 20xx century. Left un-normalized, a raw CSV date string ("16/07/2026")
// sorted alongside proper ISO dates from other sources produces a garbage min/max — confirmed
// as the cause of trip date auto-detection silently failing once an expense CSV was added
// (an <input type="date"> silently ignores a non-ISO string, leaving the field blank).
function normalizeDateStr(raw) {
  if (!raw) return null
  const s = String(raw).trim()
  const iso = s.match(/^(\d{4}-\d{2}-\d{2})/)
  if (iso) return iso[1]
  const m = s.match(/^(\d{1,4})[-./](\d{1,2})[-./](\d{1,4})$/)
  if (!m) return null
  const [, p1, p2, p3] = m
  let y, mo, d
  if (p1.length === 4) { y = p1; mo = p2; d = p3 }
  else if (p3.length === 4) { d = p1; mo = p2; y = p3 }
  else if (p3.length === 2) { d = p1; mo = p2; y = '20' + p3 }
  else return null
  mo = mo.padStart(2, '0'); d = d.padStart(2, '0')
  if (+mo < 1 || +mo > 12 || +d < 1 || +d > 31) return null
  return y + '-' + mo + '-' + d
}

// ── Nominatim reverse geocode ─────────────────────────────────────────────────
async function reverseGeocode(lat, lng) {
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=json&zoom=14`
    // The 30s server-side route timeout the SDK documents is NOT the real ceiling here — TREK's
    // own trek:invoke bridge in the browser enforces its own ~8s timeout on the whole round-trip,
    // confirmed against a real instance ("timeout of 8000ms exceeded" client-side, well before the
    // route's 30s would ever fire). withinBudget() in /import only gates whether a NEW geocode call
    // starts, it can't interrupt one already in flight, so keep any single call well under that.
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 2500)
    let res
    try {
      res = await fetch(url, { headers: { 'User-Agent': 'TREK-trip-importer/1.0' }, signal: controller.signal })
    } finally { clearTimeout(timeout) }
    if (!res.ok) return null
    const data = await res.json()
    const a = data.address || {}
    // Build a nice short name: neighbourhood/suburb/city
    return a.tourism || a.attraction || a.amenity ||
      [a.neighbourhood || a.suburb || a.quarter, a.city || a.town || a.village || a.county]
        .filter(Boolean).join(', ') || data.display_name?.split(',').slice(0, 2).join(', ') || null
  } catch (_e) { return null }
}

// ── Immich API access ────────────────────────────────────────────────────────
// Both settings are per-user (scope:'user'), mirroring trek_base_url — different users of the
// same TREK instance may run different personal Immich servers. Because a self-hosted host can't
// be a fixed literal in trek-plugin.json's egress[] (unlike nominatim/polarsteps), this plugin
// declares operatorEgress:true instead — the instance admin must add each user's Immich host under
// Admin → Plugins before requests to it will succeed; see trek-plugin.json's immich_base_url hint.
// A host on a private network (LAN, Tailscale) additionally needs TREK_PLUGIN_ALLOW_PRIVATE_EGRESS=on
// set on the TREK server itself (TREK wiki, Plugins → Allowed hosts).
async function readImmichSettingsOnce(ctx) {
  const baseUrl = String(await settingWithInstanceFallback(ctx, 'immich_base_url', 'immich_base_url_default')).replace(/\/+$/, '')
  const apiKey = String(await settingWithInstanceFallback(ctx, 'immich_api_key', 'immich_api_key_default'))
  return { baseUrl, apiKey }
}
// A burst of concurrent picker requests (switching albums fast, thumbnails loading as the grid
// scrolls) was confirmed to intermittently surface a false {error:'not_configured'} even though
// the settings ARE saved — ctx.settings.get() occasionally returns undefined for one of several
// near-simultaneous calls under load rather than for a genuinely missing setting. One short retry
// absorbs that transient race instead of surfacing a misleading "not configured" to the user.
async function immichSettings(ctx) {
  const first = await readImmichSettingsOnce(ctx)
  if (first.baseUrl && first.apiKey) return first
  await sleep(150)
  return readImmichSettingsOnce(ctx)
}
// For raw binary responses (thumbnails, original files) — immichFetch() above always does
// res.json(), which would throw/mangle image bytes.
async function immichFetchBinary(ctx, path) {
  const { baseUrl, apiKey } = await immichSettings(ctx)
  if (!baseUrl || !apiKey) return { error: 'not_configured' }
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 6000)
  try {
    const res = await fetch(baseUrl + '/api' + path, { headers: { 'x-api-key': apiKey }, signal: controller.signal })
    if (!res.ok) return { error: 'Immich request failed: ' + res.status + ' ' + res.statusText }
    const buf = Buffer.from(await res.arrayBuffer())
    return { base64: buf.toString('base64'), mimetype: res.headers.get('content-type') || 'image/jpeg', sizeBytes: buf.length }
  } finally { clearTimeout(timeout) }
}
async function immichFetch(ctx, path, opts) {
  const { baseUrl, apiKey } = await immichSettings(ctx)
  if (!baseUrl || !apiKey) return { error: 'not_configured' }
  const controller = new AbortController()
  // Kept well under the ~8s trek:invoke bridge round-trip ceiling documented above reverseGeocode().
  const timeout = setTimeout(() => controller.abort(), (opts && opts.timeoutMs) || 6000)
  try {
    const res = await fetch(baseUrl + '/api' + path, {
      method: (opts && opts.method) || 'GET',
      headers: Object.assign({ 'x-api-key': apiKey, Accept: 'application/json' }, (opts && opts.body) ? { 'Content-Type': 'application/json' } : {}),
      body: opts && opts.body ? JSON.stringify(opts.body) : undefined,
      signal: controller.signal,
    })
    if (!res.ok) return { error: 'Immich request failed: ' + res.status + ' ' + res.statusText }
    return await res.json()
  } finally { clearTimeout(timeout) }
}
// Both /search/metadata (album listing) and /search/smart (free-text search) return the same
// paginated SearchResponseDto shape (`assets.items`/`assets.nextPage`), capped at 1000 items per
// page server-side by Immich itself — a single call was confirmed to silently cap out at Immich's
// own default page size (250) for an album with thousands of photos, which is exactly why
// "Select all shown" only ever saw 250 of a 3000+-photo album. Loops pages (size:1000 each) until
// Immich reports no nextPage, a sane item cap, or a time budget is hit — whichever comes first —
// since a truly enormous album could otherwise blow well past the ~8s trek:invoke bridge ceiling
// documented above reverseGeocode().
async function immichPaginatedAssets(ctx, path, baseBody, capItems, budgetMs) {
  const deadline = Date.now() + budgetMs
  const items = []
  let page = 1, truncated = false
  for (;;) {
    const timeoutMs = deadline - Date.now()
    if (timeoutMs <= 0) { truncated = true; break }
    const data = await tryAttempt(() => immichFetch(ctx, path, { method: 'POST', timeoutMs, body: Object.assign({ size: 1000, page }, baseBody) }))
    if (data?.error) {
      if (!items.length) return { error: data.error }
      truncated = true // a slow or failed later page must not discard the ones already fetched
      break
    }
    const pageItems = Array.isArray(data?.assets?.items) ? data.assets.items : []
    items.push(...pageItems)
    const nextPage = data?.assets?.nextPage
    if (!nextPage || !pageItems.length || items.length >= capItems) {
      if (nextPage && items.length >= capItems) truncated = true
      break
    }
    page = Number(nextPage) || (page + 1)
  }
  return { items, truncated }
}
// Immich's "current" value for a field (what an in-app manual edit updates) lives in exifInfo —
// confirmed this is the field the app itself edits, not a separate top-level dateTimeOriginal/
// latitude/longitude — so reading only exifInfo here is what makes "Immich's edited value wins"
// true without any client-side reconciliation of two competing values.
function immichAssetToPoint(asset) {
  const exif = asset?.exifInfo || {}
  const lat = typeof exif.latitude === 'number' ? exif.latitude : null
  const lng = typeof exif.longitude === 'number' ? exif.longitude : null
  const rawDate = exif.dateTimeOriginal || asset?.fileCreatedAt || asset?.localDateTime || null
  const date = rawDate ? normalizeDateStr(String(rawDate).slice(0, 10)) : null
  return {
    id: asset?.id || null,
    name: asset?.originalFileName || asset?.exifInfo?.description || null,
    description: asset?.exifInfo?.description || null,
    lat, lng, date,
  }
}

// ── Follow redirects for a short link, stopping as soon as a wanted pattern shows up ──────────
// Confirmed against a real instance: a maps.app.goo.gl share-list link's redirect chain is
// maps.app.goo.gl -> www.google.com/maps/@/data=...!2s<listId>...  -> consent.google.com/ml?... (a
// GDPR interstitial this plugin's egress allowlist correctly refuses to fetch — and shouldn't need
// to). The critical realization: the list ID substring (`!2s<id>`) is already present in the
// SECOND url — the Location header of the FIRST redirect — before we ever fetch it. So this
// resolver checks `matchFn` against the redirect TARGET (from the Location header) before
// deciding whether to fetch it at all, and returns as soon as it matches. It only ever fetches a
// hop when the pattern hasn't been found yet and there's still chain left to follow — meaning a
// consent-wall hop the pattern already matched before is never actually requested. If the pattern
// truly isn't found before the chain runs into a host outside this plugin's egress list, that
// fetch throws (surfaced to the caller as a normal error, now with the real host name via
// tryAttempt's e.cause handling) rather than silently stalling.
async function resolveRedirectChain(url, matchFn, timeoutMs) {
  let current = url
  if (matchFn(current)) return current
  for (let hop = 0; hop < 5; hop++) {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), timeoutMs || 10000)
    let res
    try {
      res = await fetch(current, { redirect: 'manual', signal: controller.signal })
    } finally { clearTimeout(timeout) }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (!loc) return current
      current = new URL(loc, current).toString()
      if (matchFn(current)) return current
      continue
    }
    return current
  }
  return current
}

// ── Google Maps internal feature-id encoding ──────────────────────────────────
// Ported verbatim (logic, not code) from TREK core's own List Import feature
// (server/src/services/placeService.ts, importGoogleList(), liketrek/TREK, AGPL-3.0) so places
// imported via /parse-google-list carry the same google_ftid shape TREK's native import produces.
function googleMapsHexId(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const raw = String(value).trim()
  if (/^0x[0-9a-f]+$/i.test(raw)) return raw.toLowerCase()
  if (!/^-?\d+$/.test(raw)) return null
  try {
    const parsed = BigInt(raw)
    const unsigned = parsed < 0n ? (1n << 64n) + parsed : parsed
    return '0x' + unsigned.toString(16)
  } catch (_e) { return null }
}
function googleMapsFeatureIdFromItem(item) {
  if (!Array.isArray(item)) return null
  const candidates = [
    Array.isArray(item[1]) ? item[1][6] : null,
    Array.isArray(item[7]) ? item[7][1] : null,
  ]
  for (const ids of candidates) {
    if (!Array.isArray(ids) || ids.length < 2) continue
    const first = googleMapsHexId(ids[0])
    const second = googleMapsHexId(ids[1])
    if (first && second) return first + ':' + second
  }
  return null
}

// Puts the Polarsteps cover into TREK's own storage and makes it the trip's cover, so a journey
// created afterwards inherits it. TREK copies the first linked trip's cover onto a new journey
// with /uploads/ stripped and renders it as /uploads/<value>, so an external URL breaks there.
// The SDK can't upload a trip cover or change a journey's cover, but journal.addEntryPhoto
// stores bytes as journey/<uuid>.<ext>, so: a temporary journey holds the photo just long
// enough to store it, the trip cover points at /uploads/journey/<uuid>.<ext>, and the temporary
// journey is deleted. TREK only queues a deleted journey's files and keeps any a trip cover
// still names (storage-release.service.ts, trips-storage-refs.service.ts). Returns the stored
// cover path, or null on any failure, with nothing left behind but the error message.
const COVER_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' }
async function downloadCover(coverUrl) {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 3000) // keep the ~6s round budget
  let resp
  try { resp = await fetch(coverUrl, { signal: controller.signal }) } finally { clearTimeout(timeout) }
  if (!resp.ok) throw new Error('download failed (HTTP ' + resp.status + ')')
  const ext = COVER_EXT[(resp.headers.get('content-type') || 'image/jpeg').split(';')[0].trim()] || '.jpg'
  return { ext, buf: Buffer.from(await resp.arrayBuffer()) }
}

// Journal-only mode has no trip for the journey to inherit a cover from, and plugins can
// neither update a journey nor delete a temporary trip, so the most a plugin can do is put the
// cover into the journey's gallery. TREK's UI has no "use gallery photo as cover"; the
// journey cover can only be uploaded from the device in its settings.
async function addCoverToEntry(ctx, entryId, coverUrl, errors) {
  try {
    const { ext, buf } = await downloadCover(coverUrl)
    await ctx.journal.addEntryPhoto(entryId, { name: 'cover' + ext, content_base64: buf.toString('base64'), caption: 'Polarsteps cover photo' })
    return true
  } catch (e) {
    errors.push('Cover photo: ' + e.message)
    return false
  }
}

async function storeCoverInTrek(ctx, tripId, coverUrl, entryDate, errors) {
  let tempId = null
  try {
    const { ext, buf } = await downloadCover(coverUrl)
    const temp = await ctx.journal.createJourney({ title: 'Trip Importer: temporary (cover upload)' })
    tempId = temp?.id ?? temp?.data?.id
    if (!tempId) throw new Error('could not create the temporary journey')
    const entry = await ctx.journal.createEntry(tempId, { entry_date: entryDate || null, title: 'Cover' })
    const entryId = entry?.id ?? entry?.data?.id
    const photo = await ctx.journal.addEntryPhoto(entryId, { name: 'cover' + ext, content_base64: buf.toString('base64') })
    const filePath = photo?.file_path ?? photo?.data?.file_path
    if (!filePath) throw new Error('TREK returned no stored path for the photo')
    const cover = '/uploads/' + String(filePath).replace(/^\/?uploads\//, '')
    // Before deleting the temporary journey, so the trip already names the file.
    await ctx.trips.update(tripId, { cover_image: cover })
    return cover
  } catch (e) {
    errors.push('Cover photo (stored copy, falling back to the Polarsteps URL): ' + e.message)
    return null
  } finally {
    if (tempId) await attempt(() => ctx.journal.deleteJourney(tempId))
  }
}

// Quote-aware CSV/TSV line splitter shared by /parse-csv and /parse-places-csv. Uses ONE
// delimiter, picked from the header: splitting on , ; and tab at once broke every decimal-comma
// value in a ;-separated European export ("20,00" -> "20" | "00", "55,67" lat -> "55" | "67").
function csvLineParser(headerLine) {
  const delim = ['\t', ';', ','].map(d => [d, String(headerLine || '').split(d).length]).sort((a, b) => b[1] - a[1])[0][0]
  return function parseCSVLine(line) {
    const r = []; let cur = '', inQ = false
    for (const c of line) {
      if (c === '"') inQ = !inQ
      else if (c === delim && !inQ) { r.push(cur.trim()); cur = '' }
      else cur += c
    }
    r.push(cur.trim()); return r
  }
}

// ── Distance between two coords in metres ────────────────────────────────────
function haversine(lat1, lng1, lat2, lng2) {
  const R = 6371000
  const dLat = (lat2 - lat1) * Math.PI / 180
  const dLng = (lng2 - lng1) * Math.PI / 180
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

// ── Cluster GPS points within radius into groups ──────────────────────────────
// Proximity alone isn't enough to merge two points into one place: a landmark or hotel
// revisited on different days must stay assignable to each of those days, not collapse into
// one place tied to whichever visit happened to be processed first. So a merge also requires
// the dates to agree — unless one side has no date at all, in which case it can still join
// (nothing to conflict with), and the cluster adopts that date if it didn't have one yet.
// Confirmed as the cause of places silently never landing on a day: Google Timeline clustering
// (now done client-side, see parseGoogleTimelineClient() in client/index.html) clusters a trip's
// ENTIRE location history in one pass (no per-day bucketing, unlike the GPS-photo path), so
// any place visited more than once was already collapsing to a single date before this fix —
// and even for GPS-only imports, a cluster whose first-processed member had no EXIF date used
// to stay dateless forever regardless of how many dated members merged into it afterward.
function clusterByProximity(places, radiusMetres = 800) {
  const clusters = []
  for (const p of places) {
    const match = clusters.find(c => haversine(c.lat, c.lng, p.lat, p.lng) < radiusMetres && (!c.date || !p.date || c.date === p.date))
    if (match) {
      match.members.push(p)
      if (!match.date && p.date) match.date = p.date
      if (!match.notes && p.notes) match.notes = p.notes
      // Update centroid
      match.lat = match.members.reduce((s, m) => s + m.lat, 0) / match.members.length
      match.lng = match.members.reduce((s, m) => s + m.lng, 0) / match.members.length
    } else {
      clusters.push({ lat: p.lat, lng: p.lng, members: [p], name: p.name, date: p.date, notes: p.notes || null })
    }
  }
  return clusters
}


// ── Regex-based booking extractor ────────────────────────────────────────────
// Parse a localized number string ("1 978,00", "1,234.56", "1.234,56", "978.00", "20.5")
// into a plain float — the last comma/dot followed by exactly 1 OR 2 trailing digits is the
// decimal separator; everything else (spaces, other commas/dots, or a 3+-digit trailing group)
// is a thousands separator. Originally required exactly 2 trailing digits, which silently
// mis-parsed any single-decimal-digit amount ("20.5" EUR, "20,5" DKK — both real, common
// formats) as a thousands-grouped integer instead: falling through to the plain digit-strip
// path turned "20.5" into 205, a silent 10x inflation with no error surfaced. A 3+-digit
// trailing group is still treated as thousands ("1.234" -> 1234), since real currency amounts
// essentially never carry 3 decimal places.
function parseLocalizedNumber(str) {
  const s = String(str).replace(/\s/g, '')
  const m = s.match(/^(.*)[.,](\d{1,2})$/)
  if (m) return parseFloat(m[1].replace(/[.,]/g, '') + '.' + m[2])
  return parseFloat(s.replace(/[.,]/g, ''))
}

// Month names (English + Nordic) for written-out dates like "17 July 2026" / "17 juli 2026"
const MONTH_NAMES = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8,
  september: 9, october: 10, november: 11, december: 12,
  januari: 1, februari: 2, mars: 3, maj: 5, juni: 6, juli: 7, augusti: 8, oktober: 10,
  januar: 1, februar: 2, desember: 12,
}
function parseWrittenDate(day, monthName, year) {
  const mo = MONTH_NAMES[monthName.toLowerCase()]
  if (!mo) return null
  return year + '-' + String(mo).padStart(2, '0') + '-' + String(day).padStart(2, '0')
}

function parseBookingsRegex(text) {
  const bookings = []
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean)
  const full = text

  // ── Flight number patterns ─────────────────────────────────────────────────
  // e.g. SK983, CA598, IJ018, LH123, FR1234
  const flightRe = /\b([A-Z]{2}|[A-Z]\d)\s*(\d{3,4})\b/g
  const dateRe = /\b(\d{4}[-.](0[1-9]|1[0-2])[-.](\d{2}))|(([0-2]?\d|3[01])[-./](0[1-9]|1[0-2])[-./](\d{2,4}))\b/g
  const timeRe = /\b([01]?\d|2[0-3]):([0-5]\d)\b/g
  const priceRe = /\b(EUR|USD|GBP|SEK|DKK|NOK|JPY|CNY|THB)\s*([\d][\d ,.]*\d|\d)\b|\b([\d][\d ,.]*\d|\d)\s*(EUR|USD|GBP|SEK|DKK|NOK|JPY)/g
  const iataRe = /\b([A-Z]{3})\b/g
  // Keyword may be followed by a glue word ("no"/"nr"/"number"/"nummer") and/or punctuation before the code —
  // e.g. "Booking no: W3RUY83D", "Bokningsnummer   W3RUY83D". Case spelled out explicitly (not /i) so the
  // final [A-Z0-9] capture stays uppercase-only and doesn't grab stray lowercase words.
  const bookingRefRe = /\b(?:[Bb]ooking|[Cc]onfirmation|[Rr]eservation|[Rr]eference|[Rr]ef|[Pp]nr|[Cc]ode|[Bb]okningsnummer|[Bb]estillingsnummer)\b(?:\s*(?:[Nn]o|[Nn]r|[Nn]umber|[Nn]ummer)\b)?[\s:#.-]{0,4}([A-Z0-9]{4,12})\b/g

  // Extract all dates
  const allDates = []
  let dm; dateRe.lastIndex = 0
  while ((dm = dateRe.exec(full)) !== null) {
    const raw = dm[0]
    // Normalize to YYYY-MM-DD
    try {
      const parts = raw.split(/[-./]/)
      let y, mo, d
      if (parts[0].length === 4) { y = parts[0]; mo = parts[1]; d = parts[2] }
      else if (parts[2].length === 4) { d = parts[0]; mo = parts[1]; y = parts[2] }
      else if (parts[2].length === 2) { d = parts[0]; mo = parts[1]; y = '20' + parts[2] }
      if (y && mo && d) allDates.push(y + '-' + mo.padStart(2,'0') + '-' + d.padStart(2,'0'))
    } catch (_e) {}
  }
  // Also pick up written-out dates ("17 juli 2026", "17 July 2026") — common on
  // European rail/receipt exports that don't use a numeric date format at all.
  // Keeps each match's string position too (dateMarks), so the multi-leg train
  // detector below can attach the nearest preceding date to each leg.
  const writtenDateRe = /\b(\d{1,2})\s+([\p{L}]+)\s+(\d{4})\b/gu
  const dateMarks = []
  let wdm; writtenDateRe.lastIndex = 0
  while ((wdm = writtenDateRe.exec(full)) !== null) {
    const iso = parseWrittenDate(wdm[1], wdm[2], wdm[3])
    if (iso) {
      dateMarks.push({ index: wdm.index, iso })
      if (!allDates.includes(iso)) allDates.push(iso)
    }
  }

  // Extract all times
  const allTimes = []
  let tm; timeRe.lastIndex = 0
  while ((tm = timeRe.exec(full)) !== null) allTimes.push(tm[0])

  // Extract price
  let price = null, currency = null
  let pm; priceRe.lastIndex = 0
  while ((pm = priceRe.exec(full)) !== null) {
    if (pm[1]) { currency = pm[1]; price = parseLocalizedNumber(pm[2]) }
    else if (pm[4]) { currency = pm[4]; price = parseLocalizedNumber(pm[3]) }
    if (price) break
  }

  // Extract booking ref
  let bookingRef = null
  let bm; bookingRefRe.lastIndex = 0
  while ((bm = bookingRefRe.exec(full)) !== null) { bookingRef = bm[1]; break }

  // ── Detect structured multi-leg train tickets ─────────────────────────────
  // Rail e-ticket exports (SJ/Resplus-style, and similar) print each leg as
  // "HH:MM  From Station  HH:MM  To Station  Train NNNN" — matched here BEFORE
  // flight detection, because a train/service number like "SJ 3000" would
  // otherwise false-match the [A-Z]{2}\d{3,4} flight-number pattern below.
  const legRe = /(\d{1,2}:\d{2})\s+([\p{L}][\p{L} .'-]{1,40}?)\s+(\d{1,2}:\d{2})\s+([\p{L}][\p{L} .'-]{1,40}?)\s+(?:Train|Tåg|Tog|Zug)\s+(\d+)/gu
  const legOperatorRe = /\b(SJ|Öresundståg|Oresundstag|Resplus|SNCF|Trenitalia|Renfe|Eurostar|Thalys|ICE|TGV|Amtrak|DB|MAV|Intercity)\b/i
  // dateMarks (built above alongside allDates) already holds every written-date match with its string
  // position — reuse it to attach the nearest preceding date to each leg.
  const nearestDate = idx => {
    let best = null
    for (const d of dateMarks) { if (d.index <= idx) best = d.iso; else break }
    return best
  }

  const legs = []
  const seenLegs = new Set()
  let lm; legRe.lastIndex = 0
  while ((lm = legRe.exec(full)) !== null) {
    const [, fromTime, fromStationRaw, toTime, toStationRaw, trainNum] = lm
    const fromStation = fromStationRaw.trim(), toStation = toStationRaw.trim()
    // Same physical leg often repeats once per co-traveller's ticket — dedupe.
    const key = fromStation + '|' + toStation + '|' + fromTime + '|' + toTime + '|' + trainNum
    if (seenLegs.has(key)) continue
    seenLegs.add(key)
    const date = nearestDate(lm.index)
    const opMatch = legOperatorRe.exec(full.slice(lm.index, legRe.lastIndex + 300))
    legs.push({ fromStation, toStation, fromTime, toTime, trainNum, date, operator: opMatch ? opMatch[1] : null })
  }

  if (legs.length) {
    legs.forEach((leg, i) => {
      bookings.push({
        _id: 't' + i,
        type: 'train',
        title: 'Train ' + leg.trainNum + ' ' + leg.fromStation + '→' + leg.toStation,
        from: leg.fromStation, from_code: null,
        from_date: leg.date, from_time: leg.fromTime,
        to: leg.toStation, to_code: null,
        to_date: leg.date, to_time: leg.toTime,
        operator: leg.operator,
        flight_number: null,
        booking_ref: bookingRef,
        price: i === 0 ? price : null,
        currency: i === 0 ? currency : null,
        notes: 'Train ' + leg.trainNum,
        confidence: leg.date ? 'high' : 'medium',
        _source: 'regex',
      })
    })
    return bookings
  }

  // ── Detect flights ─────────────────────────────────────────────────────────
  const flightNums = []
  let fm; flightRe.lastIndex = 0
  while ((fm = flightRe.exec(full)) !== null) {
    const fn = fm[1] + fm[2]
    if (!flightNums.includes(fn)) flightNums.push(fn)
  }

  if (flightNums.length) {
    // Extract airport codes — look for IATA codes near arrows or "to/from" keywords
    const airports = []
    const airportCtx = full.replace(/\n/g, ' ')
    // Pattern: CPH → HND or Copenhagen (CPH) or from CPH to HND
    const arrowPat = /\b([A-Z]{3})\s*(?:->|→|to)\s*([A-Z]{3})\b/g
    let ap
    while ((ap = arrowPat.exec(airportCtx)) !== null) airports.push([ap[1], ap[2]])

    flightNums.forEach((fn, i) => {
      const pair = airports[i] || airports[0] || []
      bookings.push({
        _id: 'f' + i,
        type: 'flight',
        title: fn + (pair.length ? ' ' + pair[0] + '→' + pair[1] : ''),
        from: pair[0] || null,
        from_code: pair[0] || null,
        from_date: allDates[i * 2] || allDates[0] || null,
        from_time: allTimes[i * 2] || allTimes[0] || null,
        to: pair[1] || null,
        to_code: pair[1] || null,
        to_date: allDates[i * 2 + 1] || allDates[1] || null,
        to_time: allTimes[i * 2 + 1] || allTimes[1] || null,
        operator: detectAirline(fn),
        flight_number: fn,
        booking_ref: bookingRef,
        price: i === 0 ? price : null,
        currency: i === 0 ? currency : null,
        notes: null,
        confidence: pair.length ? 'high' : 'medium',
        _source: 'regex',
      })
    })
    return bookings
  }

  // ── Detect hotels ──────────────────────────────────────────────────────────
  const hotelRe = /\b(hotel|hostel|inn|resort|suites?|lodge|b&b|bed and breakfast|airbnb)\b/i
  if (hotelRe.test(full)) {
    // Try to extract hotel name from first capitalised line containing hotel keyword
    let hotelName = null
    for (const line of lines) {
      if (hotelRe.test(line) && line.length < 60) { hotelName = line; break }
    }
    bookings.push({
      _id: 'h0',
      type: 'hotel',
      title: hotelName || 'Hotel booking',
      from: null,
      from_date: allDates[0] || null,
      to: null,
      to_date: allDates[1] || null,
      operator: hotelName,
      booking_ref: bookingRef,
      price,
      currency,
      notes: null,
      confidence: hotelName ? 'medium' : 'low',
      _source: 'regex',
    })
    return bookings
  }

  // ── Detect buses / trains ──────────────────────────────────────────────────
  const busRe = /\b(flixbus|eurolines|regiojet|blablabus|ouibus|megabus|nationalexpress|intercars)\b/i
  const trainRe = /\b(intercity|eurostar|thalys|ice|tgv|renfe|trenitalia|db bahn|amtrak|sncf|mav|öresundståg|oresundstag|resplus|sj ab)\b/i
  let busMatch = busRe.exec(full)
  const trainMatch = trainRe.exec(full)

  // Find route — look for "City A - City B", "City A to City B", or "City A–City B" (en dash).
  // Each side must be 1-3 Title-Case words (allowing accented letters: Göteborg, Malmö, …) starting
  // right after a field boundary (line start, "Label:" or 2+ spaces) — anchoring on capitalization
  // instead of a loose "any letters" class avoids swallowing unrelated lowercase filler text
  // ("your journey", …) or stray hyphens inside reference numbers. `m` so ^/$ are per line.
  const titleWord = "[A-ZÀ-Þ][\\p{Ll}'-]*"
  const placeName = titleWord + '(?: ' + titleWord + '){0,2}'
  const routePat = new RegExp('(?:^|(?<=\\s{2})|(?<=:\\s*))(' + placeName + ')\\s*(?:to|-|–|→)\\s*(' + placeName + ')(?=\\s{2}|$)', 'mu')
  const rm = routePat.exec(full)
  // No known operator: a bare "bus"/"coach" only counts alongside a real route, so a passing
  // mention ("airport bus") in a hotel/flight confirmation can't invent a bus booking.
  if (!busMatch && !trainMatch && rm) busMatch = /\b(bus|coach)\b/i.exec(full)

  if (busMatch || trainMatch) {
    const op = busMatch ? busMatch[1] : trainMatch[1]
    bookings.push({
      _id: 'bt0',
      type: busMatch ? 'bus' : 'train',
      title: op + (rm ? ' ' + rm[1] + '→' + rm[2] : ''),
      from: rm ? rm[1] : null,
      from_date: allDates[0] || null,
      from_time: allTimes[0] || null,
      to: rm ? rm[2] : null,
      to_date: allDates[1] || allDates[0] || null,
      to_time: allTimes[1] || null,
      operator: op,
      booking_ref: bookingRef,
      price,
      currency,
      notes: null,
      confidence: rm ? 'medium' : 'low',
      _source: 'regex',
    })
    return bookings
  }

  return bookings
}

// Map IATA airline prefix to name
function detectAirline(flightNum) {
  const codes = {
    SK:'SAS',CA:'Air China',LH:'Lufthansa',FR:'Ryanair',W6:'Wizz Air',
    U2:'easyJet',BA:'British Airways',AF:'Air France',KL:'KLM',
    IJ:'Spring Japan',MU:'China Eastern',AY:'Finnair',TK:'Turkish Airlines',
    OS:'Austrian Airlines',LX:'Swiss',EK:'Emirates',QR:'Qatar',
    CX:'Cathay Pacific',NH:'ANA',JL:'JAL',SQ:'Singapore Airlines',
  }
  // The prefix is always exactly the first 2 characters (fn = flightRe's [A-Z]{2}|[A-Z]\d
  // capture, concatenated directly with the digits that follow) — stripping ALL digits instead
  // broke every mixed letter+digit code (W6 Wizz Air, U2 easyJet): "W61234" lost its "6" too,
  // leaving prefix "W" (not in the map) instead of "W6", so the operator silently came back null.
  const prefix = flightNum.slice(0, 2).toUpperCase()
  return codes[prefix] || null
}

// ── ICS/iCalendar booking extractor ──────────────────────────────────────────
// Booking confirmations often arrive as a structured .ics VEVENT (DTSTART/DTEND/
// SUMMARY/LOCATION) rather than free text — parse those fields directly instead
// of running the regex guesswork above on them.
function guessBookingType(text) {
  const t = text || ''
  if (/\b(hotel|hostel|inn|resort|suites?|lodge|b&b|bed and breakfast|airbnb)\b/i.test(t)) return 'hotel'
  if (/\b([A-Z]{2}|[A-Z]\d)\s*\d{3,4}\b/.test(t)) return 'flight'
  if (/\b(flixbus|eurolines|regiojet|blablabus|ouibus|megabus|nationalexpress|intercars|\bbus\b)\b/i.test(t)) return 'bus'
  if (/\b(intercity|eurostar|thalys|\bice\b|\btgv\b|renfe|trenitalia|db bahn|amtrak|sncf|\bmav\b|öresundståg|oresundstag|resplus|sj ab|\btrain\b|\brail\b)\b/i.test(t)) return 'train'
  if (/\b(ferry|ferries|cruise)\b/i.test(t)) return 'ferry'
  return 'transport_other'
}

// RFC 5545 line folding: a continuation line starts with a single space/tab and
// must be joined onto the previous line before parsing key:value pairs.
function icsUnfold(text) {
  const out = []
  for (const line of String(text).replace(/\r\n/g, '\n').split('\n')) {
    if (/^[ \t]/.test(line) && out.length) out[out.length - 1] += line.slice(1)
    else out.push(line)
  }
  return out
}

// DTSTART/DTEND values look like '20260716T140000Z', '20260716T140000', or a bare
// '20260716' (VALUE=DATE, all-day). Timezone offset/TZID is intentionally ignored —
// good enough for slotting the booking onto the right day, not scheduling to the minute.
function icsDate(value) {
  const m = String(value || '').match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2}))?/)
  if (!m) return { date: null, time: null }
  const [, y, mo, d, h, mi] = m
  return { date: y + '-' + mo + '-' + d, time: h ? h + ':' + mi : null }
}

function icsUnescape(s) {
  return String(s || '').replace(/\\n/gi, ' ').replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\\\/g, '\\')
}

function parseICS(text) {
  const lines = icsUnfold(text)
  const bookings = []
  let cur = null
  let idx = 0
  for (const line of lines) {
    if (/^BEGIN:VEVENT/i.test(line)) { cur = {}; continue }
    if (/^END:VEVENT/i.test(line)) {
      if (cur) {
        const summary = cur.SUMMARY || 'Event'
        const location = cur.LOCATION || ''
        const description = cur.DESCRIPTION || ''
        const type = guessBookingType(summary + ' ' + location + ' ' + description)
        const start = icsDate(cur._DTSTART)
        const end = icsDate(cur._DTEND)
        // Crude route split from the summary text ("Flight LH123 CPH-FRA", "CPH to FRA …").
        const routeMatch = /\b([\p{L}][\p{L} .'-]{1,30}?)\s+(?:->|→|to)\s+([\p{L}][\p{L} .'-]{1,30})\b/u.exec(summary)
        // A real confirmation code in the description/summary ("Booking ref XJ92KD") is more
        // useful than the calendar event's own UID — prefer it, UID is just the fallback.
        const refMatch = /\b(?:booking|confirmation|reservation|reference|ref|pnr|code)\b(?:\s*(?:no|nr|number|nummer)\b)?[\s:#.-]{0,4}([A-Z0-9]{4,12})\b/i.exec(summary + ' ' + description)
        bookings.push({
          _id: 'ics' + (idx++),
          type,
          title: summary,
          from: routeMatch ? routeMatch[1].trim() : null,
          from_code: null,
          from_date: start.date,
          from_time: start.time,
          to: routeMatch ? routeMatch[2].trim() : null,
          to_code: null,
          to_date: end.date || start.date,
          to_time: end.time,
          operator: null,
          flight_number: null,
          booking_ref: (refMatch ? refMatch[1].toUpperCase() : null) || cur.UID || null,
          price: null,
          currency: null,
          notes: [location, description].filter(Boolean).join('\n') || null,
          confidence: 'high',
          _source: 'ics',
        })
      }
      cur = null
      continue
    }
    if (!cur) continue
    // KEY;PARAM=..:VALUE — params are ignored (VALUE=DATE is inferred from the value's own
    // shape in icsDate, TZID's offset is intentionally not applied — see icsDate above).
    const m = line.match(/^([A-Z-]+)(?:;[^:]*)?:(.*)$/)
    if (!m) continue
    const key = m[1].toUpperCase()
    const val = m[2]
    if (key === 'SUMMARY') cur.SUMMARY = icsUnescape(val)
    else if (key === 'LOCATION') cur.LOCATION = icsUnescape(val)
    else if (key === 'DESCRIPTION') cur.DESCRIPTION = icsUnescape(val)
    else if (key === 'UID') cur.UID = val
    else if (key === 'DTSTART') cur._DTSTART = val
    else if (key === 'DTEND') cur._DTEND = val
  }
  return bookings
}

const BOOKING_PROMPT = `Extract all travel bookings from the text below. Return ONLY valid JSON, no markdown.

{"bookings":[{"type":"flight|hotel|bus|train|transfer|ferry","title":"short title","from":"origin","from_code":"IATA or null","from_date":"YYYY-MM-DD or null","from_time":"HH:MM or null","to":"destination","to_code":"IATA or null","to_date":"YYYY-MM-DD or null","to_time":"HH:MM or null","operator":"name","booking_ref":"ref or null","flight_number":"e.g. SK983 or null","price":0,"currency":"EUR","notes":"notes or null","confidence":"high|medium|low"}],"trip_name":"name or null","summary":"one sentence"}

Rules: extract ALL bookings, one entry per flight leg, dates YYYY-MM-DD, times HH:MM 24h, price as number only.

---TEXT---
`

// Diagnostic instrumentation added after a real host reported the plugin's own process getting
// SIGKILL'd for exceeding a 300MB memory ceiling, repeatedly, with the host's own supervisor logs
// giving no indication of which route was in flight at the time — nothing in this file's own
// module-level state (no caches, no timers, no globals that grow) explains a leak on its own, so
// this wraps every handler to log request size + heap usage before/after, to catch which specific
// route (and what payload shape) is actually responsible next time this reproduces. Remove once
// the real cause is confirmed — this is not meant to be permanent.
function instrumentRoutes(routes) {
  return routes.map(route => ({
    ...route,
    async handler(req, ctx) {
      const before = process.memoryUsage().heapUsed
      const bodyBytes = (() => { try { return JSON.stringify(req.body || {}).length } catch (_e) { return -1 } })()
      let result, err
      try { result = await route.handler(req, ctx) } catch (e) { err = e; throw e }
      finally {
        const after = process.memoryUsage().heapUsed
        const line = `[mem] ${route.method} ${route.path} bodyBytes=${bodyBytes} heapBefore=${Math.round(before / 1e6)}MB heapAfter=${Math.round(after / 1e6)}MB delta=${Math.round((after - before) / 1e6)}MB${err ? ' THREW=' + err.message : ''}`
        try { ctx.log.info(line) } catch (_e) { console.log(line) }
      }
      return result
    },
  }))
}

module.exports = definePlugin({
  async onLoad(ctx) { ctx.log.info('trip-importer v1.8.1 loaded') },
  routes: instrumentRoutes([

    // ── List trips ────────────────────────────────────────────────────────────
    {
      method: 'GET', path: '/trips', auth: true,
      async handler(req, ctx) {
        const result = await tryAttempt(async () => {
          const trips = await ctx.trips.listMine()
          const arr = Array.isArray(trips) ? trips : []
          return { trips: arr.map(t => ({ id: t.id, title: t.title || 'Untitled', startDate: t.start_date, endDate: t.end_date })).filter(t => t.id) }
        })
        return safeJson(200, result)
      },
    },

    // ── Parse Polarsteps ──────────────────────────────────────────────────────
    {
      method: 'POST', path: '/parse-polarsteps', auth: true,
      async handler(req, ctx) {
        // A trip.json with many steps is exactly the shape most likely to trip the plugin-route
        // proxy's own undocumented body-size ceiling — confirmed against a REAL instance at just
        // ~0.27MB (300 steps), far below where local dev-server testing could ever catch it (the
        // dev server doesn't enforce whatever the production proxy does). Below this ceiling
        // basically no real trip.json is safe to send in one request, so the client now chunks
        // `all_steps` client-side (see doAnalyze()/parsePolarstepsChunked() in client/index.html)
        // and calls this route once per chunk via `stepsChunk`, merging the results itself — the
        // original single-shot `{json}` shape stays exactly as it was for backward compatibility
        // (and is still what the client uses for the trip-metadata-only call, all_steps stripped).
        const stepsChunk = req.body?.stepsChunk
        if (Array.isArray(stepsChunk)) {
          const startIndex = Number(req.body?.stepsChunkOffset) || 0
          const result = await tryAttempt(async () => ({ steps: mapPolarstepsSteps(stepsChunk, startIndex) }))
          return safeJson(200, result)
        }

        const raw = req.body?.json
        if (!raw) return safeJson(200, { error: 'json required' })
        const result = await tryAttempt(async () => {
          const data = typeof raw === 'string' ? JSON.parse(raw) : raw
          const trip = Array.isArray(data) ? data[0] : data
          const steps = Array.isArray(trip.all_steps) ? trip.all_steps : []
          return {
            name: trip.name || 'Untitled trip',
            startDate: unixToDate(trip.start_date),
            endDate: unixToDate(trip.end_date),
            totalKm: trip.total_km ? Math.round(trip.total_km) : null,
            uuid: String(trip.uuid || trip.id || ''),
            // The trip's own free-text narrative and cover photo — both previously discarded
            // entirely. coverPhotoUrl prefers cover_photo_path (Polarsteps' own "large_thumb"
            // rendition — a reasonable size for a trip cover banner) over the full-res original
            // (cover_photo.path, likely far larger than needed) or the small thumbnail.
            summary: (trip.summary && trip.summary.trim()) || null,
            coverPhotoUrl: trip.cover_photo_path || trip.cover_photo?.large_thumbnail_path || trip.cover_photo?.path || null,
            stepCount: steps.length,
            steps: mapPolarstepsSteps(steps),
          }
        })
        return safeJson(200, result)
      },
    },

    // ── Parse bookings — regex first, AI optional fallback ──────────────────
    {
      method: 'POST', path: '/parse-bookings', auth: true,
      async handler(req, ctx) {
        const text = req.body?.text
        const useAI = req.body?.useAI === true
        if (!text || text.trim().length < 20) return safeJson(200, { bookings: [], summary: 'No text' })
        const result = await tryAttempt(async () => {
          const bookings = parseBookingsRegex(text)

          // If regex found nothing and AI is requested, try AI
          if (!bookings.length && useAI) {
            try {
              const aiResult = await ctx.ai.complete(BOOKING_PROMPT + text.slice(0, 18000))
              const raw = (aiResult?.text || '').trim().replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '').trim()
              const parsed = JSON.parse(raw)
              const aiBookings = (parsed.bookings || []).map((b, i) => ({ ...b, _id: 'ai' + i, _source: 'ai' }))
              return { bookings: aiBookings, tripName: parsed.trip_name || null, summary: parsed.summary || null, source: 'ai' }
            } catch (_e) {}
          }

          return { bookings, summary: bookings.length + ' booking' + (bookings.length === 1 ? '' : 's') + ' found', source: 'regex' }
        })
        return safeJson(200, result)
      },
    },


    // ── Parse expense CSV ─────────────────────────────────────────────────────
    {
      method: 'POST', path: '/parse-csv', auth: true,
      async handler(req, ctx) {
        const text = req.body?.text
        const aiEnhance = req.body?.aiEnhance !== false
        if (!text) return safeJson(200, { expenses: [] })
        const result = await tryAttempt(async () => {
          const lines = text.trim().split('\n').filter(l => l.trim())
          const parseCSVLine = csvLineParser(lines[0])
          if (lines.length < 2) return { expenses: [], error: 'Need header + data rows' }
          const headers = parseCSVLine(lines[0]).map(h => h.toLowerCase().replace(/[^a-z0-9]/g, ''))
          const findCol = (...ns) => ns.map(n => headers.indexOf(n)).find(i => i >= 0) ?? -1
          const dateCol = findCol('date', 'datum', 'data', 'day', 'time', 'timestamp')
          const nameCol = findCol('name', 'description', 'desc', 'item', 'note', 'title', 'merchant', 'payee', 'memo')
          const amtCol = findCol('amount', 'price', 'cost', 'total', 'value', 'sum', 'bedrag', 'debit', 'credit')
          const currCol = findCol('currency', 'curr', 'valuta', 'ccy')
          const catCol = findCol('category', 'cat', 'type', 'tag', 'label')

          const expenses = []
          for (let i = 1; i < lines.length; i++) {
            const cols = parseCSVLine(lines[i])
            if (!cols.length || cols.every(c => !c)) continue
            const raw = amtCol >= 0 ? cols[amtCol] || '' : ''
            // Strip currency symbols/codes but keep digits, both separators, spaces, and the sign —
            // parseLocalizedNumber() decides which of ,/. is the decimal point (same fix as booking prices).
            const amt = parseLocalizedNumber(raw.replace(/[^0-9.,\s-]/g, ''))
            if (amtCol >= 0 && (isNaN(amt) || amt === 0)) continue
            const name = nameCol >= 0 ? cols[nameCol] || null : null
            if (!name && !amt) continue

            // Smart category detection from name
            const nameLower = (name || '').toLowerCase()
            let detectedCat = catCol >= 0 ? cols[catCol] || null : null
            if (!detectedCat) {
              if (/hotel|hostel|airbnb|accommodation|inn|motel|resort/.test(nameLower)) detectedCat = 'accommodation'
              else if (/flight|airline|airways|airport|air |ryanair|easyjet|wizz|sas|lufthansa/.test(nameLower)) detectedCat = 'transport'
              else if (/train|rail|flixbus|bus|tram|metro|taxi|uber|grab|bolt/.test(nameLower)) detectedCat = 'transport'
              else if (/restaurant|cafe|coffee|food|meal|dinner|lunch|breakfast|bar|pub|eat/.test(nameLower)) detectedCat = 'food'
              else if (/museum|ticket|tour|entry|admission|attraction/.test(nameLower)) detectedCat = 'activities'
              else if (/supermarket|market|grocery|shop|store/.test(nameLower)) detectedCat = 'shopping'
            }

            expenses.push({
              _id: 'e' + i,
              date: dateCol >= 0 ? normalizeDateStr(cols[dateCol]) : null,
              name: name || ('Expense ' + i),
              amount: Math.abs(amt), // always positive
              currency: currCol >= 0 ? (cols[currCol] || '').toUpperCase().slice(0, 3) || null : null,
              category: detectedCat || 'other',
            })
          }
          return { expenses, rowCount: expenses.length }
        })
        return safeJson(200, result)
      },
    },

    // ── Parse ICS/iCalendar bookings (structured VEVENT fields) ──────────────
    {
      method: 'POST', path: '/parse-ics', auth: true,
      async handler(req, ctx) {
        const text = req.body?.text
        if (!text) return safeJson(200, { bookings: [] })
        const result = await tryAttempt(async () => {
          const bookings = parseICS(text)
          return { bookings, summary: bookings.length + ' event' + (bookings.length === 1 ? '' : 's') + ' found' }
        })
        return safeJson(200, result)
      },
    },

    // ── Parse Google Maps Takeout "Saved Places" export ───────────────────────
    // Google's Takeout export for starred/saved places is a GeoJSON FeatureCollection, but the
    // exact `properties` field names have varied across export versions — at least two variants
    // are known: lowercase `properties.location.{name,address,geo_coordinates}` and a
    // capitalized `properties.Location["Business Name"/"Address"/"Geo Coordinates"]`. This is
    // UNCONFIRMED against a real current export (no sample was available to verify against, only
    // a live Google Maps share link, which isn't the same thing as a Takeout file) — built from
    // general knowledge of the format, trying several known property paths and falling back
    // gracefully rather than assuming one exact shape holds. `geometry.coordinates` (plain
    // GeoJSON `[lng,lat]`) is tried first for coordinates, since it's the most likely field to
    // stay stable regardless of which `properties` variant a given export uses.
    //
    // Unlike GPS-photo/timeline points, every entry here already carries its own distinct
    // name — so these are NOT proximity-clustered like clusterByProximity() does for anonymous
    // GPS pings; clustering would wrongly merge two differently-named saved places that happen
    // to sit near each other (e.g. two restaurants on the same block).
    {
      method: 'POST', path: '/parse-google-places', auth: true,
      async handler(req, ctx) {
        const raw = req.body?.json
        if (!raw) return safeJson(200, { places: [] })
        const result = await tryAttempt(async () => {
          const data = typeof raw === 'string' ? JSON.parse(raw) : raw
          const features = Array.isArray(data?.features) ? data.features : []
          const places = []
          for (const f of features) {
            const props = f?.properties || {}
            const loc = props.location || props.Location || {}
            let lat = null, lng = null
            if (Array.isArray(f?.geometry?.coordinates) && f.geometry.coordinates.length >= 2) {
              lng = Number(f.geometry.coordinates[0]); lat = Number(f.geometry.coordinates[1])
            } else {
              const geo = loc.geo_coordinates || loc['Geo Coordinates'] || {}
              lat = Number(geo.latitude ?? geo.Latitude)
              lng = Number(geo.longitude ?? geo.Longitude)
            }
            if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue
            const name = loc.name || loc['Business Name'] || props.name || props.Title || props.title || null
            const address = loc.address || loc.Address || null
            const rawDate = props.date || props.Date || props.Published || props.published || null
            const date = rawDate ? String(rawDate).slice(0, 10) : null
            places.push({
              name: name || address || 'Saved place',
              lat, lng,
              address: address || null,
              date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null,
            })
            if (places.length >= 1000) break
          }
          return { places, totalFeatures: features.length }
        })
        return safeJson(200, result)
      },
    },

    // ── Parse a generic place-list CSV ────────────────────────────────────────
    // Distinct from /parse-csv (expenses) — fuzzy-matches name/lat/lng/address/notes columns
    // instead of amount/category ones. A row with no recognizable lat/lng is skipped, since a
    // place with no coordinates can't be saved into a collection.
    {
      method: 'POST', path: '/parse-places-csv', auth: true,
      async handler(req, ctx) {
        const text = req.body?.text
        if (!text) return safeJson(200, { places: [] })
        const result = await tryAttempt(async () => {
          const lines = text.trim().split('\n').filter(l => l.trim())
          const parseCSVLine = csvLineParser(lines[0])
          if (lines.length < 2) return { places: [], error: 'Need header + data rows' }
          const headers = parseCSVLine(lines[0]).map(h => h.toLowerCase().replace(/[^a-z0-9]/g, ''))
          const findCol = (...ns) => ns.map(n => headers.indexOf(n)).find(i => i >= 0) ?? -1
          const nameCol = findCol('name', 'title', 'place', 'placename')
          const latCol = findCol('lat', 'latitude', 'y')
          const lngCol = findCol('lng', 'lon', 'long', 'longitude', 'x')
          const addressCol = findCol('address', 'addr', 'location', 'formattedaddress')
          const notesCol = findCol('notes', 'note', 'comment', 'comments', 'description', 'desc')
          const dateCol = findCol('date', 'saved', 'savedon', 'added', 'addedon', 'created')

          const places = []
          for (let i = 1; i < lines.length; i++) {
            const cols = parseCSVLine(lines[i])
            if (!cols.length || cols.every(c => !c)) continue
            // Coordinates never carry thousands separators, so a comma can only be a decimal comma.
            const lat = latCol >= 0 ? Number(String(cols[latCol]).replace(',', '.')) : NaN
            const lng = lngCol >= 0 ? Number(String(cols[lngCol]).replace(',', '.')) : NaN
            if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue
            const name = nameCol >= 0 ? cols[nameCol] || null : null
            places.push({
              name: name || 'Place ' + i,
              lat, lng,
              address: addressCol >= 0 ? cols[addressCol] || null : null,
              notes: notesCol >= 0 ? cols[notesCol] || null : null,
              date: dateCol >= 0 ? normalizeDateStr(cols[dateCol]) : null,
            })
            if (places.length >= 1000) break
          }
          return { places, rowCount: places.length }
        })
        return safeJson(200, result)
      },
    },

    // ── Import a shared Google Maps list link ─────────────────────────────────
    // This exists because TREK's own core app already has a "List Import" feature (Google List /
    // Naver List) that does exactly this against a trip — confirmed by reading the real source
    // (server/src/services/placeService.ts, liketrek/TREK, AGPL-3.0). A plain fetch of the
    // interactive maps.google.com page hits a GDPR consent interstitial (consent.google.com) that
    // a plugin has no way to click through — but TREK's own feature doesn't click through it
    // either: it only follows the short-link redirect far enough to pull a list ID out of the
    // resulting URL string (which survives intact even inside consent.google.com's own
    // `continue=` param, since `!` isn't URL-escaped), then hits a completely separate,
    // unauthenticated internal Google Maps AJAX endpoint (`maps/preview/entitylist/getlist` — the
    // same call Maps' own web frontend makes to populate a list side panel) that isn't part of
    // the consent-gated page-view flow at all. `gl=us` on THAT endpoint (not the redirect) is what
    // avoids the EU consent gate. This is an undocumented, unofficial Google endpoint with no
    // stability guarantee — same caveat TREK's own core code carries.
    {
      method: 'POST', path: '/parse-google-list', auth: true,
      async handler(req, ctx) {
        const url = req.body?.url
        const result = await tryAttempt(async () => {
          if (!url || typeof url !== 'string') throw new Error('No link provided')
          const extractListId = (u) => {
            const plMatch = u.match(/placelists\/list\/([A-Za-z0-9_-]+)/)
            if (plMatch) return plMatch[1]
            const dataMatch = u.match(/!2s([A-Za-z0-9_-]{15,})/)
            if (dataMatch) return dataMatch[1]
            return null
          }
          let resolvedUrl = url
          let listId = extractListId(url)
          if (!listId && /goo\.gl|maps\.app/i.test(url)) {
            // Stops at the first URL in the redirect chain containing the list ID — which is the
            // FIRST redirect target here, well before the chain ever reaches consent.google.com
            // (an interstitial this plugin's egress allowlist correctly won't fetch, and doesn't
            // need to: the ID is already present one hop earlier). See resolveRedirectChain().
            resolvedUrl = await resolveRedirectChain(url, (u) => !!extractListId(u), 10000)
            listId = extractListId(resolvedUrl)
          }
          if (!listId) {
            if (resolvedUrl.includes('/maps/place/')) {
              throw new Error('That link points to a single place, not a list — paste a "Share list" link instead')
            }
            throw new Error('Could not find a list in that link — make sure it\'s a shared Google Maps list ("Share list")')
          }
          const apiUrl = `https://www.google.com/maps/preview/entitylist/getlist?authuser=0&hl=en&gl=us&pb=!1m1!1s${encodeURIComponent(listId)}!2e2!3e2!4i500!16b1`
          const controller = new AbortController()
          const timeout = setTimeout(() => controller.abort(), 15000)
          let apiRes
          try {
            apiRes = await fetch(apiUrl, {
              headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' },
              signal: controller.signal,
            })
          } finally { clearTimeout(timeout) }
          if (!apiRes.ok) throw new Error('Google Maps did not return list data (the list may be private, or the link expired)')
          const rawText = await apiRes.text()
          const jsonStr = rawText.substring(rawText.indexOf('\n') + 1)
          let listData
          try { listData = JSON.parse(jsonStr) } catch (_e) { throw new Error('Could not parse the response from Google Maps') }
          const meta = listData && listData[0]
          if (!meta) throw new Error('Invalid list data received from Google Maps')
          const listName = meta[4] || 'Google Maps List'
          const items = meta[8]
          if (!Array.isArray(items) || !items.length) throw new Error('That list is empty or could not be read')
          const places = []
          for (const item of items) {
            const coords = item && item[1] && item[1][5]
            const lat = coords && coords[2]
            const lng = coords && coords[3]
            const name = item && item[2]
            const notes = (item && item[3]) || null
            if (name && typeof lat === 'number' && typeof lng === 'number' && !isNaN(lat) && !isNaN(lng)) {
              places.push({ name, lat, lng, notes, googleFtid: googleMapsFeatureIdFromItem(item) })
            }
          }
          if (!places.length) throw new Error('No places with coordinates found in that list')
          return { places, listName }
        })
        return safeJson(200, result)
      },
    },

    // ── Import a shared Naver Maps list link ───────────────────────────────────
    // Same technique as /parse-google-list, ported from TREK core's importNaverList(): resolve a
    // naver.me short link, pull the folder ID out of the resolved URL, then page through Naver's
    // own internal bookmarks-share JSON API — a normal, documented-shape JSON API (item.py/item.px
    // for lat/lng, Naver's own y/x-order field names), no consent wall, no array-index walk needed.
    {
      method: 'POST', path: '/parse-naver-list', auth: true,
      async handler(req, ctx) {
        const url = req.body?.url
        const result = await tryAttempt(async () => {
          if (!url || typeof url !== 'string') throw new Error('No link provided')
          const extractFolderId = (u) => {
            const m = u.match(/favorite\/myPlace\/folder\/([A-Za-z0-9_-]+)/i)
            return m ? m[1] : null
          }
          let resolvedUrl = url
          let parsedUrl
          try { parsedUrl = new URL(url) } catch (_e) { throw new Error('Invalid URL') }
          if (parsedUrl.hostname === 'naver.me' && !extractFolderId(url)) {
            resolvedUrl = await resolveRedirectChain(url, (u) => !!extractFolderId(u), 10000)
          }
          const folderMatch = resolvedUrl.match(/favorite\/myPlace\/folder\/([A-Za-z0-9_-]+)/i)
          const folderId = folderMatch && folderMatch[1]
          if (!folderId) throw new Error('Could not find a shared list folder in that link — make sure it\'s a shared Naver Maps list')

          const limit = 20
          async function fetchPage(start) {
            const apiUrl = `https://pages.map.naver.com/save-pages/api/maps-bookmark/v3/shares/${encodeURIComponent(folderId)}/bookmarks?placeInfo=true&start=${start}&limit=${limit}&sort=lastUseTime&mcids=ALL&createIdNo=true`
            const controller = new AbortController()
            const timeout = setTimeout(() => controller.abort(), 15000)
            try {
              const res = await fetch(apiUrl, {
                headers: {
                  Accept: 'application/json',
                  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                },
                signal: controller.signal,
              })
              if (!res.ok) throw new Error('Failed to fetch list from Naver Maps')
              return await res.json()
            } finally { clearTimeout(timeout) }
          }

          const firstPage = await fetchPage(0)
          const listName = firstPage?.folder?.name || 'Naver Maps List'
          const totalCount = typeof firstPage?.folder?.bookmarkCount === 'number' ? firstPage.folder.bookmarkCount : (firstPage?.bookmarkList || []).length
          const allItems = (firstPage?.bookmarkList || []).slice()
          // Capped at 500 to bound worst-case round-trips within this route's own time budget.
          for (let start = limit; start < Math.min(totalCount, 500); start += limit) {
            const page = await fetchPage(start)
            const pageItems = page?.bookmarkList || []
            if (!pageItems.length) break
            allItems.push(...pageItems)
          }
          if (!allItems.length) throw new Error('That list is empty or could not be read')

          const places = []
          for (const item of allItems) {
            const lat = Number(item?.py)
            const lng = Number(item?.px)
            const name = (typeof item?.name === 'string' && item.name.trim()) || (typeof item?.displayName === 'string' && item.displayName.trim()) || ''
            const notes = (typeof item?.memo === 'string' && item.memo.trim()) || null
            const address = (typeof item?.address === 'string' && item.address.trim()) || null
            if (name && Number.isFinite(lat) && Number.isFinite(lng)) places.push({ name, lat, lng, notes, address })
          }
          if (!places.length) throw new Error('No places with coordinates found in that list')
          return { places, listName }
        })
        return safeJson(200, result)
      },
    },

    // ── List the user's existing Collections (saved-place lists) ─────────────
    // For the "add to an existing collection" choice, mirroring /trips for the trip-import flow.
    {
      method: 'GET', path: '/collections', auth: true,
      async handler(req, ctx) {
        const result = await tryAttempt(async () => {
          const data = await ctx.collections.listMine()
          const arr = Array.isArray(data) ? data : (data?.collections || [])
          return { collections: arr.map(c => ({ id: c.id, name: c.name, placeCount: c.place_count })).filter(c => c.id) }
        })
        return safeJson(200, result)
      },
    },

    // ── Import parsed places into a Collection ────────────────────────────────
    // A Collection (ctx.collections.*) is a user-owned saved-place list, entirely independent
    // of any trip — no dates, no days, no itinerary, so this is a much simpler resumable import
    // than /import: create-or-use a collection, then ctx.collections.savePlace() once per place.
    // Same index-resumable shape as /import (progress carries the next index + running totals),
    // since a large saved-places export can just as easily need multiple rounds to fit the
    // ~8s bridge budget and/or the ~100KB body-size ceiling (see /import's own notes on both).
    {
      method: 'POST', path: '/import-collection', auth: true,
      async handler(req, ctx) {
        const { collectionConfig, places, placesOffset, totalPlaces, progress: progressIn } = req.body || {}
        const result = await tryAttempt(async () => {
          const log = []; const errors = []
          const deadline = Date.now() + 6000
          // needMs only counts once this round has done something: a server slow enough to spend the
          // reserve before the first item would otherwise never start it, round after round.
          let worked = false
          const withinBudget = (needMs = 0) => Date.now() + (worked ? needMs : 0) < deadline

          const p = Object.assign({
            collectionId: null, places: 0, placesSaved: 0, placesDuplicate: 0,
            createdRefs: [],
          }, progressIn || {})

          let collectionId = p.collectionId
          if (!collectionId) {
            if (collectionConfig?.mode === 'existing') {
              collectionId = Number(collectionConfig.collectionId)
            } else {
              const created = await ctx.collections.create({ name: collectionConfig?.name || 'Imported places' })
              collectionId = created?.id ?? created?.data?.id
              if (!collectionId) throw new Error('Failed to create collection')
              log.push({ type: 'collection', message: 'Created collection: ' + (collectionConfig?.name || 'Imported places') })
            }
            p.collectionId = collectionId
            worked = true
          }

          const placesArr = Array.isArray(places) ? places : []
          // Same offset/total pagination pattern as /import's steps/bookings/expenses/places —
          // a large saved-places export is windowed by the client, this just re-bases the
          // received slice back onto the correct global index.
          const offset = placesOffset || 0
          const total = totalPlaces ?? (offset + placesArr.length)

          if (p.places < total) {
            let i = p.places
            for (; i < offset + placesArr.length; i++) {
              const place = placesArr[i - offset]
              const nameless = !place.name || /^(Saved place|Place \d+)$/.test(place.name)
              if (!withinBudget(nameless ? GEOCODE_MS : 0)) break
              worked = true
              try {
                let name = place.name || null
                // A generic fallback name (from the parser, when the source had none) is worth
                // trying to improve via reverse geocoding, same as trip GPS/timeline places do —
                // but a Google-Maps-saved-place or CSV row usually already has a real name, so
                // this only fires for the genuinely nameless case.
                if (nameless) {
                  try {
                    const geocoded = await reverseGeocode(place.lat, place.lng)
                    if (geocoded) name = geocoded
                    await sleep(1100) // Nominatim rate limit
                  } catch (_e) {}
                }
                name = name || 'Saved place'
                const saveRes = await ctx.collections.savePlace({
                  collection_id: collectionId,
                  name,
                  lat: place.lat,
                  lng: place.lng,
                  address: place.address || null,
                  // TREK's own Collections UI (CollectionPlaceDetail.tsx) only ever renders
                  // `description` (as markdown) — `notes` is a real, schema-accepted field but is
                  // never displayed anywhere for collection places (unlike trip places, where
                  // notes DOES show up in PlaceInspector/PlaceFormModal). Every parser that feeds
                  // Collection mode (KML, CSV, Google Takeout, Google/Naver list) produces this
                  // text under `notes` — send it ONLY as `description` (not also `notes`) so it's
                  // actually visible without writing a duplicate copy nothing here displays.
                  description: place.notes || null,
                  google_ftid: place.googleFtid || undefined,
                })
                if (saveRes?.duplicate) {
                  p.placesDuplicate++
                } else {
                  p.placesSaved++
                  const placeId = saveRes?.place?.id ?? saveRes?.id
                  if (placeId) p.createdRefs.push({ type: 'collectionPlace', id: placeId })
                }
                await sleep(80)
              } catch (e) { errors.push('Place ' + (place.name || '') + ': ' + e.message) }
            }
            p.places = i
          }
          let msg = 'Saved ' + p.placesSaved + ' place' + (p.placesSaved === 1 ? '' : 's') + ' to the collection'
          if (p.placesDuplicate) msg += ' (' + p.placesDuplicate + ' already saved, skipped)'
          if (p.places < total) msg += ' (' + (total - p.places) + ' more queued)'
          log.push({ type: 'places', message: msg })

          p.done = p.places >= total
          return { ok: true, collectionId, log, errors, progress: p }
        })
        return safeJson(200, result)
      },
    },

    // ── Main import ───────────────────────────────────────────────────────────
    {
      method: 'POST', path: '/import', auth: true,
      async handler(req, ctx) {
        const {
          tripConfig, polarsteps, bookings, gpsPlaces, timelinePlaces, expenses, options, progress: progressIn,
          // Pagination fields: bookings/expenses/places can each arrive as just this round's
          // window (client-sliced) rather than the full array, mirroring polarsteps.steps'
          // existing _stepOffset/_totalSteps pattern — needed once a source alone can push the
          // request past the plugin-route proxy's real ~100KB body-size ceiling (confirmed:
          // server sets a global express.json({limit:'100kb'}) applied to every plugin route).
          // Absent (an unpaginated call, or an older client) defaults to "this is everything,
          // starting at 0" via the ?? / || fallbacks where each is consumed below.
          bookingsOffset, totalBookings, expensesOffset, totalExpenses,
          places: placesIn, placesOffset, totalPlaces,
          // GPX track LINE geometry (route_geometry on a dedicated place) — see options.gpxDrawGeometry.
          // Capped client-side to ≤4 tracks / ≤300 points each (parseGPXTracks()), so unlike
          // bookings/expenses/places this never needs its own per-round pagination.
          gpxTracks,
          // KML/KMZ LineString/Polygon geometry (route_geometry) — see options.kmlDrawGeometry.
          // Same shape and same ≤4/≤300 caps as gpxTracks (parseKMLTracks()); handled by its own
          // "3c. KML track geometry" section right after the GPX one.
          kmlTracks,
        } = req.body || {}
        const result = await tryAttempt(async () => {
          const log = []; const errors = []
          let tripId = null

          // The SDK docs' 30s route timeout is NOT the real ceiling for this route — TREK's
          // trek:invoke bridge in the browser enforces its own ~8s round-trip timeout, confirmed
          // against a real instance ("timeout of 8000ms exceeded", client-side, well under 30s).
          // 6s leaves ~2s margin for the response to actually get back through the bridge before
          // that fires. This is VERY tight: reverse-geocoding is rate-limited to ~1/sec, so at most
          // a couple of geocoded items fit per call. Rather than make the user click Import
          // repeatedly, /import is INDEX-RESUMABLE: it takes a `progress` object (per-section next
          // index + running totals + the once-created journeyId), processes as much as fits in this
          // call's budget, and returns the updated `progress` — the client (doImport()) loops,
          // feeding each response's `progress` back in as the next call's input, switching
          // tripConfig to {mode:'existing', tripId} after the first call, until `progress.done`.
          // This is why every section below is an INDEXED loop that `break`s (not `continue`s) on
          // budget exhaustion, and why nothing here may run twice for the same array index — no
          // item is deduplicated server-side, so re-processing an index would create a duplicate.
          const deadline = Date.now() + 6000
          // needMs only counts once this round has done something: a server slow enough to spend the
          // reserve before the first item would otherwise never start it, round after round.
          let worked = false
          const withinBudget = (needMs = 0) => Date.now() + (worked ? needMs : 0) < deadline

          const p = Object.assign({
            journeyId: null, journal: 0, journalEntries: 0, journalDayNotes: 0,
            places: 0, placesCreated: 0,
            gpxTracks: 0, gpxTracksCreated: 0,
            kmlTracks: 0, kmlTracksCreated: 0,
            bookings: 0, bookingsRes: 0, bookingsAcc: 0, bookingsReview: 0,
            costs: 0, costsCreated: 0,
            // {type, id} refs for everything created this import, newest-last — the source
            // for /undo-import. Trip/day rows are deliberately never added here (see that
            // route's comment).
            createdRefs: [],
            days: 0, daysCreated: 0,
            // Polarsteps step.id -> the place created for it. The client needs this to attach
            // a step's own embedded photos (uploaded separately, post-import, via /upload-photo)
            // to the right place — placeId only ever exists inside this request, so it has to be
            // handed back out through progress the same way createdRefs is.
            stepPlaceIds: {},
            // Polarsteps step.id -> the journal entry created for it, same handoff reason as
            // stepPlaceIds above — the client needs this to attach a step's own embedded photos
            // directly into the entry's photo gallery via ctx.journal.addEntryPhoto, not just
            // ctx.files.create() the Files tab (see /attach-entry-photo below).
            stepEntryIds: {},
            // [dayId, placeId] still to assign for the later days of multi-day steps.
            pendingAssigns: [],
            // placeId/reservationId -> a short source label ('Polarsteps'/'GPS photos'/
            // 'Google Timeline'/a booking type), accumulated across resumed rounds and
            // persisted once to ctx.meta at 'imported_place_sources'/'imported_reservation_sources'
            // when the import finishes (same one-write-at-done pattern as last_import_errors —
            // see below). One JSON blob per trip rather than a ctx.meta key per entity: the
            // tableContributor hook below needs to answer for every place/reservation in a
            // single ctx.meta.get, not one round trip per row, to stay inside its own short
            // per-call timeout.
            placeSources: {},
            reservationSources: {},
          }, progressIn || {})
          const saveErrors = () => { p.errors = (p.errors || []).concat(errors).slice(-30) }
          const endRoundEarly = () => { saveErrors(); return { ok: true, tripId, log, errors, progress: p } }

          // ── 0. Journal-only mode — a standalone journey, no trip at all ────
          // ctx.journal.createJourney's trip_ids is OPTIONAL (confirmed against TREK's actual
          // plugin-sdk/src/index.ts type: `trip_ids?: number[]`), so a Journey can exist with
          // no associated trip. options.journalOnly skips trip creation and every trip-scoped
          // section entirely — places/days/itinerary/bookings/costs all need a tripId, and
          // ctx.files/ctx.meta are trip-scoped too, so photo uploads and duplicate-import
          // detection don't apply here either. This is for a user who just wants a travel
          // story/journal from their data without engaging the full trip-planning machinery
          // (day rows, itinerary assignment, a place per stop on a map, etc).
          if (options?.journalOnly) {
            const steps = polarsteps?.steps || []
            // steps here is whatever slice the client sent this round (see importOneTarget()'s
            // STEPS_PER_ROUND windowing) — _stepOffset/_totalSteps carry the true position/count
            // across the whole paginated step list. Absent (an unpaginated call, or no
            // polarsteps at all) defaults to "this is the whole list starting at 0".
            const stepOffset = polarsteps?._stepOffset || 0
            const totalSteps = polarsteps?._totalSteps ?? (stepOffset + steps.length)
            if (!polarsteps || !options?.importJournal) {
              // Must mark done — otherwise the client's resumable loop (which only stops on
              // progress.done) would keep resending this exact same no-op call until the client sees no progress and gives up.
              return { ok: true, tripId: null, log: [{ type: 'journal', message: 'Nothing to import — journal-only mode needs a Polarsteps trip with journal import enabled' }], errors: [], progress: { ...p, done: true } }
            }
            let journeyId = p.journeyId
            if (!journeyId) {
              try {
                const journey = await ctx.journal.createJourney({
                  title: polarsteps.name,
                  subtitle: polarsteps.totalKm ? polarsteps.totalKm.toLocaleString() + ' km travelled' : null,
                })
                journeyId = journey?.id ?? journey?.data?.id
                p.journeyId = journeyId || null
                if (journeyId) p.createdRefs.push({ type: 'journey', id: journeyId })
                // Cover goes into the gallery of the first entry created: the overview, else step 1.
                if (journeyId && polarsteps.coverPhotoUrl) {
                  if (/^https:\/\//i.test(String(polarsteps.coverPhotoUrl))) p.pendingCover = String(polarsteps.coverPhotoUrl)
                  else errors.push('Cover photo: not a usable https URL')
                }
                if (journeyId && polarsteps.summary) {
                  try {
                    const introRes = await ctx.journal.createEntry(journeyId, {
                      entry_date: polarsteps.startDate || (steps[0] && steps[0].date) || null,
                      title: 'Trip overview',
                      story: polarsteps.summary,
                    })
                    p.journalEntries++
                    const introId = introRes?.id ?? introRes?.data?.id
                    if (introId) {
                      p.createdRefs.push({ type: 'journalEntry', id: introId })
                      if (p.pendingCover && await addCoverToEntry(ctx, introId, p.pendingCover, errors)) p.coverMsg = 'Added the Polarsteps cover photo to the "Trip overview" entry (TREK lets plugins set a journey cover only through a linked trip, so journal-only journeys keep the default cover)'
                      p.pendingCover = null
                    }
                  } catch (e) { errors.push('Trip overview entry: ' + e.message) }
                }
              } catch (e) { errors.push('Journal: ' + e.message) }
            }
            if (journeyId && p.journal < totalSteps) {
              // p.journal is a GLOBAL index across the whole (possibly paginated) step list;
              // `steps` here is only this round's window, so it must be re-based by stepOffset
              // on both the loop bound and the lookup — mirrors section 2's identical pattern
              // below for the normal (non-journal-only) path.
              let i = p.journal
              for (; i < stepOffset + steps.length; i++) {
                if (!withinBudget()) break
                const step = steps[i - stepOffset]
                try {
                  const weatherNote = step.weather
                    ? '\n\n_' + step.weather.condition.replace(/-/g, ' ') + (step.weather.tempC != null ? ', ' + step.weather.tempC + '°C' : '') + '_'
                    : ''
                  const entryDate = step.date || polarsteps.startDate
                  const entryWeather = mapPolarstepsWeather(step.weather?.condition)
                  const entryLocation = mapPolarstepsEntryLocation(step)
                  const entryRes = await ctx.journal.createEntry(journeyId, {
                    entry_date: entryDate, title: step.name, story: (step.description || '') + weatherNote,
                    weather: entryWeather,
                    ...entryLocation,
                  })
                  p.journalEntries++
                  const entryId = entryRes?.id ?? entryRes?.data?.id
                  if (entryId) {
                    p.createdRefs.push({ type: 'journalEntry', id: entryId })
                    if (step.id != null) p.stepEntryIds[step.id] = entryId
                    if (p.pendingCover) {
                      if (await addCoverToEntry(ctx, entryId, p.pendingCover, errors)) p.coverMsg = 'Added the Polarsteps cover photo to the "' + step.name + '" entry (TREK lets plugins set a journey cover only through a linked trip, so journal-only journeys keep the default cover)'
                      p.pendingCover = null
                    }
                  }
                  await sleep(100)
                } catch (e) { errors.push('Step ' + step.name + ': ' + e.message) }
              }
              p.journal = i
            } else if (!journeyId) {
              p.journal = totalSteps // couldn't create/find a journey — don't retry forever
            }
            let msg = 'Created journal with ' + p.journalEntries + ' entries'
            if (p.journal < totalSteps) msg += ' (' + (totalSteps - p.journal) + ' more queued)'
            log.push({ type: 'journal', message: msg })
            if (p.coverMsg) log.push({ type: 'journal', message: p.coverMsg }) // log is cumulative per round
            p.done = p.journal >= totalSteps
            return { ok: true, tripId: null, log, errors, progress: p }
          }

          // ── 1. Trip ────────────────────────────────────────────────────────
          if (tripConfig.mode === 'existing') {
            tripId = Number(tripConfig.tripId)
          } else {
            // Detect re-importing a Polarsteps trip that's already been imported before, via its
            // own stable uuid (parsed by /parse-polarsteps but previously never used for
            // anything). Without this, re-running the same export — e.g. after tweaking import
            // options — silently creates a second, duplicate trip. Only checked on a genuinely
            // fresh call (no progress yet, so tripConfig is still {mode:'new'} rather than the
            // {mode:'existing', tripId} every resumed round switches to) and only when the client
            // hasn't already confirmed proceeding anyway (tripConfig.forceDuplicate) — so this
            // can't re-trigger mid-import once a trip exists.
            if (polarsteps?.uuid && !progressIn && !tripConfig.forceDuplicate) {
              const mine = await attempt(() => ctx.trips.listMine(), [])
              // Unlike every other section in this route, this loop runs entirely BEFORE trip
              // creation and has no resumable fallback if it stalls — the RPC dispatch boundary's
              // own rate limit (20/s) alone means 200 sequential ctx.meta.get calls take >=10s,
              // already past the whole round's ~6-8s budget with zero added latency. Bail out and
              // just create the trip normally rather than risk timing out the entire import over
              // a duplicate check — a user with enough trips to hit this misses the dedup
              // check sometimes, which is a far smaller cost than the import never completing.
              for (const t of (mine || []).slice(0, 200)) {
                if (!withinBudget()) break
                const existingUuid = await attempt(() => ctx.meta.get('trip', t.id, 'polarsteps_uuid'))
                if (existingUuid && existingUuid === polarsteps.uuid) {
                  return { ok: true, duplicateOf: { tripId: t.id, title: t.title || null }, log, errors, progress: p }
                }
              }
            }

            const newTrip = await ctx.trips.create({
              title: tripConfig.title || polarsteps?.name || 'Imported Trip',
              start_date: tripConfig.startDate || polarsteps?.startDate || null,
              end_date: tripConfig.endDate || polarsteps?.endDate || null,
            })
            tripId = newTrip?.id ?? newTrip?.data?.id
            if (!tripId) throw new Error('Failed to create trip')
            worked = true
            log.push({ type: 'trip', message: 'Created trip: ' + (tripConfig.title || polarsteps?.name) })

            if (polarsteps?.uuid) await attempt(() => ctx.meta.set('trip', tripId, 'polarsteps_uuid', polarsteps.uuid))

            // Use the trip's own Polarsteps cover photo, best-effort, by its CDN URL. cover_image
            // is a string of at most 2048 chars, so the old data: URI always failed validation
            // (#16). TREK's own cover picker stores an Unsplash pick exactly this way, as the
            // external https URL (useTripCoverPicker.ts: update(id, {cover_image: photo.url})),
            // and TREK's CSP allows img-src https:, so no download/upload is needed. Trade-off:
            // the cover is hotlinked, so it disappears if Polarsteps removes the image.
            // Only queued here: it's applied after the journey exists (see "Trip cover" below).
            if (polarsteps?.coverPhotoUrl) {
              const coverUrl = String(polarsteps.coverPhotoUrl)
              if (/^https:\/\//i.test(coverUrl) && coverUrl.length <= 2048) p.pendingCover = coverUrl
              else errors.push('Cover photo: not a usable https URL')
            }
          }

          // Build a date→dayId map for day note/itinerary assignment
          let dayMap = {} // date string → day id
          try {
            const days = await ctx.trips.getDays(tripId)
            for (const d of (days || [])) {
              if (d.date) dayMap[d.date] = d.id
            }
          } catch (_e) {}

          const steps = polarsteps?.steps || []
          // steps is whatever slice the client sent this round (see importOneTarget()'s
          // STEPS_PER_ROUND windowing in client/index.html) — _stepOffset/_totalSteps carry the
          // true position/count across the whole paginated step list. Absent (an unpaginated
          // call, or no polarsteps at all) defaults to "this is the whole list starting at 0".
          const stepOffset = polarsteps?._stepOffset || 0
          const totalSteps = polarsteps?._totalSteps ?? (stepOffset + steps.length)

          // ── 1.5. Ensure day rows exist for the trip's date range ──────────
          // Nothing in this plugin (or, per available docs, TREK itself) auto-creates day rows
          // spanning a trip's start/end date when a plugin calls ctx.trips.create — without them,
          // dayMap stays empty and every itinerary.assign/daynotes.create/accommodation day-link
          // below silently no-ops (places import "successfully" but never land on a day). Ensure
          // any missing day for the trip's range (falling back to the imported data's own date
          // span if the trip has no declared start/end) BEFORE anything that depends on dayMap —
          // this is its own gating, resumable section so a long trip's day-creation can't eat the
          // budget meant for journal/places/bookings/costs, and so those sections never run
          // against a partially-populated dayMap (which would silently skip assignable items).
          let rangeStart = tripConfig.startDate || polarsteps?.startDate || null
          let rangeEnd = tripConfig.endDate || polarsteps?.endDate || null
          if (!rangeStart || !rangeEnd) {
            try {
              const tripInfo = await ctx.trips.getById(tripId)
              rangeStart = rangeStart || tripInfo?.start_date || null
              rangeEnd = rangeEnd || tripInfo?.end_date || null
            } catch (_e) {}
          }
          {
            // REGRESSION FIX: this had reverted to only falling back to the data's own span
            // when the trip had NO declared range at all (`if (!rangeStart || !rangeEnd)`) —
            // the exact pre-1.6.4 bug. Since a Polarsteps trip (or an existing TREK trip)
            // almost always DOES have a start/end date, that fallback essentially never fires,
            // so any GPS/timeline/booking/expense date outside the Polarsteps-reported window
            // gets no day row and silently never lands on the itinerary. Always EXTEND instead
            // of only falling back — see the original 1.6.4 fix notes in CLAUDE.md.
            //
            // Caveat now that `steps` can be a per-round PAGE rather than the full list (see
            // stepOffset/totalSteps above): this only sees the current page's step dates, so a
            // narrow first page could under-extend the range for a large paginated trip. The
            // client's own date-range computation (prepareStep3()/importOneTarget(), run
            // against the FULL in-memory arrays before this loop starts) is the real fix for
            // that — this stays as defense-in-depth, not the sole source of truth.
            //
            // Only well-formed YYYY-MM-DD strings are safe to sort for min/max — a single
            // malformed date (e.g. a raw un-normalized CSV cell, or a stray non-date string)
            // sorts unpredictably against real ISO dates and can silently produce a garbage
            // range. All sources below are expected to already emit ISO or null, but this
            // filter is cheap insurance against any that don't.
            const isoDateRe = /^\d{4}-\d{2}-\d{2}$/
            const allDates = []
            for (const s of steps) if (isoDateRe.test(s.date)) allDates.push(s.date)
            for (const c of (gpsPlaces || [])) if (isoDateRe.test(c.date)) allDates.push(c.date)
            for (const c of (timelinePlaces || [])) if (isoDateRe.test(c.date)) allDates.push(c.date)
            for (const b of (bookings || [])) {
              if (isoDateRe.test(b.from_date)) allDates.push(b.from_date)
              if (isoDateRe.test(b.to_date)) allDates.push(b.to_date)
            }
            for (const e of (expenses || [])) if (isoDateRe.test(e.date)) allDates.push(e.date)
            for (const t of (gpxTracks || [])) if (isoDateRe.test(t.date)) allDates.push(t.date)
            for (const t of (kmlTracks || [])) if (isoDateRe.test(t.date)) allDates.push(t.date)
            allDates.sort()
            if (allDates.length) {
              if (!rangeStart || allDates[0] < rangeStart) rangeStart = allDates[0]
              if (!rangeEnd || allDates[allDates.length - 1] > rangeEnd) rangeEnd = allDates[allDates.length - 1]
            }
          }

          // Sanity cap: the data-derived fallback above takes the min/max of every date across
          // bookings/expenses/etc, so a single bad/placeholder date (e.g. a "no end date" sentinel
          // like 2099-01-01, or a data-entry typo) can make the range span years — confirmed to
          // otherwise burn the entire budget creating tens of thousands of day rows and never reach
          // the actual import. 400 days is generous for even a long round-the-world trip; beyond
          // that, treat it as "couldn't determine a sane range" rather than let it run away.
          let dateRange = []
          if (rangeStart && rangeEnd) {
            try {
              const start = new Date(rangeStart + 'T00:00:00Z'), end = new Date(rangeEnd + 'T00:00:00Z')
              for (let d = new Date(start); d <= end && dateRange.length <= 400; d.setUTCDate(d.getUTCDate() + 1)) dateRange.push(d.toISOString().slice(0, 10))
              if (dateRange.length > 400) dateRange = []
            } catch (_e) {}
          }

          if (p.days < dateRange.length) {
            let i = p.days
            for (; i < dateRange.length; i++) {
              if (!withinBudget()) break
              const dateStr = dateRange[i]
              if (!dayMap[dateStr]) {
                worked = true
                try {
                  const day = await ctx.days.create(tripId, { date: dateStr })
                  const dayId = day?.id ?? day?.data?.id
                  if (dayId) { dayMap[dateStr] = dayId; p.daysCreated++ }
                } catch (e) {
                  const msg = e.message || String(e)
                  // A host rate-limit error is transient, not a real per-date failure — treating it
                  // like one (log-and-move-on) permanently loses that day row, since indices are
                  // never revisited once consumed. Break instead, leaving p.days at THIS index so
                  // the next resumed round retries the same date rather than skipping it forever.
                  // Confirmed against a real large-trip import (106-day range, no throttle at all
                  // here — unlike every other bulk ctx.* loop in this file): the host's dispatch rate
                  // limit kicked in partway through and every remaining date failed the same way.
                  if (/rate limit/i.test(msg)) break
                  errors.push('Day ' + dateStr + ': ' + msg)
                }
                await sleep(60) // stay under the host's ctx.* dispatch rate limit
              }
            }
            p.days = i
            let msg = 'Prepared ' + p.daysCreated + ' calendar day' + (p.daysCreated === 1 ? '' : 's')
            if (p.days < dateRange.length) msg += ' (' + (dateRange.length - p.days) + ' more queued)'
            log.push({ type: 'days', message: msg })
          }

          // Nothing else can correctly use dayMap until every day in range exists — if this round
          // ran out of budget partway through, stop here rather than let journal/places/bookings
          // run against an incomplete dayMap (they'd silently skip assignment for dates whose day
          // hasn't been created yet, and — since indices are never revisited — never get another
          // chance to).
          if (p.days < dateRange.length) return endRoundEarly()

          // ── 2. Polarsteps → Journal + Places + Day Notes ───────────────────
          // journalActive (journal entries + day notes) and stepPlacesActive (places from each
          // step's own GPS coordinate) are independent toggles in the UI ("Polarsteps journal
          // entries" vs "Places & GPS locations") — but until this fix, place creation for
          // Polarsteps steps was nested entirely INSIDE the journalActive branch, so unchecking
          // "journal entries" while leaving "places" checked silently created zero places from
          // Polarsteps steps (confirmed: a Polarsteps-only import with importJournal:false and
          // importPlaces:true produced a trip with no places at all, no errors). Both toggles now
          // gate the same step-walking loop; only journal-entry/day-note creation stays
          // conditional on journalActive within it.
          const journalActive = !!(polarsteps && options?.importJournal)
          const stepPlacesActive = !!(polarsteps && options?.importPlaces)
          // A long stay is up to 60 assigns: too slow for one step's share of a round, so they are
          // queued on progress and drained here across rounds.
          const drainAssigns = async () => {
            while (p.pendingAssigns.length && withinBudget()) {
              worked = true
              const [dayId, placeId] = p.pendingAssigns.shift()
              try { await ctx.itinerary.assign(tripId, dayId, placeId) } catch (_e) {}
              await sleep(60)
            }
          }
          await drainAssigns()
          // One-time journey setup downloads the cover (3s abort) and makes several ctx calls:
          // leave it to a fresh round when this one is already partly spent.
          if (journalActive && !p.journeyId && p.journal < totalSteps && !withinBudget(4500)) return endRoundEarly()
          if (journalActive && !p.journeyId) worked = true
          if ((journalActive || stepPlacesActive) && p.journal < totalSteps) {
            try {
              // Journey is created ONCE (first call, journeyId not yet known) and reused on every
              // resume call — otherwise each resumed call would start a brand new empty journey.
              // Only relevant when journalActive — a places-only import has no journey at all.
              let journeyId = p.journeyId
              if (journalActive && !journeyId) {
                // Store the cover in TREK first, so the journey created next inherits a cover
                // it can display (see storeCoverInTrek()). On failure p.pendingCover keeps the
                // URL, which is set on the trip after the journey exists, as before.
                if (p.pendingCover) {
                  const stored = await storeCoverInTrek(ctx, tripId, p.pendingCover, polarsteps.startDate, errors)
                  if (stored) {
                    p.pendingCover = null
                    log.push({ type: 'trip', message: 'Set trip and journey cover photo from Polarsteps' })
                  }
                }
                const journey = await ctx.journal.createJourney({
                  title: polarsteps.name,
                  subtitle: polarsteps.totalKm ? polarsteps.totalKm.toLocaleString() + ' km travelled' : null,
                  trip_ids: [tripId],
                })
                journeyId = journey?.id ?? journey?.data?.id
                p.journeyId = journeyId || null
                if (journeyId) p.createdRefs.push({ type: 'journey', id: journeyId })

                // The trip's own free-text narrative (trip.summary) was previously parsed
                // nowhere and discarded entirely. Added as an intro entry dated to the trip's
                // first day, created here alongside the journey itself — this whole block only
                // ever runs once (guarded by `!journeyId` above), so a resumed round can't
                // duplicate it the way a separate progress flag would need extra bookkeeping for.
                if (journeyId && polarsteps.summary) {
                  try {
                    const introRes = await ctx.journal.createEntry(journeyId, {
                      entry_date: polarsteps.startDate || (steps[0] && steps[0].date) || null,
                      title: 'Trip overview',
                      story: polarsteps.summary,
                    })
                    p.journalEntries++
                    const introId = introRes?.id ?? introRes?.data?.id
                    if (introId) p.createdRefs.push({ type: 'journalEntry', id: introId })
                  } catch (e) { errors.push('Trip overview entry: ' + e.message) }
                }
              }
              // Bail out (mark done, don't retry) only if journal entries were actually requested
              // but the journey itself couldn't be created/found — a places-only import has no
              // such dependency and should proceed regardless.
              if (journalActive && !journeyId) {
                p.journal = totalSteps
              } else {
                let i = p.journal
                for (; i < stepOffset + steps.length; i++) {
                  const step = steps[i - stepOffset]
                  const needsGeocode = options.importPlaces && step.location?.lat && !step.location.name?.includes(',')
                  // A stay's later days go first, so a stop on its last day is listed after it.
                  await drainAssigns()
                  if (p.pendingAssigns.length || !withinBudget(needsGeocode ? GEOCODE_MS : 0)) break
                  worked = true
                  try {
                    // Reverse geocode if no name
                    let placeName = step.location?.name || step.name
                    let placeId = null

                    if (options.importPlaces && step.location?.lat != null) {
                      // Geocode for better name if location name is generic
                      if (needsGeocode) {
                        try {
                          const geocoded = await reverseGeocode(step.location.lat, step.location.lon)
                          if (geocoded) placeName = geocoded
                          await sleep(1100) // Nominatim rate limit: 1/sec
                        } catch (_e) {}
                      }
                      try {
                        const place = await ctx.places.create(tripId, {
                          name: placeName,
                          lat: step.location.lat,
                          lng: step.location.lon,
                        })
                        placeId = place?.id ?? place?.data?.id ?? null
                        if (placeId) {
                          p.createdRefs.push({ type: 'place', id: placeId })
                          if (step.id != null) p.stepPlaceIds[step.id] = placeId
                          p.placeSources[placeId] = 'Polarsteps'
                        }
                      } catch (_e) {}
                      await sleep(80)
                    }

                    const entryDate = step.date || polarsteps.startDate

                    if (journalActive && journeyId) {
                      const weatherNote = step.weather
                        ? '\n\n_' + step.weather.condition.replace(/-/g, ' ') + (step.weather.tempC != null ? ', ' + step.weather.tempC + '°C' : '') + '_'
                        : ''
                      const entryContent = (step.description || '') + weatherNote
                      const entryWeather = mapPolarstepsWeather(step.weather?.condition)
                      const entryLocation = mapPolarstepsEntryLocation(step, placeName)

                      const entry = { entry_date: entryDate, title: step.name, story: entryContent, weather: entryWeather, ...entryLocation }
                      if (placeId) entry.place_id = placeId
                      const entryRes = await ctx.journal.createEntry(journeyId, entry)
                      p.journalEntries++
                      const entryId = entryRes?.id ?? entryRes?.data?.id
                      if (entryId) {
                        p.createdRefs.push({ type: 'journalEntry', id: entryId })
                        if (step.id != null) p.stepEntryIds[step.id] = entryId
                      }

                      // Also add to day notes if day exists for this date
                      if (options.importDayNotes && entryDate && dayMap[entryDate] && step.description) {
                        try {
                          // The host's rpc-host.ts hard-requires `input.text` (throws BadParams
                          // otherwise, which the try/catch here was silently swallowing) — `content`
                          // is not a real daynotes field at all, so every Polarsteps day-note import
                          // has always failed silently despite importDayNotes being enabled/reported.
                          const noteRes = await ctx.daynotes.create(tripId, dayMap[entryDate], {
                            text: '**' + step.name + '**\n' + step.description,
                          })
                          p.journalDayNotes++
                          const noteId = noteRes?.id ?? noteRes?.data?.id
                          if (noteId) p.createdRefs.push({ type: 'daynote', id: noteId })
                        } catch (_e) {}
                      }
                    }

                    // Linking a place to a journal entry (above) does NOT put it on the trip's
                    // day/itinerary view — that's a separate assignment, easy to forget since the
                    // place still looks "imported" either way. Runs whenever a place was created
                    // at all, independent of journalActive, so a places-only import still lands
                    // on the itinerary.
                    if (placeId && entryDate && dayMap[entryDate]) {
                      try { await ctx.itinerary.assign(tripId, dayMap[entryDate], placeId) } catch (_e) {}

                      // A step can span multiple calendar days (step.endDate, from Polarsteps'
                      // own end_time — e.g. a week-long stay somewhere) — assign the same place
                      // to every day in that range too, not just the day the step "started" on,
                      // otherwise every day after day one of a multi-day stay showed nothing on
                      // the itinerary even though the place was genuinely there the whole time.
                      // Capped at 60 days as a sanity limit (mirrors the trip-wide 400-day cap
                      // elsewhere). Queued, not assigned here: see drainAssigns above.
                      if (step.endDate) {
                        try {
                          const d = new Date(entryDate + 'T00:00:00Z')
                          const end = new Date(step.endDate + 'T00:00:00Z')
                          d.setUTCDate(d.getUTCDate() + 1)
                          for (let n = 0; d <= end && n < 60; d.setUTCDate(d.getUTCDate() + 1), n++) {
                            const dateStr = d.toISOString().slice(0, 10)
                            if (dayMap[dateStr]) p.pendingAssigns.push([dayMap[dateStr], placeId])
                          }
                        } catch (_e) {}
                      }
                    }

                    await sleep(journalActive ? 100 : 20)
                  } catch (e) { errors.push('Step ' + step.name + ': ' + e.message) }
                }
                p.journal = i
              }
            } catch (e) { errors.push('Journal: ' + e.message) }
          }

          await drainAssigns()

          // ── Trip cover, set only once the journey exists ───────────────────
          // createJourney copies the first linked trip's cover onto the journey, stripping a
          // leading /uploads/ (TREK journey-domain.service.ts), and the journey page renders it
          // as /uploads/<value>. An external https cover therefore breaks the journey's cover,
          // so it goes on the trip after the journey is created; the journey keeps TREK's
          // default look instead. The SDK has no way to update a journey's own cover.
          if (p.pendingCover) {
            try {
              await ctx.trips.update(tripId, { cover_image: p.pendingCover })
              log.push({ type: 'trip', message: 'Set trip cover photo from Polarsteps' })
            } catch (e) { errors.push('Cover photo: ' + e.message) }
            p.pendingCover = null
          }

          if (journalActive) {
            let msg = 'Created journal with ' + p.journalEntries + ' entries'
            if (p.journalDayNotes) msg += ', ' + p.journalDayNotes + ' day notes'
            if (p.journal < totalSteps) msg += ' (' + (totalSteps - p.journal) + ' more queued)'
            log.push({ type: 'journal', message: msg })
          } else if (stepPlacesActive) {
            const placeCount = Object.keys(p.stepPlaceIds || {}).length
            let msg = 'Added ' + placeCount + ' place' + (placeCount === 1 ? '' : 's') + ' from Polarsteps steps'
            if (p.journal < totalSteps) msg += ' (' + (totalSteps - p.journal) + ' more queued)'
            log.push({ type: 'places', message: msg })
          }

          // ── 3. GPS + Timeline Places — deduplicated and geocoded ──────────
          // Two ways this data can arrive: the NEW way, `placesIn` — the client ports
          // clusterByProximity()/haversine() itself (see client/index.html) and computes the
          // deduplicated, clustered places list ONCE up front, then sends only this round's
          // window of it (placesOffset/totalPlaces, same pattern as polarsteps.steps) — so the
          // full gpsPlaces/timelinePlaces arrays never need to be resent every round. The OLD
          // way — no `totalPlaces` sent — recomputes clustering fresh server-side from the full
          // arrays every call, exactly as this route always did; kept as a fallback so an older
          // client (or any caller that doesn't pre-cluster) still works.
          let clusters = []
          let totalClusters = 0
          const clusterOffset = placesOffset || 0
          if (options?.importPlaces) {
            if (Array.isArray(placesIn) && totalPlaces != null) {
              clusters = placesIn
              totalClusters = totalPlaces
            } else {
              const allRawPlaces = [...(gpsPlaces || []), ...(timelinePlaces || [])]
              const polarstepsCoords = steps.filter(s => s.location?.lat).map(s => ({ lat: s.location.lat, lng: s.location.lon }))
              const deduplicated = allRawPlaces.filter(pt => !polarstepsCoords.some(ps => haversine(ps.lat, ps.lng, pt.lat, pt.lng) < 800))
              clusters = clusterByProximity(deduplicated, 800)
              totalClusters = clusters.length
            }

            if (p.places < totalClusters) {
              let i = p.places
              for (; i < clusterOffset + clusters.length; i++) {
                const cluster = clusters[i - clusterOffset]
                const needsGeocode = !cluster.name || cluster.name.startsWith('Photo location')
                if (!withinBudget(needsGeocode ? GEOCODE_MS : 0)) break
                worked = true
                try {
                  // Reverse geocode for a real place name
                  let name = cluster.name || null
                  if (needsGeocode) {
                    try {
                      name = await reverseGeocode(cluster.lat, cluster.lng)
                      await sleep(1100) // Nominatim rate limit
                    } catch (_e) {}
                  }
                  name = name || ('Location ' + (cluster.date || ''))

                  // cluster.notes comes from KML/GPX placemark descriptions (Google MyMaps
                  // exports, etc.) — GPS-photo/timeline clusters never carry a `notes` value, so
                  // this is a no-op for those. Sent ONLY as `description`, not also `notes` —
                  // TREK's PlaceInspector renders both fields for trip places, so sending the
                  // same text to both showed it twice; `description` alone is enough.
                  const place = await ctx.places.create(tripId, { name, lat: cluster.lat, lng: cluster.lng, description: cluster.notes || undefined })
                  p.placesCreated++

                  // Assign to day if date known
                  const placeId = place?.id ?? place?.data?.id
                  if (placeId) { p.createdRefs.push({ type: 'place', id: placeId }); p.placeSources[placeId] = 'GPS/Timeline' }
                  if (placeId && cluster.date && dayMap[cluster.date]) {
                    try { await ctx.itinerary.assign(tripId, dayMap[cluster.date], placeId) } catch (_e) {}
                  }
                  await sleep(80)
                } catch (e) { errors.push('Place: ' + e.message) }
              }
              p.places = i
            }
            let msg = 'Created ' + p.placesCreated + ' places (geocoded, deduplicated)'
            if (p.places < totalClusters) msg += ' (' + (totalClusters - p.places) + ' more queued)'
            if (p.placesCreated || p.places < totalClusters) log.push({ type: 'places', message: msg })
          }

          // ── 3b. GPX track geometry — a dedicated place per track, carrying route_geometry ──
          // Available since TREK 4.0.0: route_geometry is part of the place CREATE request and is
          // persisted/rendered on the map by core itself — no map-layer hook needed, unlike the
          // approach this was originally built against. One place per track (not per cluster —
          // a track's line doesn't correspond to any single GPS cluster), positioned at the
          // track's own start point, named after the track, carrying the full (already
          // client-capped-to-≤300-points) polyline. Independent of options.importPlaces — a user
          // who wants only the route line without place pins from photos/timeline still gets it.
          // CONFIRMED shape (shared/src/place/place.schema.ts + server/src/nest/places/places.service.ts
          // importGpx, liketrek/TREK, read via `gh api` on 2026-09-01): `route_geometry` is a
          // zod `z.string()` column — a JSON.stringify()'d array of [lat,lng] (or [lat,lng,ele])
          // pairs, e.g. `JSON.stringify([[lat,lng],[lat,lng],...])`. NOT GeoJSON — GeoJSON's
          // [lng,lat] order and this plugin's usual coordinate convention (from KML/GeoJSON
          // parsing elsewhere in this file) would both be silently wrong here. TREK's own GPX
          // <trk> importer (`importGpxFile`) builds it exactly this way from trkpt lat/lng, which
          // is what parseGPXTracks()'s [lat,lng] point shape already matches with no reordering.
          if (options?.gpxDrawGeometry && Array.isArray(gpxTracks) && gpxTracks.length && p.gpxTracks < gpxTracks.length) {
            let i = p.gpxTracks
            for (; i < gpxTracks.length; i++) {
              if (!withinBudget()) break
              const track = gpxTracks[i]
              if (!track?.points?.length) continue
              const [startLat, startLng] = track.points[0]
              const routeGeometry = JSON.stringify(track.points)
              let place
              try {
                place = await ctx.places.create(tripId, { name: track.name || 'GPX Track', lat: startLat, lng: startLng, route_geometry: routeGeometry })
              } catch (_e) {
                try { place = await ctx.places.create(tripId, { name: track.name || 'GPX Track', lat: startLat, lng: startLng }) } catch (e2) { errors.push('GPX track: ' + e2.message); continue }
              }
              p.gpxTracksCreated++
              const placeId = place?.id ?? place?.data?.id
              if (placeId) { p.createdRefs.push({ type: 'place', id: placeId }); p.placeSources[placeId] = 'GPX' }
              if (placeId && track.date && dayMap[track.date]) {
                try { await ctx.itinerary.assign(tripId, dayMap[track.date], placeId) } catch (_e) {}
              }
              await sleep(80)
            }
            p.gpxTracks = i
            if (p.gpxTracksCreated) log.push({ type: 'places', message: 'Added ' + p.gpxTracksCreated + ' GPX track line' + (p.gpxTracksCreated === 1 ? '' : 's') + ' to the map' })
          }

          // ── 3c. KML/KMZ route geometry — same mechanism as 3b, for LineString/Polygon
          // placemarks instead of GPX <trk>s. Byte-for-byte the same route_geometry handling
          // (JSON.stringify()'d [lat,lng] pairs); the only difference is the source parser
          // (parseKMLTracks() vs parseGPXTracks()) and the default place name.
          if (options?.kmlDrawGeometry && Array.isArray(kmlTracks) && kmlTracks.length && p.kmlTracks < kmlTracks.length) {
            let i = p.kmlTracks
            for (; i < kmlTracks.length; i++) {
              if (!withinBudget()) break
              const track = kmlTracks[i]
              if (!track?.points?.length) continue
              const [startLat, startLng] = track.points[0]
              const routeGeometry = JSON.stringify(track.points)
              let place
              try {
                place = await ctx.places.create(tripId, { name: track.name || 'KML Route', lat: startLat, lng: startLng, route_geometry: routeGeometry })
              } catch (_e) {
                try { place = await ctx.places.create(tripId, { name: track.name || 'KML Route', lat: startLat, lng: startLng }) } catch (e2) { errors.push('KML route: ' + e2.message); continue }
              }
              p.kmlTracksCreated++
              const placeId = place?.id ?? place?.data?.id
              if (placeId) { p.createdRefs.push({ type: 'place', id: placeId }); p.placeSources[placeId] = 'KML' }
              if (placeId && track.date && dayMap[track.date]) {
                try { await ctx.itinerary.assign(tripId, dayMap[track.date], placeId) } catch (_e) {}
              }
              await sleep(80)
            }
            p.kmlTracks = i
            if (p.kmlTracksCreated) log.push({ type: 'places', message: 'Added ' + p.kmlTracksCreated + ' KML route' + (p.kmlTracksCreated === 1 ? '' : 's') + ' to the map' })
          }

          // ── 4. Upload photos (one at a time, compressed client-side) ──────
          // Photos are uploaded via /upload-photo route — import just tracks placeIds
          // (handled post-import by client in separate calls)

          // ── 5. Bookings ───────────────────────────────────────────────────
          // Reservation `type` drives whether TREK buckets a booking under
          // "Transports" — it MUST be one of the app's known type values.
          const RESERVATION_TYPE = { flight: 'flight', train: 'train', bus: 'bus', ferry: 'ferry' }
          // reservation_time / reservation_end_time are 'YYYY-MM-DD[THH:MM]' — TREK
          // derives the reservation's day from this, no day_id needed.
          const combineDateTime = (date, time) => date ? (date + (time ? 'T' + time : '')) : (time || null)

          // totalBookings/bookingsOffset: same pagination pattern as polarsteps.steps — a large
          // bookings array (many PDF/ICS/email confirmations) can push the request past the
          // ~100KB proxy ceiling on its own. Falls back to the plain array length when absent
          // (an unpaginated call sends everything, offset 0).
          const totalBookingsCount = totalBookings ?? (bookings?.length || 0)
          const bookingOffset = bookingsOffset || 0
          const bookingsActive = !!(options?.importBookings && totalBookingsCount)
          if (bookingsActive && p.bookings < totalBookingsCount) {
            let i = p.bookings
            for (; i < bookingOffset + (bookings?.length || 0); i++) {
              if (!withinBudget()) break
              const b = bookings[i - bookingOffset]
              try {
                await sleep(150)
                if (b.type === 'hotel') {
                  // Accommodations need a place + the trip's day ids for check-in/out —
                  // create a place for the hotel, then only attach it if both dates land
                  // on an actual trip day.
                  const hotelName = b.operator || b.title || 'Hotel'
                  let place = null
                  try {
                    place = await ctx.places.create(tripId, { name: hotelName, address: b.to || b.from || undefined })
                  } catch (_e) {}
                  const placeId = place?.id ?? place?.data?.id
                  if (placeId) { p.createdRefs.push({ type: 'place', id: placeId }); p.placeSources[placeId] = 'Booking import' }
                  const startDayId = b.from_date && dayMap[b.from_date]
                  const endDayId = b.to_date && dayMap[b.to_date]
                  if (placeId && startDayId && endDayId) {
                    // create() also auto-creates the partner hotel reservation — that reservation's
                    // own id is never returned to us, but deleting the accommodation (below, in
                    // /undo-import) cascades to remove it too, so only the accommodation needs tracking.
                    const acc = await ctx.accommodations.create(tripId, {
                      place_id: placeId,
                      start_day_id: startDayId,
                      end_day_id: endDayId,
                      check_in: b.from_time || null,
                      check_out: b.to_time || null,
                      confirmation: b.booking_ref || null,
                      notes: b.notes || null,
                    })
                    p.bookingsAcc++
                    const accId = acc?.id ?? acc?.data?.id
                    if (accId) p.createdRefs.push({ type: 'accommodation', id: accId })
                  } else {
                    p.bookingsReview++
                    errors.push('Hotel ' + hotelName + ': no matching trip day for check-in/check-out — add it manually')
                  }
                } else {
                  const metadata = {}
                  if (b.operator) metadata.airline = b.operator
                  if (b.flight_number) metadata.flight_number = b.flight_number
                  if (b.from_code || b.from) metadata.departure_airport = [b.from_code, b.from].filter(Boolean).join(' ')
                  if (b.to_code || b.to) metadata.arrival_airport = [b.to_code, b.to].filter(Boolean).join(' ')
                  if (b.price != null) metadata.price = b.price
                  if (b.price != null) metadata.priceCurrency = b.currency || options?.defaultCurrency

                  const input = {
                    title: b.title,
                    type: RESERVATION_TYPE[b.type] || 'transport_other',
                    status: 'confirmed',
                    reservation_time: combineDateTime(b.from_date, b.from_time),
                    reservation_end_time: combineDateTime(b.to_date, b.to_time),
                    confirmation_number: b.booking_ref || null,
                    notes: b.notes || null,
                  }
                  if (Object.keys(metadata).length) input.metadata = JSON.stringify(metadata)
                  const resv = await ctx.reservations.create(tripId, input)
                  p.bookingsRes++
                  const resvId = resv?.id ?? resv?.data?.id
                  if (resvId) { p.createdRefs.push({ type: 'reservation', id: resvId }); p.reservationSources[resvId] = input.type }
                }
              } catch (e) { errors.push('Booking ' + b.title + ': ' + e.message) }
            }
            p.bookings = i
          }
          if (bookingsActive) {
            let msg = 'Created ' + p.bookingsRes + ' transports, ' + p.bookingsAcc + ' accommodations'
            if (p.bookings < totalBookingsCount) msg += ' (' + (totalBookingsCount - p.bookings) + ' more queued)'
            log.push({ type: 'bookings', message: msg })
            if (p.bookingsReview) log.push({ type: 'bookings', message: p.bookingsReview + ' hotel booking(s) need manual review (no matching trip day)' })
          }

          // ── 6. Costs ──────────────────────────────────────────────────────
          // totalExpenses/expensesOffset: same pagination pattern as bookings/steps above — a
          // large expense CSV can push the request past the ~100KB proxy ceiling on its own.
          const totalExpensesCount = totalExpenses ?? (expenses?.length || 0)
          const expenseOffset = expensesOffset || 0
          const costsActive = !!(options?.importCosts && totalExpensesCount)
          if (costsActive && p.costs < totalExpensesCount) {
            let i = p.costs
            for (; i < expenseOffset + (expenses?.length || 0); i++) {
              if (!withinBudget()) break
              const e = expenses[i - expenseOffset]
              try {
                if (!e.amount || !e.name) continue
                // TREK's real budget_items schema (shared/src/budget/budget.schema.ts) has no
                // `notes` field at all — the accepted field is singular `note`, plus a dedicated
                // `expense_date` column. The old `notes: 'Date: '+e.date` was silently dropped by
                // zod validation on every import (extra/unknown key), so no imported cost has ever
                // actually carried its date — fixed by using the real `expense_date` field instead
                // of stuffing it into a free-text note that didn't exist.
                const cost = await ctx.costs.create(tripId, {
                  name: e.name,
                  total_price: e.amount,
                  currency: e.currency || options?.defaultCurrency || 'EUR',
                  category: e.category || 'other',
                  expense_date: e.date || null,
                })
                p.costsCreated++
                const costId = cost?.id ?? cost?.data?.id
                if (costId) p.createdRefs.push({ type: 'cost', id: costId })
                await sleep(80)
              } catch (err) { errors.push('Cost ' + e.name + ': ' + err.message) }
            }
            p.costs = i
          }
          if (costsActive) {
            let msg = 'Created ' + p.costsCreated + ' cost entries'
            if (p.costs < totalExpensesCount) msg += ' (' + (totalExpensesCount - p.costs) + ' more queued)'
            log.push({ type: 'costs', message: msg })
          }

          p.done = p.days >= dateRange.length && !p.pendingAssigns.length &&
            (!(journalActive || stepPlacesActive) || p.journal >= totalSteps) &&
            (!options?.importPlaces || p.places >= totalClusters) &&
            (!options?.gpxDrawGeometry || !Array.isArray(gpxTracks) || p.gpxTracks >= gpxTracks.length) &&
            (!options?.kmlDrawGeometry || !Array.isArray(kmlTracks) || p.kmlTracks >= kmlTracks.length) &&
            (!bookingsActive || p.bookings >= totalBookingsCount) &&
            (!costsActive || p.costs >= totalExpensesCount)

          // Persist the cumulative error list across resumed rounds (each round's own
          // `errors` above is per-round only, per the resumable-import contract — the client
          // is what normally accumulates them). Kept on `progress` itself so it survives a
          // page reload via window.trek.session, and mirrored into ctx.meta once the import
          // finishes so hooks.warningProvider can surface unresolved failures natively in the
          // trip planner even after the wizard is closed — best-effort, never blocks the import.
          saveErrors()
          if (p.done && tripId) {
            await attempt(() => ctx.meta.set('trip', tripId, 'last_import_errors', p.errors))
            // Mirrors placeSources/reservationSources (see p init above) into trip meta as one
            // blob each, for hooks.tableContributor below to read back in a single call per
            // table view instead of one ctx.meta round trip per row.
            if (Object.keys(p.placeSources).length) await attempt(() => ctx.meta.set('trip', tripId, 'imported_place_sources', p.placeSources))
            if (Object.keys(p.reservationSources).length) await attempt(() => ctx.meta.set('trip', tripId, 'imported_reservation_sources', p.reservationSources))
          }

          return { ok: true, tripId, log, errors, progress: p }
        })
        return safeJson(200, result)
      },
    },


    // ── PDF file attachment (backup) ──────────────────────────────────────────
    // The actual booking is extracted from the PDF's text layer client-side
    // (pdf.js) and imported as a normal booking via /parse-bookings + /import —
    // plugins have no session/REST access to TREK's own PDF booking parser, so
    // that route can't be driven from here. This route just attaches the
    // original PDF to the trip's files for reference (e.g. if extraction found
    // nothing, or the user wants the source document on hand).
    {
      method: 'POST', path: '/import-pdf-booking', auth: true,
      async handler(req, ctx) {
        const tripId = Number(req.body?.tripId)
        const filename = req.body?.filename
        const base64 = req.body?.base64
        const mimetype = req.body?.mimetype || 'application/pdf'
        if (!tripId || !base64 || !filename) return safeJson(200, { error: 'tripId, base64, filename required' })

        const result = await tryAttempt(async () => {
          const file = await ctx.files.create(tripId, {
            name: filename,
            content_base64: base64,
            mimetype,
          })
          const fileId = file?.id ?? file?.data?.id
          if (!fileId) return { error: 'File upload failed' }
          return { ok: true, fileId }
        })
        return safeJson(200, result)
      },
    },

    // ── Upload single photo (avoids 413) ──────────────────────────────────────
    {
      method: 'POST', path: '/upload-photo', auth: true,
      async handler(req, ctx) {
        const tripId = Number(req.body?.tripId)
        const photo = req.body?.photo
        if (!tripId || !photo?.base64 || !photo?.name) return safeJson(200, { error: 'tripId, photo.base64 and photo.name required' })
        const result = await tryAttempt(async () => {
          if (photo.sizeBytes > 10 * 1024 * 1024) return { error: 'File too large' }
          const file = await ctx.files.create(tripId, {
            name: photo.name,
            content_base64: photo.base64,
            mimetype: photo.mimetype || 'image/jpeg',
            description: photo.description || '',
            place_id: photo.placeId || undefined,
          })
          return { ok: true, fileId: file?.id ?? file?.data?.id ?? null }
        })
        return safeJson(200, result)
      },
    },

    // ── Attach a photo directly into a journal entry's own gallery ────────────
    // Separate from /upload-photo (which attaches to the trip's Files tab, optionally
    // linked to a place via place_id) — ctx.journal.addEntryPhoto writes into the entry's
    // photo gallery itself, which is what actually shows up in the Journey view. Confirmed
    // against the real plugin-sdk/src/index.ts: addEntryPhoto(entryId, {name, content_base64,
    // caption?}), gated on db:write:journal (already declared), images only, 10MB decoded cap.
    // The client sends the same already-compressed base64 it uses for /upload-photo, so no
    // separate size handling is needed here beyond the same sanity check.
    {
      method: 'POST', path: '/attach-entry-photo', auth: true,
      async handler(req, ctx) {
        const entryId = Number(req.body?.entryId)
        const photo = req.body?.photo
        if (!entryId || !photo?.base64 || !photo?.name) return safeJson(200, { error: 'entryId, photo.base64 and photo.name required' })
        const result = await tryAttempt(async () => {
          if (photo.sizeBytes > 10 * 1024 * 1024) return { error: 'File too large' }
          const res = await ctx.journal.addEntryPhoto(entryId, {
            name: photo.name,
            content_base64: photo.base64,
            caption: photo.caption || undefined,
          })
          return { ok: true, photoId: res?.id ?? res?.data?.id ?? null }
        })
        return safeJson(200, result)
      },
    },

    // ── Undo an import ─────────────────────────────────────────────────────────
    // /import (and the client's own PDF-attach/photo-upload loops) return a `type`+`id`
    // ref for everything they create. The client sends them back here, newest-first, to
    // delete them — but NOT the trip itself (ctx.trips has no delete method) and NOT the
    // calendar day rows /import created (removing those could cascade into content the
    // user added by hand since the import). Same 6s-budget/resumable shape as /import:
    // whatever doesn't fit this call comes back in `remaining` for the client to resend.
    {
      method: 'POST', path: '/undo-import', auth: true,
      async handler(req, ctx) {
        // tripId is optional — a journal-only import (options.journalOnly) never creates a
        // trip at all, so its refs are only ever 'journey'/'journalEntry', neither of which
        // ctx.journal.deleteEntry/deleteJourney take a tripId for. Every OTHER ref type is
        // still trip-scoped and guarded below.
        const tripId = req.body?.tripId != null ? Number(req.body.tripId) : null
        const refs = Array.isArray(req.body?.refs) ? req.body.refs : []
        if (!refs.length) return safeJson(200, { done: true, deleted: 0, remaining: [], errors: [] })
        const result = await tryAttempt(async () => {
          const deadline = Date.now() + 6000
          const withinBudget = () => Date.now() < deadline
          const tripScopedTypes = ['place', 'reservation', 'accommodation', 'cost', 'file', 'daynote']
          let deleted = 0
          const errors = []
          let i = 0
          for (; i < refs.length; i++) {
            if (!withinBudget()) break
            const r = refs[i]
            try {
              if (tripScopedTypes.includes(r.type) && !tripId) throw new Error('no trip id for a ' + r.type + ' ref')
              if (r.type === 'place') await ctx.places.delete(tripId, r.id)
              else if (r.type === 'reservation') await ctx.reservations.delete(tripId, r.id)
              else if (r.type === 'accommodation') await ctx.accommodations.delete(tripId, r.id)
              else if (r.type === 'cost') await ctx.costs.delete(tripId, r.id)
              else if (r.type === 'file') await ctx.files.softDelete(tripId, r.id)
              else if (r.type === 'daynote') await ctx.daynotes.delete(tripId, r.id)
              else if (r.type === 'journalEntry') await ctx.journal.deleteEntry(r.id)
              else if (r.type === 'journey') await ctx.journal.deleteJourney(r.id)
              // Not trip-scoped (a collection isn't a trip) — like journey/journalEntry above,
              // no tripId needed. The collection itself is never deleted, same as trips/journeys
              // are never deleted by undo — only what was added to it.
              else if (r.type === 'collectionPlace') await ctx.collections.deletePlace(r.id)
              deleted++
            } catch (e) { errors.push((r.type || 'item') + ' ' + r.id + ': ' + e.message) }
          }
          // Fully undoing an import's refs should also clear the persisted warning from the
          // last_import_errors meta (see /import) — otherwise a stale "N items failed" warning
          // would keep showing in the trip planner for content that no longer exists.
          if (tripId && i >= refs.length) {
            await attempt(() => ctx.meta.delete('trip', tripId, 'last_import_errors'))
            await attempt(() => ctx.meta.delete('trip', tripId, 'imported_place_sources'))
            await attempt(() => ctx.meta.delete('trip', tripId, 'imported_reservation_sources'))
          }
          return { deleted, remaining: refs.slice(i), errors, done: i >= refs.length }
        })
        return safeJson(200, result)
      },
    },

    // ── Immich: test credentials ────────────────────────────────────────────────
    {
      method: 'POST', path: '/immich/test', auth: true,
      async handler(req, ctx) {
        const { baseUrl, apiKey } = await immichSettings(ctx)
        if (!baseUrl || !apiKey) return safeJson(200, { ok: false, error: 'not_configured' })
        const result = await tryAttempt(async () => {
          const res = await immichFetch(ctx, '/server/ping')
          if (res?.error) return { ok: false, error: res.error }
          return { ok: true }
        })
        return safeJson(200, result)
      },
    },

    // ── Immich: list albums ──────────────────────────────────────────────────────
    {
      method: 'POST', path: '/immich/albums', auth: true,
      async handler(req, ctx) {
        const result = await tryAttempt(async () => {
          const albums = await immichFetch(ctx, '/albums')
          if (albums?.error) return { error: albums.error }
          const arr = Array.isArray(albums) ? albums : []
          return {
            albums: arr.map(a => ({
              id: a.id,
              name: a.albumName || 'Untitled album',
              assetCount: a.assetCount ?? (Array.isArray(a.assets) ? a.assets.length : 0),
              thumbnailAssetId: a.albumThumbnailAssetId || null,
            })),
          }
        })
        return safeJson(200, result)
      },
    },

    // ── Immich: browse assets by album, date range, or neither (all photos) ─────
    // NOT `GET /albums/{id}` for the album case — confirmed against Immich's own OpenAPI spec
    // that AlbumResponseDto carries no `assets` field at all (only `assetCount`); that response
    // shape used to be assumed here, which is exactly why every album showed "No photos found".
    // The real way to list assets — by album, by date range, or with no filter at all — is the
    // same /search/metadata endpoint with an optional albumIds/takenAfter/takenBefore filter, so
    // this one route backs all three of the picker's non-free-text tabs (Trip Period, Date Range,
    // All Photos, Albums) rather than having near-duplicate routes per tab.
    {
      method: 'POST', path: '/immich/browse', auth: true,
      async handler(req, ctx) {
        const albumId = req.body?.albumId || null
        const from = req.body?.from || null
        const to = req.body?.to || null
        // withExif: GPS/date come back with the listing, so "Add" needs no per-asset /immich/asset call.
        const body = { withExif: true }
        if (albumId) body.albumIds = [albumId]
        if (from) body.takenAfter = from + 'T00:00:00.000Z'
        if (to) body.takenBefore = to + 'T23:59:59.999Z'
        const result = await tryAttempt(async () => {
          const data = await immichPaginatedAssets(ctx, '/search/metadata', body, 8000, 6000)
          if (data?.error) return { error: data.error }
          return {
            // hasExif:false (an Immich that ignored withExif) tells the client to fall back to /immich/asset.
            assets: data.items.map(a => Object.assign(immichAssetToPoint(a), { name: a.originalFileName || null, hasExif: !!a.exifInfo })),
            truncated: data.truncated,
          }
        })
        return safeJson(200, result)
      },
    },

    // ── Immich: resolved metadata for one asset (Immich-edited value wins) ───────
    {
      method: 'POST', path: '/immich/asset', auth: true,
      async handler(req, ctx) {
        const id = req.body?.id
        if (!id) return safeJson(200, { error: 'id required' })
        const result = await tryAttempt(async () => {
          const asset = await immichFetch(ctx, '/assets/' + encodeURIComponent(id))
          if (asset?.error) return { error: asset.error }
          return immichAssetToPoint(asset)
        })
        return safeJson(200, result)
      },
    },

    // ── Immich: fetch the original file bytes for photo-file import ─────────────
    // Proxied server-side, not fetched from the client, since the sandboxed iframe's egress
    // allowlist only ever covers this plugin's OWN declared/operator-granted hosts for its own
    // routes' outbound calls — this route IS that outbound call.
    {
      method: 'POST', path: '/immich/asset-original', auth: true,
      async handler(req, ctx) {
        const id = req.body?.id
        if (!id) return safeJson(200, { error: 'id required' })
        const result = await tryAttempt(() => immichFetchBinary(ctx, '/assets/' + encodeURIComponent(id) + '/original'))
        return safeJson(200, result)
      },
    },

    // ── Immich: fetch a small thumbnail for the picker grid ──────────────────────
    {
      method: 'POST', path: '/immich/thumbnail', auth: true,
      async handler(req, ctx) {
        const id = req.body?.id
        if (!id) return safeJson(200, { error: 'id required' })
        const result = await tryAttempt(() => immichFetchBinary(ctx, '/assets/' + encodeURIComponent(id) + '/thumbnail?size=thumbnail'))
        return safeJson(200, result)
      },
    },
  ]),

  // ── photoProvider hook ──────────────────────────────────────────────────────
  // Confirmed against TREK's actual source (plugin-sdk/src/index.ts + the real
  // plugin-photos.controller.ts that consumes this hook — the trek-plugin-dev skill's own
  // docs only had a one-line description, not the interface): implementing this makes every
  // photo this plugin has ever uploaded via ctx.files.create() (Polarsteps step photos, GPS
  // photos, the CDN-fallback photos, everything from doImport()'s photo-upload loops)
  // searchable and pickable directly from TREK's native photo picker — including, per the
  // controller's own comment ("the picker fans these into its 'plugin sources' tab"), the
  // picker used when adding a photo to a journal entry. This is the actual fix for "get
  // imported photos into the Journey view": not by creating gallery records ourselves (no
  // ctx API for that — see the CLAUDE.md platform-gap note), but by making our own uploaded
  // files choosable through the same native UI that already lets a user attach any photo.
  //
  // hooks run with an acting user bound (confirmed: the controller calls invokeHook(...,
  // userId, 5000) — same as a route handler), so ctx.trips/ctx.files work here. But every
  // returned Photo.thumbnailUrl/fullUrl MUST be an absolute http(s) URL — TREK's controller
  // validates with `new URL(raw)`, which throws (and silently drops the photo) on a bare
  // relative path. ctx.files.create()/list() already return a relative `url` field
  // (`/api/trips/<tripId>/files/<fileId>/download` — confirmed in server/src/services/
  // fileService.ts's formatFile()), and that download route "accepts a cookie, a Bearer
  // header OR a one-shot ?token= param" (confirmed in files-download.controller.ts) — so a
  // plain <img> tag rendered inside the user's own already-logged-in TREK tab loads it fine
  // via the existing session cookie, no token needed. The one piece a plugin has no way to
  // know on its own is TREK's own public base URL (nothing in `ctx` exposes it) — hence the
  // `trek_base_url` setting below. scope:'user' (not 'instance') so each user fills in their
  // own value with no admin involvement required — read here via ctx.settings.get(), the
  // acting user's own decrypted value (unlike ctx.config, which only surfaces instance-scoped
  // settings). Same underlying reason TREK's own APP_URL env var exists for OIDC, just
  // per-user instead of instance-wide here. Left unset, search()/getById() both return
  // nothing for that user rather than emitting broken (relative) URLs TREK would just drop.
  hooks: {
    // ── warningProvider hook (hook:trip-warning-provider) ──────────────────────
    // Surfaces the errors[] accumulated across a resumable /import's rounds (persisted to
    // ctx.meta at 'last_import_errors' when progress.done fires — see /import above) natively
    // in the trip planner, so a failure the user missed in the wizard's own log (e.g. they
    // closed the tab before scrolling to it) isn't silently lost. Cleared by /undo-import once
    // every ref from that import batch is removed. Read-only and best-effort: a missing/
    // unreadable meta value (ctx.meta ever undefined, or nothing imported yet) just means no
    // warnings, never an error.
    warningProvider: {
      async getWarnings(tripId, ctx) {
        const errs = await attempt(() => ctx.meta.get('trip', tripId, 'last_import_errors'), null)
        if (!Array.isArray(errs) || !errs.length) return []
        let message = 'Trip Importer: ' + errs.length + ' item' + (errs.length === 1 ? '' : 's') +
          ' failed during the last import — ' + errs.slice(0, 3).join('; ')
        if (message.length > 280) message = message.slice(0, 277) + '...'
        return [{ level: 'warning', message }]
      },
    },
    // ── tableContributor hook (hook:table-contributor) ─────────────────────────
    // Confirmed against TREK's real plugin-sdk/src/index.ts (github.com/liketrek/TREK) —
    // the trek-plugin-dev skill only summarizes this hook as "columns/actions on core table
    // views", no call shape — so the interface below is read off the actual TypeScript, not
    // guessed: getContributions(view, tripId, ctx) where view is one of
    // 'reservations'|'places'|'day'|'costs'|'packing'|'files', returning TableColumnContribution
    // ({kind:'column', entityId, id, label, value?, url?, icon?, tone?}) or
    // TableActionContribution objects, capped by the host at 20 columns/10 actions PER ENTITY.
    // Adds a single "Source" column to each place/reservation row this plugin created, reading
    // back the imported_place_sources/imported_reservation_sources meta blobs written by
    // /import (see the p.placeSources/p.reservationSources comment there) in one ctx.meta.get
    // call each — not one call per row, which would risk this hook's own short timeout on a
    // trip with many imported rows. ctx.trips.getPlaces/getReservations are only used to know
    // which of the CURRENT rows still exist (an undo or manual delete removes rows out from
    // under a stale source map without touching the map itself for anything short of a full
    // batch undo — see /undo-import).
    tableContributor: {
      async getContributions(view, tripId, ctx) {
        if (view !== 'places' && view !== 'reservations') return []
        const isPlaces = view === 'places'
        const sources = await attempt(() => ctx.meta.get('trip', tripId, isPlaces ? 'imported_place_sources' : 'imported_reservation_sources'), null)
        if (!sources || typeof sources !== 'object' || !Object.keys(sources).length) return []
        const rows = await attempt(() => isPlaces ? ctx.trips.getPlaces(tripId) : ctx.trips.getReservations(tripId), [])
        const out = []
        for (const row of (rows || []).slice(0, 300)) {
          const label = sources[row.id]
          if (!label) continue
          out.push({ kind: 'column', entityId: row.id, id: 'trip-importer-source', label: 'Source', value: label, icon: 'PackageOpen', tone: 'default' })
        }
        return out
      },
    },
    photoProvider: {
      async search(query, opts, ctx) {
        const baseUrl = String(await settingWithInstanceFallback(ctx, 'trek_base_url', 'trek_base_url_default')).replace(/\/+$/, '')
        if (!baseUrl) return { photos: [], total: 0, hasMore: false }
        const q = String(query || '').trim().toLowerCase()
        const page = Math.max(1, Number(opts?.page) || 1)
        const limit = Math.max(1, Math.min(60, Number(opts?.limit) || 30))

        const trips = await attempt(() => ctx.trips.listMine(), [])
        const all = []
        // Bounded on two axes (trips scanned, files per trip) — this hook has a hard 5s
        // host-side timeout (confirmed in plugin-photos.controller.ts), and ctx.files.list is
        // its own RPC round trip per trip.
        for (const t of (trips || []).slice(0, 25)) {
          const files = await attempt(() => ctx.files.list(t.id), [])
          for (const f of (files || []).slice(0, 200)) {
            if (!f.mime_type || !String(f.mime_type).startsWith('image/')) continue
            const name = f.original_name || f.description || ''
            if (q && !String(name).toLowerCase().includes(q) && !String(f.description || '').toLowerCase().includes(q)) continue
            if (!f.url) continue
            all.push({
              id: t.id + ':' + f.id,
              title: f.description || f.original_name || undefined,
              thumbnailUrl: baseUrl + f.url,
              fullUrl: baseUrl + f.url,
              takenAt: safeIsoDate(f.created_at),
            })
          }
        }
        const start = (page - 1) * limit
        return { photos: all.slice(start, start + limit), total: all.length, hasMore: start + limit < all.length }
      },
      async getById(id, ctx) {
        const baseUrl = String(await settingWithInstanceFallback(ctx, 'trek_base_url', 'trek_base_url_default')).replace(/\/+$/, '')
        if (!baseUrl) return null
        const [tripIdStr, fileIdStr] = String(id).split(':')
        const tripId = Number(tripIdStr); const fileId = Number(fileIdStr)
        if (!tripId || !fileId) return null
        const files = await attempt(() => ctx.files.list(tripId), [])
        const f = (files || []).find(x => Number(x.id) === fileId)
        if (!f || !f.url) return null
        return {
          id,
          title: f.description || f.original_name || undefined,
          thumbnailUrl: baseUrl + f.url,
          fullUrl: baseUrl + f.url,
          takenAt: safeIsoDate(f.created_at),
        }
      },
    },
  },
})
