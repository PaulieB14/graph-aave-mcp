import { test } from "node:test";
import assert from "node:assert/strict";
import {
  annotateReserves,
  attachAvailablePlusDebtTvl,
  attachSubgraphMeta,
  sortByReportedTvl,
} from "../../build/reserveAnnotate.js";
import { rayToAPY, rayToAPR } from "../../build/rates.js";

// 4.68% APR in RAY. Compounded per-second APY is the Aave UI figure (~4.79%).
const APR_468_RAY = (468n * 10n ** 23n).toString();

test("rayToAPY compounds a 4.68% APR ray to 4.79%", () => {
  assert.equal(rayToAPR(APR_468_RAY), "4.68%");
  const apy = Number(rayToAPY(APR_468_RAY).replace("%", ""));
  assert.ok(Math.abs(apy - 4.79) <= 0.02, `expected ~4.79, got ${apy}`);
});

test("annotateReserves derives available liquidity and uses compounded APY", () => {
  const out = annotateReserves({
    reserves: [{
      symbol: "USDC",
      decimals: 6,
      totalLiquidity: "2309212859000000",
      totalATokenSupply: "2309212859000000",
      totalCurrentVariableDebt: "2184281529000000",
      totalPrincipalStableDebt: "0",
      availableLiquidity: "100273893000000",
      liquidityRate: APR_468_RAY,
      variableBorrowRate: APR_468_RAY,
      utilizationRate: "0.94",
    }],
  });
  const human = out.reserves[0]._humanReadable;
  assert.equal(human.availableLiquidity, "124.93M USDC");
  assert.equal(human.availableLiquiditySubgraphRaw, "100.27M USDC");
  assert.equal(human.availableLiquiditySource, "totalATokenSupply - (variable + stable debt)");
  assert.equal(out.reserves[0].availableLiquidityDerived, "124931330000000");
  assert.notEqual(human.supplyAPY, human.supplyAPR);
  assert.equal(human.supplyAPR, "4.68%");
  const apy = Number(human.supplyAPY.replace("%", ""));
  assert.ok(Math.abs(apy - 4.79) <= 0.02);
});

test("annotateReserves falls back to raw availableLiquidity", () => {
  const out = annotateReserves({
    reserves: [{
      symbol: "DAI",
      decimals: 18,
      totalLiquidity: "1000000000000000000",
      availableLiquidity: "1000000000000000000",
      utilizationRate: "0",
    }],
  });
  assert.equal(out.reserves[0]._humanReadable.availableLiquiditySource, "subgraph availableLiquidity (fallback)");
});

test("Avalanche V2 TVL is available liquidity plus debt, not negative totalLiquidity", () => {
  const out = annotateReserves({
    reserves: [
      {
        symbol: "USDC.e",
        decimals: 6,
        totalLiquidity: "-1000000000000",
        totalDeposits: "-500000000000",
        availableLiquidity: "50000000000000",
        totalCurrentVariableDebt: "20000000000000",
        totalPrincipalStableDebt: "5000000000000",
        utilizationRate: "0.4",
      },
      {
        symbol: "DAI.e",
        decimals: 18,
        totalLiquidity: "1000000000000000000",
        availableLiquidity: "1000000000000000000",
        totalCurrentVariableDebt: "0",
        totalPrincipalStableDebt: "0",
        utilizationRate: "0",
      },
    ],
  }, { tvlFromAvailablePlusDebt: true });

  const usdc = out.reserves[0];
  assert.equal(usdc.totalLiquidity, "-1000000000000");
  assert.equal(usdc.reportedTvl, "75000000000000");
  assert.equal(usdc._humanReadable.totalLiquidity, "75.00M USDC.e");
  assert.equal(usdc._humanReadable.totalLiquiditySource, "availableLiquidity + variable debt + stable debt");
  assert.equal(usdc._humanReadable.totalLiquiditySubgraphRaw, "-1.00M USDC.e");
  assert.match(usdc._dataQualityWarnings[0], /UNRELIABLE_TVL_FIELDS/);
  assert.match(usdc._dataQualityWarnings[0], /totalDeposits also negative/);
  assert.match(out._tvlNote, /availableLiquidity \+ variable debt \+ stable debt/);

  sortByReportedTvl(out);
  assert.equal(out.reserves[0].symbol, "DAI.e");
  assert.equal(out.reserves[0]._humanReadable.totalLiquidity, "1.0000 DAI.e");
  assert.equal(out.reserves[1].symbol, "USDC.e");
});

test("rate history TVL uses available liquidity plus debt and keeps raw totalLiquidity", () => {
  const out = attachAvailablePlusDebtTvl({
    reserveParamsHistoryItems: [{
      totalLiquidity: "-5",
      availableLiquidity: "10",
      totalCurrentVariableDebt: "4",
      totalPrincipalStableDebt: "1",
    }],
  });
  assert.equal(out.reserveParamsHistoryItems[0].totalLiquidity, "-5");
  assert.equal(out.reserveParamsHistoryItems[0].tvl, "15");
  assert.match(out._tvlNote, /USDC\.e/);
});

test("attachSubgraphMeta computes lagSeconds from a fixed clock", () => {
  const fetchedAtMs = 1_793_926_700_000;
  const out = attachSubgraphMeta(
    { reserves: [], _meta: { block: { number: 26352368, timestamp: 1793926691 } } },
    fetchedAtMs
  );
  assert.equal(out._freshness.block, 26352368);
  assert.equal(out._freshness.timestamp, 1793926691);
  assert.equal(out._freshness.lagSeconds, 9);
  assert.equal(out._freshness.source, "thegraph-subgraph");
});
