// Cloudflare Worker entry point exposing a Tavily-compatible search API
// backed by multi-key rotation, cooldown failover, and pluggable upstream providers.

import { parseList } from './pool.js';
import { normalizeSearchRequest } from './normalize.js';
import { resolveProviderOrder, getAllProviderHealth } from './providers/index.js';
import { extractWithTavily } from './providers/tavily.js';

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, x-tavily-access-mode, x-search-provider',
};

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function errorResponse(message, status = 500, extraHeaders = {}) {
  return jsonResponse({ detail: { error: message } }, status, extraHeaders);
}

async function sha256Bytes(value) {
  const data = new TextEncoder().encode(String(value));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return new Uint8Array(digest);
}

async function timingSafeEqualStr(a, b) {
  const [ha, hb] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) {
    diff |= ha[i] ^ hb[i];
  }
  return diff === 0;
}

function extractClientToken(request, parsedBody = null) {
  const auth = request.headers.get('authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (match && match[1].trim()) return match[1].trim();
  if (parsedBody && typeof parsedBody.api_key === 'string' && parsedBody.api_key.trim()) {
    return parsedBody.api_key.trim();
  }
  return '';
}

async function verifyAuth(request, env, parsedBody = null) {
  const allowPublic = String(env?.ALLOW_PUBLIC_ACCESS || 'false').toLowerCase() === 'true';
  const configuredKeys = parseList(env?.PROXY_API_KEYS);

  if (!configuredKeys.length) {
    if (allowPublic) return { ok: true, authenticated: false };
    return {
      ok: false,
      status: 503,
      error: 'Proxy is not configured: set PROXY_API_KEYS secret (or ALLOW_PUBLIC_ACCESS=true).',
    };
  }

  const token = extractClientToken(request, parsedBody);
  if (!token) {
    return { ok: false, status: 401, error: 'Missing Authorization Bearer token or api_key.' };
  }

  let matched = false;
  for (const key of configuredKeys) {
    if (await timingSafeEqualStr(token, key)) matched = true;
  }
  if (!matched) {
    return { ok: false, status: 401, error: 'Invalid API key.' };
  }
  return { ok: true, authenticated: true };
}

async function parseJsonBody(request) {
  let rawText = '';
  try {
    rawText = await request.text();
  } catch {
    return { error: 'Failed to read request body.' };
  }
  if (!rawText.trim()) return { error: 'Empty request body.' };
  try {
    return { value: JSON.parse(rawText) };
  } catch {
    return { error: 'Request body must be valid JSON.' };
  }
}

export function createWorker(overrides = {}) {
  const getFetch = () => overrides.fetch || globalThis.fetch.bind(globalThis);
  const getNow = () => (overrides.now ? overrides.now() : Date.now());

  return {
    async fetch(request, env = {}) {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }

      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, '') || '/';
      const ctx = { fetch: getFetch(), now: getNow };

      if (request.method === 'GET' && path === '/') {
        return jsonResponse({
          service: 'tavily-search-proxy',
          protocol: 'tavily',
          endpoints: ['/search', '/extract', '/health'],
        });
      }

      if (request.method === 'GET' && path === '/health') {
        const auth = await verifyAuth(request, env, null);
        if (auth.ok && auth.authenticated) {
          return jsonResponse({
            ok: true,
            providers: getAllProviderHealth(env, ctx.now()),
          });
        }
        return jsonResponse({ ok: true });
      }

      if (request.method === 'POST' && (path === '/search' || path === '/v1/search')) {
        const parsed = await parseJsonBody(request);
        if (parsed.error) return errorResponse(parsed.error, 400);

        const auth = await verifyAuth(request, env, parsed.value);
        if (!auth.ok) return errorResponse(auth.error, auth.status);

        const normalized = normalizeSearchRequest(parsed.value);
        if (normalized.error) return errorResponse(normalized.error, 400);

        const requestedProvider = request.headers.get('x-search-provider') || '';
        const providers = resolveProviderOrder(env, requestedProvider);
        if (!providers.length) {
          return errorResponse(
            requestedProvider
              ? `Requested provider "${requestedProvider}" is unknown or not configured.`
              : 'No search providers are configured or enabled.',
            503,
          );
        }

        const failures = [];
        for (const provider of providers) {
          const result = await provider.search(normalized.value, env, ctx);
          if (result.ok) {
            return jsonResponse(result.data, 200, {
              'x-search-provider': provider.name,
            });
          }
          if (result.skipped) continue;
          failures.push({ provider: provider.name, status: result.status, error: result.error });
          if (result.retryable === false) {
            return errorResponse(result.error || 'Upstream rejected request.', result.status || 400, {
              'x-search-provider': provider.name,
            });
          }
        }

        const primaryStatus = failures.every((f) => f.status === 429 || f.status === 432)
          ? (failures[0]?.status || 429)
          : 502;
        const summary = failures.length
          ? failures.map((f) => `${f.provider}(${f.status}): ${f.error}`).join('; ')
          : 'All configured search providers failed.';
        return errorResponse(summary, primaryStatus);
      }

      if (request.method === 'POST' && (path === '/extract' || path === '/v1/extract')) {
        const parsed = await parseJsonBody(request);
        if (parsed.error) return errorResponse(parsed.error, 400);

        const auth = await verifyAuth(request, env, parsed.value);
        if (!auth.ok) return errorResponse(auth.error, auth.status);

        const res = await extractWithTavily(parsed.value, env, ctx);
        if (res.ok) {
          return jsonResponse(res.data, 200, { 'x-search-provider': 'tavily' });
        }
        if (res.skipped) {
          return errorResponse('Tavily API keys are required for /extract.', 503);
        }
        return errorResponse(res.error || 'Extract failed.', res.status || 502, {
          'x-search-provider': 'tavily',
        });
      }

      return errorResponse('Not found.', 404);
    },
  };
}

export default createWorker();
