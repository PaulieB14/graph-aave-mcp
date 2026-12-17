import { test } from "node:test";
import assert from "node:assert/strict";

process.env.GRAPH_API_KEY = "testkey0123456789abcdef0123456789";
process.env.GRAPH_MAX_RETRIES = "0";
process.env.GRAPH_RETRY_BASE_MS = "1";

const { CHAINS, LENDING_CHAIN_NAMES, queryConfiguredChain } = await import("../../build/subgraphs.js");

test("Avalanche V3 uses the official subgraph id and the V3 schema", () => {
  const cfg = CHAINS.avalanche;
  assert.equal(cfg.version, "v3");
  assert.equal(cfg.chain, "Avalanche");
  assert.equal(cfg.subgraphId, "2h9woxy8RTjHu1HJsCEnmzpPHFArU33avmUh4f71JpVn");
  assert.equal(cfg.idKind, "subgraph");
  assert.notEqual(cfg.hasIsPaused, false);
  assert.equal(cfg.tvlFromAvailablePlusDebt, undefined);
  assert.ok(LENDING_CHAIN_NAMES.includes("avalanche"));
});

test("Avalanche V2 is registered and recomputes TVL from available liquidity plus debt", () => {
  const cfg = CHAINS["avalanche-v2"];
  assert.equal(cfg.version, "v2");
  assert.equal(cfg.chain, "Avalanche");
  assert.equal(cfg.subgraphId, "EZvK18pMhwiCjxwesRLTg81fP33WnR6BnZe5Cvma3H1C");
  assert.equal(cfg.idKind, "subgraph");
  assert.equal(cfg.hasIsPaused, false);
  assert.equal(cfg.tvlFromAvailablePlusDebt, true);
  assert.ok(LENDING_CHAIN_NAMES.includes("avalanche-v2"));
});

test("other lending chains stay on pinned deployments", () => {
  assert.equal(CHAINS.ethereum.idKind, undefined);
  assert.equal(CHAINS.ethereum.subgraphId.startsWith("Qm"), true);
  assert.equal(CHAINS["ethereum-v2"].hasIsPaused, false);
});

test("queryConfiguredChain uses subgraphs/id for Avalanche and deployments/id otherwise", async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ data: { reserves: [{ symbol: "USDC" }] } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const v3 = await queryConfiguredChain(CHAINS.avalanche, "{ reserves(first: 1) { symbol } }");
    const v2 = await queryConfiguredChain(CHAINS["avalanche-v2"], "{ reserves(first: 1) { symbol } }");
    const eth = await queryConfiguredChain(CHAINS.ethereum, "{ reserves(first: 1) { symbol } }");
    assert.equal(v3.reserves[0].symbol, "USDC");
    assert.equal(v2.reserves[0].symbol, "USDC");
    assert.equal(
      calls[0],
      "https://gateway.thegraph.com/api/subgraphs/id/2h9woxy8RTjHu1HJsCEnmzpPHFArU33avmUh4f71JpVn"
    );
    assert.equal(
      calls[1],
      "https://gateway.thegraph.com/api/subgraphs/id/EZvK18pMhwiCjxwesRLTg81fP33WnR6BnZe5Cvma3H1C"
    );
    assert.equal(
      calls[2],
      `https://gateway.thegraph.com/api/deployments/id/${CHAINS.ethereum.subgraphId}`
    );
    assert.equal(eth.reserves[0].symbol, "USDC");
    for (const url of calls) assert.equal(url.includes("testkey"), false);
  } finally {
    globalThis.fetch = realFetch;
  }
});
