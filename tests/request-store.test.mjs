import assert from 'node:assert/strict';
import test from 'node:test';
import { RequestStore, MAX_BODY_BYTES, limitText, rpcSummary } from '../request-store.mjs';
const req = (id, changes = {}) => ({ id, tabId: 1, url: 'https://api.test/rpc', httpMethod: 'POST', startedAt: 1000,
  requestBodyText: '{"jsonrpc":"2.0","method":"find","id":1}', responseBody: null, ...changes });

test('keeps bounded UTF-8 prefixes and marks incomplete bodies and headers', () => {
  const store = new RequestStore();
  const { request } = store.upsert(req('one', { requestBodyText: 'я'.repeat(MAX_BODY_BYTES),
    responseHeaders: [{ name: 'large', value: 'x'.repeat(20000) }] }));
  assert.equal(request.requestTruncated, true);
  assert.ok(Buffer.byteLength(request.requestBodyText) <= MAX_BODY_BYTES);
  assert.equal(request.responseHeadersTruncated, true);
  assert.equal(limitText('🌍', 3).text, '');
});

test('evicts oldest data by byte budget and count and accounts for replacements', () => {
  const store = new RequestStore({ maxRequests: 2, maxBytes: 10000 });
  store.upsert(req('one')); store.upsert(req('two')); store.upsert(req('three'));
  assert.deepEqual([...store.requests.keys()], ['two', 'three']);
  store.maxBytes = 600;
  store.upsert(req('four'));
  assert.ok(store.bytes <= 600);
  assert.equal(store.bytes, [...store.requests.values()].reduce((sum, request) => sum + Buffer.byteLength(JSON.stringify(request)), 0));
  store.clear(); assert.equal(store.bytes, 0);
});

test('retains captured bodies across lifecycle updates and restores RPC summaries', () => {
  const store = new RequestStore();
  store.upsert(req('one', { responseBodyText: '{"jsonrpc":"2.0","id":1,"error":{"code":-32601}}', responseCaptured: true }));
  const { request } = store.upsert(req('one', { status: 'success' }));
  assert.equal(request.responseCaptured, true);
  assert.equal(request.rpc.errors, 1);
  assert.equal(request.responseBody.error.code, -32601);
  assert.deepEqual(rpcSummary([{ jsonrpc: '2.0', result: false }, { jsonrpc: '2.0', error: { code: 2 } }]),
    { success: 1, errors: 1, codes: [2] });
});

test('keeps excessively nested JSON as bounded text without crashing serialization', () => {
  const store = new RequestStore();
  const deep = '['.repeat(5000) + '0' + ']'.repeat(5000);
  const { request } = store.upsert(req('deep', { responseBodyText: deep, responseCaptured: true }));
  assert.equal(typeof request.responseBody, 'string');
  assert.equal(request.responseBodyText, deep);
  assert.ok(store.bytes > 0);
});

test('keeps the parsed body identity on status-only updates', () => {
  const store = new RequestStore();
  const first = store.upsert(req('one')).request;
  const second = store.upsert({ ...first, status: 'success' }).request;
  assert.equal(first.requestBody, second.requestBody);
});
