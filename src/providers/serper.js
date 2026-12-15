// Serper.dev (Google Search) API adapter normalized to Tavily response format.

import { parseList, selectCandidates, markSuccess, markFailure, getPoolStats } from '../pool.js';
import { buildScopedQuery, normalizeResults, buildTavilyResponse, fetchWithTimeout, getTimeoutMs } from '../normalize.js';

const DEFAULT_BASE_URL = 'https://google.serper.dev';
const TBS_MAP = {
  day: 'qdr:d',
  week: 'qdr:w',
  month: 'qdr:m',
  year: 'qdr:y',
};

export const serperProvider = {
  name: 'serper',
  isEnabled(env) {
    return parseList(env?.SERPER_API_KEYS).length > 0;
  },
  getHealth(env, now) {
    return getPoolStats('serper', parseList(env?.SERPER_API_KEYS), now);
  },
  async search(req, env, ctx) {
    const keys = parseList(env?.SERPER_API_KEYS);
    if (!keys.length) return { ok: false, skipped: true, reason: 'no_keys' };

    const { active } = selectCandidates('serper', keys, ctx.now());
    if (!active.length) {
      return { ok: false, status: 429, retryable: true, error: 'All Serper API keys are in cooldown.' };
    }

    const base = String(env?.SERPER_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
    const endpoint = req.topic === 'news' ? '/news' : '/search';
    const body = {
      q: buildScopedQuery(req.query, req.includeDomains, req.excludeDomains),
      num: req.maxResults,
      ...(req.timeRange && TBS_MAP[req.timeRange] ? { tbs: TBS_MAP[req.timeRange] } : {}),
    };

    const url = `${base}${endpoint}`;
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
        const reason = err?.name === 'AbortError' ? 'Serper request timed out' : String(err?.message || err);
        markFailure('serper', key, { status: 0, reason }, env, ctx.now());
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
        markSuccess('serper', key);
        const rawItems = req.topic === 'news'
          ? (json.news || json.organic || [])
          : (json.organic || []);
        const mapped = rawItems.map((r) => ({
          title: r.title || '',
          url: r.link || r.url || '',
          content: r.snippet || '',
          published_date: r.date || '',
        }));
        const answer = json.answerBox?.answer || json.answerBox?.snippet || null;
        return {
          ok: true,
          status: 200,
          data: buildTavilyResponse({
            query: req.query,
            results: normalizeResults(mapped, req.maxResults),
            answer,
            responseTimeSec: (ctx.now() - started) / 1000,
          }),
        };
      }

      const status = res.ok ? 502 : res.status;
      const reason = json?.message || json?.error || text.slice(0, 300) || `HTTP ${status}`;
      const decision = markFailure(
        'serper',
        key,
        { status, retryAfter: res.headers.get('retry-after'), reason },
        env,
        ctx.now(),
      );
      lastErr = { ok: false, status: status || 502, retryable: decision.failover, error: reason };
      if (!decision.failover) return lastErr;
    }

    return lastErr || { ok: false, status: 502, retryable: true, error: 'Serper upstream failed.' };
  },
};
