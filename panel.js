import {
  batchCalls,
  exportRequests,
  isErrorRequest,
  matchesFilters,
  buildCurl,
  buildSearchText,
  copyText,
  formatDuration,
  getDisplayUrl,
  getServiceName,
  normalize,
  prettyValue,
  statusLabel,
} from "./panel-utils.mjs";

import { RequestStore, parseJson } from "./request-store.mjs";
import { ResponseMatcher } from "./response-matcher.mjs";
import { renderJson } from "./json-view.mjs";

export function createPanel({ document, chrome, requestAnimationFrame: frame = callback => globalThis.requestAnimationFrame(callback),
  cancelAnimationFrame: cancelFrame = id => globalThis.cancelAnimationFrame(id), setTimeout: later = globalThis.setTimeout,
  clearTimeout: cancel = globalThis.clearTimeout, setInterval: interval = globalThis.setInterval,
  clearInterval: cancelInterval = globalThis.clearInterval, now = Date.now, download = downloadJson }) {
  const store = new RequestStore();
  const makeElement = (tag, className, text) => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const KEEPALIVE_INTERVAL = 20000;
  const DURATION_UPDATE_INTERVAL = 250;

  const state = {
    requests: store.requests,
    searchIndex: new Map(),
    listItems: new Map(),
    services: new Set(),
    selectedId: null,
    activeTab: "request",
    search: "",
    service: "",
    status: "all",
    slowMs: 1000,
    jsonMode: "tree",
    batchIndex: -1,
    connectionStatus: "connecting",
    filtersOpen: false,
  };

  const elements = {
    filtersButton: document.querySelector("#filters-button"),
    requestControls: document.querySelector("#request-controls"),
    statusFilter: document.querySelector("#status-filter"),
    slowInput: document.querySelector("#slow-ms"),
    jsonMode: document.querySelector("#json-mode"),
    batchSelect: document.querySelector("#batch-select"),
    exportButton: document.querySelector("#export-button"),
    redactExport: document.querySelector("#redact-export"),
    notice: document.querySelector("#notice"),
    clearButton: document.querySelector("#clear-button"),
    copyCurlButton: document.querySelector("#copy-curl-button"),
    copyJsonButton: document.querySelector("#copy-json-button"),
    count: document.querySelector("#request-count"),
    details: document.querySelector("#details-content"),
    empty: document.querySelector("#empty-state"),
    infoPanel: document.querySelector("#info-panel"),
    list: document.querySelector("#request-list"),
    requestPanel: document.querySelector("#request-panel"),
    responsePanel: document.querySelector("#response-panel"),
    searchInput: document.querySelector("#search-input"),
    serviceInput: document.querySelector("#service-input"),
    serviceOptions: document.querySelector("#service-options"),
    tabs: [...document.querySelectorAll(".tab")],
  };

  let port = null;
  let reconnectTimer = null;
  let durationTimer = null;
  let keepaliveTimer = null;
  let releasePortListeners = () => {};
  let storageWarning = "";
  const INVALID_CONTEXT_NOTICE = "Расширение было перезагружено или отключено. Полностью закройте и снова откройте DevTools.";
  let searchTimer = null;
  let frameId = null;
  let clearedAt = -Infinity;
  let disposed = false;
  let dirtyDetails = false;
  let dirtyList = false;
  let dirtyOptions = false;
  let listOptions = {};
  let detailCache = {};
  const disposers = [];
  function on(target, event, callback) {
    target.addEventListener(event, callback);
    disposers.push(() => target.removeEventListener?.(event, callback));
  }
  function schedule({ list = true, details = false, services = false, ...options } = {}) {
    dirtyList ||= list;
    dirtyDetails ||= details;
    dirtyOptions ||= services;
    listOptions.keepContentAnchor ||= Boolean(options.keepContentAnchor);
    listOptions.resetScroll ||= Boolean(options.resetScroll);
    if (frameId !== null) return;
    frameId = frame(() => {
      frameId = null;
      if (disposed) return;
      if (dirtyOptions) rebuildServiceOptions();
      if (dirtyList) renderList(listOptions);
      if (dirtyDetails) renderDetails();
      dirtyDetails = dirtyList = dirtyOptions = false;
      listOptions = {};
    });
  }
  function setNotice(message) {
    if (state.connectionStatus === "invalidated") message = INVALID_CONTEXT_NOTICE;
    elements.notice.textContent = message;
    elements.notice.classList.toggle("hidden", !message);
  }

  function contextInvalidated(error) {
    if (/extension context invalidated/i.test(String(error?.message || error || ""))) return true;
    try { return !chrome.runtime?.id; } catch { return true; }
  }

  function safelyRelease(callback) {
    try { callback(); } catch { /* Chrome may have already destroyed the context. */ }
  }

  function dropPort() {
    const connection = port;
    port = null;
    releasePortListeners();
    releasePortListeners = () => {};
    safelyRelease(() => connection?.disconnect?.());
  }

  function handleConnectionFailure(error) {
    if (disposed || state.connectionStatus === "invalidated") return;
    state.connectionStatus = contextInvalidated(error) ? "invalidated" : "reconnecting";
    cancel(reconnectTimer);
    reconnectTimer = null;
    dropPort();
    if (state.connectionStatus === "invalidated") {
      cancelInterval(keepaliveTimer);
      cancelInterval(durationTimer);
      matcher.clear();
      for (const request of state.requests.values()) {
        if (request.status === "pending") upsertRequest({ ...request, status: "interrupted", duration: null,
          error: "Контекст расширения утрачен; завершение запроса не получено" });
      }
      setNotice(INVALID_CONTEXT_NOTICE);
      return;
    }
    setNotice("Нет связи с фоновым процессом. Повторное подключение…");
    reconnectTimer = later(connectBackground, 500);
  }

  // lastError exists only during the Chrome callback and must be consumed there.
  function readApiError() {
    if (disposed || state.connectionStatus === "invalidated") return "Extension context invalidated.";
    let message;
    try { message = chrome.runtime.lastError?.message; }
    catch (error) { message = error.message; }
    if (contextInvalidated(message)) {
      handleConnectionFailure(message);
      return message || "Extension context invalidated.";
    }
    return message;
  }

  function connectBackground() {
    reconnectTimer = null;
    if (port || disposed || state.connectionStatus === "invalidated") return;
    if (contextInvalidated()) { handleConnectionFailure(); return; }
    try {
      const connection = chrome.runtime.connect({ name: "jrpc-viewer-panel" });
      port = connection;
      const onMessage = message => {
        if (port === connection && !disposed && state.connectionStatus !== "invalidated") handleBackgroundMessage(message);
      };
      const onDisconnect = () => {
        const error = readApiError();
        if (port === connection) handleConnectionFailure(error);
      };
      releasePortListeners = () => {
        safelyRelease(() => connection.onMessage.removeListener?.(onMessage));
        safelyRelease(() => connection.onDisconnect.removeListener?.(onDisconnect));
      };
      connection.onMessage.addListener(onMessage);
      connection.onDisconnect.addListener(onDisconnect);
      connection.postMessage({ type: "subscribe", tabId: chrome.devtools.inspectedWindow.tabId });
    } catch (error) { handleConnectionFailure(error); }
  }

  function sendToBackground(message) {
    if (!port || disposed || state.connectionStatus === "invalidated") return;
    try { port.postMessage(message); }
    catch (error) { handleConnectionFailure(error); }
  }

  function visibleRequests() {
    return [...state.requests.values()]
      .filter((request) => !state.search || state.searchIndex.get(request.id)?.includes(state.search))
      .filter((request) => matchesFilters(request, state, now()))
      .filter((request) => !state.service || normalize(request.url).includes(state.service))
      .sort((left, right) => right.startedAt - left.startedAt);
  }

  function createRequestItem() {
    const item = makeElement("button", "request-item");
    item.type = "button";

    const top = makeElement("span", "request-item-top");
    const method = makeElement("span", "request-method");
    const status = makeElement("span", "status");
    top.append(method, status);

    const bottom = makeElement("span", "request-item-bottom");
    const url = makeElement("span", "request-url");
    const duration = makeElement("span", "request-duration");
    bottom.append(url, duration);
    item.append(top, bottom);
    item.requestParts = { method, status, url, duration };
    return item;
  }

  function updateRequestItem(item, request) {
    const { method, status, url, duration } = item.requestParts;
    item.dataset.requestId = request.id;
    item.classList.toggle("active", request.id === state.selectedId);
    method.textContent = request.method;
    status.className = `status status-${isErrorRequest(request) ? "error" : request.status}`;
    status.textContent = statusLabel(request);
    url.textContent = getDisplayUrl(request.url);
    url.title = request.url;
    duration.textContent = formatDuration(request);
  }

  function renderList({ keepContentAnchor = false, resetScroll = false } = {}) {
    const requests = visibleRequests();
    const oldScrollTop = elements.list.scrollTop;
    const oldScrollHeight = elements.list.scrollHeight;
    const nextItems = new Map();
    const fragment = document.createDocumentFragment();

    for (const request of requests) {
      const item = state.listItems.get(request.id) || createRequestItem();
      updateRequestItem(item, request);
      nextItems.set(request.id, item);
      fragment.append(item);
    }

    if (!requests.length) {
      fragment.append(makeElement(
        "div",
        "no-results",
        state.requests.size ? "Ничего не найдено" : "Запросов пока нет",
      ));
    }

    elements.list.replaceChildren(fragment);
    state.listItems = nextItems;
    elements.count.textContent = `${requests.length}/${state.requests.size}`;

    if (resetScroll) {
      elements.list.scrollTop = 0;
    } else if (keepContentAnchor && oldScrollTop > 0) {
      elements.list.scrollTop = oldScrollTop + elements.list.scrollHeight - oldScrollHeight;
    } else {
      elements.list.scrollTop = oldScrollTop;
    }
  }

  function addServiceOption(url) {
    const service = getServiceName(url);
    if (!service || state.services.has(service)) return;
    state.services.add(service);
    const option = document.createElement("option");
    option.value = service;
    elements.serviceOptions.append(option);
  }

  function rebuildServiceOptions() {
    state.services.clear();
    elements.serviceOptions.replaceChildren();
    for (const request of state.requests.values()) addServiceOption(request.url);
  }

  function renderJsonPanel(container, value, emptyMessage) {
    renderJson(container, value, { document, mode: state.jsonMode, emptyMessage });
  }

  function selectedBodies(request) {
    const call = batchCalls(request)[state.batchIndex];
    return call || { request: request.requestBody, response: request.responseBody,
      notification: !Array.isArray(request.requestBody) && request.requestBody?.jsonrpc === "2.0" && !Object.hasOwn(request.requestBody, "id") };
  }

  function addInfoRow(container, label, value, className = "") {
    const row = makeElement("div", "info-row");
    const content = makeElement("dd", `info-value${className ? ` ${className}` : ""}`, value || "—");
    row.append(makeElement("dt", "info-key", label), content);
    container.append(row);
    return content;
  }

  function renderHeaders(title, headers) {
    const section = makeElement("section", "headers-section");
    section.append(makeElement("h3", "section-title", `${title} (${headers?.length || 0})`));
    if (!headers?.length) {
      section.append(makeElement("div", "headers-empty", "Нет доступных заголовков"));
      return section;
    }

    const table = makeElement("div", "headers-table");
    for (const header of headers) {
      const row = makeElement("div", "header-row");
      row.append(
        makeElement("div", "header-name", header.name),
        makeElement("div", "header-value", header.value),
      );
      table.append(row);
    }
    section.append(table);
    return section;
  }

  function renderInfo(request) {
    const scrollTop = elements.infoPanel.scrollTop;
    elements.infoPanel.replaceChildren();
    const summary = makeElement("dl", "info-summary");
    addInfoRow(summary, "Request URL", request.url);
    addInfoRow(summary, "HTTP-метод", request.httpMethod);
    if (request.finalUrl) addInfoRow(summary, "URL после перенаправления", request.finalUrl);
    addInfoRow(summary, "JSON-RPC метод", request.method);
    addInfoRow(summary, "Статус", `${statusLabel(request)}${request.statusLine ? ` · ${request.statusLine}` : ""}`);
    addInfoRow(summary, "Длительность", formatDuration(request), "live-info-duration");
    if (request.error) addInfoRow(summary, "Ошибка", request.error);
    if (request.rpc?.errors || request.rpc?.success) {
      addInfoRow(summary, "JSON-RPC результат", `${request.rpc.success} успешно, ${request.rpc.errors} ошибок`);
      if (request.rpc.codes.length) addInfoRow(summary, "Коды RPC ошибок", request.rpc.codes.join(", "));
    }
    if (request.requestTruncated || request.responseTruncated) addInfoRow(summary, "Ограничение тела", "Сохранены первые 128 КиБ; копия неполная");
    if (request.requestHeadersTruncated || request.responseHeadersTruncated) addInfoRow(summary, "Ограничение заголовков", "Часть заголовков усечена");

    elements.infoPanel.append(
      summary,
      renderHeaders("Request Headers", request.requestHeaders),
      renderHeaders("Response Headers", request.responseHeaders),
    );
    elements.infoPanel.scrollTop = scrollTop;
  }

  function responseEmptyMessage(request) {
    if (matcher.diagnose(request).state === 'reading') return "Получение тела ответа из DevTools…";
    if (request.responseError) return request.responseError;
    if (request.status === "pending") return "Ожидается ответ...";
    if (request.status === "canceled") return "Запрос отменён";
    if (request.error) return request.error;
    if (request.responseCaptured) return request.responseBodyText
      ? "Ответ для выбранного вызова отсутствует в полученном теле" : "Chrome вернул пустое тело ответа";
    return "Тело ответа не получено из DevTools. Повторите получение из истории Network.";
  }

  function renderResponse(request) {
    const selected = selectedBodies(request);
    const empty = selected.notification ? "Уведомление JSON-RPC не требует ответа"
      : selected.ambiguous ? "Несколько ответов с одинаковым id" : responseEmptyMessage(request);
    renderJsonPanel(elements.responsePanel, selected.response, empty);
    if (!request.responseCaptured && !selected.notification) {
      const retry = makeElement('button', 'secondary-button retry-response', 'Повторить получение');
      retry.type = 'button';
      retry.disabled = state.connectionStatus === 'invalidated';
      retry.addEventListener('click', () => replayHar(true));
      const diagnostic = makeElement('button', 'secondary-button response-diagnostic', 'Диагностика ответа');
      diagnostic.type = 'button';
      diagnostic.addEventListener('click', () => {
        const current = state.requests.get(request.id);
        if (!current) return;
        // No URLs, headers, ids, parameters or response contents in this report.
        download(JSON.stringify({ version: 1, httpMethod: current.httpMethod, status: current.status,
          statusCode: current.statusCode, requestTruncated: Boolean(current.requestTruncated),
          responseCaptured: Boolean(current.responseCaptured), readFailed: Boolean(current.responseError),
          capture: matcher.diagnose(current) }, null, 2), document);
      });
      elements.responsePanel.append(retry, diagnostic);
    }
    if (request.responseTruncated) elements.responsePanel.prepend(makeElement("div", "body-warning", "Ответ усечён до 128 КиБ"));
  }

  function getActiveJsonValue(request) {
    if (!request || state.activeTab === "info") return null;
    const selected = selectedBodies(request);
    return state.activeTab === "request" ? selected.request : selected.response;
  }

  function updateCopyActions() {
    const request = state.requests.get(state.selectedId);
    const jsonValue = getActiveJsonValue(request);
    elements.copyCurlButton.disabled = !request || request.requestTruncated || request.requestHeadersTruncated;
    elements.copyCurlButton.title = request?.requestTruncated || request?.requestHeadersTruncated
      ? "Точное воспроизведение невозможно: данные усечены" : "";
    elements.copyJsonButton.disabled = jsonValue === null || jsonValue === undefined || jsonValue === "";
    elements.copyJsonButton.title = state.activeTab === "info"
      ? "JSON доступен на вкладках «Запрос» и «Ответ»"
      : "";
  }

  function renderDetails() {
    const request = state.requests.get(state.selectedId);
    elements.empty.classList.toggle("hidden", Boolean(request));
    elements.details.classList.toggle("hidden", !request);
    if (!request) {
      updateCopyActions();
      return;
    }

    const calls = batchCalls(request);
    const changedSelection = detailCache.id !== request.id;
    if (changedSelection) state.batchIndex = -1;
    if (changedSelection || detailCache.requestText !== request.requestBodyText) {
      elements.batchSelect.replaceChildren();
      const all = makeElement("option", "", "Все вызовы");
      all.value = "-1";
      elements.batchSelect.append(all);
      calls.forEach((call, index) => {
        const option = makeElement("option", "", `${index + 1}. ${call.request?.method || "JSON-RPC"} · id ${call.notification ? "нет" : JSON.stringify(call.request.id)}`);
        option.value = String(index);
        elements.batchSelect.append(option);
      });
      elements.batchSelect.value = String(state.batchIndex);
    }
    elements.batchSelect.classList.toggle("hidden", !calls.length);
    const viewChanged = changedSelection || detailCache.mode !== state.jsonMode || detailCache.batch !== state.batchIndex;
    if (viewChanged || detailCache.requestText !== request.requestBodyText) {
      renderJsonPanel(elements.requestPanel, selectedBodies(request).request, "Тело запроса недоступно");
      if (request.requestTruncated) elements.requestPanel.prepend(makeElement("div", "body-warning", "Запрос усечён до 128 КиБ"));
    }
    const responseKey = [request.responseBodyText, request.responseCaptured, request.responseError,
      request.status, state.connectionStatus, matcher.diagnose(request).state].join("\0");
    if (viewChanged || detailCache.responseKey !== responseKey) renderResponse(request);
    renderInfo(request);
    detailCache = { id: request.id, requestText: request.requestBodyText, responseKey, mode: state.jsonMode, batch: state.batchIndex };
    showTab(state.activeTab);
  }

  function showTab(tabName) {
    state.activeTab = tabName;
    for (const tab of elements.tabs) tab.classList.toggle("active", tab.dataset.tab === tabName);
    for (const name of ["request", "response", "info"]) {
      document.querySelector(`#${name}-panel`).classList.toggle("hidden", name !== tabName);
    }
    updateCopyActions();
  }

  function selectRequest(requestId) {
    if (!state.requests.has(requestId) || requestId === state.selectedId) return;
    const previousItem = state.listItems.get(state.selectedId);
    state.selectedId = requestId;
    if (previousItem) previousItem.classList.remove("active");
    state.listItems.get(requestId)?.classList.add("active");
    renderDetails();
  }

  function upsertRequest(incoming) {
    if (incoming.startedAt < clearedAt) return;
    const previous = state.requests.get(incoming.id);
    const { request, isNew, removed } = store.upsert(incoming);
    for (const id of removed) {
      state.searchIndex.delete(id);
      state.listItems.delete(id);
    }
    if (!state.requests.has(state.selectedId)) state.selectedId = state.requests.keys().next().value || null;
    if (!state.selectedId) state.selectedId = request.id;
    if (state.requests.has(request.id) && (!previous || ["requestBody", "responseBody", "status", "statusCode", "error", "responseError", "method", "url"]
      .some(key => previous[key] !== request[key]))) state.searchIndex.set(request.id, buildSearchText(request));
    schedule({ details: request.id === state.selectedId || removed.length > 0,
      services: isNew || removed.length > 0, keepContentAnchor: isNew });
  }

  function updateRequest(requestId, changes) {
    const previous = state.requests.get(requestId);
    if (previous) upsertRequest({ ...previous, ...changes });
  }

  function handleBackgroundMessage(message) {
    if (disposed || state.connectionStatus === "invalidated") return;
    if (message.type === "storage-warning") {
      storageWarning = message.message;
      setNotice(storageWarning);
      return;
    }
    if (message.type === "cleared") { clearPanel(); return; }
    if (message.type === "snapshot") {
      state.connectionStatus = "connected";
      setNotice(storageWarning);
      for (const request of message.requests) upsertRequest(request);
      schedule({ details: true, services: true });
    }
    if (message.type === "request") upsertRequest(message.request);
    if (message.type === "request-update") updateRequest(message.requestId, message.changes);
    if (message.type === "request-remove") {
      store.delete(message.requestId);
      state.searchIndex.delete(message.requestId);
      state.listItems.delete(message.requestId);
      if (state.selectedId === message.requestId) state.selectedId = visibleRequests()[0]?.id || null;
      schedule({ details: true, services: true });
    }
    matcher.retry();
    if (message.type === "snapshot") replayHar();
  }

  const matcher = new ResponseMatcher({ requests: state.requests, now, setTimeout: later, clearTimeout: cancel,
    lastError: readApiError,
    onReadStart(request) { updateRequest(request.id, { responseError: '' }); },
    onResponse(request, entry, content) {
      const redirectTime = request.finalUrl && entry.request?.url === request.finalUrl && request.finalUrl !== request.url
        ? Math.max(0, request.hopStartedAt - request.startedAt) : 0;
      const duration = request.duration ?? (Number.isFinite(entry.time) && entry.time >= 0 ? entry.time + redirectTime : null);
      const statusCode = Number.isFinite(entry.response?.status) ? entry.response.status : request.statusCode;
      const changes = { responseBodyText: content.text, responseBody: parseJson(content.text) ?? content.text,
        responseTruncated: content.truncated, responseCaptured: true, responseError: "",
        statusCode, statusLine: entry.response?.statusText || request.statusLine,
        duration, finishedAt: duration == null ? request.finishedAt : request.startedAt + duration };
      if (statusCode > 0 && request.status !== "canceled" && !(request.status === "error" && request.error)) {
        changes.status = statusCode >= 400 ? "error" : "success"; changes.error = "";
      }
      if (!request.responseHeaders?.length && entry.response?.headers) changes.responseHeaders = entry.response.headers;
      updateRequest(request.id, changes);
      sendToBackground({ type: "response", requestId: request.id, startedAt: request.startedAt, changes });
    },
    onError(request, message) {
      if (contextInvalidated(message)) handleConnectionFailure(message);
      else updateRequest(request.id, { responseError: message });
    },
  });
  const finishedListener = entry => {
    if (disposed || state.connectionStatus === "invalidated") return;
    if (contextInvalidated()) { handleConnectionFailure(); return; }
    matcher.add(entry);
  };
  try {
    chrome.devtools.network.onRequestFinished.addListener(finishedListener);
    disposers.push(() => chrome.devtools.network.onRequestFinished.removeListener?.(finishedListener));
  } catch (error) {
    if (contextInvalidated(error)) handleConnectionFailure(error);
    else throw error;
  }

  function replayHar(reportError = false) {
    if (disposed || state.connectionStatus === "invalidated") return;
    if (reportError) setNotice(storageWarning);
    const generation = matcher.generation;
    let delivered = false;
    const receive = har => {
      if (delivered || disposed || generation !== matcher.generation) return;
      delivered = true;
      const error = readApiError();
      if (error) { if (reportError) setNotice(`Не удалось прочитать историю Network: ${error}`); return; }
      for (const entry of har?.entries || []) matcher.add(entry);
    };
    const failed = error => {
      if (contextInvalidated(error)) handleConnectionFailure(error);
      else if (reportError) setNotice(`Не удалось прочитать историю Network: ${error.message || error}`);
    };
    try {
      const result = chrome.devtools.network.getHAR(receive);
      if (result?.then) result.then(receive).catch(failed);
    } catch (error) {
      failed(error);
      // Live events still work if only historical bodies are unavailable.
    }
  }

  function clearPanel() {
    clearedAt = now();
    matcher.clear(clearedAt);
    store.clear();
    state.searchIndex.clear();
    state.listItems.clear();
    state.services.clear();
    state.selectedId = null;
    detailCache = {};
    schedule({ details: true, services: true, resetScroll: true });
  }

  on(elements.list, "click", (event) => {
    const item = event.target.closest(".request-item");
    if (item) selectRequest(item.dataset.requestId);
  });

  on(elements.copyCurlButton, "click", () => {
    const request = state.requests.get(state.selectedId);
    if (request) copyText(buildCurl(request), elements.copyCurlButton);
  });

  on(elements.copyJsonButton, "click", () => {
    const value = getActiveJsonValue(state.requests.get(state.selectedId));
    if (value !== null && value !== undefined && value !== "") {
      copyText(prettyValue(value), elements.copyJsonButton);
    }
  });

  on(elements.searchInput, "input", (event) => {
    cancel(searchTimer);
    searchTimer = later(() => {
      state.search = normalize(event.target.value);
      updateFiltersControl();
      schedule({ resetScroll: true });
    }, 120);
  });

  on(elements.serviceInput, "input", (event) => {
    state.service = normalize(event.target.value);
    updateFiltersControl();
    schedule({ resetScroll: true });
  });

  on(elements.clearButton, "click", () => {
    clearPanel();
    sendToBackground({ type: "clear" });
  });
  on(elements.statusFilter, "change", event => {
    state.status = event.target.value;
    updateFiltersControl();
    schedule({ resetScroll: true });
  });
  on(elements.slowInput, "input", event => {
    state.slowMs = Math.max(0, Number(event.target.value) || 0);
    schedule({ resetScroll: true });
  });
  on(elements.jsonMode, "change", event => {
    state.jsonMode = event.target.value;
    schedule({ list: false, details: true });
  });
  on(elements.batchSelect, "change", event => {
    state.batchIndex = Number(event.target.value);
    schedule({ list: false, details: true });
  });
  on(elements.exportButton, "click", () => {
    download(exportRequests(visibleRequests(), { redact: elements.redactExport.checked }), document);
  });

  function updateFiltersControl() {
    const active = Boolean(state.search || state.service || state.status !== 'all');
    elements.filtersButton.ariaExpanded = String(state.filtersOpen);
    elements.filtersButton.classList.toggle('active', state.filtersOpen);
    elements.filtersButton.classList.toggle('has-filters', active);
    elements.filtersButton.title = active ? 'Фильтры и экспорт — фильтры включены' : 'Фильтры и экспорт';
    elements.filtersButton.ariaLabel = elements.filtersButton.title;
    elements.requestControls.classList.toggle('hidden', !state.filtersOpen);
  }
  on(elements.filtersButton, 'click', () => {
    state.filtersOpen = !state.filtersOpen;
    updateFiltersControl();
  });
  on(elements.requestControls, 'keydown', event => {
    if (event.key !== 'Escape') return;
    state.filtersOpen = false;
    updateFiltersControl();
    elements.filtersButton.focus();
  });
  updateFiltersControl();

  for (const tab of elements.tabs) {
    on(tab, "click", () => showTab(tab.dataset.tab));
  }

  if (state.connectionStatus !== "invalidated") durationTimer = interval(() => {
    for (const request of state.requests.values()) {
      if (request.status !== "pending") continue;
      const item = state.listItems.get(request.id);
      if (item) item.requestParts.duration.textContent = formatDuration(request);
    }
    if (state.status === "slow") schedule();
    const selected = state.requests.get(state.selectedId);
    const infoDuration = elements.infoPanel.querySelector(".live-info-duration");
    if (selected?.status === "pending" && infoDuration) {
      infoDuration.textContent = formatDuration(selected);
    }
  }, DURATION_UPDATE_INTERVAL);

  if (state.connectionStatus !== "invalidated") keepaliveTimer = interval(() => sendToBackground({ type: "keepalive" }), KEEPALIVE_INTERVAL);

  connectBackground();
  schedule();
  return { state, store, matcher, visibleRequests, dispose() {
    disposed = true;
    cancel(reconnectTimer);
    cancel(searchTimer);
    cancelFrame(frameId);
    cancelInterval(durationTimer);
    cancelInterval(keepaliveTimer);
    matcher.clear();
    for (const dispose of disposers) safelyRelease(dispose);
    dropPort();
  } };
}

function downloadJson(text, document) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "jrpc-requests.json";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

if (globalThis.document && globalThis.chrome?.devtools) createPanel({ document: globalThis.document, chrome: globalThis.chrome });
