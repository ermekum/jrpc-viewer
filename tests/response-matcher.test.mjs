import assert from 'node:assert/strict';
import test from 'node:test';
import { ResponseMatcher, findRequestForEntry, decodeContent, MATCH_WINDOW_MS, PENDING_ENTRY_TTL_MS, MAX_PENDING_ENTRIES } from '../response-matcher.mjs';
import { MAX_BODY_BYTES } from '../request-store.mjs';
import { clock } from './helpers/panel-harness.mjs';
const start = Date.parse('2026-07-08T12:00:00Z');
const body = '{"jsonrpc":"2.0","method":"find","id":1}';
const req = (id = 'one', changes = {}) => ({ id, url: 'https://api.test/rpc', httpMethod: 'POST', startedAt: start,
  requestBodyText: body, ...changes });
const entry = (changes = {}) => ({ request: { url: 'https://api.test/rpc', method: 'POST' },
  startedDateTime: new Date(start).toISOString(), response: { status: 200 }, getContent() {}, ...changes });
function matcher(t, requests = new Map()) {
  const time = clock();
  const results = [], errors = [];
  const instance = new ResponseMatcher({ requests, ...time,
    onResponse(request, finished, content) { request.responseCaptured = true; results.push({ request, content }); },
    onError(request, message) { errors.push(message); } });
  t.after(() => instance.clear());
  return { instance, results, errors, requests, ...time };
}

function windowTimer(callback) {
  // Browser global timer functions reject an arbitrary object as their receiver.
  // Node timers and our ordinary fake clock do not enforce that Web IDL rule.
  return function (...args) {
    if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
    return callback(...args);
  };
}

for (const completion of ['response', 'timeout', 'clear']) {
  test(`browser-compatible timer receivers allow ${completion} without leaving a reserved request`, () => {
    const time = clock();
    const tracked = req();
    let receive;
    const results = [], errors = [];
    const instance = new ResponseMatcher({ requests: new Map([['one', tracked]]), now: time.now,
      setTimeout: windowTimer(time.setTimeout), clearTimeout: windowTimer(time.clearTimeout),
      onResponse(request, finished, content) { results.push(content.text); },
      onError(request, message) { errors.push(message); } });
    assert.doesNotThrow(() => instance.add(entry({ getContent(callback) { receive = callback; } })));
    assert.equal(typeof receive, 'function', 'getContent must actually start');
    if (completion === 'response') receive('{"result":true}');
    if (completion === 'timeout') time.advance(5000);
    if (completion === 'clear') instance.clear();
    assert.equal(instance.reserved.size, 0);
    assert.equal(instance.active.size, 0);
    assert.equal(time.timers.size, 0);
    assert.equal(results.length, completion === 'response' ? 1 : 0);
    assert.equal(errors.length, completion === 'timeout' ? 1 : 0);
  });
}

test('a timer setup failure is reported and cannot strand a reserved request', () => {
  const errors = [];
  const instance = new ResponseMatcher({ requests: new Map([['one', req()]]),
    setTimeout() { throw new Error('timer unavailable'); }, clearTimeout() { assert.fail('no timer was scheduled'); },
    onResponse() { assert.fail('no body was read'); }, onError(request, message) { errors.push(message); } });
  assert.doesNotThrow(() => instance.add(entry({ getContent() { assert.fail('cannot start without timeout'); } })));
  assert.deepEqual(errors, ['timer unavailable']);
  assert.equal(instance.reserved.size, 0);
  assert.equal(instance.active.size, 0);
});

test('rejects distant, invalid and ambiguous timestamps', () => {
  const requests = new Map([['one', req()]]);
  assert.equal(findRequestForEntry(entry({ startedDateTime: new Date(start + MATCH_WINDOW_MS + 1).toISOString() }), requests), null);
  assert.equal(findRequestForEntry(entry({ startedDateTime: 'invalid' }), requests), null);
  requests.set('two', req('two'));
  assert.equal(findRequestForEntry(entry(), requests), null);
});

test('matches a unique full RPC request across clocks instead of rejecting a start-time offset', () => {
  const tracked = req();
  const requests = new Map([['one', tracked]]);
  const finished = entry({ startedDateTime: new Date(start + 7200).toISOString(),
    request: { url: tracked.url, method: 'POST', postData: { text: body } } });
  assert.equal(findRequestForEntry(finished, requests), tracked);
  requests.set('duplicate', req('duplicate', { startedAt: start + 20 }));
  assert.equal(findRequestForEntry(finished, requests), null, 'reused RPC ids/bodies are ambiguous across clocks');
  requests.get('duplicate').responseCaptured = true;
  assert.equal(findRequestForEntry(finished, requests), null, 'consumed duplicates still prevent unsafe fallback');
});

test('uses a unique transport request id when HAR has no postData, while preserving HTTP method checks', () => {
  const tracked = req('one', { requestHeaders: [{ name: 'X-Request-ID', value: 'transport-one' }] });
  const requests = new Map([['one', tracked], ['two', req('two', {
    requestHeaders: [{ name: 'x-request-id', value: 'transport-two' }] })]]);
  const finished = entry({ startedDateTime: new Date(start + 7200).toISOString(), request: {
    url: tracked.url, method: 'POST', headers: [{ name: 'x-request-id', value: 'transport-one' }] } });
  assert.equal(findRequestForEntry(finished, requests), tracked);
  finished.request.method = 'GET';
  assert.equal(findRequestForEntry(finished, requests), null);
  finished.request.method = 'POST';
  finished.request.headers[0].value = 'unrelated';
  finished.startedDateTime = new Date(start).toISOString();
  assert.equal(findRequestForEntry(finished, requests), null, 'time cannot override conflicting transport ids');
});

test('does not use distant notifications, missing ids, truncated or conflicting bodies as identity', () => {
  for (const text of ['{"jsonrpc":"2.0","method":"notify"}', '{"jsonrpc":"2.0","method":"find","id":null}', 'not JSON']) {
    const tracked = req('one', { requestBodyText: text });
    const finished = entry({ startedDateTime: new Date(start + 7200).toISOString(), request: {
      url: tracked.url, method: 'POST', postData: { text } } });
    assert.equal(findRequestForEntry(finished, new Map([['one', tracked]])), null);
  }
  const tracked = req('one', { requestHeaders: [{ name: 'x-request-id', value: 'transport-one' }] });
  const finished = entry({ request: { url: tracked.url, method: 'POST',
    headers: tracked.requestHeaders, postData: { text: body + ' ' } } });
  assert.equal(findRequestForEntry(finished, new Map([['one', tracked]])), null);
});

test('a repeated consumed entry cannot fall through to a different request with the same body', () => {
  const requests = new Map([['one', req('one', { responseCaptured: true })], ['two', req('two', { startedAt: start + 50 })]]);
  assert.equal(findRequestForEntry(entry(), requests), null);
});

test('does not deduplicate parallel entries sharing a millisecond when transport ids differ', t => {
  const headers = id => [{ name: 'x-request-id', value: `transport-${id}` }];
  const h = matcher(t, new Map(['one', 'two'].map(id => [id, req(id, { requestHeaders: headers(id) })])));
  for (const id of ['two', 'one']) {
    h.instance.add(entry({ request: { url: 'https://api.test/rpc', method: 'POST', headers: headers(id) },
      getContent(cb) { cb(id); } }));
  }
  assert.deepEqual(h.results.map(result => [result.request.id, result.content.text]), [['two', 'two'], ['one', 'one']]);
});

test('supports typed batch identities across clocks but refuses duplicate batch ids', () => {
  const batch = [{ jsonrpc: '2.0', method: 'find', id: 1 }, { jsonrpc: '2.0', method: 'find', id: '1' },
    { jsonrpc: '2.0', method: 'notify' }];
  for (const duplicate of [false, true]) {
    if (duplicate) batch[1].id = 1;
    const text = JSON.stringify(batch);
    const tracked = req('one', { requestBodyText: text });
    const finished = entry({ startedDateTime: new Date(start + 7200).toISOString(),
      request: { url: tracked.url, method: 'POST', postData: { text } } });
    assert.equal(findRequestForEntry(finished, new Map([['one', tracked]])), duplicate ? null : tracked);
  }
});

test('diagnoses an unmatched or active response without including request data', t => {
  const tracked = req();
  const h = matcher(t, new Map([['one', tracked]]));
  h.instance.add(entry({ startedDateTime: new Date(start + 2000).toISOString() }));
  assert.deepEqual(h.instance.diagnose(tracked), { state: 'unmatched', sameEndpointEntries: 1,
    compatibleEntries: 1, closestStartDeltaMs: 2000 });
  h.instance.add(entry());
  assert.deepEqual(h.instance.diagnose(tracked), { state: 'reading', elapsedMs: 0, timeoutMs: 5000 });
});

test('reserves before asynchronous getContent and deduplicates HAR/live deliveries', t => {
  const h = matcher(t, new Map([['one', req()]]));
  const callbacks = [];
  const finished = entry({ getContent(cb) { callbacks.push(cb); } });
  h.instance.add(finished);
  h.instance.add({ ...finished });
  assert.equal(callbacks.length, 1);
  callbacks[0]('{"result":1}');
  callbacks[0]('{"result":2}');
  h.instance.add({ ...finished });
  assert.equal(h.results.length, 1);
  assert.equal(h.results[0].content.text, '{"result":1}');
});

test('retries a response delivered before the request', t => {
  const h = matcher(t);
  h.instance.add(entry({ getContent(cb) { cb('{"result":1}'); } }));
  assert.equal(h.results.length, 0);
  h.requests.set('one', req());
  h.instance.retry();
  assert.equal(h.results.length, 1);
});

test('pending entries expire and have a size limit', t => {
  const h = matcher(t);
  for (let i = 0; i < MAX_PENDING_ENTRIES + 1; i++) {
    h.instance.add(entry({ startedDateTime: new Date(start + i).toISOString() }));
  }
  assert.equal(h.instance.pending.size, MAX_PENDING_ENTRIES);
  h.advance(PENDING_ENTRY_TTL_MS + 1);
  h.instance.retry();
  assert.equal(h.instance.pending.size, 0);
});

test('clear invalidates callbacks and historical HAR entries', t => {
  const h = matcher(t, new Map([['one', req()]]));
  let callback;
  const finished = entry({ getContent(cb) { callback = cb; } });
  h.instance.add(finished);
  h.instance.clear(start + 1);
  callback('{"result":1}');
  h.instance.add(finished);
  assert.equal(h.results.length, 0);
  assert.equal(h.instance.pending.size, 0);
});

test('timeouts release reservations and allow an explicit retry', t => {
  const h = matcher(t, new Map([['one', req()]]));
  h.instance.add(entry());
  h.advance(5000);
  assert.equal(h.errors.length, 1);
  assert.equal(h.instance.reserved.size, 0);
  h.instance.add(entry({ getContent(cb) { cb('ok'); } }));
  assert.equal(h.results.length, 1);
});

test('handles throws, runtime errors, and Promise-returning getContent', async t => {
  const h = matcher(t, new Map([['one', req()]]));
  h.instance.add(entry({ getContent() { throw new Error('not available'); } }));
  assert.equal(h.errors[0], 'not available');
  h.instance.lastError = () => 'runtime failure';
  h.instance.add(entry({ getContent(cb) { cb('ignored'); } }));
  assert.equal(h.errors[1], 'runtime failure');
  h.instance.lastError = () => null;
  h.instance.add(entry({ getContent() { return Promise.resolve({ content: 'ok', encoding: '' }); } }));
  await Promise.resolve();
  assert.equal(h.results[0].content.text, 'ok');
});

test('decodes UTF-8 base64 and bounds plain and encoded content', () => {
  const json = '{"result":"Привет 🌍"}';
  assert.equal(decodeContent(Buffer.from(json).toString('base64'), 'base64').text, json);
  assert.equal(decodeContent({ content: json, encoding: '' }).text, json);
  const large = 'я'.repeat(MAX_BODY_BYTES);
  for (const result of [decodeContent(large), decodeContent(Buffer.from(large).toString('base64'), 'base64')]) {
    assert.equal(result.truncated, true);
    assert.ok(Buffer.byteLength(result.text) <= MAX_BODY_BYTES);
    assert.ok(!result.text.includes('\uFFFD'));
  }
  assert.throws(() => decodeContent('x', 'gzip'), /кодировка/);
  assert.throws(() => decodeContent('!!!', 'base64'));
});

test('does not match a truncated request body or a consumed request', () => {
  const finished = entry({ request: { url: 'https://api.test/rpc', method: 'POST', postData: { text: body } } });
  for (const changes of [{ requestTruncated: true }, { responseCaptured: true }]) {
    assert.equal(findRequestForEntry(finished, new Map([['one', req('one', changes)]])), null);
  }
});

test('redirects match the explicit final URL/method and ignore intermediate responses', t => {
  const h = matcher(t, new Map([['one', req('one', { finalUrl: 'https://api.test/redirect', currentHttpMethod: 'GET', hopStartedAt: start + 100 })]]));
  h.instance.add(entry({ response: { status: 302, redirectURL: 'https://api.test/redirect' }, getContent() { assert.fail('redirect body'); } }));
  h.instance.add(entry({ request: { url: 'https://api.test/redirect', method: 'GET' },
    startedDateTime: new Date(start + 100).toISOString(), getContent(cb) { cb('final response'); } }));
  assert.equal(h.results.length, 1);
});

test('does not compare original transport headers against a redirect hop', () => {
  const tracked = req('one', { finalUrl: 'https://api.test/final', currentHttpMethod: 'GET', hopStartedAt: start + 100,
    requestHeaders: [{ name: 'x-request-id', value: 'original-id' }] });
  const finished = entry({ startedDateTime: new Date(start + 100).toISOString(), request: {
    url: tracked.finalUrl, method: 'GET', headers: [{ name: 'x-request-id', value: 'redirect-id' }] } });
  assert.equal(findRequestForEntry(finished, new Map([['one', tracked]])), tracked);
});

test('limits concurrent body reads and drains the queue as callbacks finish', t => {
  const requests = new Map();
  const h = matcher(t, requests);
  const callbacks = [];
  for (let i = 0; i < 20; i++) {
    const url = `https://api.test/${i}`;
    requests.set(String(i), req(String(i), { url }));
    h.instance.add(entry({ request: { url, method: 'POST' }, getContent(cb) { callbacks.push(cb); } }));
  }
  assert.equal(callbacks.length, 8);
  for (let i = 0; i < 20; i++) callbacks[i]('ok');
  assert.equal(h.results.length, 20);
  assert.equal(h.instance.pending.size, 0);
  assert.equal(h.instance.pendingBytes, 0);
});

test('evicted in-flight requests do not stall remaining queued reads', t => {
  const h = matcher(t);
  const callbacks = [];
  for (let i = 0; i < 9; i++) {
    const url = `https://api.test/${i}`;
    h.requests.set(String(i), req(String(i), { url }));
    h.instance.add(entry({ request: { url, method: 'POST' }, getContent(cb) { callbacks.push(cb); } }));
  }
  h.requests.delete('0'); callbacks[0]('discarded');
  assert.equal(callbacks.length, 9);
  callbacks[8]('kept');
  assert.equal(h.results.at(-1).request.id, '8');
});
