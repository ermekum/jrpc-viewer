import { MAX_BODY_BYTES, RequestStore, limitText, parseJson } from './request-store.mjs';

const STORAGE_KEY = 'jrpc-viewer-session-v1';
const MAX_REQUESTS_PER_TAB = 1000;

export function decodeRequestBody(body) {
  if (!body) return { text: '', truncated: false };
  if (body.raw) {
    const decoder = new TextDecoder();
    let remaining = MAX_BODY_BYTES;
    let text = '';
    let truncated = false;
    for (const part of body.raw) {
      if (!part.bytes) continue;
      const bytes = new Uint8Array(part.bytes);
      text += decoder.decode(bytes.subarray(0, remaining), { stream: true });
      truncated ||= bytes.length > remaining;
      remaining = Math.max(0, remaining - bytes.length);
    }
    if (!truncated) text += decoder.decode();
    return { text, truncated };
  }
  if (body.formData) {
    return limitText(new URLSearchParams(Object.entries(body.formData).flatMap(([key, values]) =>
      values.map(value => [key, value]))).toString());
  }
  return { text: '', truncated: false };
}

export function createBackground(chrome, { setTimeout: later = globalThis.setTimeout,
  clearTimeout: cancel = globalThis.clearTimeout } = {}) {
  const store = new RequestStore();
  const subscribers = new Map();
  const removers = [];
  let persistTimer;
  let writeChain = Promise.resolve();
  let disposed = false;
  let storageWarning = '';

  function notify(tabId, message) {
    for (const port of subscribers.get(tabId) || []) {
      try { port.postMessage(message); } catch { /* Port may have disconnected. */ }
    }
  }
  function reportStorageError(error) {
    storageWarning = `История не сохранена: ${error.message || error}`;
    for (const tabId of subscribers.keys()) notify(tabId, { type: 'storage-warning', message: storageWarning });
  }
  function flush() {
    cancel(persistTimer);
    persistTimer = null;
    const snapshot = { version: 1, requests: [...store.requests.values()] };
    writeChain = writeChain.then(() => chrome.storage.session.set({ [STORAGE_KEY]: snapshot }))
      .then(() => {
        if (storageWarning) {
          storageWarning = '';
          for (const tabId of subscribers.keys()) notify(tabId, { type: 'storage-warning', message: '' });
        }
      }).catch(reportStorageError);
    return writeChain;
  }
  function persist() {
    if (disposed || persistTimer) return;
    persistTimer = later(flush, 200);
  }
  function remove(id) {
    const request = store.requests.get(id);
    if (!request) return;
    store.delete(id);
    notify(request.tabId, { type: 'request-remove', requestId: id });
  }
  function save(incoming) {
    const oldTabs = new Map([...store.requests].map(([id, request]) => [id, request.tabId]));
    const { request, removed } = store.upsert(incoming);
    for (const id of removed) notify(oldTabs.get(id) ?? request.tabId, { type: 'request-remove', requestId: id });
    const tabRequests = [...store.requests.values()].filter(item => item.tabId === request.tabId);
    for (const item of tabRequests.slice(0, Math.max(0, tabRequests.length - MAX_REQUESTS_PER_TAB))) remove(item.id);
    persist();
    return store.requests.get(request.id);
  }
  function update(request, changes) {
    const saved = save({ ...request, ...changes });
    if (saved) {
      const boundedChanges = Object.fromEntries(Object.keys(changes).map(key => [key, saved[key]]));
      if (Object.hasOwn(changes, 'responseBodyText')) {
        for (const key of ['responseBody', 'responseCaptured', 'responseTruncated', 'rpc']) boundedChanges[key] = saved[key];
      }
      for (const side of ['request', 'response']) {
        if (Object.hasOwn(changes, `${side}Headers`)) boundedChanges[`${side}HeadersTruncated`] = saved[`${side}HeadersTruncated`];
      }
      notify(saved.tabId, { type: 'request-update', requestId: saved.id, changes: boundedChanges });
    }
  }
  function clearTab(tabId) {
    for (const request of store.requests.values()) if (request.tabId === tabId) store.delete(request.id);
    notify(tabId, { type: 'cleared' });
    persist();
  }

  const ready = chrome.storage.session.get(STORAGE_KEY).then((data) => {
    if (data[STORAGE_KEY]?.version !== 1) return;
    for (const request of data[STORAGE_KEY].requests || []) {
      if (!request || typeof request.id !== 'string' || !Number.isInteger(request.tabId)) continue;
      store.upsert(request.status === 'pending' ? { ...request, status: 'interrupted',
        error: 'Фоновый процесс перезапущен; завершение запроса не получено', duration: null } : request);
    }
    persist();
  }).catch(reportStorageError);

  function listen(event, handler, ...options) {
    const listener = (...args) => { void ready.then(() => { if (!disposed) handler(...args); }); };
    event.addListener(listener, ...options);
    removers.push(() => event.removeListener?.(listener));
  }

  // Register every listener synchronously; dispatch events only after restoration.
  const onConnect = (port) => {
    if (port.name !== 'jrpc-viewer-panel') return;
    let tabId = null;
    let connected = true;
    const onMessage = (message) => { void ready.then(() => {
      if (!connected || disposed) return;
      if (message.type === 'subscribe' && Number.isInteger(message.tabId)) {
        if (tabId !== null) {
          subscribers.get(tabId)?.delete(port);
          if (!subscribers.get(tabId)?.size) subscribers.delete(tabId);
        }
        tabId = message.tabId;
        const ports = subscribers.get(tabId) || new Set();
        ports.add(port);
        subscribers.set(tabId, ports);
        port.postMessage({ type: 'snapshot', requests: [...store.requests.values()].filter(item => item.tabId === tabId) });
        if (storageWarning) port.postMessage({ type: 'storage-warning', message: storageWarning });
      }
      if (tabId === null) return;
      if (message.type === 'clear') clearTab(tabId);
      if (message.type === 'response') {
        const request = store.requests.get(message.requestId);
        if (!request || request.tabId !== tabId || request.startedAt !== message.startedAt) return;
        const changes = message.changes || {};
        const allowed = {};
        for (const key of ['responseBodyText', 'responseTruncated', 'responseCaptured', 'responseError']) {
          if (Object.hasOwn(changes, key)) allowed[key] = changes[key];
        }
        // HAR can finish a request whose webRequest completion is delayed or lost.
        if (['pending', 'interrupted'].includes(request.status) && changes.statusCode > 0 && ['success', 'error'].includes(changes.status)) {
          Object.assign(allowed, { status: changes.statusCode >= 400 ? 'error' : 'success',
            statusCode: changes.statusCode, duration: changes.duration, finishedAt: changes.finishedAt, error: '' });
        }
        update(request, allowed);
      }
    }); };
    port.onMessage.addListener(onMessage);
    port.onDisconnect.addListener(() => {
      connected = false;
      subscribers.get(tabId)?.delete(port);
      if (!subscribers.get(tabId)?.size) subscribers.delete(tabId);
    });
  };
  chrome.runtime.onConnect.addListener(onConnect);
  removers.push(() => chrome.runtime.onConnect.removeListener?.(onConnect));

  listen(chrome.webRequest.onBeforeRequest, (details) => {
    if (details.tabId < 0) return;
    const previous = store.requests.get(details.requestId);
    if (previous) {
      update(previous, { finalUrl: details.url, currentHttpMethod: details.method,
        hopStartedAt: details.timeStamp, status: 'pending', error: '' });
      return;
    }
    const body = decodeRequestBody(details.requestBody);
    const parsed = parseJson(body.text);
    const calls = Array.isArray(parsed) ? parsed : [parsed];
    if (!calls.some(item => item?.jsonrpc) && !/"jsonrpc"\s*:/i.test(body.text)) return;
    const request = save({ id: details.requestId, tabId: details.tabId,
      method: calls.map(item => item?.method).filter(Boolean).join(', ') || 'JSON-RPC',
      httpMethod: details.method, url: details.url,
      requestBodyText: body.text, requestTruncated: body.truncated,
      requestHeaders: [], responseHeaders: [], responseBody: null, responseCaptured: false,
      status: 'pending', statusCode: null, statusLine: '', error: '',
      startedAt: details.timeStamp, finishedAt: null, duration: null });
    if (request) notify(request.tabId, { type: 'request', request });
  }, { urls: ['<all_urls>'] }, ['requestBody']);

  const headers = (items = []) => items.map(({ name, value, binaryValue }) => ({
    name, value: value ?? (binaryValue ? `[binary: ${binaryValue.length} bytes]` : '') }));
  listen(chrome.webRequest.onBeforeSendHeaders, (details) => {
    const request = store.requests.get(details.requestId);
    if (request && !request.finalUrl) update(request, { requestHeaders: headers(details.requestHeaders) });
  }, { urls: ['<all_urls>'] }, ['requestHeaders', 'extraHeaders']);
  listen(chrome.webRequest.onHeadersReceived, (details) => {
    const request = store.requests.get(details.requestId);
    if (request) update(request, { statusCode: details.statusCode, statusLine: details.statusLine || '',
      responseHeaders: headers(details.responseHeaders) });
  }, { urls: ['<all_urls>'] }, ['responseHeaders', 'extraHeaders']);
  listen(chrome.webRequest.onCompleted, (details) => {
    const request = store.requests.get(details.requestId);
    if (request) update(request, { status: details.statusCode >= 400 ? 'error' : 'success', statusCode: details.statusCode,
      finishedAt: details.timeStamp, duration: Math.max(0, details.timeStamp - request.startedAt), error: '' });
  }, { urls: ['<all_urls>'] });
  listen(chrome.webRequest.onErrorOccurred, (details) => {
    const request = store.requests.get(details.requestId);
    if (request) update(request, { status: details.error === 'net::ERR_ABORTED' ? 'canceled' : 'error',
      error: details.error || 'Network error', finishedAt: details.timeStamp,
      duration: Math.max(0, details.timeStamp - request.startedAt) });
  }, { urls: ['<all_urls>'] });
  listen(chrome.tabs.onRemoved, (tabId) => { clearTab(tabId); subscribers.delete(tabId); });
  listen(chrome.action.onClicked, () => chrome.tabs.create({ url: 'https://github.com/tyrynmyryn/jrpc-viewer' }));

  return { ready, flush, store, dispose() {
    disposed = true;
    cancel(persistTimer);
    for (const removeListener of removers) removeListener();
  } };
}

if (globalThis.chrome?.webRequest) createBackground(globalThis.chrome);
