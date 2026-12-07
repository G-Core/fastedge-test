/**
 * Full-Flow Integration: runner + mockOrigins
 *
 * Proves that an undici MockAgent installed via mockOrigins() intercepts
 * the ProxyWasmRunner's origin fetch inside callFullFlow. Consumers use this
 * pattern to test how their WASM app responds to specific origin statuses,
 * bodies, and headers without any real network.
 *
 * Covers both call shapes: raw runner.callFullFlow() and the ergonomic
 * runFlow() wrapper.
 */

import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { gzipSync } from 'node:zlib';
import type { ProxyWasmRunner } from '../../../../runner/ProxyWasmRunner';
import { loadCdnAppWasm, WASM_TEST_BINARIES } from '../../utils/wasm-loader';
import { createTestRunner } from '../../utils/test-helpers';
import {
  mockOrigins,
  runFlow,
  assertFinalStatus,
  assertFinalHeader,
  type MockOriginsHandle,
} from '../../../../test-framework';

describe('Full-Flow with mocked origin', () => {
  let cdnRunner: ProxyWasmRunner;
  let mocks: MockOriginsHandle | null = null;

  beforeAll(async () => {
    cdnRunner = createTestRunner();
    const cdnWasmBinary = await loadCdnAppWasm(
      'headers',
      WASM_TEST_BINARIES.cdnApps.headers.headersChange,
    );
    await cdnRunner.load(Buffer.from(cdnWasmBinary));
  }, 30000);

  afterEach(async () => {
    if (mocks) {
      await mocks.close();
      mocks = null;
    }
  });

  it('intercepts the runner origin fetch and returns the mocked response', async () => {
    mocks = mockOrigins();
    mocks
      .origin('https://origin.example')
      .intercept({ path: '/api/resource' })
      .reply(
        200,
        JSON.stringify({ message: 'mocked payload' }),
        { headers: { 'content-type': 'application/json' } },
      );

    const result = await cdnRunner.callFullFlow(
      'https://origin.example/api/resource',
      'GET',
      {},
      '',
      {},
      true,
    );

    expect(result.finalResponse.status).toBe(200);
    const body = JSON.parse(result.finalResponse.body);
    expect(body.message).toBe('mocked payload');
    // headers-change injects x-custom-response in onResponseHeaders — proves
    // the response hooks ran against the mocked origin response.
    expect(result.finalResponse.headers['x-custom-response']).toBe(
      'I am injected from onResponseHeaders',
    );
    mocks.assertAllCalled();
  }, 15000);

  it('surfaces upstream 503 so the WASM response hooks see a failure status', async () => {
    mocks = mockOrigins();
    mocks
      .origin('https://origin.example')
      .intercept({ path: '/down' })
      .reply(503, 'upstream down');

    const result = await cdnRunner.callFullFlow(
      'https://origin.example/down',
      'GET',
      {},
      '',
      {},
      true,
    );

    expect(result.finalResponse.status).toBe(503);
    expect(result.finalResponse.body).toBe('upstream down');
    mocks.assertAllCalled();
  }, 15000);

  it('assertAllCalled reports unused interceptors', async () => {
    mocks = mockOrigins();
    mocks.origin('https://origin.example').intercept({ path: '/hit' }).reply(200, 'ok');
    mocks.origin('https://origin.example').intercept({ path: '/never' }).reply(200, 'ok');

    await cdnRunner.callFullFlow(
      'https://origin.example/hit',
      'GET',
      {},
      '',
      {},
      true,
    );

    expect(() => mocks!.assertAllCalled()).toThrow();
  }, 15000);

  it('blocks unmocked origins by default — fetch fails cleanly in the runner error path', async () => {
    mocks = mockOrigins();
    mocks.origin('https://only-this.example').intercept({ path: '/' }).reply(200, 'ok');

    const result = await cdnRunner.callFullFlow(
      'https://not-mocked.example/x',
      'GET',
      {},
      '',
      {},
      true,
    );

    // The runner's fetch catch block returns status 0 + 'Fetch Failed' when
    // undici rejects the request. This is the "loud failure" contract —
    // unmocked requests don't silently escape to the real network.
    expect(result.finalResponse.status).toBe(0);
    expect(result.hookResults.onResponseHeaders.returnCode).toBeNull();
  }, 15000);

  it('composes with runFlow — pseudo-headers derived by runFlow do not reach the outbound fetch', async () => {
    // runFlow auto-derives :method / :path / :authority / :scheme so WASM
    // hooks can read them; the runner strips them before the HTTP/1.1 fetch.
    // Without that strip, the outbound fetch would throw on pseudo-headers.
    mocks = mockOrigins();
    mocks
      .origin('https://origin.example')
      .intercept({ path: '/api/resource?id=42', method: 'GET' })
      .reply(
        200,
        JSON.stringify({ via: 'runFlow' }),
        { headers: { 'content-type': 'application/json' } },
      );

    const result = await runFlow(cdnRunner, {
      url: 'https://origin.example/api/resource?id=42',
    });

    assertFinalStatus(result, 200);
    assertFinalHeader(result, 'x-custom-response', 'I am injected from onResponseHeaders');
    const body = JSON.parse(result.finalResponse.body);
    expect(body.via).toBe('runFlow');
    mocks.assertAllCalled();
  }, 15000);

  const writeApp = async (name: 'validUrlWrite' | 'validPathWrite') => {
    const runner = createTestRunner();
    await runner.load(Buffer.from(await loadCdnAppWasm('properties', WASM_TEST_BINARIES.cdnApps.properties[name])));
    return runner;
  };

  it('a request.url write sends the request there with the client\'s Host header (as nginx does)', async () => {
    // valid-url-write sets request.url to https://example.com/new-url in onRequestHeaders.
    mocks = mockOrigins();
    mocks
      .origin('https://example.com')
      .intercept({ path: '/new-url', headers: { host: 'origin.example' } })
      .reply(200, 'via rewritten');

    const result = await (await writeApp('validUrlWrite')).callFullFlow('https://origin.example/original', 'GET', {}, '', {}, true);

    expect(result.finalResponse.status).toBe(200);
    expect(result.finalResponse.body).toBe('via rewritten');
    // nginx sends it on itself: the later hooks do not run.
    expect(Object.keys(result.hookResults)).toEqual(['onRequestHeaders']);
    mocks.assertAllCalled();
  }, 15000);

  it('a rerouted request decodes a gzip response body, as fetch does', async () => {
    mocks = mockOrigins();
    mocks
      .origin('https://example.com')
      .intercept({ path: '/new-url' })
      .reply(200, gzipSync('via rewritten, gzipped'), { headers: { 'content-encoding': 'gzip', 'content-type': 'text/plain' } });

    const result = await (await writeApp('validUrlWrite')).callFullFlow('https://origin.example/original', 'GET', {}, '', {}, true);

    expect(result.finalResponse.body).toBe('via rewritten, gzipped');
    mocks.assertAllCalled();
  }, 15000);

  it('a request.path write changes the path and keeps the query', async () => {
    // valid-path-write sets request.path to /new-path in onRequestHeaders.
    mocks = mockOrigins();
    mocks
      .origin('https://origin.example')
      .intercept({ path: '/new-path?a=1' })
      .reply(200, 'via new path');

    const result = await (await writeApp('validPathWrite')).callFullFlow('https://origin.example/original?a=1', 'GET', {}, '', {}, true);

    expect(result.finalResponse.status).toBe(200);
    expect(result.finalResponse.body).toBe('via new path');
    // The later hooks read the new path, without the query (core-proxy).
    expect(result.hookResults.onResponseHeaders?.properties).toMatchObject({
      'request.path': '/new-path',
      'request.query': 'a=1',
      'request.url': 'https://origin.example/new-path',
    });
    mocks.assertAllCalled();
  }, 15000);
});
