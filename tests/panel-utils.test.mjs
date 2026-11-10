import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCurl,
  buildSearchText,
  formatDuration,
  getDisplayUrl,
  normalize,
  parseJson,
  prettyValue,
  statusLabel,
} from "../panel-utils.mjs";

const request = {
  method: "users.find",
  httpMethod: "POST",
  url: "https://users.example/rpc",
  status: "success",
  statusCode: 200,
  error: "",
  requestBody: { jsonrpc: "2.0", method: "users.find", params: { name: "O'Reilly" } },
  requestBodyText: "{\"name\":\"O'Reilly\"}",
  responseBody: { result: true },
  requestHeaders: [{ name: "content-type", value: "application/json" }],
  startedAt: 1000,
  duration: 1250,
};

test("formats and indexes request data", () => {
  assert.deepEqual(parseJson("{\"ok\":true}"), { ok: true });
  assert.equal(parseJson("not json"), null);
  assert.equal(normalize("  USERS.Find "), "users.find");
  assert.match(buildSearchText(request), /users\.find/);
  assert.equal(getDisplayUrl(request.url), "users.example/rpc");
  assert.equal(formatDuration(request), "1.25 с");
  assert.equal(statusLabel(request), "200");
  assert.equal(prettyValue({ ok: true }), "{\n  \"ok\": true\n}");
});

test("builds a shell-safe cURL command", () => {
  const curl = buildCurl(request);
  assert.match(curl, /-H 'content-type: application\/json'/);
  assert.match(curl, /O'\\''Reilly/);
});

test('quotes the HTTP method without allowing shell command substitution', async () => {
  const { spawnSync } = await import('node:child_process');
  const method = 'X`method_probe`';
  const curl = buildCurl({ ...request, httpMethod: method });
  const script = 'method_probe() { printf SUBSTITUTED; }\ncurl() { printf "%s\\n" "$@"; }\n' + curl;
  const result = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.ok(result.stdout.includes(method));
  assert.ok(!result.stdout.includes('SUBSTITUTED'));
  assert.throws(() => buildCurl({ ...request, requestTruncated: true }), /усечены/);
});

test('filters RPC errors and slow requests without treating interrupted durations as running', async () => {
  const { matchesFilters, statusLabel } = await import('../panel-utils.mjs');
  const rpcError = { ...request, rpc: { errors: 1, success: 0, codes: [-32601] } };
  assert.match(statusLabel(rpcError), /RPC error.*200/);
  assert.equal(matchesFilters(rpcError, { status: 'errors' }), true);
  assert.equal(matchesFilters({ ...request, status: 'pending', duration: null }, { status: 'slow', slowMs: 1000 }, 2100), true);
  assert.equal(matchesFilters({ ...request, status: 'interrupted', duration: null }, { status: 'slow', slowMs: 1000 }, 2100), false);
});

test('maps batch replies by typed id, supports notifications, and refuses duplicate replies', async () => {
  const { batchCalls } = await import('../panel-utils.mjs');
  const calls = batchCalls({ requestBody: [{ id: 1 }, { id: '1' }, { method: 'notify' }, { id: 2 }],
    responseBody: [{ id: '1', result: 'string' }, { id: 2 }, { id: 1, result: 'number' }, { id: 2 }] });
  assert.equal(calls[0].response.result, 'number');
  assert.equal(calls[1].response.result, 'string');
  assert.equal(calls[2].notification, true);
  assert.equal(calls[3].ambiguous, true);
});

test('redacts both parsed and raw export bodies, headers and URL secrets without mutating the source', async () => {
  const { exportRequests } = await import('../panel-utils.mjs');
  const original = { ...request, url: 'https://user:pass@api.test/rpc?access_token=secret',
    requestHeaders: [{ name: 'Authorization', value: 'Bearer secret' }],
    responseHeaders: [{ name: 'Set-Cookie', value: 'secret' }],
    requestBody: { params: { password: 'secret', nested: [{ api_key: 'secret', safe: 1 }] } },
    requestBodyText: '{"password":"secret"}', responseBody: '<html>secret</html>', responseBodyText: '<html>secret</html>' };
  const safe = exportRequests([original]);
  assert.ok(!safe.includes('Bearer secret'));
  assert.ok(!safe.includes('"secret"'));
  assert.ok(!safe.includes('<html>'));
  assert.equal(original.requestBody.params.password, 'secret');
  assert.equal(JSON.parse(exportRequests([original], { redact: false })).requests[0].requestBody.params.password, 'secret');
});

test('redacts CSRF tokens and custom access keys from headers and JSON exports', async () => {
  const { exportRequests } = await import('../panel-utils.mjs');
  const original = { ...request, requestHeaders: [
    { name: 'X-CSRF-TOKEN', value: 'csrf-example' },
    { name: 'X-XSRF-TOKEN', value: 'xsrf-example' },
    { name: 'x-tochka-access-key', value: 'access-example' }],
    requestBody: { csrf_token: 'body-token', access_key: 'body-key', safe: 'keep' } };
  const exported = exportRequests([original]);
  for (const secret of ['csrf-example', 'xsrf-example', 'access-example', 'body-token', 'body-key']) {
    assert.ok(!exported.includes(secret));
  }
  assert.ok(exported.includes('keep'));
  assert.equal(original.requestHeaders[0].value, 'csrf-example');
});
