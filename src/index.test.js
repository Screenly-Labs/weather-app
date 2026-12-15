import { afterEach, describe, expect, it, mock } from 'bun:test'
import { jsx } from 'hono/jsx'
import App from './components/App'

// The Cloudflare static-assets middleware and its build-time manifest only
// exist in the Workers runtime; stub both before importing the app.
mock.module('__STATIC_CONTENT_MANIFEST', () => ({ default: '{}' }))
mock.module('@hono/cloudflare-workers', () => ({
  serveStatic: () => async (_c, next) => next()
}))

// A Map-backed Cache API stub serving both caches.default (SSR page cache,
// keyed by Request) and caches.open() (the weather middleware, keyed by URL).
const makeCache = () => {
  const store = new Map()
  const keyOf = (k) => (typeof k === 'string' ? k : k.url)
  // Clone on store/return, mirroring the real Cache API, so a cached Response
  // body is never consumed twice ("Body has already been used").
  return {
    store,
    match: async (k) => store.get(keyOf(k))?.clone(),
    put: async (k, res) => { store.set(keyOf(k), res.clone()) }
  }
}

// hono's cache() middleware decides whether caching is enabled at construction
// time (module load), from globalThis.caches. Define it BEFORE importing the
// app so the real middleware is wired up, not the no-op fallback. (In the
// Workers runtime caches is always defined, so this only matters under test.)
const BASELINE_CACHE = { default: makeCache(), open: async () => makeCache() }
globalThis.caches = BASELINE_CACHE

const app = (await import('.')).default
const ORIGINAL_FETCH = globalThis.fetch

const runWaitUntil = async (promises) => { await Promise.all(promises) }

afterEach(() => {
  globalThis.caches = BASELINE_CACHE
  globalThis.fetch = ORIGINAL_FETCH
})

describe('Routing', () => {
  it('redirects a location-less request to a default location', async () => {
    const res = await app.request('http://localhost/')
    expect(res.status).toBe(301)
    expect(res.headers.get('Location')).toContain('lat=')
    expect(res.headers.get('Location')).toContain('lng=')
  })

  it('redirects when only one coordinate is provided', async () => {
    const res = await app.request('http://localhost/?lat=51.5')
    expect(res.status).toBe(301)
    const location = res.headers.get('Location')
    expect(location).toContain('lat=51.5')
    expect(location).toContain('lng=')
    // No malformed double query string.
    expect(location.match(/\?/g)).toHaveLength(1)
  })

  // The Workers runtime attaches IP geolocation to request.cf; emulate it here.
  const withCf = (url, cf, headers) => {
    const req = new Request(url, headers ? { headers } : undefined)
    Object.defineProperty(req, 'cf', { value: cf, enumerable: true })
    return req
  }

  it('falls back to Cloudflare GeoIP when no query params or Screenly headers', async () => {
    const res = await app.request(withCf('http://localhost/', { latitude: '40.7128', longitude: '-74.0060' }))
    expect(res.status).toBe(301)
    const location = res.headers.get('Location')
    // Trimmed to 2 decimals; this is New York, not the SF default.
    expect(location).toContain('lat=40.71')
    expect(location).toContain('lng=-74.01')
  })

  it('prefers Screenly location headers over GeoIP', async () => {
    const res = await app.request(withCf(
      'http://localhost/',
      { latitude: '40.7128', longitude: '-74.0060' },
      { 'x-screenly-lat': '35.68', 'x-screenly-lng': '139.69' }
    ))
    expect(res.status).toBe(301)
    const location = res.headers.get('Location')
    // Tokyo from the device headers wins over the New York IP.
    expect(location).toContain('lat=35.68')
    expect(location).toContain('lng=139.69')
  })

  it('falls back to the default location when GeoIP is unavailable', async () => {
    const res = await app.request('http://localhost/')
    expect(res.status).toBe(301)
    const location = res.headers.get('Location')
    expect(location).toContain('lat=37.77')
    expect(location).toContain('lng=-122.43')
  })

  it('renders the page HTML via hono JSX (server-side)', () => {
    // Mirrors the route's `new Response((<App/>).toString())`.
    const body = jsx(App, { env: 'production', lat: '51.5', lng: '-0.12', v: 'testver' }).toString()
    expect(body).toContain('<!DOCTYPE html>')
    expect(body).toContain('id="weather-item-list"')
    expect(body).toContain('weather-fx')
    expect(body).not.toContain('[object Object]')
    // main.js is a self-executing classic script (no ES module export), loaded
    // via a plain async <script> so cached HTML stays compatible across deploys.
    expect(body).toContain('<script src="/static/js/main.js?v=testver" async defer>')
    // Static asset URLs are cache-busted with the deploy version.
    expect(body).toContain('/static/styles/main.css?v=testver')
    expect(body).toContain("window.__ASSET_V='testver'")
  })
})

describe('Player profile (/api/player)', () => {
  // The Worker exists in this path for one reason: it sees headers the page cannot.
  const YODECK_UA =
    'Mozilla/5.0 (Linux; Android 9; AFTKA Build/x) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36'

  it('names an Android WebView vendor from X-Requested-With, which page JS cannot read', async () => {
    const res = await app.request('http://localhost/api/player', {
      headers: { 'user-agent': YODECK_UA, 'x-requested-with': 'com.example.yodeck_fireos' }
    })

    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toContain('application/json')
    expect((await res.json()).vendor).toBe('yodeck')
  })

  it('cannot name that vendor without the header, which is why the route exists', async () => {
    const res = await app.request('http://localhost/api/player', {
      headers: { 'user-agent': YODECK_UA }
    })

    expect((await res.json()).vendor).toBeNull()
  })

  it('is served no-store, or every screen inherits the first screen profile', async () => {
    const res = await app.request('http://localhost/api/player', {
      headers: { 'user-agent': YODECK_UA }
    })

    // This is the load-bearing assertion. The SSR page cache has no user-agent
    // component, so if this response were ever cached the census would collapse onto
    // whichever player happened to warm it.
    expect(res.headers.get('Cache-Control')).toContain('no-store')
  })

  it('records that the header contributed, so a report can trust the attribution', async () => {
    const res = await app.request('http://localhost/api/player', {
      headers: { 'user-agent': YODECK_UA, 'x-requested-with': 'com.example.yodeck_fireos' }
    })

    expect((await res.json()).sources).toContain('requestedWith')
  })
})

describe('Page caching (/ route)', () => {
  it('renders on a cache miss, caching under a real Request key with the edge Cache-Control', async () => {
    const keys = []
    const puts = []
    globalThis.caches = {
      default: {
        match: async (k) => { keys.push(k); return undefined },
        put: async (k) => { keys.push(k) }
      }
    }
    const ctx = { waitUntil: (p) => puts.push(p), passThroughOnException () {} }

    const res = await app.request('http://localhost/?lat=51.5&lng=-0.12', {}, { ENV: 'production' }, ctx)

    expect(res.status).toBe(200)
    expect(await res.text()).toContain('<!DOCTYPE html>')
    // 12h shared-cache TTL must survive the migration.
    expect(res.headers.get('Cache-Control')).toBe('s-maxage=43200')
    await runWaitUntil(puts)
    // The page cache key must be a real Request (c.req.raw). hono's HonoRequest
    // wrapper also exposes .url, so assert the concrete type to lock the
    // contract — using c.req would fail this instanceof check.
    expect(keys.length).toBeGreaterThan(0)
    for (const key of keys) expect(key).toBeInstanceOf(Request)
    // The key must be versioned by the asset bundle so a deploy busts the page
    // cache instead of serving HTML that references the previous build's assets.
    for (const key of keys) expect(new URL(key.url).searchParams.get('v')).toBeTruthy()
  })

  it('serves the cached page on a repeat request without re-rendering', async () => {
    const cached = new Response('CACHED PAGE', { status: 200 })
    globalThis.caches = { default: { match: async () => cached, put: async () => {} } }
    const ctx = { waitUntil () {}, passThroughOnException () {} }

    const res = await app.request('http://localhost/?lat=51.5&lng=-0.12', {}, { ENV: 'production' }, ctx)

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('CACHED PAGE')
  })
})

describe('Static asset caching (/static/*)', () => {
  it('caches versioned assets immutably and unversioned ones briefly', async () => {
    // Versioned URL (?v=...) is content-addressed via the query, so it is safe
    // to cache forever; the unversioned legacy URL must stay short-lived so old
    // cached HTML can pick up the current bundle.
    const versioned = await app.request('http://localhost/static/js/main.js?v=abc')
    expect(versioned.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable')

    const unversioned = await app.request('http://localhost/static/js/main.js')
    expect(unversioned.headers.get('Cache-Control')).toBe('public, max-age=300')
  })
})

describe('Signage-app manifest (/.well-known/signage-app.json)', () => {
  it('serves the manifest as JSON with open CORS, anonymously', async () => {
    const res = await app.request('http://localhost/.well-known/signage-app.json')

    expect(res.status).toBe(200)
    // The store and players fetch it cross-origin, so CORS must be open and the
    // payload declared as JSON.
    expect(res.headers.get('Content-Type')).toContain('application/json')
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*')

    const body = await res.json()
    expect(body.manifestVersion).toBe('1')
    expect(body.id).toBe('weather')
    expect(body.launch.baseUrl).toBe('https://weather.srly.io/')
    // Pacing defaults only: the app is one static page (no self-advancing
    // steps), and on-screen duration is a playlist decision, not an app property.
    expect(body.playback).toEqual({ pacing: 'fixed', refreshIntervalS: 3600 })
    // The launch template's variables are the setting names. A single {?...}
    // expression (not {?location*}{&locale}{&24h}) keeps every subset valid:
    // omitting location auto-detects it, and a settings-only launch still yields
    // a well-formed ?24h=… instead of a stray &24h=…. The location object is
    // exploded ({?location*}) so it emits the app's lat/lng query params.
    expect(Object.keys(body.settings.properties)).toEqual(['location', 'locale', '24h'])
    expect(body.settings.properties.location.type).toBe('object')
    expect(Object.keys(body.settings.properties.location.properties)).toEqual(['lat', 'lng'])
    expect(body.settings.properties.location['x-widget']).toBe('location-map')
    expect(body.settings.properties['24h'].enum).toEqual(['', '0', '1'])
    expect(body.settings.properties.locale.enum).toContain('de-DE')
    // Region-qualified locales only: a bare 'en' would render a US-style 12h
    // clock instead of the app's neutral default, so it must not be offered.
    expect(body.settings.properties.locale.enum).not.toContain('en')
    // Languages with no region-qualified sibling must still be selectable
    // (region-qualified), not silently dropped by the region-less prune.
    for (const tag of ['ca-ES', 'mn-MN', 'lo-LA', 'tk-TM']) {
      expect(body.settings.properties.locale.enum).toContain(tag)
    }
    const { enum: locEnum, 'x-enumLabels': locLabels } = body.settings.properties.locale
    expect(locEnum.length).toBe(locLabels.length)
    expect(body.launch.template).toBe('{?location*,locale,24h}')
  })

  it('is not shadowed by the location redirect on the / route', async () => {
    // The / handler 301-redirects location-less requests; the well-known path
    // must resolve to the manifest, not that redirect.
    const res = await app.request('http://localhost/.well-known/signage-app.json')
    expect(res.status).toBe(200)
  })
})

describe('Weather API caching (/api/weather)', () => {
  it('caches a 200 upstream response and serves repeats from cache', async () => {
    const cache = makeCache()
    globalThis.caches = { default: cache, open: async () => cache }

    let fetchCount = 0
    globalThis.fetch = async () => {
      fetchCount++
      return new Response(JSON.stringify({ city: { name: 'X' }, list: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }

    const puts = []
    const ctx = { waitUntil: (p) => puts.push(p), passThroughOnException () {} }
    const env = { OPEN_WEATHER_API_KEY: 'test-key' }
    const url = 'http://localhost/api/weather?lat=1&lng=2'

    const first = await app.request(url, {}, env, ctx)
    expect(first.status).toBe(200)
    // The middleware must apply the 3h shared-cache TTL.
    expect(first.headers.get('Cache-Control')).toContain('s-maxage=10800')

    await runWaitUntil(puts)

    const second = await app.request(url, {}, env, ctx)
    expect(second.status).toBe(200)
    // Served from cache: the upstream was only hit once.
    expect(fetchCount).toBe(1)
  })
})
