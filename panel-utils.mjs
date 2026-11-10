export { parseJson } from "./request-store.mjs";
import { parseJson } from "./request-store.mjs";

function serialize(value) {
  if (value === null || value === undefined || value === "") return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function normalize(value) {
  return String(value || "").trim().toLocaleLowerCase();
}

export function formatDuration(request) {
  if (request.status !== "pending" && request.duration == null) return "—";
  const duration = request.duration ?? Math.max(0, Date.now() - request.startedAt);
  if (duration < 1000) return `${Math.round(duration)} мс`;
  if (duration < 60000) return `${(duration / 1000).toFixed(duration < 10000 ? 2 : 1)} с`;
  return `${Math.floor(duration / 60000)} мин ${Math.round((duration % 60000) / 1000)} с`;
}

export function statusLabel(request) {
  if (request.rpc?.errors) return `RPC error (${request.rpc.errors}) · HTTP ${request.statusCode || "—"}`;
  if (request.status === "interrupted") return "прервано";
  if (request.status === "pending") return "выполняется";
  if (request.status === "canceled") return "canceled";
  if (request.statusCode) return String(request.statusCode);
  return request.status === "success" ? "успешно" : "ошибка";
}

export function buildSearchText(request) {
  return normalize([
    request.method,
    request.httpMethod,
    request.url,
    request.status,
    request.statusCode,
    request.error,
    request.responseError,
    request.rpc?.codes?.join(" "),
    serialize(request.requestBody),
    serialize(request.responseBody),
  ].join(" ").slice(0, 32768));
}

export function getServiceName(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

export function getDisplayUrl(url) {
  try {
    const parsedUrl = new URL(url);
    return `${parsedUrl.host}${parsedUrl.pathname}`;
  } catch {
    return url;
  }
}

export function makeElement(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

export function prettyValue(value) {
  if (typeof value === "string") {
    const parsed = parseJson(value);
    try { return parsed === null ? value : JSON.stringify(parsed, null, 2); } catch { return value; }
  }
  return JSON.stringify(value, null, 2);
}

function quoteShell(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export function buildCurl(request) {
  if (request.requestTruncated || request.requestHeadersTruncated) {
    throw new Error("Нельзя воспроизвести запрос: тело или заголовки усечены");
  }
  const parts = [`curl ${quoteShell(request.url)}`, `  -X ${quoteShell(request.httpMethod || "POST")}`];
  for (const header of request.requestHeaders || []) {
    parts.push(`  -H ${quoteShell(`${header.name}: ${header.value}`)}`);
  }
  if (request.requestBodyText) parts.push(`  --data-raw ${quoteShell(request.requestBodyText)}`);
  return parts.join(" \\\n");
}

export async function copyText(text, button) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.append(textarea);
    textarea.select();
    document.execCommand("copy");
    textarea.remove();
  }

  const originalText = button.copyOriginalText || button.textContent;
  button.copyOriginalText = originalText;
  clearTimeout(button.copyFeedbackTimer);
  button.textContent = "Скопировано";
  button.copyFeedbackTimer = setTimeout(() => {
    button.textContent = originalText;
    button.copyFeedbackTimer = null;
  }, 1200);
}

export function isErrorRequest(request) {
  return Boolean(request.rpc?.errors || ['error', 'canceled', 'interrupted'].includes(request.status));
}

export function matchesFilters(request, { status = 'all', slowMs = 1000 } = {}, now = Date.now()) {
  if (status === 'errors') return isErrorRequest(request);
  if (status === 'pending') return request.status === 'pending';
  if (status === 'slow') return (request.duration ?? (request.status === 'pending' ? now - request.startedAt : -1)) >= slowMs;
  return true;
}

export function batchCalls(request) {
  if (!Array.isArray(request.requestBody)) return [];
  const responses = Array.isArray(request.responseBody) ? request.responseBody : [request.responseBody];
  return request.requestBody.map((call) => {
    const notification = !call || !Object.hasOwn(call, 'id');
    const matches = notification ? [] : responses.filter(response => response && response.id === call.id);
    return { request: call, response: matches.length === 1 ? matches[0] : null,
      ambiguous: matches.length > 1, notification };
  });
}

const SECRET_NAMES = new Set(['authorization', 'proxyauthorization', 'cookie', 'setcookie',
  'xapikey', 'apikey', 'accesstoken', 'refreshtoken', 'idtoken', 'token', 'password', 'passwd',
  'secret', 'clientsecret', 'sessionid', 'csrftoken', 'xcsrftoken', 'xsrftoken', 'xxsrftoken', 'accesskey']);
const isSecret = key => {
  const name = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
  return SECRET_NAMES.has(name) || name.endsWith('accesskey');
};

function redactValue(value, depth = 0) {
  if (depth > 50) return '[OMITTED]';
  if (Array.isArray(value)) return value.map(item => redactValue(item, depth + 1));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, isSecret(key) ? '[REDACTED]' : redactValue(item, depth + 1)]));
}

function redactUrl(value) {
  if (!value) return value;
  try {
    const url = new URL(value);
    if (url.username) url.username = '[REDACTED]';
    if (url.password) url.password = '[REDACTED]';
    for (const key of [...url.searchParams.keys()]) if (isSecret(key)) url.searchParams.set(key, '[REDACTED]');
    if (url.hash) url.hash = '';
    return url.href;
  } catch { return '[OMITTED URL]'; }
}

export function exportRequests(requests, { redact = true, now = new Date() } = {}) {
  const exported = requests.map(request => {
    if (!redact) return structuredClone(request);
    const result = redactValue(request);
    result.url = redactUrl(request.url);
    result.finalUrl = redactUrl(request.finalUrl);
    for (const side of ['request', 'response']) {
      result[`${side}Headers`] = (request[`${side}Headers`] || []).map(header => ({
        name: header.name, value: isSecret(header.name) ? '[REDACTED]' : header.value,
      }));
      const body = request[`${side}Body`];
      const safeBody = body && typeof body === 'object' ? redactValue(body)
        : body == null || body === '' ? body : '[OMITTED: unstructured body]';
      result[`${side}Body`] = safeBody;
      result[`${side}BodyText`] = safeBody == null ? '' : typeof safeBody === 'string' ? safeBody : JSON.stringify(safeBody);
    }
    return result;
  });
  return JSON.stringify({ version: 1, exportedAt: now.toISOString(), redacted: redact, requests: exported }, null, 2);
}
