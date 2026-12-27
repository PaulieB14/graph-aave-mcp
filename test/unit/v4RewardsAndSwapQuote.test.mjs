import { test, after } from "node:test";
import assert from "node:assert/strict";

const calls = [];
const original = globalThis.fetch;
globalThis.fetch = async (_url, init) => {
  calls.push(JSON.parse(init.body));
  return new Response(JSON.stringify({
    data: { userClaimableRewards: [], tokenSwapQuote: { __typename: "SwapByIntent" } },
  }), { status: 200, headers: { "Content-Type": "application/json" } });
};

const api = await import("../../build/aaveV4Api.js");

test("claimable rewards query requests Merkl amount, token, and USD fields", async () => {
  calls.length = 0;
  await api.getV4ClaimableRewards("0x0000000000000000000000000000000000000001", 8453);
  const query = calls[0].query;
  assert.match(query, /UserMerklClaimableReward/);
  assert.match(query, /claimable/);
  assert.match(query, /amount \{ value decimals/);
  assert.match(query, /exchange\(currency: USD\)/);
  assert.match(query, /info \{ name symbol decimals \}/);
  assert.doesNotMatch(query, /userClaimableRewards\(request: \$request\) \{\s*__typename\s*\}/);
  assert.deepEqual(calls[0].variables.request, {
    user: "0x0000000000000000000000000000000000000001",
    chainIds: [8453],
  });
});

test("swap quote query selects union quote amounts, fees, and slippage", async () => {
  calls.length = 0;
  await api.getV4SwapQuote(
    { chainId: 1, address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" },
    { chainId: 1, address: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2" },
    "100",
    "0x0000000000000000000000000000000000000001",
  );
  const query = calls[0].query;
  for (const fragment of [
    "SwapByIntent",
    "SwapByIntentWithApprovalRequired",
    "SwapByTransaction",
    "SwapByTransactionWithApprovalRequired",
    "InsufficientLiquidityError",
    "AmountTooSmallError",
  ]) {
    assert.match(query, new RegExp(fragment));
  }
  assert.match(query, /suggestedSlippage/);
  assert.match(query, /finalBuy/);
  assert.match(query, /partnerFee/);
  assert.match(query, /Erc20Amount/);
  assert.doesNotMatch(query, /quoteId/);
  assert.doesNotMatch(query, /tokenSwapQuote\(request: \$request\) \{\s*__typename\s*\}/);
});

test("formatV4ClaimableRewards keeps amounts, tokens, and USD totals", () => {
  const formatted = api.formatV4ClaimableRewards({
    userClaimableRewards: [
      {
        __typename: "UserMerklClaimableReward",
        id: "8d15f117-8d1d-4c70-a993-4c3297b5fcba",
        claimChainId: 1,
        startDate: "2026-12-17T14:00:00Z",
        endDate: "2026-12-31T14:00:00Z",
        claimUntil: "2026-12-31T14:00:00Z",
        claimable: {
          amount: { value: "1.165997", decimals: 6 },
          exchange: { value: "1.1658", symbol: "$" },
          token: {
            address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
            chain: { name: "Ethereum", chainId: 1 },
            info: { name: "USD Coin", symbol: "USDC", decimals: 6 },
          },
        },
      },
    ],
  });
  assert.equal(formatted.count, 1);
  assert.equal(formatted.totalUsd, 1.1658);
  assert.equal(formatted.activeTotalUsd, 1.1658);
  assert.equal(formatted.expiredTotalUsd, 0);
  assert.equal(formatted.rewards[0].amount, "1.165997");
  assert.equal(formatted.rewards[0].amountUsd, "1.1658");
  assert.equal(formatted.rewards[0].token.symbol, "USDC");
  assert.equal(formatted.rewards[0].claimChainId, 1);
  assert.equal(formatted.rewards[0].expired, false);
  assert.equal(formatted.rewards[0].claimableNow, true);
});

test("formatV4ClaimableRewards excludes expired Merkl rewards from totalUsd", () => {
  const formatted = api.formatV4ClaimableRewards({
    userClaimableRewards: [
      {
        __typename: "UserMerklClaimableReward",
        id: "active",
        claimChainId: 1,
        startDate: "2026-12-17T14:00:00Z",
        endDate: "2026-12-31T14:00:00Z",
        claimUntil: "2026-12-31T14:00:00Z",
        claimable: {
          amount: { value: "1.165997", decimals: 6 },
          exchange: { value: "1.1658", symbol: "$" },
          token: { info: { name: "USD Coin", symbol: "USDC", decimals: 6 } },
        },
      },
      {
        __typename: "UserMerklClaimableReward",
        id: "expired",
        claimChainId: 1,
        startDate: "2026-11-12T14:00:00Z",
        endDate: "2026-11-19T14:00:00Z",
        claimUntil: "2026-11-19T14:00:00Z",
        claimable: {
          amount: { value: "2.196304", decimals: 6 },
          exchange: { value: "2.1958", symbol: "$" },
          token: { info: { name: "USD Coin", symbol: "USDC", decimals: 6 } },
        },
      },
    ],
  }, new Date("2026-12-27T17:00:00Z"));
  assert.equal(formatted.count, 2);
  assert.equal(formatted.activeCount, 1);
  assert.equal(formatted.expiredCount, 1);
  assert.equal(formatted.rewards[0].expired, false);
  assert.equal(formatted.rewards[1].expired, true);
  assert.equal(formatted.rewards[1].claimableNow, false);
  assert.equal(formatted.activeTotalUsd, 1.1658);
  assert.equal(formatted.expiredTotalUsd, 2.1958);
  assert.equal(formatted.totalUsd, 1.1658);
});

test("formatV4ClaimableRewards does not treat a typename-only stub as a reward amount", () => {
  const formatted = api.formatV4ClaimableRewards({
    userClaimableRewards: [{ __typename: "UserMerklClaimableReward" }],
  });
  assert.equal(formatted.count, 1);
  assert.equal(formatted.rewards[0].amount, null);
  assert.equal(formatted.rewards[0].token, null);
  assert.equal(formatted.rewards[0].expired, false);
});

test("formatV4SwapQuote flattens sell/buy amounts, rate, fees, and slippage", () => {
  const formatted = api.formatV4SwapQuote({
    tokenSwapQuote: {
      __typename: "SwapByIntentWithApprovalRequired",
      quote: {
        accuracy: "ACCURATE",
        suggestedSlippage: { value: "0.0067", normalized: "0.6700" },
        selectedSlippage: null,
        sell: {
          __typename: "Erc20Amount",
          amount: { value: "100.000000", decimals: 6 },
          exchange: { value: "99.9810", symbol: "$" },
          token: { address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", info: { symbol: "USDC", decimals: 6 } },
        },
        buy: {
          __typename: "Erc20Amount",
          amount: { value: "0.063600833042788475", decimals: 18 },
          exchange: { value: "99.8997", symbol: "$" },
          token: { address: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", info: { symbol: "WETH", decimals: 18 } },
        },
        finalSell: {
          __typename: "Erc20Amount",
          amount: { value: "100.000000", decimals: 6 },
          token: { info: { symbol: "USDC", decimals: 6 } },
        },
        finalBuy: {
          __typename: "Erc20Amount",
          amount: { value: "0.062995155948899978", decimals: 18 },
          token: { info: { symbol: "WETH", decimals: 18 } },
        },
        costs: {
          flashloanFee: null,
          networkCosts: {
            __typename: "Erc20Amount",
            amount: { value: "0.034079", decimals: 6 },
            token: { info: { symbol: "USDC", decimals: 6 } },
          },
          partnerFee: {
            __typename: "Erc20Amount",
            amount: { value: "0.250135", decimals: 6 },
            token: { info: { symbol: "USDC", decimals: 6 } },
          },
          providerFee: {
            __typename: "Erc20Amount",
            amount: { value: "0.020006", decimals: 6 },
            token: { info: { symbol: "USDC", decimals: 6 } },
          },
        },
      },
    },
  });
  assert.equal(formatted.status, "SwapByIntentWithApprovalRequired");
  assert.equal(formatted.quoteAvailable, true);
  assert.equal(formatted.approvalRequired, true);
  assert.equal(formatted.sell.amount, "100.000000");
  assert.equal(formatted.sell.symbol, "USDC");
  assert.equal(formatted.buy.symbol, "WETH");
  assert.equal(formatted.finalBuy.amount, "0.062995155948899978");
  assert.equal(formatted.suggestedSlippage.normalized, "0.6700");
  assert.equal(formatted.costs.partnerFee.amount, "0.250135");
  assert.equal(formatted.costs.flashloanFee, null);
  assert.ok(Number(formatted.rate) > 0);
});

test("formatV4SwapQuote surfaces quote errors without inventing amounts", () => {
  const formatted = api.formatV4SwapQuote({
    tokenSwapQuote: { __typename: "AmountTooSmallError", reason: "amount too small" },
  });
  assert.equal(formatted.status, "AmountTooSmallError");
  assert.equal(formatted.quoteAvailable, false);
  assert.equal(formatted.reason, "amount too small");
  assert.equal(formatted.sell, null);
  assert.equal(formatted.buy, null);
});

after(() => {
  globalThis.fetch = original;
});
