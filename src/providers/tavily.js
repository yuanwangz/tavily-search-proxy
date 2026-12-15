// Tavily upstream provider: multi-key pool + optional keyless fallback + /extract pass-through.

import { parseList, selectCandidates, markSuccess, markFailure, getPoolStats } from '../pool.js';
import { fetchWithTimeout, getTimeoutMs } from '../normalize.js';

const DEFAULT_BASE_URL = 'https://api.tavily.com';

function getBaseUrl(env) {
  return String(env?.TAVILY_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

async function callTavilyEndpoint({ path, body, headers, env, fetchImpl }) {
  const url = `${getBaseUrl(env)}${path}`;
  const timeoutMs = getTimeoutMs(env);
  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...headers,
        },
        body: JSON.stringify(body),
      },
      timeoutMs,
    );
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // Upstream returned non-JSON error body
    }
    return {
      ok: res.ok,
      status: res.status,
      retryAfter: res.headers.get('retry-after'),
      json,
      text,
    };
  } catch (err) {
    const isTimeout = err?.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      retryAfter: null,
      json: null,
      text: isTimeout ? 'Upstream request timed out' : String(err?.message || err),
    };
  }
}

async function runWithTavilyPool({ path, body, env, ctx }) {
  const keys = parseList(env?.TAVILY_API_KEYS);
  if (!keys.length) return { ok: false, skipped: true, reason: 'no_keys' };

  const now = ctx.now();
  const { active } = selectCandidates('tavily', keys, now);
  if (!active.length) {
    return { ok: false, status: 429, retryable: true, error: 'All Tavily API keys are in cooldown.' };
  }

  let lastErr = null;
  for (const key of active) {
    const res = await callTavilyEndpoint({
      path,
      body,
      headers: { authorization: `Bearer ${key}` },
      env,
      fetchImpl: ctx.fetch,
    });

    if (res.ok && res.json && typeof res.json === 'object') {
      markSuccess('tavily', key);
      return { ok: true, status: res.status, data: res.json };
    }

    const status = res.ok ? 502 : res.status;
    const reason = res.json?.detail?.error || res.json?.error || res.text?.slice(0, 300) || `HTTP ${status}`;
    const decision = markFailure('tavily', key, { status, retryAfter: res.retryAfter, reason }, env, ctx.now());
    lastErr = { ok: false, status: status || 502, retryable: decision.failover, error: reason };
    if (!decision.failover) return lastErr;
  }

  return lastErr || { ok: false, status: 502, retryable: true, error: 'Tavily upstream failed.' };
}

export const tavilyProvider = {
  name: 'tavily',
  isEnabled(env) {
    return parseList(env?.TAVILY_API_KEYS).length > 0;
  },
  getHealth(env, now) {
    return getPoolStats('tavily', parseList(env?.TAVILY_API_KEYS), now);
  },
  async search(req, env, ctx) {
    return runWithTavilyPool({
      path: '/search',
      body: req.passthrough,
      env,
      ctx,
    });
  },
};

export const tavilyKeylessProvider = {
  name: 'tavily_keyless',
  isEnabled(env) {
    return String(env?.ENABLE_TAVILY_KEYLESS ?? 'true').toLowerCase() !== 'false';
  },
  getHealth(env, now) {
    if (!this.isEnabled(env)) return { configured: 0, available: 0, cooling: 0 };
    return getPoolStats('tavily_keyless', ['keyless'], now);
  },
  async search(req, env, ctx) {
    if (!this.isEnabled(env)) return { ok: false, skipped: true, reason: 'disabled' };
    const { active } = selectCandidates('tavily_keyless', ['keyless'], ctx.now());
    if (!active.length) {
      return { ok: false, status: 429, retryable: true, error: 'Tavily keyless mode is in cooldown.' };
    }

    const res = await callTavilyEndpoint({
      path: '/search',
      body: req.passthrough,
      headers: { 'x-tavily-access-mode': 'keyless' },
      env,
      fetchImpl: ctx.fetch,
    });

    if (res.ok && res.json && typeof res.json === 'object') {
      markSuccess('tavily_keyless', 'keyless');
      return { ok: true, status: res.status, data: res.json };
    }

    const status = res.ok ? 502 : res.status;
    const reason = res.json?.detail?.error || res.json?.error || res.text?.slice(0, 300) || `HTTP ${status}`;
    const decision = markFailure('tavily_keyless', 'keyless', { status, retryAfter: res.retryAfter, reason }, env, ctx.now());
    return { ok: false, status: status || 502, retryable: decision.failover, error: reason };
  },
};

export async function extractWithTavily(body, env, ctx) {
  const cleanBody = { ...body };
  delete cleanBody.api_key;
  return runWithTavilyPool({
    path: '/extract',
    body: cleanBody,
    env,
    ctx,
  });
}
