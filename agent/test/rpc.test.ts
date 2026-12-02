import { test } from "node:test";
import assert from "node:assert/strict";

import { isTransportError, withRpcFailover } from "../src/rpc.ts";

class ProviderError extends Error {
  cause: number;
  constructor(message: string, cause: number) {
    super(message);
    this.cause = cause;
  }
}

class TypedError extends Error {
  type: string;
  constructor(message: string, type: string) {
    super(message);
    this.type = type;
  }
}

// Mirrors near-js providers: public methods call this.sendJsonRpc.
class FakeProvider {
  calls = 0;
  url: string;
  fail: () => Error | undefined;
  constructor(url: string, fail: () => Error | undefined) {
    this.url = url;
    this.fail = fail;
  }
  async sendJsonRpc(method: string, _params: unknown): Promise<unknown> {
    this.calls++;
    const error = this.fail();
    if (error) throw error;
    return `${method}@${this.url}`;
  }
  async status(): Promise<unknown> {
    return this.sendJsonRpc("status", []);
  }
}

test("isTransportError separates rate limits and outages from answers", () => {
  assert.equal(isTransportError(new ProviderError('{"error":{"code":-429}}', 429)), true);
  assert.equal(isTransportError(new ProviderError("unavailable", 503)), true);
  assert.equal(isTransportError(new ProviderError("Timeout error", 408)), true);
  assert.equal(isTransportError(new TypeError("fetch failed")), true);
  assert.equal(isTransportError(new ProviderError("Request validation error", 400)), false);
  assert.equal(isTransportError(new TypedError("account x doesn't exist", "AccountDoesNotExist")), false);
});

test("withRpcFailover moves on after a 429 and sticks with the URL that answered", async () => {
  const limited = new FakeProvider("a", () => new ProviderError("Rate limits exceeded", 429));
  const healthy = new FakeProvider("b", () => undefined);
  const provider = withRpcFailover([limited, healthy]);
  assert.equal(await provider.status(), "status@b");
  assert.equal(await provider.status(), "status@b");
  assert.equal(limited.calls, 1);
  assert.equal(healthy.calls, 2);
});

test("withRpcFailover throws answers such as AccountDoesNotExist as they are", async () => {
  const missing = new TypedError("account doesn't exist", "AccountDoesNotExist");
  const first = new FakeProvider("a", () => missing);
  const second = new FakeProvider("b", () => undefined);
  const provider = withRpcFailover([first, second]);
  await assert.rejects(provider.status(), (error: unknown) => error === missing);
  assert.equal(second.calls, 0);
});

test("withRpcFailover throws the last transport error when every URL fails", async () => {
  const provider = withRpcFailover([
    new FakeProvider("a", () => new ProviderError("Rate limits exceeded", 429)),
    new FakeProvider("b", () => new ProviderError("b unavailable", 503)),
  ]);
  await assert.rejects(provider.status(), /b unavailable/);
});
