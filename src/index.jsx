import { Hono } from 'hono'
import {
  PLAYER_PROFILE_PATH,
  playerProfileResponse
} from '@screenly-labs/signage-kit/analytics-server'
import { cache } from 'hono/cache'
import { logger } from 'hono/logger'
import { serveStatic } from '@hono/cloudflare-workers'
import manifest from '__STATIC_CONTENT_MANIFEST'
import App from './components/App'
import weather from './routes/weather'
import { locationHeaders, locationQueryParams, defaultLocation } from './constants'
import { trimCoordinates } from './utils'
import signageManifest from '../signage-app.json'

const app = new Hono()

// A short, deploy-stable token derived from the hashed static-asset manifest.
// It changes whenever any asset (JS/CSS/font) changes, which is exactly when a
// deploy ships. Folding it into the page-cache key means a new deploy lands on
// a fresh key instead of serving a previously cached HTML shell that points at
// the previous build's assets. Without this, the 12h SSR page cache outlives a
// deploy and pairs stale HTML with freshly served /static assets.
const ASSET_VERSION = (() => {
  const source = typeof manifest === 'string' ? manifest : JSON.stringify(manifest)
  let hash = 0
  for (let i = 0; i < source.length; i++) {
    hash = (Math.imul(31, hash) + source.charCodeAt(i)) | 0
  }
  return (hash >>> 0).toString(36)
})()

app.use('*', logger())

// Cache headers for static assets. Asset URLs in the HTML carry ?v=<version>
// (see ASSET_VERSION / the components), so a versioned request is safe to cache
// forever — a content change ships a new ?v and therefore a new URL. Legacy
// unversioned URLs (only referenced by pre-cache-busting HTML still sitting in
// the edge cache) get a short TTL so they can pick up the current bundle.
app.use('/static/*', async (c, next) => {
  await next()
  const versioned = c.req.query('v') !== undefined
  c.header('Cache-Control', versioned
    ? 'public, max-age=31536000, immutable'
    : 'public, max-age=300')
})
app.use('/static/*', serveStatic({ root: './', manifest }))

// The signage-app manifest lets the app store and signage players (Anthias,
// Screenly) render this app's settings form and build its launch URL from a
// single source of truth instead of a hand-coded form. Consumers fetch it
// cross-origin, so CORS must be open; a dedicated route (not /static)
// guarantees the application/json content type and CORS header.
app.get('/.well-known/signage-app.json', (c) =>
  c.json(signageManifest, 200, {
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'public, max-age=3600'
  }))

app.get('/', async (c) => {
  const qLat = c.req.query(locationQueryParams.lat)
  const qLng = c.req.query(locationQueryParams.lng)

  // Redirect to a canonical URL whenever either coordinate is missing, filling
  // gaps so the render path always has both lat and lng. Resolution order, most
  // to least specific: explicit query params > the Screenly player's
  // asset-metadata headers > Cloudflare's request IP geolocation > the default.
  // The GeoIP step (request.cf, populated by the Workers runtime at the edge)
  // means browser/no-header traffic lands on the viewer's approximate location
  // instead of always defaulting to San Francisco.
  if (!qLat || !qLng) {
    const cf = c.req.raw.cf
    const lat = qLat || c.req.header(locationHeaders.lat) || cf?.latitude || defaultLocation.lat
    const lng = qLng || c.req.header(locationHeaders.lng) || cf?.longitude || defaultLocation.lng
    const coordinates = trimCoordinates({ lat, lng })

    const url = new URL(c.req.url)
    url.searchParams.set('lat', coordinates.lat)
    url.searchParams.set('lng', coordinates.lng)

    return new Response(null, {
      status: 301,
      headers: { Location: url.toString() }
    })
  } else {
    const cache = caches.default
    // hono v4's c.req is a HonoRequest wrapper; the Cache API needs a raw
    // Request. Version the key by the deployed asset bundle so each deploy busts
    // the SSR page cache rather than serving HTML that references stale assets.
    const keyUrl = new URL(c.req.url)
    keyUrl.searchParams.set('v', ASSET_VERSION)
    const key = new Request(keyUrl.toString(), c.req.raw)
    let response = await cache.match(key)

    if (!response) {
      const coordinates = trimCoordinates({ lat: qLat, lng: qLng })
      const env = c.env.ENV
      const body = (<App {...coordinates} env={env} v={ASSET_VERSION} />).toString()
      response = new Response(body, {
        status: 200,
        headers: {
          'Cache-Control': 's-maxage=43200',
          'Content-Type': 'text/html; charset=UTF-8'
        }
      })

      c.executionCtx.waitUntil(cache.put(key, response.clone()))
    }

    return response
  }
})

// Player profile for the telemetry. Deliberately NOT behind the cache middleware and
// served no-store by playerProfileResponse: this is the one thing that must be computed
// per request. The SSR page cache above is keyed by asset version + coordinates with no
// user-agent component, so a profile embedded in that HTML would describe whichever
// screen missed the cache. A Worker also sees X-Requested-With, which the page cannot,
// and which is the only signal that names an Android WebView vendor.
//
// Naming the app here is what gets the page view attributed: the payload then carries
// ready-made user properties, which the inline bootstrap sets BEFORE gtag('config') fires
// the automatic page_view. Without it the first page view under any client_id has no player
// fields, and a screen that mints a fresh id every load never attributes one at all.
app.get(PLAYER_PROFILE_PATH, (c) => playerProfileResponse(c.req.raw, { app: 'weather' }))

app.get('/api/weather/*', cache({ cacheName: 'default', cacheControl: 's-maxage=10800' }))
app.route('/api/weather', weather)

export default app
