// Generic in-memory multi-key / multi-endpoint rotation and cooldown pool.
// Works across all upstream providers without coupling to any specific vendor.

const poolStates = new Map();

export function parseList(raw) {
  if (!raw) return [];
  const seen = new Set();
  const out = [];
  for (const part of String(raw).split(/[\n,;]+/)) {
    const item = part.trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function getPoolState(name) {
  let state = poolStates.get(name);
  if (!state) {
    state = {
      cursor: 0,
      entries: new Map(), // key -> { cooldownUntil, lastStatus, lastReason }
    };
    poolStates.set(name, state);
  }
  return state;
}

export function resetPools() {
  poolStates.clear();
}

export function parseRetryAfterMs(headerValue, fallbackMs, now = Date.now()) {
  if (!headerValue) return fallbackMs;
  const trimmed = String(headerValue).trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.max(seconds * 1000, 1000), 24 * 3600 * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(Math.max(dateMs - now, 1000), 24 * 3600 * 1000);
  }
  return fallbackMs;
}

export function getCooldownConfig(env = {}) {
  const toMs = (val, defSec) => {
    const n = Number(val);
    return (Number.isFinite(n) && n >= 0 ? n : defSec) * 1000;
  };
  return {
    rateLimitMs: toMs(env.RATE_LIMIT_COOLDOWN_SEC, 60),
    quotaMs: toMs(env.QUOTA_COOLDOWN_SEC, 21600),
    errorMs: toMs(env.ERROR_COOLDOWN_SEC, 30),
  };
}

/**
 * Returns active (non-cooling) items in round-robin order starting from the next cursor.
 * Advances the cursor so concurrent/consecutive requests spread evenly across keys.
 */
export function selectCandidates(poolName, items, now = Date.now()) {
  if (!items.length) return { active: [], earliestCooling: null };
  const state = getPoolState(poolName);
  const start = state.cursor % items.length;
  state.cursor = (state.cursor + 1) % items.length;

  const active = [];
  let earliestCooling = null;
  let earliestUntil = Infinity;

  for (let i = 0; i < items.length; i++) {
    const item = items[(start + i) % items.length];
    const meta = state.entries.get(item);
    if (!meta || meta.cooldownUntil <= now) {
      active.push(item);
    } else if (meta.cooldownUntil < earliestUntil) {
      earliestUntil = meta.cooldownUntil;
      earliestCooling = item;
    }
  }

  return { active, earliestCooling };
}

export function markSuccess(poolName, item) {
  const state = getPoolState(poolName);
  state.entries.delete(item);
}

/**
 * Classifies an upstream failure and puts the failing slot into cooldown when appropriate.
 * Returns { failover: boolean, cooldownMs: number }.
 */
export function markFailure(poolName, item, { status = 0, retryAfter = null, reason = '' }, env = {}, now = Date.now()) {
  // Client/request validation errors should not penalize keys or trigger failover.
  if (status === 400 || status === 404 || status === 422) {
    return { failover: false, cooldownMs: 0 };
  }

  const cfg = getCooldownConfig(env);
  let cooldownMs = cfg.errorMs;

  if (status === 432 || status === 401 || status === 403 || status === 402) {
    cooldownMs = cfg.quotaMs;
  } else if (status === 429) {
    cooldownMs = parseRetryAfterMs(retryAfter, cfg.rateLimitMs, now);
  }

  const state = getPoolState(poolName);
  state.entries.set(item, {
    cooldownUntil: now + cooldownMs,
    lastStatus: status,
    lastReason: String(reason || '').slice(0, 160),
  });

  return { failover: true, cooldownMs };
}

export function getPoolStats(poolName, items, now = Date.now()) {
  const state = getPoolState(poolName);
  let cooling = 0;
  for (const item of items) {
    const meta = state.entries.get(item);
    if (meta && meta.cooldownUntil > now) cooling++;
  }
  return {
    configured: items.length,
    available: items.length - cooling,
    cooling,
  };
}
