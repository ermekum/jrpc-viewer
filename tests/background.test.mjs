import assert from 'node:assert/strict';
import test from 'node:test';
import { createBackground, decodeRequestBody } from '../background.js';
import { event, clock } from './helpers/panel-harness.mjs';
const KEY = 'jrpc-viewer-session-v1';
const body = JSON.stringify({ jsonrpc: '2.0', method: 'users.find', id: 1 });
function details(id = 'one', overrides = {}) {
  return { requestId: id, tabId: 7, method: 'POST', url: 'https://users.example/rpc', timeStamp: 1000,
    requestBody: { raw: [{ bytes: new TextEncoder().encode(body).buffer }] }, ...overrides };
}
async function harness(t, { stored = {}, get, failWrite = false } = {}) {
  const timers = clock();
  const messages = [];
  const api = { runtime: { onConnect: event() }, webRequest: {},
    tabs: { onRemoved: event(), create() {} }, action: { onClicked: event() },
    storage: { session: {
      get: get || (async () => structuredClone(stored)),
      async set(value) { if (failWrite) throw new Error('quota'); Object.assign(stored, structuredClone(value)); },
    } } };
  for (const name of ['onBeforeRequest', 'onBeforeSendHeaders', 'onHeadersReceived', 'onCompleted', 'onErrorOccurred']) api.webRequest[name] = event();
  const worker = createBackground(api, timers);
  t.after(() => worker.dispose());
  const port = { name: 'jrpc-viewer-panel', onMessage: event(), onDisconnect: event(),
    postMessage(message) { messages.push(structuredClone(message)); } };
  api.runtime.onConnect.emit(port);
  port.onMessage.emit({ type: 'subscribe', tabId: 7 });
  return { worker, api, port, messages, stored, ...timers,
    async settle() { await worker.ready; await Promise.resolve(); },
    async emit(name, value) { api.webRequest[name].emit(value); await worker.ready; await Promise.resolve(); },
  };
}

test('tracks 504 and canceled JSON-RPC requests', async t => {
  const h = await harness(t); await h.settle();
  await h.emit('onBeforeRequest', details());
  assert.equal(h.worker.store.requests.get('one').status, 'pending');
  await h.emit('onHeadersReceived', { requestId: 'one', statusCode: 504, statusLine: 'HTTP/2 504 Gateway Timeout', responseHeaders: [{ name: 'server', value: 'gateway' }] });
  await h.emit('onCompleted', { requestId: 'one', statusCode: 504, timeStamp: 1350 });
  assert.equal(h.worker.store.requests.get('one').status, 'error');
  assert.equal(h.worker.store.requests.get('one').duration, 350);
  await h.emit('onBeforeRequest', details('two'));
  await h.emit('onErrorOccurred', { requestId: 'two', error: 'net::ERR_ABORTED', timeStamp: 1125 });
  assert.equal(h.worker.store.requests.get('two').status, 'canceled');
});

test('restores history, marks unfinished requests, and persists response bodies', async t => {
  const stored = {};
  const first = await harness(t, { stored }); await first.settle();
  await first.emit('onBeforeRequest', details());
  await first.emit('onBeforeRequest', details('two'));
  await first.emit('onCompleted', { requestId: 'two', statusCode: 200, timeStamp: 1250 });
  first.port.onMessage.emit({ type: 'response', requestId: 'two', startedAt: 1000,
    changes: { responseBodyText: '{"jsonrpc":"2.0","id":1,"result":"saved"}', responseCaptured: true } });
  await first.settle(); await first.worker.flush(); first.worker.dispose();
  const second = await harness(t, { stored }); await second.settle();
  assert.equal(second.worker.store.requests.get('one').status, 'interrupted');
  assert.equal(second.worker.store.requests.get('two').responseBody.result, 'saved');
  await second.emit('onCompleted', { requestId: 'one', statusCode: 200, timeStamp: 1500 });
  assert.equal(second.worker.store.requests.get('one').status, 'success');
  assert.equal(second.worker.store.requests.get('one').error, '');
});

test('registers before asynchronous restoration and processes queued lifecycle events in order', async t => {
  let restore;
  const h = await harness(t, { get: () => new Promise(resolve => { restore = resolve; }) });
  h.api.webRequest.onBeforeRequest.emit(details());
  h.api.webRequest.onCompleted.emit({ requestId: 'one', statusCode: 200, timeStamp: 1300 });
  assert.equal(h.worker.store.requests.size, 0);
  restore({}); await h.settle();
  assert.equal(h.worker.store.requests.get('one').status, 'success');
  assert.equal(h.worker.store.requests.get('one').duration, 300);
});

test('clear and tab close are durable and stale responses cannot recreate removed requests', async t => {
  const h = await harness(t); await h.settle();
  await h.emit('onBeforeRequest', details());
  h.port.onMessage.emit({ type: 'clear' }); await h.settle();
  h.port.onMessage.emit({ type: 'response', requestId: 'one', startedAt: 1000, changes: { responseBodyText: 'late' } });
  await h.settle(); await h.worker.flush();
  assert.equal(h.stored[KEY].requests.length, 0);
  await h.emit('onBeforeRequest', details('two'));
  h.api.tabs.onRemoved.emit(7); await h.settle(); await h.worker.flush();
  assert.equal(h.stored[KEY].requests.length, 0);
});

test('validates response ownership and original start time', async t => {
  const h = await harness(t); await h.settle();
  await h.emit('onBeforeRequest', details());
  await h.emit('onBeforeRequest', details('foreign', { tabId: 8 }));
  for (const [requestId, startedAt] of [['foreign', 1000], ['one', 999]]) {
    h.port.onMessage.emit({ type: 'response', requestId, startedAt, changes: { responseCaptured: true, responseBodyText: 'wrong' } });
  }
  await h.settle();
  assert.equal(h.worker.store.requests.get('one').responseCaptured, false);
  assert.equal(h.worker.store.requests.get('foreign').responseCaptured, false);
});

test('preserves the original request and elapsed time across a POST to GET redirect', async t => {
  const h = await harness(t); await h.settle();
  await h.emit('onBeforeRequest', details());
  await h.emit('onBeforeRequest', details('one', { method: 'GET', url: 'https://users.example/final', timeStamp: 1100, requestBody: undefined }));
  await h.emit('onCompleted', { requestId: 'one', statusCode: 200, timeStamp: 1500 });
  const request = h.worker.store.requests.get('one');
  assert.equal(request.httpMethod, 'POST');
  assert.equal(request.requestBodyText, body);
  assert.equal(request.currentHttpMethod, 'GET');
  assert.equal(request.finalUrl, 'https://users.example/final');
  assert.equal(request.duration, 500);
});

test('reports storage failures without stopping capture', async t => {
  const h = await harness(t, { failWrite: true }); await h.settle();
  await h.emit('onBeforeRequest', details()); await h.worker.flush();
  assert.equal(h.worker.store.requests.size, 1);
  assert.ok(h.messages.some(message => message.type === 'storage-warning' && message.message.includes('quota')));
});

test('decodes UTF-8 split across raw chunks and limits retained input', () => {
  const bytes = new TextEncoder().encode('Привет');
  assert.equal(decodeRequestBody({ raw: [{ bytes: bytes.slice(0, 1).buffer }, { bytes: bytes.slice(1).buffer }] }).text, 'Привет');
  const large = decodeRequestBody({ raw: [{ bytes: new Uint8Array(200000).fill(65).buffer }] });
  assert.equal(large.truncated, true);
  assert.equal(large.text.length, 128 * 1024);
});

test('keeps original request headers when redirect headers arrive', async t => {
  const h = await harness(t); await h.settle();
  await h.emit('onBeforeRequest', details());
  await h.emit('onBeforeSendHeaders', { requestId: 'one', requestHeaders: [{ name: 'x-source', value: 'original' }] });
  await h.emit('onBeforeRequest', details('one', { method: 'GET', url: 'https://users.example/final', timeStamp: 1100 }));
  await h.emit('onBeforeSendHeaders', { requestId: 'one', requestHeaders: [{ name: 'x-source', value: 'redirect' }] });
  assert.equal(h.worker.store.requests.get('one').requestHeaders[0].value, 'original');
});

test('persists HAR completion when webRequest completion has not arrived', async t => {
  const h = await harness(t); await h.settle();
  await h.emit('onBeforeRequest', details());
  h.port.onMessage.emit({ type: 'response', requestId: 'one', startedAt: 1000,
    changes: { status: 'success', statusCode: 200, duration: 50, finishedAt: 1050,
      responseCaptured: true, responseBodyText: '{"jsonrpc":"2.0","id":1,"result":true}' } });
  await h.settle(); await h.worker.flush();
  assert.equal(h.stored[KEY].requests[0].status, 'success');
  assert.equal(h.stored[KEY].requests[0].duration, 50);
});
