# tavily-search-proxy

A lightweight, zero-dependency Cloudflare Worker gateway that exposes the standard **Tavily Search API** (`POST /search`, `POST /extract`) with:

- **Multi-key rotation & automatic cooldown failover** across multiple API keys per provider (`432` quota exhaustion, `429` rate limits with `Retry-After` awareness, `401/403`, and `5xx`/timeouts).
- **Pluggable multi-provider fallback** — normalize results from **Tavily**, **Brave Search**, **Serper (Google)**, **Exa**, **SearXNG**, and **Tavily Keyless** into the standard Tavily JSON schema so downstream clients never need code changes when adding or switching search backends.
- **Zero-trust client auth** — constant-time token verification via `PROXY_API_KEYS` (supports both `Authorization: Bearer <token>` and JSON body `api_key`).

## Architecture

```text
Client (Tavily protocol)
  │  POST /search  (Authorization: Bearer <PROXY_API_KEY>)
  ▼
Cloudflare Worker (tavily-search-proxy)
  ├── Key Pool & Cooldown Router (round-robin + automatic failover)
  ├── tavily          (TAVILY_API_KEYS, native pass-through + /extract)
  ├── brave           (BRAVE_API_KEYS  -> normalized to Tavily schema)
  ├── serper          (SERPER_API_KEYS -> normalized to Tavily schema)
  ├── exa             (EXA_API_KEYS    -> normalized to Tavily schema)
  ├── searxng         (SEARXNG_URLS    -> normalized to Tavily schema)
  └── tavily_keyless  (optional edge keyless fallback)
```

## Quick Start

### 1. Run tests locally

```bash
npm test
```

### 2. Deploy to Cloudflare Workers

```bash
npx wrangler login
npx wrangler deploy
```

### 3. Configure secrets

Set a strong client access token for the proxy itself:

```bash
npx wrangler secret put PROXY_API_KEYS
# Example: a long random string, or comma-separated tokens for multiple clients
```

Add one or more upstream search provider keys (comma- or newline-separated for automatic rotation):

```bash
# Multi-key Tavily pool
npx wrangler secret put TAVILY_API_KEYS
# Example: tvly-key-1,tvly-key-2,tvly-key-3

# Optional fallback providers (add anytime without changing clients)
npx wrangler secret put BRAVE_API_KEYS
npx wrangler secret put SERPER_API_KEYS
npx wrangler secret put EXA_API_KEYS
npx wrangler secret put SEARXNG_URLS
```

## Usage

Point any Tavily-compatible client's `baseURL` to your Worker URL and pass one of your `PROXY_API_KEYS` as the Bearer token (or `api_key` in the JSON body):

```bash
curl -sS https://<your-worker>.workers.dev/search \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <YOUR_PROXY_API_KEY>" \
  -d '{
    "query": "Cloudflare Workers latest features",
    "max_results": 5,
    "time_range": "month",
    "include_domains": ["cloudflare.com"]
  }'
```

The response follows Tavily's standard schema and includes an `X-Search-Provider` header indicating which upstream served the request:

```json
{
  "query": "Cloudflare Workers latest features",
  "results": [
    {
      "title": "...",
      "url": "https://...",
      "content": "...",
      "score": 0.95,
      "published_date": "..."
    }
  ],
  "response_time": 0.312
}
```

### Endpoints

| Endpoint | Method | Description |
|---|---|---|
| `/` | `GET` | Basic service metadata |
| `/health` | `GET` | Returns `{ "ok": true }`; with valid `Authorization: Bearer` returns per-provider pool counts (never exposes keys) |
| `/search` (or `/v1/search`) | `POST` | Tavily-compatible web search with multi-key rotation & provider failover |
| `/extract` (or `/v1/extract`) | `POST` | Pass-through to Tavily `/extract` using `TAVILY_API_KEYS` |

### Optional Request Header

- `X-Search-Provider`: Force a specific provider or ordered subset for debugging (e.g., `brave` or `tavily,serper`).

## Configuration Reference

| Variable | Type | Default | Description |
|---|---|---|---|
| `PROXY_API_KEYS` | Secret | *(required)* | Comma/newline-separated client tokens accepted by the proxy |
| `TAVILY_API_KEYS` | Secret | — | Comma/newline-separated Tavily API keys |
| `BRAVE_API_KEYS` | Secret | — | Comma/newline-separated Brave Search API keys |
| `SERPER_API_KEYS` | Secret | — | Comma/newline-separated Serper.dev API keys |
| `EXA_API_KEYS` | Secret | — | Comma/newline-separated Exa API keys |
| `SEARXNG_URLS` | Secret | — | Comma/newline-separated SearXNG base URLs (JSON format enabled) |
| `SEARXNG_AUTH_HEADER` | Secret | — | Optional `Authorization` header sent to private SearXNG instances |
| `PROVIDER_ORDER` | Var | `tavily,brave,serper,exa,searxng,tavily_keyless` | Failover order across enabled providers |
| `ENABLE_TAVILY_KEYLESS` | Var | `true` | Enable Tavily keyless fallback when no keys are configured or all keys are cooling |
| `RATE_LIMIT_COOLDOWN_SEC` | Var | `60` | Default cooldown (seconds) after HTTP `429` (honors `Retry-After` when present) |
| `QUOTA_COOLDOWN_SEC` | Var | `21600` | Cooldown (seconds) after HTTP `432` / `401` / `402` / `403` |
| `ERROR_COOLDOWN_SEC` | Var | `30` | Cooldown (seconds) after `5xx` or network timeout |
| `UPSTREAM_TIMEOUT_MS` | Var | `15000` | Per-upstream-attempt timeout in milliseconds |
| `ALLOW_PUBLIC_ACCESS` | Var | `false` | Set `"true"` only if you intentionally allow unauthenticated requests |

## Adding a New Search Provider

1. Create `src/providers/<name>.js` exporting `{ name, isEnabled(env), getHealth(env, now), search(req, env, ctx) }`.
2. Reuse `selectCandidates`, `markSuccess`, `markFailure` from `src/pool.js` and `normalizeResults`, `buildTavilyResponse` from `src/normalize.js`.
3. Register the provider in `src/providers/index.js` and include its name in `PROVIDER_ORDER`.

## License

MIT
