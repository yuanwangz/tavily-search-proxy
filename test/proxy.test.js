import test from 'node:test';
import assert from 'node:assert/strict';

import { createWorker } from '../src/index.js';
import { resetPools } from '../src/pool.js';

function makeRequest(path, { method = 'POST', body = undefined, headers = {} } = {}) {
  const init = {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  };
  return new Request(`https://proxy.example.com${path}`, init);
}

function jsonRes(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

test('auth: rejects requests when PROXY_API_KEYS is unset unless ALLOW_PUBLIC_ACCESS=true', async () => {
  resetPools();
  const worker = createWorker({ fetch: async () => jsonRes({ results: [] }) });

  const res503 = await worker.fetch(makeRequest('/search', { body: { query: 'hello' } }), {});
  assert.equal(res503.status, 503);

  const res401 = await worker.fetch(
    makeRequest('/search', { body: { query: 'hello' } }),
    { PROXY_API_KEYS: 'secret-a,secret-b' },
  );
  assert.equal(res401.status, 401);

  const resWrong = await worker.fetch(
    makeRequest('/search', {
      body: { query: 'hello' },
      headers: { authorization: 'Bearer wrong-token' },
    }),
    { PROXY_API_KEYS: 'secret-a,secret-b' },
  );
  assert.equal(resWrong.status, 401);
});

test('auth: accepts Bearer header or body api_key and strips body api_key upstream', async () => {
  resetPools();
  const calls = [];
  const worker = createWorker({
    fetch: async (url, init) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return jsonRes({
        query: 'hello',
        results: [{ title: 'T', url: 'https://example.com', content: 'C', score: 0.9 }],
        response_time: 0.1,
      });
    },
  });

  const env = { PROXY_API_KEYS: 'client-token', TAVILY_API_KEYS: 'tvly-upstream-1' };
  const res = await worker.fetch(
    makeRequest('/search', { body: { query: 'hello', api_key: 'client-token', max_results: 5 } }),
    env,
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-search-provider'), 'tavily');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.authorization, 'Bearer tvly-upstream-1');
  assert.equal('api_key' in calls[0].body, false);
});

test('tavily pool: rotates across keys and cools down on 432 quota exhaustion', async () => {
  resetPools();
  let nowMs = 1_700_000_000_000;
  const seenKeys = [];
  const worker = createWorker({
    now: () => nowMs,
    fetch: async (_url, init) => {
      const auth = init.headers.authorization;
      seenKeys.push(auth);
      if (auth === 'Bearer tvly-k1') {
        return jsonRes({ detail: { error: 'Plan limit exceeded' } }, 432);
      }
      return jsonRes({
        query: 'q',
        results: [{ title: 'OK', url: 'https://ok.test', content: 'from ' + auth, score: 1 }],
      });
    },
  });

  const env = {
    PROXY_API_KEYS: 'p1',
    TAVILY_API_KEYS: 'tvly-k1,tvly-k2',
    QUOTA_COOLDOWN_SEC: '3600',
    ENABLE_TAVILY_KEYLESS: 'false',
  };

  // First call hits k1 (432 -> cooled down), immediately fails over to k2
  const r1 = await worker.fetch(
    makeRequest('/search', { body: { query: 'q' }, headers: { authorization: 'Bearer p1' } }),
    env,
  );
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(j1.results[0].content, 'from Bearer tvly-k2');
  assert.deepEqual(seenKeys, ['Bearer tvly-k1', 'Bearer tvly-k2']);

  // Second call skips cooling k1 directly
  seenKeys.length = 0;
  const r2 = await worker.fetch(
    makeRequest('/search', { body: { query: 'q' }, headers: { authorization: 'Bearer p1' } }),
    env,
  );
  assert.equal(r2.status, 200);
  assert.deepEqual(seenKeys, ['Bearer tvly-k2']);

  // Health endpoint with auth reports cooling count without leaking keys
  const healthRes = await worker.fetch(
    makeRequest('/health', { method: 'GET', headers: { authorization: 'Bearer p1' } }),
    env,
  );
  const healthText = await healthRes.text();
  assert.equal(healthText.includes('tvly-k1'), false);
  const health = JSON.parse(healthText);
  assert.deepEqual(health.providers.tavily, {
    enabled: true,
    in_order: true,
    configured: 2,
    available: 1,
    cooling: 1,
  });

  // Advance clock past cooldown -> k1 becomes eligible again
  nowMs += 3601 * 1000;
  const healthAfter = await (await worker.fetch(
    makeRequest('/health', { method: 'GET', headers: { authorization: 'Bearer p1' } }),
    env,
  )).json();
  assert.equal(healthAfter.providers.tavily.available, 2);
});

test('failover across providers: tavily 432 -> brave normalized to Tavily format', async () => {
  resetPools();
  const urls = [];
  const worker = createWorker({
    fetch: async (url, init) => {
      urls.push(url);
      if (url.startsWith('https://api.tavily.com')) {
        return jsonRes({ detail: { error: 'Quota exceeded' } }, 432);
      }
      if (url.startsWith('https://api.search.brave.com')) {
        assert.equal(init.headers['x-subscription-token'], 'brave-k1');
        return jsonRes({
          web: {
            results: [
              {
                title: 'Node.js Docs',
                url: 'https://nodejs.org/en/docs',
                description: 'Official Node.js docs',
                extra_snippets: ['Runtime details'],
                page_age: '2026-12-10T00:00:00Z',
              },
            ],
          },
        });
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const env = {
    PROXY_API_KEYS: 'p1',
    TAVILY_API_KEYS: 'tvly-exhausted',
    BRAVE_API_KEYS: 'brave-k1',
    ENABLE_TAVILY_KEYLESS: 'false',
  };

  const res = await worker.fetch(
    makeRequest('/search', {
      body: {
        query: 'streams',
        max_results: 3,
        time_range: 'week',
        include_domains: ['https://nodejs.org/api'],
      },
      headers: { authorization: 'Bearer p1' },
    }),
    env,
  );

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-search-provider'), 'brave');
  const data = await res.json();
  assert.equal(data.query, 'streams');
  assert.equal(data.results.length, 1);
  assert.equal(data.results[0].title, 'Node.js Docs');
  assert.equal(data.results[0].url, 'https://nodejs.org/en/docs');
  assert.match(data.results[0].content, /Official Node\.js docs Runtime details/);
  assert.equal(data.results[0].published_date, '2026-12-10T00:00:00Z');
  assert.match(urls[1], /freshness=pw/);
  assert.match(decodeURIComponent(urls[1]), /site:nodejs\.org/);
});

test('serper, exa, searxng, and tavily_keyless adapters return Tavily-compatible JSON', async () => {
  resetPools();
  const worker = createWorker({
    fetch: async (url, init) => {
      if (url.startsWith('https://google.serper.dev/news')) {
        const body = JSON.parse(init.body);
        assert.equal(body.tbs, 'qdr:d');
        return jsonRes({
          news: [{ title: 'Serper News', link: 'https://news.test/1', snippet: 'Breaking', date: '2 hours ago' }],
        });
      }
      if (url.startsWith('https://api.exa.ai/search')) {
        return jsonRes({
          results: [{ title: 'Exa Hit', url: 'https://exa.test/1', highlights: ['Key highlight'], score: 0.88, publishedDate: '2026-12-01' }],
        });
      }
      if (url.startsWith('https://searx.local/search')) {
        return jsonRes({
          results: [{ title: 'SearX Hit', url: 'https://sx.test/1', content: 'SearX snippet', publishedDate: '2026-12-12' }],
        });
      }
      if (url.startsWith('https://api.tavily.com/search')) {
        assert.equal(init.headers['x-tavily-access-mode'], 'keyless');
        return jsonRes({
          query: 'test',
          results: [{ title: 'Keyless Hit', url: 'https://kv.test/1', content: 'Edge keyless', score: 0.7 }],
        });
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const env = {
    PROXY_API_KEYS: 'p1',
    SERPER_API_KEYS: 'sk-1',
    EXA_API_KEYS: 'ek-1',
    SEARXNG_URLS: 'https://searx.local',
    ENABLE_TAVILY_KEYLESS: 'true',
  };

  for (const [provider, extraBody] of [
    ['serper', { topic: 'news', time_range: 'day' }],
    ['exa', { time_range: 'month' }],
    ['searxng', { time_range: 'week' }],
    ['tavily_keyless', {}],
  ]) {
    const res = await worker.fetch(
      makeRequest('/search', {
        body: { query: 'test', max_results: 4, ...extraBody },
        headers: { authorization: 'Bearer p1', 'x-search-provider': provider },
      }),
      env,
    );
    assert.equal(res.status, 200, `provider ${provider} failed`);
    assert.equal(res.headers.get('x-search-provider'), provider);
    const data = await res.json();
    assert.equal(data.results.length, 1);
    assert.ok(data.results[0].title);
    assert.ok(data.results[0].url);
    assert.ok(data.results[0].content);
  }
});

test('does not fail over on client 400 validation errors', async () => {
  resetPools();
  let calls = 0;
  const worker = createWorker({
    fetch: async () => {
      calls++;
      return jsonRes({ detail: { error: 'Invalid query parameter' } }, 400);
    },
  });

  const env = {
    PROXY_API_KEYS: 'p1',
    TAVILY_API_KEYS: 'tvly-1,tvly-2',
    BRAVE_API_KEYS: 'brave-1',
    ENABLE_TAVILY_KEYLESS: 'false',
  };

  const res = await worker.fetch(
    makeRequest('/search', { body: { query: 'bad' }, headers: { authorization: 'Bearer p1' } }),
    env,
  );
  assert.equal(res.status, 400);
  assert.equal(calls, 1);
});

test('/extract passes through to Tavily key pool', async () => {
  resetPools();
  const worker = createWorker({
    fetch: async (url, init) => {
      assert.equal(url, 'https://api.tavily.com/extract');
      assert.equal(init.headers.authorization, 'Bearer tvly-e1');
      return jsonRes({ results: [{ url: 'https://example.com', raw_content: 'hello' }] });
    },
  });

  const res = await worker.fetch(
    makeRequest('/extract', {
      body: { urls: ['https://example.com'] },
      headers: { authorization: 'Bearer p1' },
    }),
    { PROXY_API_KEYS: 'p1', TAVILY_API_KEYS: 'tvly-e1' },
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.results[0].raw_content, 'hello');
});

test('unauthenticated /health returns minimal ok without exposing provider counts', async () => {
  resetPools();
  const worker = createWorker();
  const res = await worker.fetch(
    makeRequest('/health', { method: 'GET' }),
    { PROXY_API_KEYS: 'p1', TAVILY_API_KEYS: 'tvly-1' },
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.deepEqual(data, { ok: true });
});

test('formats nested upstream error objects cleanly instead of [object Object]', async () => {
  resetPools();
  const worker = createWorker({
    fetch: async () => jsonRes({ detail: { error: { code: 'RATE_LIMIT', msg: 'Too many requests' } } }, 429),
  });

  const res = await worker.fetch(
    makeRequest('/search', { body: { query: 'test' }, headers: { authorization: 'Bearer p1' } }),
    { PROXY_API_KEYS: 'p1', ENABLE_TAVILY_KEYLESS: 'true' },
  );
  assert.equal(res.status, 429);
  const data = await res.json();
  assert.equal(data.detail.error.includes('[object Object]'), false);
  assert.match(data.detail.error, /RATE_LIMIT/);
});

