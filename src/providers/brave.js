// Brave Search API adapter normalized to Tavily response format.

import { parseList, selectCandidates, markSuccess, markFailure, getPoolStats } from '../pool.js';
import { buildScopedQuery, normalizeResults, buildTavilyResponse, fetchWithTimeout, getTimeoutMs } from '../normalize.js';

const DEFAULT_BASE_URL = 'https://api.search.brave.com';
const FRESHNESS_MAP = {
  day: 'pd',
  week: 'pw',
  month: 'pm',
  year: 'py',
};

export const braveProvider = {
  name: 'brave',
  isEnabled(env) {
    return parseList(env?.BRAVE_API_KEYS).length > 0;
  },
  getHealth(env, now) {
    return getPoolStats('brave', parseList(env?.BRAVE_API_KEYS), now);
  },
  async search(req, env, ctx) {
    const keys = parseList(env?.BRAVE_API_KEYS);
    if (!keys.length) return { ok: false, skipped: true, reason: 'no_keys' };

    const { active } = selectCandidates('brave', keys, ctx.now());
    if (!active.length) {
      return { ok: false, status: 429, retryable: true, error: 'All Brave Search API keys are in cooldown.' };
    }

    const base = String(env?.BRAVE_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
    const endpoint = req.topic === 'news' ? '/res/v1/news/search' : '/res/v1/web/search';
    const params = new URLSearchParams({
      q: buildScopedQuery(req.query, req.includeDomains, req.excludeDomains),
      count: String(req.maxResults),
    });
    if (req.timeRange && FRESHNESS_MAP[req.timeRange]) {
      params.set('freshness', FRESHNESS_MAP[req.timeRange]);
    }

    const url = `${base}${endpoint}?${params.toString()}`;
    const timeoutMs = getTimeoutMs(env);
    let lastErr = null;

    for (const key of active) {
      const started = ctx.now();
      let res;
      let text = '';
      try {
        res = await fetchWithTimeout(
          ctx.fetch,
          url,
          {
            method: 'GET',
            headers: {
              accept: 'application/json',
              'x-subscription-token': key,
            },
          },
          timeoutMs,
        );
        text = await res.text();
      } catch (err) {
        const reason = err?.name === 'AbortError' ? 'Brave request timed out' : String(err?.message || err);
        markFailure('brave', key, { status: 0, reason }, env, ctx.now());
        lastErr = { ok: false, status: 502, retryable: true, error: reason };
        continue;
      }

      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        // Invalid JSON
      }

      if (res.ok && json) {
        markSuccess('brave', key);
        const rawItems = req.topic === 'news'
          ? (json.results || json.news?.results || [])
          : (json.web?.results || []);
        const mapped = rawItems.map((r) => {
          const extras = Array.isArray(r.extra_snippets) ? r.extra_snippets.join(' ') : '';
          const content = [r.description, extras].filter(Boolean).join(' ').trim();
          return {
            title: r.title || '',
            url: r.url || '',
            content,
            published_date: r.page_age || r.age || '',
          };
        });
        return {
          ok: true,
          status: 200,
          data: buildTavilyResponse({
            query: req.query,
            results: normalizeResults(mapped, req.maxResults),
            responseTimeSec: (ctx.now() - started) / 1000,
          }),
        };
      }

      const status = res.ok ? 502 : res.status;
      const reason = json?.error?.detail || json?.message || text.slice(0, 300) || `HTTP ${status}`;
      const decision = markFailure(
        'brave',
        key,
        { status, retryAfter: res.headers.get('retry-after'), reason },
        env,
        ctx.now(),
      );
      lastErr = { ok: false, status: status || 502, retryable: decision.failover, error: reason };
      if (!decision.failover) return lastErr;
    }

    return lastErr || { ok: false, status: 502, retryable: true, error: 'Brave Search upstream failed.' };
  },
};
