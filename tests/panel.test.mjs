import assert from "node:assert/strict";
import test from "node:test";
import { panelHarness } from "./helpers/panel-harness.mjs";
const loadPanel = panelHarness;
const startedAt = Date.parse("2026-07-08T12:00:00.000Z");
const url = "https://users.example/rpc";
const body = JSON.stringify({ jsonrpc: "2.0", method: "users.find", id: 1 });

function request(id, overrides = {}) {
  return {
    id,
    url,
    httpMethod: "POST",
    method: "users.find",
    requestBodyText: body,
    requestBody: JSON.parse(body),
    responseBody: null,
    requestHeaders: [],
    responseHeaders: [],
    status: "pending",
    statusCode: null,
    statusLine: "",
    startedAt,
    ...overrides,
  };
}

function entry({ method = "POST", time = startedAt, postData, requestUrl = url } = {}) {
  const callbacks = [];
  return {
    request: { url: requestUrl, method, postData },
    startedDateTime: new Date(time).toISOString(),
    response: { status: 200, statusText: "OK", headers: [{ name: "server", value: "rpc" }] },
    getContent(callback) { callbacks.push(callback); },
    callbacks,
  };
}

test('panel captures responses when timer APIs enforce browser receiver semantics', t => {
  const panel = loadPanel(t, { configure({ timers }) {
    for (const name of ['setTimeout', 'clearTimeout']) {
      const callback = timers[name];
      timers[name] = function (...args) {
        if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
        return callback(...args);
      };
    }
  } });
  panel.track(request('one', { status: 'success' }));
  const finished = entry();
  assert.doesNotThrow(() => panel.finish(finished));
  assert.equal(finished.callbacks.length, 1);
  finished.callbacks[0]('{"jsonrpc":"2.0","id":1,"result":"received"}');
  panel.flushFrames();
  assert.equal(panel.requests.get('one').responseCaptured, true);
  assert.equal(panel.requests.get('one').responseBody.result, 'received');
  assert.equal(panel.matcher.reserved.size, 0);
  assert.match(panel.node('#response-panel').textContent, /result/);
});

for (const [method, postData, description] of [
  ["GET", undefined, "missing body"],
  ["HEAD", {}, "missing text"],
  ["OPTIONS", { text: "" }, "empty text"],
  ["GET", { text: body }, "matching body"],
]) {
  test(`ignores ${method} for a POST with the same URL (${description})`, async (t) => {
    const panel = await loadPanel(t);
    panel.track(request("post"));
    const before = structuredClone(panel.requests.get("post"));
    const unrelated = entry({ method, postData });

    panel.finish(unrelated);
    for (const callback of unrelated.callbacks) callback("<html>GET response</html>");

    assert.deepEqual(panel.requests.get("post"), before);
    assert.equal(unrelated.callbacks.length, 0, "must not read an unrelated response");
  });
}

test("ignores a DevTools entry without an HTTP method", async (t) => {
  const panel = await loadPanel(t);
  panel.track(request("post"));
  const unknown = entry();
  delete unknown.request.method;
  panel.finish(unknown);
  assert.equal(unknown.callbacks.length, 0);
});

test("matches parallel requests by HTTP method and start time when postData is unavailable", async (t) => {
  const panel = await loadPanel(t);
  panel.track(
    request("first"),
    request("put", { httpMethod: "PUT", startedAt: startedAt + 11 }),
    request("second", { startedAt: startedAt + 20 }),
  );
  const first = entry({ time: startedAt + 9 });
  const second = entry({ time: startedAt + 19, postData: {} });
  const put = entry({ method: "PUT", time: startedAt + 20, postData: { text: "" } });

  // Completion order and getContent callback order both differ from start order.
  for (const finished of [second, put, first]) {
    panel.finish(finished);
    assert.equal(finished.callbacks.length, 1);
  }
  assert.ok([...panel.requests.values()].every((item) => item.responseBody === null));
  for (const [id, finished] of [["first", first], ["second", second], ["put", put]]) {
    finished.callbacks[0](JSON.stringify({ jsonrpc: "2.0", id, result: id }));
  }

  for (const id of ["first", "second", "put"]) {
    const matched = panel.requests.get(id);
    assert.deepEqual(matched.responseBody, { jsonrpc: "2.0", id, result: id });
    assert.equal(matched.statusCode, 200);
    assert.equal(matched.statusLine, "OK");
    assert.deepEqual(matched.responseHeaders, [{ name: "server", value: "rpc" }]);
  }
});

test("uses the request body before timing for parallel POSTs and preserves existing headers", async (t) => {
  const panel = await loadPanel(t);
  const batch = JSON.stringify([{ jsonrpc: "2.0", method: "users.find", id: 2 }]);
  const headers = [{ name: "server", value: "background" }];
  panel.track(
    request("single"),
    request("batch", {
      startedAt: startedAt + 20,
      requestBodyText: batch,
      requestBody: JSON.parse(batch),
      responseHeaders: headers,
    }),
  );
  const batchEntry = entry({ postData: { text: batch } });
  const singleEntry = entry({ time: startedAt + 20, postData: { text: body } });
  panel.finish(batchEntry);
  panel.finish(singleEntry);
  assert.equal(batchEntry.callbacks.length, 1);
  assert.equal(singleEntry.callbacks.length, 1);
  singleEntry.callbacks[0]('{"jsonrpc":"2.0","id":1,"result":"single"}');
  batchEntry.callbacks[0]('[{"jsonrpc":"2.0","id":2,"result":"batch"}]');

  assert.deepEqual(panel.requests.get("single").responseBody, { jsonrpc: "2.0", id: 1, result: "single" });
  assert.deepEqual(panel.requests.get("batch").responseBody, [{ jsonrpc: "2.0", id: 2, result: "batch" }]);
  assert.deepEqual(panel.requests.get("batch").responseHeaders, headers);
});

test("rejects a different URL or a different available request body", async (t) => {
  const panel = await loadPanel(t);
  panel.track(request("post"));
  for (const unmatched of [
    entry({ requestUrl: "https://other.example/rpc" }),
    entry({ postData: { text: '{"jsonrpc":"2.0","method":"other","id":2}' } }),
  ]) {
    panel.finish(unmatched);
    assert.equal(unmatched.callbacks.length, 0);
  }
  assert.equal(panel.requests.get("post").responseBody, null);
});

test('recovers a response that precedes the background snapshot and displays RPC error', t => {
  const panel = loadPanel(t);
  const finished = entry();
  panel.finish(finished);
  assert.equal(finished.callbacks.length, 0);
  panel.track(request('late'));
  assert.equal(finished.callbacks.length, 1);
  finished.callbacks[0]('{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"Not found"}}');
  panel.flushFrames();
  assert.equal(panel.requests.get('late').rpc.errors, 1);
  assert.match(panel.state.listItems.get('late').textContent, /RPC error/);
  assert.ok(panel.messages.some(message => message.type === 'response'));
});

test('replays HAR once and does not overwrite a response with a distant request', t => {
  const historical = entry();
  const panel = loadPanel(t, { harEntries: [historical] });
  panel.track(request('saved'));
  assert.equal(historical.callbacks.length, 1);
  historical.callbacks[0]('{"result":"original"}');
  panel.track(request('saved'));
  const unrelated = entry({ time: startedAt + 300000 });
  panel.finish(unrelated);
  assert.equal(historical.callbacks.length, 1);
  assert.equal(unrelated.callbacks.length, 0);
  assert.equal(panel.requests.get('saved').responseBody.result, 'original');
});

test('clearing invalidates in-flight callbacks and old snapshots', t => {
  const panel = loadPanel(t);
  panel.track(request('old'));
  const finished = entry(); panel.finish(finished);
  panel.advance(1);
  panel.node('#clear-button').emit('click');
  finished.callbacks[0]('late');
  panel.track(request('old'));
  assert.equal(panel.requests.size, 0);
  assert.ok(panel.messages.some(message => message.type === 'clear'));
});

test('error and slow filters, batch selection, JSON modes and redacted export work together', t => {
  let exported;
  const panel = loadPanel(t, { download: text => { exported = JSON.parse(text); } });
  const batch = [{ jsonrpc: '2.0', id: 1, method: 'one', params: { password: 'secret' } }, { jsonrpc: '2.0', id: 2, method: 'two' }];
  panel.track(request('batch', { requestBody: batch, requestBodyText: JSON.stringify(batch), duration: 2000,
    status: 'success', responseCaptured: true,
    responseBody: [{ jsonrpc: '2.0', id: 2, result: 'second' }, { jsonrpc: '2.0', id: 1, error: { code: 1 } }] }),
    request('ok', { startedAt: startedAt + 1, status: 'success', duration: 10 }));
  const filter = panel.node('#status-filter'); filter.value = 'errors'; filter.emit('change'); panel.flushFrames();
  assert.deepEqual(panel.visibleRequests().map(request => request.id), ['batch']);
  filter.value = 'slow'; filter.emit('change'); panel.flushFrames();
  assert.deepEqual(panel.visibleRequests().map(request => request.id), ['batch']);
  const select = panel.node('#batch-select'); select.value = '1'; select.emit('change'); panel.flushFrames();
  const mode = panel.node('#json-mode'); mode.value = 'text'; mode.emit('change'); panel.flushFrames();
  assert.match(panel.node('#response-panel').textContent, /second/);
  panel.node('#export-button').emit('click');
  assert.equal(exported.requests.length, 1);
  assert.equal(exported.requests[0].requestBody[0].params.password, '[REDACTED]');
});

test('coalesces burst rendering and debounces search', t => {
  const panel = loadPanel(t);
  for (let i = 0; i < 200; i++) {
    panel.chrome.runtime.connect().onMessage.emit({ type: 'request', request: request(String(i), { startedAt: startedAt + i }) });
  }
  assert.equal(panel.frames.size, 1);
  panel.flushFrames();
  assert.equal(panel.node('#request-count').textContent, '200/200');
  const search = panel.node('#search-input'); search.value = 'does-not-exist'; search.emit('input');
  assert.equal(panel.state.search, '');
  panel.advance(120); panel.flushFrames();
  assert.equal(panel.node('#request-count').textContent, '0/200');
});

test('explains an empty response to a single JSON-RPC notification', t => {
  const panel = loadPanel(t);
  const notification = { jsonrpc: '2.0', method: 'notify' };
  panel.track(request('notification', { requestBodyText: JSON.stringify(notification), requestBody: notification,
    status: 'success', responseCaptured: true, responseBodyText: '' }));
  assert.match(panel.node('#response-panel').textContent, /Уведомление JSON-RPC не требует ответа/);
});

test('captures parallel POST replies with clock skew without mixing same-URL GETs', t => {
  const panel = loadPanel(t);
  const secondBody = JSON.stringify({ jsonrpc: '2.0', method: 'users.find', id: 'second-call' });
  panel.track(request('first', { status: 'success', duration: 7183.5 }),
    request('second', { requestBodyText: secondBody, requestBody: JSON.parse(secondBody) }));
  const get = entry({ method: 'GET', time: startedAt + 7200 });
  const first = entry({ time: startedAt + 7200, postData: { text: body } });
  const second = entry({ time: startedAt + 7205, postData: { text: secondBody } });
  panel.finish(get); panel.finish(second); panel.finish(first);
  assert.equal(get.callbacks.length, 0);
  assert.equal(first.callbacks.length, 1);
  assert.equal(second.callbacks.length, 1);
  first.callbacks[0]('{"jsonrpc":"2.0","id":1,"result":"first"}');
  second.callbacks[0]('{"jsonrpc":"2.0","id":"second-call","result":"second"}');
  panel.flushFrames();
  assert.equal(panel.requests.get('first').responseBody.result, 'first');
  assert.equal(panel.requests.get('second').responseBody.result, 'second');
  assert.equal(panel.requests.get('first').duration, 7183.5);
});

test('distinguishes missing capture from a captured empty body and can retry from HAR', t => {
  const entries = [];
  const panel = loadPanel(t, { harEntries: entries });
  panel.track(request('one', { status: 'success', responseBodyText: '', responseCaptured: false }));
  assert.match(panel.node('#response-panel').textContent, /не получено из DevTools/);
  const finished = entry();
  entries.push(finished);
  panel.node('#response-panel').querySelector('.retry-response').emit('click');
  assert.equal(finished.callbacks.length, 1);
  finished.callbacks[0](''); panel.flushFrames();
  assert.match(panel.node('#response-panel').textContent, /Chrome вернул пустое тело/);
  assert.equal(panel.node('#response-panel').querySelector('.retry-response'), null);
});

test('response diagnostics contain capture metadata only, without headers, URLs, ids or bodies', t => {
  let report;
  const panel = loadPanel(t, { download(text) { report = JSON.parse(text); } });
  panel.track(request('private-id', { status: 'success', statusCode: 200,
    requestHeaders: [{ name: 'X-CSRF-TOKEN', value: 'private-value' }] }));
  panel.node('#response-panel').querySelector('.response-diagnostic').emit('click');
  assert.deepEqual(report, { version: 1, httpMethod: 'POST', status: 'success', statusCode: 200,
    requestTruncated: false, responseCaptured: false, readFailed: false,
    capture: { state: 'unmatched', sameEndpointEntries: 0, compatibleEntries: 0, closestStartDeltaMs: null } });
});

test('manual response retry reports a HAR API failure instead of silently leaving an empty placeholder', t => {
  const panel = loadPanel(t);
  panel.track(request('one', { status: 'success' }));
  panel.chrome.devtools.network.getHAR = () => { throw new Error('history unavailable'); };
  panel.node('#response-panel').querySelector('.retry-response').emit('click');
  assert.match(panel.node('#notice').textContent, /Не удалось прочитать историю Network.*history unavailable/);
  assert.equal(panel.requests.get('one').responseCaptured, undefined);
});

test('a missing batch reply is not described as an empty HTTP response', t => {
  const panel = loadPanel(t);
  const calls = [{ jsonrpc: '2.0', method: 'find', id: 1 }, { jsonrpc: '2.0', method: 'find', id: 2 }];
  panel.track(request('batch', { status: 'success', requestBodyText: JSON.stringify(calls),
    responseCaptured: true, responseBodyText: '[{"jsonrpc":"2.0","id":1,"result":true}]' }));
  const select = panel.node('#batch-select'); select.value = '1'; select.emit('change'); panel.flushFrames();
  assert.match(panel.node('#response-panel').textContent, /Ответ для выбранного вызова отсутствует/);
  assert.doesNotMatch(panel.node('#response-panel').textContent, /Chrome вернул пустое/);
});

for (const [status, error] of [['canceled', 'net::ERR_ABORTED'], ['error', 'net::ERR_CONNECTION_RESET']]) {
  test(`a partial HTTP 200 response cannot erase ${status} or its measured duration`, t => {
    const panel = loadPanel(t);
    panel.track(request('failed', { status, error, statusCode: 200, duration: 500 }));
    const partial = entry(); partial.time = 100;
    panel.finish(partial); partial.callbacks[0]('partial body');
    const actual = panel.requests.get('failed');
    assert.equal(actual.status, status);
    assert.equal(actual.error, error);
    assert.equal(actual.duration, 500);
  });
}

for (const stage of ['connect', 'message-listener', 'subscribe', 'network-listener']) {
  test(`invalidated context during ${stage} stops capture and asks to reopen DevTools`, t => {
    let panel;
    assert.doesNotThrow(() => {
      panel = loadPanel(t, { configure({ chrome, port }) {
        const fail = () => { throw new Error('Extension context invalidated.'); };
        if (stage === 'connect') chrome.runtime.connect = fail;
        if (stage === 'message-listener') port.onMessage.addListener = fail;
        if (stage === 'subscribe') port.postMessage = fail;
        if (stage === 'network-listener') chrome.devtools.network.onRequestFinished.addListener = fail;
      } });
    });
    assert.match(panel.node('#notice').textContent, /закройте.*DevTools/i);
    assert.equal(panel.state.connectionStatus, 'invalidated');
    assert.equal(panel.timers.size, 0);
    assert.equal(panel.intervals.size, 0);
    panel.advance(20000);
    assert.equal(panel.timers.size, 0);
  });
}

test('keepalive invalidation stops API use and retains the displayed history', t => {
  const panel = loadPanel(t);
  panel.track(request('pending'));
  let sends = 0;
  panel.port.postMessage = () => { sends++; throw new Error('Extension context invalidated.'); };
  assert.doesNotThrow(() => panel.tickIntervals());
  panel.flushFrames();
  assert.equal(panel.state.connectionStatus, 'invalidated');
  assert.equal(panel.requests.get('pending').status, 'interrupted');
  assert.equal(panel.intervals.size, 0);
  assert.equal(panel.port.onMessage.listeners.size, 0);
  const finished = entry(); panel.finish(finished);
  assert.equal(finished.callbacks.length, 0);
  panel.tickIntervals(); panel.advance(20000);
  assert.equal(sends, 1);
  assert.equal(panel.timers.size, 0);
  panel.node('#clear-button').emit('click');
  assert.match(panel.node('#notice').textContent, /закройте.*DevTools/i);
});

test('a worker disconnect consumes lastError and reconnects without duplicate listeners', t => {
  let connections = 0, errorReads = 0;
  const panel = loadPanel(t, { configure({ chrome, port }) {
    chrome.runtime.connect = () => { connections++; return port; };
  } });
  Object.defineProperty(panel.chrome.runtime, 'lastError', { configurable: true,
    get() { errorReads++; return { message: 'Receiving end does not exist.' }; } });
  panel.port.onDisconnect.emit();
  assert.equal(errorReads, 1);
  assert.equal(panel.state.connectionStatus, 'reconnecting');
  assert.equal(panel.timers.size, 1);
  delete panel.chrome.runtime.lastError;
  panel.advance(500);
  assert.equal(connections, 2);
  assert.equal(panel.port.onMessage.listeners.size, 1);
  assert.equal(panel.port.onDisconnect.listeners.size, 1);
  panel.track(request('restored'));
  assert.equal(panel.state.connectionStatus, 'connected');
  assert.equal(panel.node('#notice').textContent, '');
  assert.equal(panel.requests.size, 1);
});

test('missing runtime id at disconnect is terminal even without lastError', t => {
  const panel = loadPanel(t);
  delete panel.chrome.runtime.id;
  assert.doesNotThrow(() => panel.port.onDisconnect.emit());
  assert.equal(panel.state.connectionStatus, 'invalidated');
  assert.equal(panel.timers.size, 0);
});

test('an invalidated late getContent callback cannot escape or update a stale panel', t => {
  const panel = loadPanel(t);
  panel.track(request('one'));
  const finished = entry(); panel.finish(finished);
  Object.defineProperty(panel.chrome.runtime, 'lastError', { configurable: true,
    get() { throw new Error('Extension context invalidated.'); } });
  assert.doesNotThrow(() => finished.callbacks[0]('late body'));
  assert.equal(panel.requests.get('one').responseBody, null);
  assert.equal(panel.state.connectionStatus, 'invalidated');
  assert.equal(panel.matcher.active.size, 0);
});

test('an invalidated late HAR callback stops the old panel', t => {
  let receiveHar;
  const panel = loadPanel(t, { configure({ chrome }) {
    chrome.devtools.network.getHAR = callback => { receiveHar = callback; };
  } });
  panel.track(request('one'));
  delete panel.chrome.runtime.id;
  assert.doesNotThrow(() => receiveHar({ entries: [entry()] }));
  assert.equal(panel.state.connectionStatus, 'invalidated');
  assert.equal(panel.matcher.active.size, 0);
});

test('a transient subscribe failure retries without waiting for onDisconnect', t => {
  let connections = 0, subscriptions = 0;
  const panel = loadPanel(t, { configure({ chrome, port }) {
    chrome.runtime.connect = () => { connections++; return port; };
    const originalSend = port.postMessage;
    port.postMessage = message => {
      if (message.type === 'subscribe' && ++subscriptions === 1) throw new Error('Attempting to use a disconnected port object');
      originalSend(message);
    };
  } });
  assert.equal(panel.state.connectionStatus, 'reconnecting');
  panel.advance(500);
  panel.track(request('one'));
  assert.equal(panel.state.connectionStatus, 'connected');
  assert.equal(connections, 2);
  assert.equal(panel.port.onMessage.listeners.size, 1);
});

for (const asynchronous of [false, true]) {
  test(`context invalidation in getContent ${asynchronous ? 'rejection' : 'throw'} stops capture`, async t => {
    const panel = loadPanel(t);
    panel.track(request('one'));
    const finished = entry();
    finished.getContent = () => {
      const error = new Error('Extension context invalidated.');
      if (asynchronous) return Promise.reject(error);
      throw error;
    };
    assert.doesNotThrow(() => panel.finish(finished));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(panel.state.connectionStatus, 'invalidated');
    assert.equal(panel.requests.get('one').responseBody, null);
    assert.equal(panel.matcher.active.size, 0);
    assert.equal(panel.timers.size, 0);
  });
}
