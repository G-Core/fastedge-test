import { describe, it, expect } from "vitest";
import { applyRequestWrites, runCdnFlow, type CdnFlowHost, type CdnHook, type FlowHookRunner } from "../../../runner/cdnFlow";
import type { HookCall, HookResult } from "../../../runner/types";

/** A runner that echoes its call, adding x-<hook>: <name> to the request or response headers. */
const marker = (name: string): FlowHookRunner => ({
  async callHook(call: HookCall): Promise<HookResult> {
    const response = call.response ?? { headers: {}, body: "" };
    const request = { headers: call.request.headers, body: call.request.body };
    const output = call.hook.startsWith("onRequest")
      ? { request: { ...request, headers: { ...request.headers, [`x-${call.hook}`]: name } }, response }
      : { request, response: { ...response, headers: { ...response.headers, [`x-${call.hook}`]: name } } };
    return { returnCode: 0, logs: [], input: { request, response }, output, properties: call.properties };
  },
});
const trapping: FlowHookRunner = { callHook: async () => { throw new Error("unreachable"); } };

const host = (runners: Partial<Record<CdnHook, FlowHookRunner>>, onHookError?: CdnFlowHost["onHookError"]): CdnFlowHost => ({
  runnerFor: (hook) => runners[hook],
  start: () => {},
  calculatedProperties: () => ({}),
  log: () => {},
  onHookError,
});
const call = (): HookCall => ({ hook: "", request: { headers: {}, body: "" }, properties: {} });

describe("runCdnFlow", () => {
  it("skips hooks without an app and passes the request through", async () => {
    const result = await runCdnFlow(host({ onRequestHeaders: marker("a"), onResponseBody: marker("b") }), call(), "built-in");
    expect(Object.keys(result.hookResults)).toEqual(["onRequestHeaders", "onResponseBody"]);
    expect(JSON.parse(result.finalResponse.body).reqHeaders["x-onRequestHeaders"]).toBe("a");
    expect(result.finalResponse.headers["x-onResponseBody"]).toBe("b");
  });

  it("a trap with interrupt_on_error ends the request with 531", async () => {
    const result = await runCdnFlow(host({ onRequestHeaders: trapping, onResponseBody: marker("b") }, () => "interrupt"), call(), "built-in");
    expect(result.finalResponse.status).toBe(531);
    expect(result.hookResults.onRequestHeaders.logs[0].message).toContain("onRequestHeaders failed: unreachable");
    expect(result.hookResults.onResponseBody).toBeUndefined();
  });

  it("a trap without interrupt_on_error goes on as if the hook had not run", async () => {
    const result = await runCdnFlow(host({ onResponseHeaders: trapping, onResponseBody: marker("b") }, () => "continue"), call(), "built-in");
    expect(result.finalResponse.status).toBe(200);
    expect(result.finalResponse.headers["x-onResponseBody"]).toBe("b");
    expect(result.hookResults.onResponseHeaders.returnCode).toBeNull();
  });

  it("without an error handler a trap propagates (single app)", async () => {
    await expect(runCdnFlow(host({ onRequestHeaders: trapping }), call(), "built-in")).rejects.toThrow("unreachable");
  });
});

describe("applyRequestWrites (onRequestHeaders url / host / path / query writes, as nginx applies them)", () => {
  const apply = (writes: [string, string][], from = "https://client.example/a?orig=1") => {
    const { url, direct } = applyRequestWrites(new URL(from), writes);
    return { url: url.href, direct };
  };

  it("path: keeps the query; a ? in it starts the new query", () => {
    expect(apply([["request.path", "/p2"]])).toEqual({ url: "https://client.example/p2?orig=1", direct: false });
    expect(apply([["request.path", "/p2?pq=1"]])).toEqual({ url: "https://client.example/p2?pq=1", direct: false });
  });

  it("query: replaces the query", () => {
    expect(apply([["request.query", "q=1"]])).toEqual({ url: "https://client.example/a?q=1", direct: false });
  });

  it("url: an absolute URL replaces everything and goes direct; anything else is ignored", () => {
    expect(apply([["request.url", "http://other.example/u?u=1"]])).toEqual({ url: "http://other.example/u?u=1", direct: true });
    expect(apply([["request.url", "/u2?u=2"]])).toEqual({ url: "https://client.example/a?orig=1", direct: false });
  });

  it("url and host writes without a port use the default port, not the client's", () => {
    expect(apply([["request.url", "https://other.example/u"]], "https://client.example:8443/a")).toEqual({ url: "https://other.example/u", direct: true });
    expect(apply([["request.host", "other.example"]], "https://client.example:8443/a")).toEqual({ url: "http://other.example/a", direct: true });
  });

  it("host: a value that is not a host is ignored, as nginx fails to parse it", () => {
    expect(apply([["request.host", ""]])).toEqual({ url: "https://client.example/a?orig=1", direct: false });
    expect(apply([["request.host", "example.com:invalid"]])).toEqual({ url: "https://client.example/a?orig=1", direct: false });
  });

  it("host: http://<host>, path and query kept, direct; in order with the other writes", () => {
    expect(apply([["request.host", "other.example"]])).toEqual({ url: "http://other.example/a?orig=1", direct: true });
    expect(apply([["request.path", "/anything/h"], ["request.host", "https://other.example"]])).toEqual({ url: "https://other.example/anything/h?orig=1", direct: true });
  });
});

describe("runCdnFlow after onRequestHeaders writes", () => {
  const writing = (writes: [string, string][]): FlowHookRunner => ({
    async callHook(call: HookCall): Promise<HookResult> {
      const result = await marker("w").callHook(call);
      return call.hook === "onRequestHeaders" ? { ...result, requestWrites: writes } : result;
    },
  });

  it("a url write skips onRequestBody and the response hooks", async () => {
    const r = writing([["request.url", "http://fastedge-builtin.debug/x"]]);
    const result = await runCdnFlow(host({ onRequestHeaders: r, onRequestBody: r, onResponseHeaders: r, onResponseBody: r }), { hook: "onRequestHeaders", request: { headers: {}, body: "" }, properties: {} }, "https://client.example/a");
    expect(Object.keys(result.hookResults)).toEqual(["onRequestHeaders"]);
    expect(JSON.parse(result.finalResponse.body).requestUrl).toBe("http://fastedge-builtin.debug/x");
  });
});

describe("runCdnFlow with a declared origin", () => {
  it("the origin gets the path and query after the writes (the later hooks' request.url has no query)", async () => {
    const urls: string[] = [];
    const r: FlowHookRunner = {
      async callHook(c: HookCall): Promise<HookResult> {
        const result = await marker("w").callHook(c);
        return c.hook === "onRequestHeaders" ? { ...result, requestWrites: [["request.path", "/b"]] } : result;
      },
    };
    const h: CdnFlowHost = {
      ...host({ onRequestHeaders: r, onResponseHeaders: r }),
      origin: async (req) => {
        urls.push(req.url);
        return { status: 200, statusText: "OK", headers: {}, body: "", contentType: "text/plain", isBase64: false };
      },
    };
    const result = await runCdnFlow(h, call(), "https://client.example/a?q=1");
    expect(urls).toEqual(["https://client.example/b?q=1"]);
    expect(result.hookResults.onResponseHeaders.properties).toMatchObject({ "request.url": "https://client.example/b", "request.query": "q=1" });
  });
});
