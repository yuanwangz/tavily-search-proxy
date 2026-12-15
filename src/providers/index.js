// Pluggable provider registry.
// To add a new search backend, implement { name, isEnabled(env), getHealth(env, now), search(req, env, ctx) }
// and register it in PROVIDERS below.

import { parseList } from '../pool.js';
import { tavilyProvider, tavilyKeylessProvider } from './tavily.js';
import { braveProvider } from './brave.js';
import { serperProvider } from './serper.js';
import { exaProvider } from './exa.js';
import { searxngProvider } from './searxng.js';

export const DEFAULT_PROVIDER_ORDER = [
  'tavily',
  'brave',
  'serper',
  'exa',
  'searxng',
  'tavily_keyless',
];

export const PROVIDERS = {
  tavily: tavilyProvider,
  brave: braveProvider,
  serper: serperProvider,
  exa: exaProvider,
  searxng: searxngProvider,
  tavily_keyless: tavilyKeylessProvider,
};

export function resolveProviderOrder(env = {}, requestedHeader = '') {
  const names = requestedHeader
    ? parseList(requestedHeader)
    : parseList(env.PROVIDER_ORDER).length
      ? parseList(env.PROVIDER_ORDER)
      : DEFAULT_PROVIDER_ORDER;

  const out = [];
  for (const raw of names) {
    const key = raw.toLowerCase();
    const provider = PROVIDERS[key];
    if (provider && provider.isEnabled(env)) {
      out.push(provider);
    }
  }
  return out;
}

export function getAllProviderHealth(env = {}, now = Date.now()) {
  const order = parseList(env.PROVIDER_ORDER).length
    ? parseList(env.PROVIDER_ORDER).map((s) => s.toLowerCase())
    : DEFAULT_PROVIDER_ORDER;

  const summary = {};
  for (const name of Object.keys(PROVIDERS)) {
    const provider = PROVIDERS[name];
    summary[name] = {
      enabled: provider.isEnabled(env),
      in_order: order.includes(name),
      ...provider.getHealth(env, now),
    };
  }
  return summary;
}
