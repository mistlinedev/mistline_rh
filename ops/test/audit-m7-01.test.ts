import { test } from "node:test";
import assert from "node:assert/strict";

import { keepAgentTee } from "../src/mainnet-deploy.ts";

// Audit M7-01 (2026-12-03): every write of the mainnet deploy script rebuilt the file without the
// agentTee section that `npm run tee -- --network mainnet` keeps there.
const agentTee = { network: "mainnet", contractId: "mistline.near", ownerId: "ab".repeat(32) };

test("M7-01 fixed: a rewrite keeps the agentTee section of the file on disk", () => {
  const out = keepAgentTee({ chainId: 4663, escrow: "0x44" }, { chainId: 4663, escrow: "0x33", agentTee });
  assert.deepEqual(out, { chainId: 4663, escrow: "0x44", agentTee });
});

test("M7-01 fixed: no file, or a file without agentTee, leaves the record as it is", () => {
  const record = { chainId: 4663 };
  assert.equal(keepAgentTee(record, undefined), record);
  assert.equal(keepAgentTee(record, { chainId: 4663 }), record);
});

test("M7-01 fixed: a record that names its own agentTee wins", () => {
  const own = { network: "mainnet", contractId: "other.near" };
  assert.deepEqual(keepAgentTee({ chainId: 4663, agentTee: own }, { agentTee }).agentTee, own);
});
