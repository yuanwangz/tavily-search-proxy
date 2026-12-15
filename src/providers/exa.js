// Exa Search API adapter normalized to Tavily response format.

import { parseList, selectCandidates, markSuccess, markFailure, getPoolStats } from '../pool.js';
import { timeRangeToIsoStart, normalizeResults, buildTavilyResponse, fetchWithTimeout, getTimeoutMs } from '../normalize.js';

const DEFAULT_BASE_URL = 'https://api.exa.ai';

export const exaProvider = {
  name: 'exa',
  isEnabled(env) {
    return parseList(env?.EXA_API_KEYS).length > 0;
  },
  getHealth(env, now) {
    return getPoolStats('exa', parseList(env?.EXA_API_KEYS), now);
  },
  async search(req, env, ctx) {
    const keys = parseList(env?.EXA_API_KEYS);
    if (!keys.length) return { ok: false, skipped: true, reason: 'no_keys' };

    const { active } = selectCandidates('exa', keys, ctx.now());
    if (!active.length) {
      return { ok: false, status: 429, retryable: true, error: 'All Exa API keys are in cooldown.' };
    }

    const base = String(env?.EXA_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
    const startPublishedDate = timeRangeToIsoStart(req.timeRange, ctx.now());
    const body = {
      query: req.query,
      numResults: req.maxResults,
      contents: {
        highlights: { numSentences: 3 },
        text: { maxCharacters: 1200 },
      },
      ...(req.includeDomains.length ? { includeDomains: req.includeDomains } : {}),
      ...(req.excludeDomains.length ? { excludeDomains: req.excludeDomains } : {}),
      ...(startPublishedDate ? { startPublishedDate } : {}),
      ...(req.topic === 'news' ? { category: 'news' } : {}),
    };

    const url = `${base}/search`;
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
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-api-key': key,
            },
            body: JSON.stringify(body),
          },
          timeoutMs,
        );
        text = await res.text();
      } catch (err) {
        const reason = err?.name === 'AbortError' ? 'Exa request timed out' : String(err?.message || err);
        markFailure('exa', key, { status: 0, reason }, env, ctx.now());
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
        markSuccess('exa', key);
        const rawItems = Array.isArray(json.results) ? json.results : [];
        const mapped = rawItems.map((r) => {
          const highlights = Array.isArray(r.highlights) ? r.highlights.join(' ... ') : '';
          return {
            title: r.title || '',
            url: r.url || '',
            content: highlights || r.summary || r.text || '',
            score: r.score,
            published_date: r.publishedDate || '',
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
      const reason = json?.error || json?.message || text.slice(0, 300) || `HTTP ${status}`;
      const decision = markFailure(
        'exa',
        key,
        { status, retryAfter: res.headers.get('retry-after'), reason },
        env,
        ctx.now(),
      );
      lastErr = { ok: false, status: status || 502, retryable: decision.failover, error: reason };
      if (!decision.failover) return lastErr;
    }

    return lastErr || { ok: false, status: 502, retryable: true, error: 'Exa upstream failed.' };
  },
};
