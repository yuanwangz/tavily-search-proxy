// Request validation & Tavily-compatible response normalization helpers.

const TIME_RANGE_MAP = {
  d: 'day',
  day: 'day',
  w: 'week',
  week: 'week',
  m: 'month',
  month: 'month',
  y: 'year',
  year: 'year',
};

export function normalizeDomain(domain) {
  return String(domain || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .toLowerCase();
}

export function normalizeDomainList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const d = normalizeDomain(raw);
    if (!d || seen.has(d)) continue;
    seen.add(d);
    out.push(d);
  }
  return out;
}

export function normalizeTimeRange(timeRange, days) {
  if (timeRange) {
    const key = String(timeRange).trim().toLowerCase();
    if (TIME_RANGE_MAP[key]) return TIME_RANGE_MAP[key];
  }
  const d = Number(days);
  if (Number.isFinite(d) && d > 0) {
    if (d <= 1) return 'day';
    if (d <= 7) return 'week';
    if (d <= 31) return 'month';
    return 'year';
  }
  return '';
}

export function normalizeSearchRequest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'Request body must be a JSON object.' };
  }
  const query = typeof raw.query === 'string' ? raw.query.trim() : '';
  if (!query) {
    return { error: 'Missing required field: query.' };
  }

  const parsedMax = Number(raw.max_results);
  const maxResults = Number.isFinite(parsedMax)
    ? Math.max(1, Math.min(20, Math.floor(parsedMax)))
    : 8;

  const timeRange = normalizeTimeRange(raw.time_range, raw.days);
  const includeDomains = normalizeDomainList(raw.include_domains);
  const excludeDomains = normalizeDomainList(raw.exclude_domains);
  const topic = typeof raw.topic === 'string' ? raw.topic.trim().toLowerCase() : 'general';

  // Preserve full Tavily payload minus client api_key for native Tavily pass-through.
  const passthrough = { ...raw, query, max_results: maxResults };
  delete passthrough.api_key;
  if (includeDomains.length) passthrough.include_domains = includeDomains;
  if (excludeDomains.length) passthrough.exclude_domains = excludeDomains;
  if (timeRange && raw.time_range) passthrough.time_range = timeRange;

  return {
    value: {
      query,
      maxResults,
      timeRange,
      days: Number.isFinite(Number(raw.days)) && Number(raw.days) > 0 ? Math.floor(Number(raw.days)) : null,
      includeDomains,
      excludeDomains,
      topic: topic || 'general',
      passthrough,
    },
  };
}

export function buildScopedQuery(query, includeDomains = [], excludeDomains = []) {
  const parts = [query];
  if (includeDomains.length === 1) {
    parts.push(`site:${includeDomains[0]}`);
  } else if (includeDomains.length > 1) {
    parts.push(`(${includeDomains.map((d) => `site:${d}`).join(' OR ')})`);
  }
  for (const d of excludeDomains) {
    parts.push(`-site:${d}`);
  }
  return parts.join(' ').trim();
}

export function timeRangeToIsoStart(timeRange, now = Date.now()) {
  const dayMs = 24 * 3600 * 1000;
  const offsets = {
    day: dayMs,
    week: 7 * dayMs,
    month: 30 * dayMs,
    year: 365 * dayMs,
  };
  const offset = offsets[timeRange];
  if (!offset) return '';
  return new Date(now - offset).toISOString();
}

export function normalizeResults(items, maxResults = 8) {
  if (!Array.isArray(items)) return [];
  const out = [];
  for (const item of items) {
    if (out.length >= maxResults) break;
    if (!item || typeof item !== 'object') continue;
    const url = String(item.url || '').trim();
    const title = String(item.title || '').trim();
    const content = String(item.content || '').trim();
    if (!url && !title && !content) continue;
    const score = Number.isFinite(Number(item.score))
      ? Number(item.score)
      : Number(Math.max(0.1, 1 - out.length * 0.05).toFixed(3));
    const entry = { title, url, content, score };
    if (item.published_date) {
      entry.published_date = String(item.published_date).trim();
    }
    out.push(entry);
  }
  return out;
}

export function buildTavilyResponse({ query, results, answer = null, responseTimeSec = 0 }) {
  const payload = {
    query,
    results,
    response_time: Number(Math.max(0, responseTimeSec).toFixed(3)),
  };
  if (answer) payload.answer = answer;
  return payload;
}

export function getTimeoutMs(env = {}) {
  const n = Number(env.UPSTREAM_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 1000 ? Math.min(n, 60000) : 15000;
}

export function extractErrorMessage(json, text, status) {
  const candidates = [
    json?.detail?.error,
    json?.detail,
    json?.error?.detail,
    json?.error?.message,
    json?.error,
    json?.message,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim().slice(0, 300);
  }
  for (const c of candidates) {
    if (c && typeof c === 'object') {
      try {
        return JSON.stringify(c).slice(0, 300);
      } catch {
        // ignore
      }
    }
  }
  const raw = String(text || '').trim();
  return raw ? raw.slice(0, 300) : `HTTP ${status}`;
}

export async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}
