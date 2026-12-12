import { UPSTREAM_HEADERS, UPSTREAM_TIMEOUT_MS } from './config.js';
import { InstancePool } from './pool/instancePool.js';
import { fetchFromPool, type ResponseValidator } from './pool/fetchFromPool.js';
import { SimpleCache } from './utils/cache.js';
import { mapHiFiTrackToAddon } from './transforms/trackMapper.js';
import { decodeStreamManifest } from './transforms/manifestDecoder.js';

interface Env {}
interface WorkerExecutionContext { waitUntil(promise: Promise<unknown>): void; passThroughOnException(): void; }
const pool = new InstancePool();
const searchCache = new SimpleCache<{ tracks: any[] }>(500, 30 * 60 * 1000);
let discoveryStarted = false;

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization'
};
function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders, ...extra } });
}

const manifest = {
  id: 'com.bitchord.addon.monochrome', name: 'Monochrome Lossless Provider', version: '1.0.0',
  description: 'Lossless FLAC & Hi-Res audio provider backed by Monochrome HiFi API network.',
  author: 'BitChord Community', icon: 'https://monochrome.st/favicon.ico',
  resources: ['search', 'stream', 'settings'], types: ['track'], contentType: 'music',
  settings: [{ key: 'audio_quality', title: 'Preferred Audio Quality', type: 'select', default: 'LOSSLESS', options: [
    { label: 'Hi-Res Lossless (24-bit / 192kHz)', value: 'HI_RES_LOSSLESS' },
    { label: 'Lossless FLAC (16-bit / 44.1kHz)', value: 'LOSSLESS' },
    { label: 'High (320kbps AAC)', value: 'HIGH' }
  ] }]
};

const streamValidator: ResponseValidator = (json: any) => {
  const trackData = json?.data || json;
  if (!trackData?.manifest) return { valid: false, reason: 'Missing manifest payload' };
  if (trackData.assetPresentation === 'PREVIEW' || (typeof trackData.duration === 'number' && trackData.duration > 0 && trackData.duration <= 30)) {
    return { valid: false, reason: 'Preview clip detected (token expired or 30s preview)', isPreview: true };
  }
  return { valid: true };
};

async function handleSearch(url: URL): Promise<Response> {
  const q = url.searchParams.get('q');
  if (!q?.trim()) return json({ error: 'Query parameter "q" is required.' }, 400);
  const trimmed = q.trim();
  const cacheKey = trimmed.toLowerCase();
  const cached = searchCache.get(cacheKey);
  if (cached) return json(cached, 200, { 'X-Cache': 'HIT' });

  try {
    const tracksUrl = `https://tracks.monochrome.st/search?q=${encodeURIComponent(trimmed)}`;
    const res = await fetch(tracksUrl, { headers: { 'User-Agent': UPSTREAM_HEADERS['User-Agent'] }, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
    if (res.ok) {
      const data: any = await res.json();
      const topTrack = Array.isArray(data?.topResults) ? data.topResults.find((item: any) => item?.entityType === 'track' || item?.trackId) : null;
      let rawTracks: any[] = Array.isArray(data?.tracks) ? data.tracks : [];
      if (topTrack && !rawTracks.some((t) => t.id === topTrack.id)) rawTracks = [topTrack, ...rawTracks];
      const result = { tracks: rawTracks.slice(0, 15).map(mapHiFiTrackToAddon) };
      searchCache.set(cacheKey, result);
      return json(result);
    }
  } catch (error) { console.warn('Modern Monochrome search failed; trying fallback.', error); }

  try {
    if (pool.getActiveInstances().length) {
      const { data } = await fetchFromPool(pool, `/search/?s=${encodeURIComponent(trimmed)}`);
      const rawItems = Array.isArray(data?.data?.items) ? data.data.items : Array.isArray(data?.items) ? data.items : [];
      const result = { tracks: rawItems.slice(0, 15).map(mapHiFiTrackToAddon) };
      searchCache.set(cacheKey, result);
      return json(result);
    }
  } catch (error) { console.warn('Search fallback failed.', error); }
  return json({ tracks: [] });
}

async function handleStream(url: URL, id: string): Promise<Response> {
  if (!id.trim()) return json({ error: 'Track ID parameter is required' }, 400);
  const quality = url.searchParams.get('quality') || 'LOSSLESS';
  const cleanId = id.trim();
  if (cleanId.length >= 15 && /^\d+$/.test(cleanId)) {
    return json({ url: `https://tracks.monochrome.st/track/${cleanId}`, format: 'flac', quality, mimeType: 'audio/flac', manifest: 'none', encrypted: false, sampleRate: 44100, bitDepth: 16,
      headers: { 'User-Agent': UPSTREAM_HEADERS['User-Agent'] } }, 200, { 'Cache-Control': 'public, max-age=3600' });
  }
  try {
    const path = `/track/?id=${encodeURIComponent(cleanId)}&quality=${encodeURIComponent(quality)}`;
    const { data } = await fetchFromPool(pool, path, {}, streamValidator);
    const trackData = data?.data || data;
    const decoded = decodeStreamManifest(trackData.manifest, trackData.manifestMimeType || '', quality);
    if (decoded.isDash) {
      const fallback = await fetchFromPool(pool, `/track/?id=${encodeURIComponent(cleanId)}&quality=LOSSLESS`, {}, streamValidator);
      const fallbackData = fallback.data?.data || fallback.data;
      const fallbackDecoded = decodeStreamManifest(fallbackData.manifest, fallbackData.manifestMimeType || '', 'LOSSLESS');
      if (!fallbackDecoded.stream || fallbackDecoded.isDash) throw new Error('DASH step-down to LOSSLESS did not produce a direct FLAC stream URL');
      return json(fallbackDecoded.stream);
    }
    if (!decoded.stream) throw new Error('No direct stream URL could be decoded from manifest');
    return json(decoded.stream);
  } catch (error: any) {
    console.warn(`Stream resolution failed for ${cleanId}`, error);
    return json({ error: 'Stream not found', details: error?.message || 'Unknown upstream stream error' }, 404);
  }
}

export default {
  async fetch(request: Request, _env: Env, _ctx: WorkerExecutionContext): Promise<Response> {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders });
    if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405);
    if (!discoveryStarted) {
      discoveryStarted = true;
      // Non-blocking discovery; the built-in fallback instances remain available if it fails.
      void pool.initDynamicDiscovery().catch((error) => console.warn('Instance discovery failed.', error));
    }
    const url = new URL(request.url);
    if (url.pathname === '/' || url.pathname === '/health') return json({ status: 'ok', service: 'BitChord Monochrome Add-on', manifest: '/manifest.json' });
    if (url.pathname === '/manifest.json') return json(manifest, 200, { 'Cache-Control': 'public, max-age=86400' });
    if (url.pathname === '/search') return handleSearch(url);
    const streamMatch = url.pathname.match(/^\/stream\/([^/]+)\/?$/);
    if (streamMatch) return handleStream(url, decodeURIComponent(streamMatch[1]));
    return json({ error: 'Not found', available: ['/manifest.json', '/search?q=track', '/stream/:id'] }, 404);
  }
};
