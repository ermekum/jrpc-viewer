import { MAX_BODY_BYTES, limitText, parseJson, requestIdentity } from "./request-store.mjs";

export const MATCH_WINDOW_MS = 1000;
export const PENDING_ENTRY_TTL_MS = 30000;
export const MAX_PENDING_ENTRIES = 100;
export const MAX_ACTIVE_READS = 8;
const MAX_KEY_BYTES = 512 * 1024;

function entryKey(entry) {
  return JSON.stringify([entry.request?.url, entry.request?.method, entry.startedDateTime,
    limitText(entry.request?.postData?.text).text, transportId(entry.request?.headers)]);
}

function transportId(headers = []) {
  const values = headers.filter(header => header.name?.toLowerCase() === 'x-request-id');
  const value = values.length === 1 ? values[0].value?.trim() : '';
  return value && value.length <= 1024 ? value : '';
}

function hasRpcIdentity(text) {
  const parsed = parseJson(text);
  const calls = Array.isArray(parsed) ? parsed : [parsed];
  const ids = new Set();
  for (const call of calls) {
    if (!call || call.jsonrpc !== '2.0' || typeof call.method !== 'string') return false;
    if (!Object.hasOwn(call, 'id')) continue;
    if (typeof call.id !== 'string' && (typeof call.id !== 'number' || !Number.isFinite(call.id))) return false;
    const key = JSON.stringify(call.id);
    if (ids.has(key)) return false;
    ids.add(key);
  }
  return ids.size > 0;
}

function matchCandidates(entry, requests) {
  const startedAt = Date.parse(entry.startedDateTime);
  if (!Number.isFinite(startedAt) || !entry.request?.method || !entry.request?.url) return [];
  const body = entry.request.postData?.text || "";
  const entryId = transportId(entry.request.headers);
  const candidates = [];
  for (const request of requests.values()) {
    const endpoints = [{ url: request.url, method: request.httpMethod, startedAt: request.startedAt }];
    if (request.finalUrl) endpoints.push({ url: request.finalUrl, method: request.currentHttpMethod, startedAt: request.hopStartedAt });
    let distance = Infinity;
    for (const endpoint of endpoints) {
      if (endpoint.url !== entry.request.url || endpoint.method !== entry.request.method) continue;
      distance = Math.min(distance, Math.abs(endpoint.startedAt - startedAt));
    }
    if (!Number.isFinite(distance)) continue;
    // The stored headers belong to the original request, not its redirect hop.
    const requestId = request.finalUrl || request.requestHeadersTruncated ? '' : transportId(request.requestHeaders);
    // A truncated prefix cannot establish that two available bodies are equal.
    const bodyMatches = !body || (!request.requestTruncated && request.requestBodyText === body);
    candidates.push({ request, distance, bodyMatches,
      transportMatches: Boolean(entryId && requestId && entryId === requestId),
      transportConflicts: Boolean(entryId && requestId && entryId !== requestId) });
  }
  return candidates;
}

export function findRequestForEntry(entry, requests, reserved = new Set()) {
  const candidates = matchCandidates(entry, requests).filter(candidate => candidate.bodyMatches && !candidate.transportConflicts);
  const transportMatches = candidates.filter(candidate => candidate.transportMatches);
  let match;
  // webRequest and HAR clocks need not agree. A unique identity takes precedence
  // over timing, but never over HTTP method, URL or a conflicting available body.
  if (transportMatches.length === 1) match = transportMatches[0];
  else if (candidates.length === 1 && hasRpcIdentity(entry.request?.postData?.text)) match = candidates[0];
  else {
    const nearby = (transportMatches.length ? transportMatches : candidates)
      .filter(candidate => candidate.distance <= MATCH_WINDOW_MS)
      .sort((a, b) => a.distance - b.distance);
    if (nearby.length && nearby[0].distance !== nearby[1]?.distance) match = nearby[0];
  }
  // Include consumed/reserved records in selection so a repeated delivery cannot
  // fall through to the next parallel request merely because the best one is busy.
  const request = match?.request;
  return request && !request.responseCaptured && !reserved.has(requestIdentity(request)) ? request : null;
}

export function decodeContent(content, encoding = "") {
  if (content && typeof content === "object") {
    encoding = content.encoding || "";
    content = content.content;
  }
  if (encoding && encoding !== "base64") throw new Error(`Неизвестная кодировка ответа: ${encoding}`);
  if (encoding === "base64") {
    const encoded = String(content || "");
    const maxEncoded = Math.ceil(MAX_BODY_BYTES / 3) * 4;
    const binary = atob(encoded.slice(0, maxEncoded));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return {
      text: new TextDecoder().decode(bytes.subarray(0, MAX_BODY_BYTES), { stream: bytes.length > MAX_BODY_BYTES || encoded.length > maxEncoded }),
      truncated: bytes.length > MAX_BODY_BYTES || encoded.length > maxEncoded,
    };
  }
  return limitText(content);
}

export class ResponseMatcher {
  constructor({ requests, onResponse, onError, now = Date.now, setTimeout: later = globalThis.setTimeout,
    clearTimeout: cancel = globalThis.clearTimeout, lastError = () => null, onReadStart = () => {} }) {
    Object.assign(this, { requests, onResponse, onError, now, lastError, onReadStart });
    // Window timer APIs cannot be called with the matcher as their receiver.
    // Wrap injected functions too: the panel passes the browser's native timers.
    this.later = (callback, delay) => later(callback, delay);
    this.cancel = timer => cancel(timer);
    this.pending = new Map();
    this.pendingBytes = 0;
    this.completedBytes = 0;
    this.active = new Map();
    this.reserved = new Set();
    this.completed = new Set();
    this.generation = 0;
    this.ignoreBefore = -Infinity;
  }

  add(entry) {
    const time = Date.parse(entry.startedDateTime);
    if (!Number.isFinite(time) || time < this.ignoreBefore || !entry.request?.method || typeof entry.getContent !== "function") return;
    if (limitText(entry.request.postData?.text).truncated) return;
    if (entry.response?.redirectURL || (entry.response?.status >= 300 && entry.response.status < 400 && entry.response.status !== 304)) return;
    const key = entryKey(entry);
    if (this.completed.has(key) || this.pending.has(key) || this.active.has(key)) return;
    this.pending.set(key, { entry, addedAt: this.now() });
    this.pendingBytes += key.length * 2;
    while (this.pending.size > MAX_PENDING_ENTRIES || this.pendingBytes > MAX_KEY_BYTES) this.removePending(this.pending.keys().next().value);
    this.retry();
  }

  removePending(key) {
    if (this.pending.delete(key)) this.pendingBytes -= key.length * 2;
  }

  diagnose(request) {
    if (request.responseCaptured) return { state: 'captured' };
    if (this.reserved.has(requestIdentity(request))) {
      const read = [...this.active.values()].find(item => item.identity === requestIdentity(request));
      return read ? { state: 'reading', elapsedMs: Math.max(0, this.now() - read.startedAt), timeoutMs: 5000 }
        : { state: 'stalled' };
    }
    const candidates = [];
    const requests = new Map([[request.id, request]]);
    for (const { entry } of this.pending.values()) candidates.push(...matchCandidates(entry, requests));
    const compatible = candidates.filter(candidate => candidate.bodyMatches && !candidate.transportConflicts);
    return { state: 'unmatched', sameEndpointEntries: candidates.length, compatibleEntries: compatible.length,
      closestStartDeltaMs: candidates.length ? Math.min(...candidates.map(candidate => candidate.distance)) : null };
  }

  retry() {
    for (const [key, { entry, addedAt }] of this.pending) {
      if (this.now() - addedAt > PENDING_ENTRY_TTL_MS) { this.removePending(key); continue; }
      if (this.active.size >= MAX_ACTIVE_READS) continue;
      const request = findRequestForEntry(entry, this.requests, this.reserved);
      if (!request) continue;
      this.removePending(key);
      this.read(key, entry, request);
    }
  }

  read(key, entry, request) {
    const identity = requestIdentity(request);
    const generation = this.generation;
    this.reserved.add(identity);
    let finished = false;
    const done = (content, encoding, error) => {
      if (finished || generation !== this.generation) return;
      finished = true;
      const read = this.active.get(key);
      if (read) this.cancel(read.timer);
      this.active.delete(key);
      this.reserved.delete(identity);
      const current = this.requests.get(request.id);
      if (!current || requestIdentity(current) !== identity) { this.retry(); return; }
      try {
        if (error) throw new Error(error);
        const decoded = decodeContent(content, encoding);
        this.completed.add(key);
        this.completedBytes += key.length * 2;
        while (this.completed.size > 2000 || this.completedBytes > MAX_KEY_BYTES) {
          const oldest = this.completed.values().next().value;
          this.completed.delete(oldest);
          this.completedBytes -= oldest.length * 2;
        }
        this.onResponse(current, entry, decoded);
      } catch (failure) { this.onError(current, failure.message); }
      this.retry();
    };
    try {
      const timer = this.later(() => done(null, "", "Не удалось получить тело ответа за 5 секунд"), 5000);
      this.active.set(key, { timer, identity, startedAt: this.now() });
      this.onReadStart(request);
      const result = entry.getContent((content, encoding) => done(content, encoding, this.lastError()));
      if (result?.then) result.then((content) => done(content)).catch((error) => done(null, "", error.message));
    } catch (error) { done(null, "", error.message); }
  }

  clear(ignoreBefore = -Infinity) {
    this.generation++;
    for (const read of this.active.values()) this.cancel(read.timer);
    this.active.clear();
    this.pending.clear();
    this.pendingBytes = this.completedBytes = 0;
    this.reserved.clear();
    this.completed.clear();
    this.ignoreBefore = ignoreBefore;
  }
}
