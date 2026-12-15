// SearXNG multi-instance adapter normalized to Tavily response format.

import { parseList, selectCandidates, markSuccess, markFailure, getPoolStats } from '../pool.js';
import { buildScopedQuery, normalizeResults, buildTavilyResponse, fetchWithTimeout, getTimeoutMs, extractErrorMessage } from '../normalize.js';

export const searxngProvider = {
  name: 'searxng',
  isEnabled(env) {
    return parseList(env?.SEARXNG_URLS).length > 0;
  },
  getHealth(env, now) {
    return getPoolStats('searxng', parseList(env?.SEARXNG_URLS), now);
  },
  async search(req, env, ctx) {
    const urls = parseList(env?.SEARXNG_URLS);
    if (!urls.length) return { ok: false, skipped: true, reason: 'no_instances' };

    const { active } = selectCandidates('searxng', urls, ctx.now());
    if (!active.length) {
      return { ok: false, status: 429, retryable: true, error: 'All SearXNG instances are in cooldown.' };
    }

    const params = new URLSearchParams({
      q: buildScopedQuery(req.query, req.includeDomains, req.excludeDomains),
      format: 'json',
    });
    if (req.timeRange) params.set('time_range', req.timeRange);
    if (req.topic === 'news') params.set('categories', 'news');

    const headers = {
      accept: 'application/json',
      ...(env?.SEARXNG_AUTH_HEADER ? { authorization: env.SEARXNG_AUTH_HEADER } : {}),
    };

    const timeoutMs = getTimeoutMs(env);
    let lastErr = null;

    for (const rawBase of active) {
      const base = rawBase.replace(/\/+$/, '');
      const url = `${base}/search?${params.toString()}`;
      const started = ctx.now();
      let res;
      let text = '';
      try {
        res = await fetchWithTimeout(ctx.fetch, url, { method: 'GET', headers }, timeoutMs);
        text = await res.text();
      } catch (err) {
        const reason = err?.name === 'AbortError' ? 'SearXNG request timed out' : String(err?.message || err);
        markFailure('searxng', rawBase, { status: 0, reason }, env, ctx.now());
        lastErr = { ok: false, status: 502, retryable: true, error: reason };
        continue;
      }

      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        // Invalid JSON (e.g. JSON format disabled on instance)
      }

      if (res.ok && json && Array.isArray(json.results)) {
        markSuccess('searxng', rawBase);
        const mapped = json.results.map((r) => ({
          title: r.title || '',
          url: r.url || '',
          content: r.content || '',
          score: r.score,
          published_date: r.publishedDate || '',
        }));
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
      const reason = extractErrorMessage(json, text, status);
      const decision = markFailure(
        'searxng',
        rawBase,
        { status, retryAfter: res.headers.get('retry-after'), reason },
        env,
        ctx.now(),
      );
      lastErr = { ok: false, status: status || 502, retryable: decision.failover, error: reason };
      if (!decision.failover) return lastErr;
    }

    return lastErr || { ok: false, status: 502, retryable: true, error: 'SearXNG upstream failed.' };
  },
};
