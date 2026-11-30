import { requestUrl } from 'obsidian';
import type { HttpClient } from '../types';
import { lowerCaseHeaders, networkError, TIMEOUT_PREFIX, withTimeout } from './httpHelpers';

/**
 * HttpClient over Obsidian's requestUrl. Used instead of fetch: the gateway serves no CORS
 * headers and mobile needs native HTTP. Non-2xx responses are returned, not thrown.
 */
export function obsidianHttpClient(): HttpClient {
  return async (req) => {
    let res;
    try {
      const call = requestUrl({
        url: req.url,
        method: req.method,
        headers: req.headers,
        body: req.body,
        throw: false,
      });
      res = await withTimeout(call, req.timeoutMs, req.url);
    } catch (e) {
      if (e instanceof Error && e.message.startsWith(TIMEOUT_PREFIX)) throw e;
      throw networkError(req.url, e);
    }
    return { status: res.status, headers: lowerCaseHeaders(res.headers), text: res.text };
  };
}
