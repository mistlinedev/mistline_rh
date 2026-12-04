import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { robinhoodMainnet, robinhoodTestnet } from "@veilstop/shared";

import { pageRpcUrls } from "../src/lib/rpc.ts";
// @ts-expect-error plain JS build script
import { checkRpc, hostOf, PUBLIC_RPCS, readChainId } from "../scripts/rpc-guard.mjs";

const MAIN_PUBLIC = robinhoodMainnet.rpcUrls.default.http[0];
const PROVIDER = "https://robinhood-mainnet.provider.example/v2/SECRETKEY123";

/** A fake JSON-RPC endpoint answering eth_chainId with `chainId`. */
function rpcAnswering(chainId: number | string) {
  return async (_url: string, init: RequestInit) => {
    const req = JSON.parse(String(init.body));
    assert.equal(req.method, "eth_chainId");
    const result = typeof chainId === "number" ? `0x${chainId.toString(16)}` : chainId;
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }), { status: 200 });
  };
}

test("page reads go to the provider first with the public RPC as fallback, a fork override alone", () => {
  assert.deepEqual(pageRpcUrls({ publicUrl: MAIN_PUBLIC }), [MAIN_PUBLIC]);
  assert.deepEqual(pageRpcUrls({ provider: PROVIDER, publicUrl: MAIN_PUBLIC }), [PROVIDER, MAIN_PUBLIC]);
  assert.deepEqual(pageRpcUrls({ provider: `${MAIN_PUBLIC}/`, publicUrl: MAIN_PUBLIC }), [MAIN_PUBLIC], "no duplicate when the provider is the public RPC");
  assert.deepEqual(pageRpcUrls({ provider: "  ", publicUrl: MAIN_PUBLIC }), [MAIN_PUBLIC]);
  assert.deepEqual(pageRpcUrls({ fork: "http://127.0.0.1:8545", provider: PROVIDER, publicUrl: MAIN_PUBLIC }), ["http://127.0.0.1:8545"]);
});

test("the guard knows the same public RPCs as the shared chains", () => {
  assert.equal(PUBLIC_RPCS[4663], MAIN_PUBLIC);
  assert.equal(PUBLIC_RPCS[46630], robinhoodTestnet.rpcUrls.default.http[0]);
});

test("a mainnet build without a provider RPC reads through the public RPC", async () => {
  const { problems, notes } = await checkRpc({ chainId: 4663, provider: "", fetch: rpcAnswering(4663) });
  assert.deepEqual(problems, []);
  assert.match(notes.join(" "), /public RPC only/);
});

test("a mainnet build still refuses a fork override without a provider", async () => {
  const { problems } = await checkRpc({ chainId: 4663, provider: "", fork: "http://127.0.0.1:8545", fetch: rpcAnswering(4663) });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /fork override/);
});

test("a mainnet build with a provider on another chain is refused, and the message hides the key", async () => {
  const { problems } = await checkRpc({ chainId: 4663, provider: PROVIDER, fetch: rpcAnswering(46630) });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /serves chain 46630, the deployment is on chain 4663/);
  assert.ok(!problems.join(" ").includes("SECRETKEY123"));
});

test("a mainnet build with the public RPC as provider, a fork override, plain http or an unreachable provider is refused", async () => {
  assert.ok((await checkRpc({ chainId: 4663, provider: MAIN_PUBLIC, fetch: rpcAnswering(4663) })).problems.some((p: string) => /is the public RPC/.test(p)));
  assert.ok((await checkRpc({ chainId: 4663, provider: PROVIDER, fork: "http://127.0.0.1:8545", fetch: rpcAnswering(4663) })).problems.some((p: string) => /fork override/.test(p)));
  assert.ok((await checkRpc({ chainId: 4663, provider: "http://rpc.provider.example/k", fetch: rpcAnswering(4663) })).problems.some((p: string) => /not https/.test(p)));
  const down = await checkRpc({ chainId: 4663, provider: PROVIDER, fetch: async () => new Response("no", { status: 401 }) });
  assert.ok(down.problems.some((p: string) => /could not read the chain id/.test(p) && /HTTP 401/.test(p)));
  assert.ok(!down.problems.join(" ").includes("SECRETKEY123"));
  const junk = await checkRpc({ chainId: 4663, provider: PROVIDER, fetch: rpcAnswering("nope") });
  assert.ok(junk.problems.some((p: string) => /could not read the chain id/.test(p)));
  assert.ok((await checkRpc({ chainId: 4663, provider: "not a url", fetch: rpcAnswering(4663) })).problems.some((p: string) => /not a URL/.test(p)));
});

test("a mainnet build with a provider on chain 4663 passes", async () => {
  const { problems, notes } = await checkRpc({ chainId: 4663, provider: PROVIDER, fetch: rpcAnswering(4663) });
  assert.deepEqual(problems, []);
  assert.match(notes.join(" "), /robinhood-mainnet\.provider\.example serves chain 4663/);
});

test("a testnet build passes without a provider, and still refuses a provider on the wrong chain", async () => {
  assert.deepEqual((await checkRpc({ chainId: 46630, fetch: rpcAnswering(46630) })).problems, []);
  assert.deepEqual((await checkRpc({ chainId: 46630, fork: "http://127.0.0.1:8545", fetch: rpcAnswering(46630) })).problems, []);
  const wrong = await checkRpc({ chainId: 46630, provider: "https://rpc.provider.example/k", fetch: rpcAnswering(4663) });
  assert.equal(wrong.problems.length, 1);
  assert.deepEqual((await checkRpc({ chainId: undefined, fetch: rpcAnswering(1) })).problems.length, 1);
});

test("readChainId speaks JSON-RPC over HTTP", async () => {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const { id, method } = JSON.parse(raw);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(method === "eth_chainId" ? { jsonrpc: "2.0", id, result: "0x1237" } : { jsonrpc: "2.0", id, error: { code: -32601 } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    assert.equal(await readChainId(url), 4663);
    const { problems } = await checkRpc({ chainId: 46630, provider: url });
    assert.equal(problems.length, 1, "a local provider on the wrong chain is refused even on testnet");
  } finally {
    server.close();
  }
});

test("hostOf never returns the path or query", () => {
  assert.equal(hostOf(PROVIDER), "robinhood-mainnet.provider.example");
  assert.equal(hostOf("garbage"), "(not a URL)");
});
