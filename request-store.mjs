export const MAX_BODY_BYTES = 128 * 1024;
export const MAX_REQUESTS = 1000;
export const MAX_STORE_BYTES = 2 * 1024 * 1024;
const encoder = new TextEncoder();

export function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

export function limitText(value, maxBytes = MAX_BODY_BYTES) {
  const text = String(value ?? "");
  // Bound the temporary allocation as well as the retained string.
  const bytes = encoder.encode(text.slice(0, maxBytes));
  const truncated = text.length > maxBytes || bytes.length > maxBytes;
  return {
    text: truncated ? new TextDecoder().decode(bytes.subarray(0, maxBytes), { stream: true }) : text,
    truncated,
  };
}

export function limitHeaders(headers = []) {
  let remaining = 16 * 1024;
  let truncated = false;
  const result = [];
  for (const header of headers) {
    const name = limitText(header.name, Math.min(remaining, 256));
    remaining -= encoder.encode(name.text).length;
    const value = limitText(header.value ?? "", Math.max(0, remaining));
    remaining -= encoder.encode(value.text).length;
    result.push({ name: name.text, value: value.text });
    truncated ||= name.truncated || value.truncated;
    if (remaining <= 0 || result.length >= 200) {
      truncated ||= result.length < headers.length;
      break;
    }
  }
  return { headers: result, truncated };
}

export function rpcSummary(body) {
  const values = Array.isArray(body) ? body : [body];
  const summary = { success: 0, errors: 0, codes: [] };
  for (const value of values) {
    if (!value || value.jsonrpc !== "2.0") continue;
    if (value.error && typeof value.error === "object") {
      summary.errors++;
      if (value.error.code !== undefined) summary.codes.push(value.error.code);
    } else if (Object.hasOwn(value, "result")) summary.success++;
  }
  return summary;
}

export function requestIdentity(request) {
  return JSON.stringify([request.id, request.startedAt, request.url, request.httpMethod]);
}

function boundedParse(text) {
  const parsed = parseJson(text);
  const queue = [[parsed, 0]];
  let nodes = 0;
  while (queue.length) {
    const [value, depth] = queue.pop();
    if (++nodes > 20000 || depth > 64) return text;
    if (value && typeof value === "object") {
      for (const child of Object.values(value)) queue.push([child, depth + 1]);
    }
  }
  return parsed ?? text;
}

export function boundedRequest(incoming, previous) {
  const same = previous && requestIdentity(previous) === requestIdentity({ ...previous, ...incoming });
  const result = { ...previous, ...incoming };
  if (same && previous.responseCaptured && !incoming.responseCaptured && incoming.responseBody == null) {
    for (const key of ["responseBody", "responseBodyText", "responseCaptured", "responseTruncated", "responseError"]) {
      result[key] = previous[key];
    }
  }
  for (const side of ["request", "response"]) {
    const field = `${side}Body`;
    const textField = `${field}Text`;
    const headers = limitHeaders(result[`${side}Headers`]);
    result[`${side}Headers`] = headers.headers;
    result[`${side}HeadersTruncated`] = Boolean(result[`${side}HeadersTruncated`] || headers.truncated);
    if (result[field] == null && result[textField] == null) continue;
    const bodyChanged = Object.hasOwn(incoming, field) && incoming[field] != null && incoming[field] !== previous?.[field];
    const raw = (bodyChanged && !Object.hasOwn(incoming, textField) ? undefined : result[textField])
      ?? (typeof result[field] === "string" ? result[field] : JSON.stringify(result[field]));
    const limited = limitText(raw);
    result[textField] = limited.text;
    result[`${side}Truncated`] = Boolean(result[`${side}Truncated`] || limited.truncated);
    // Keep the original parsed object on lifecycle-only updates.
    if (!same || limited.text !== previous[textField] || limited.truncated) {
      result[field] = result[`${side}Truncated`] ? limited.text : boundedParse(limited.text);
    } else result[field] = previous[field];

  }
  result.rpc = rpcSummary(result.responseBody);
  return result;
}

// This budget measures UTF-8 serialized data, not the JavaScript heap size.
export class RequestStore {
  constructor({ maxBytes = MAX_STORE_BYTES, maxRequests = MAX_REQUESTS } = {}) {
    this.requests = new Map();
    this.sizes = new Map();
    this.bytes = 0;
    this.maxBytes = maxBytes;
    this.maxRequests = maxRequests;
  }

  upsert(incoming) {
    const previous = this.requests.get(incoming.id);
    const request = boundedRequest(incoming, previous);
    this.bytes -= this.sizes.get(request.id) || 0;
    const size = encoder.encode(JSON.stringify(request)).length;
    this.requests.set(request.id, request);
    this.sizes.set(request.id, size);
    this.bytes += size;
    const removed = [];
    while (this.requests.size > this.maxRequests || this.bytes > this.maxBytes) {
      const id = this.requests.keys().next().value;
      removed.push(id);
      this.delete(id);
    }
    return { request, isNew: !previous, removed };
  }

  delete(id) {
    this.bytes -= this.sizes.get(id) || 0;
    this.sizes.delete(id);
    return this.requests.delete(id);
  }

  clear() {
    this.requests.clear();
    this.sizes.clear();
    this.bytes = 0;
  }
}
