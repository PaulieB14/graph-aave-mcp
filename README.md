# graph-aave-mcp

<div align="center">

[![npm version](https://img.shields.io/npm/v/graph-aave-mcp)](https://www.npmjs.com/package/graph-aave-mcp)
[![MCP Registry](https://img.shields.io/badge/MCP%20Registry-published-blue)](https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.PaulieB14/graph-aave-mcp)
[![smithery badge](https://smithery.ai/badge/paulieb14/graph-aave-mcp)](https://smithery.ai/servers/paulieb14/graph-aave-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

<a href="https://glama.ai/mcp/servers/@PaulieB14/graph-aave-mcp">
  <img width="380" height="200" src="https://glama.ai/mcp/servers/@PaulieB14/graph-aave-mcp/badge" />
</a>

**MCP server for [AAVE](https://aave.com/) V2, V3, and V4 — 70 tools across 20 Graph subgraphs + the Aave V4 API + V4 Omnigraph (for data the REST API doesn't expose).**

Covers lending markets, user positions, health factors, **cross-chain liquidation risk monitoring**, liquidations, flash loans, governance, V4 hubs/spokes, exchange rates, swap quotes, loan swaps, Base equity gap shock, rewards, and protocol history.

## What's new

- Risk Intelligence v5.1.0 on the existing 5 `risk-*` subgraph IDs: `get_top_liquidators` and `get_account_risk_history`
- `get_protocol_deficit` for Aave V3 Ethereum Deficit & Recovery (`7P8rxnUoaFbEXa2vYtopJHhRE8ontaoUndH4M8Q4BpKx`)
- `get_risk_parameter_changes` for Aave V3 Ethereum Governance Risk (`9tCMX6S4hPFZeg6WXQf5WJFR8ZWuKZfETB2PsuZCpV57`)
- `where_is_cheaper` compares an Aave V3 Ethereum position with Spark, Compound v3, Morpho, Fluid, Liquity V2, Maker, Sky, and Aave V4, and only recommends a move the destination can actually hold. Collateral and debt USD values are repriced from the live Aave V3 oracle so a stale subgraph cbBTC print cannot understate LTV
- `get_governance_proposals` decodes Governance V3 states as Null=0, Created=1, Active=2, Queued=3, Executed=4, Failed=5, Cancelled=6, Expired=7
- `get_at_risk_positions` defaults to `minDebtUsd=1000` so dust accounts do not bury real liquidation risk; pass `0` to include dust
- `get_v4_claimable_rewards` flags Merkl rewards whose `claimUntil` is in the past and counts only still-claimable USD in `totalUsd`
- `compare_aave_rates` reads live borrow and supply APYs from the public Aave V3 API across every mainnet market (Core, Lido, EtherFi, Horizon, Base, and the rest)
- `get_v3_position_risk` rejects a malformed address before any RPC call, reports an empty wallet as no open position, and drops supply-cap noise on dust, frozen reserves, and broken caps
- `get_v3_position_risk` prices a V3 position from AaveOracle (Pool, PoolDataProvider, Oracle) so a stale subgraph price cannot inflate the health factor
- V3 available liquidity is aToken supply minus debt, and reserve answers include `_freshness` (block, timestamp, lag seconds)
- V3 APYs are compounded to match the Aave UI; `supplyAPR` keeps the linear ray figure
- V4 hub, reserve, and user reads default to Ethereum and Base
- Live reserve reads try multiple public RPCs and back off on HTTP 429
- `simulate_stock_gap_shock` and `get_oracle_status` for the Base Coinbase stocks hub
- `get_v4_loan_swaps`, `get_v4_loan_swap_stats`, and a read-only `get_v4_borrow_swap_quote`

</div>

> Published to the [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.PaulieB14/graph-aave-mcp) as `io.github.PaulieB14/graph-aave-mcp`

## Three Data Sources

| Source | Version | What it provides | Auth |
|--------|---------|------------------|------|
| **The Graph subgraphs** | V2/V3 | 10 subgraphs across 6 chains — reserves, positions, events, governance | `GRAPH_API_KEY` (free) |
| **Liquidation Risk subgraphs** | Risk Intelligence v5.1.0 | 5 chains, queried by permanent subgraph ID — health factors, risk scores, risk alerts, protocol risk stats, liquidators, account risk history | `GRAPH_API_KEY` (free) |
| **Deficit & Recovery** | v0.2.0 | Aave V3 Ethereum bad debt created, covered, outstanding, episodes, movements | `GRAPH_API_KEY` (free) |
| **Governance Risk** | v0.2.0 | Aave V3 Ethereum current risk parameters and parameter-change history | `GRAPH_API_KEY` (free) |
| **Aave V4 API** | V4 | Hubs, spokes, reserves, exchange rates, user positions, activities, swap quotes, rewards | None needed |
| **V4 Omnigraph subgraph** | V4 | Hub↔Spoke flow events, per-user risk-premium history, liquidation post-mortems, treasury/fee/deficit accounting, spoke config governance trail | `GRAPH_API_KEY` (free) |

## Quick Start

```bash
# Claude Code
claude mcp add graph-aave -- npx -y graph-aave-mcp

# Set Graph API key for subgraph tools (V4 tools work without it)
export GRAPH_API_KEY=your-key-here

# Optional but recommended: live on-chain tools try public RPCs first, and
# those endpoints are rate-limited. A dedicated URL is still the reliable path.
export ETHEREUM_RPC_URL=https://your-endpoint
export BASE_RPC_URL=https://your-base-endpoint
```

<details>
<summary>Claude Desktop / Cursor config</summary>

```json
{
  "mcpServers": {
    "graph-aave": {
      "command": "npx",
      "args": ["-y", "graph-aave-mcp"],
      "env": {
        "GRAPH_API_KEY": "your-api-key-here"
      }
    }
  }
}
```
</details>

Free Graph API key: [thegraph.com/studio](https://thegraph.com/studio/) (100K queries/month free tier).

**Hosted deployment** (no install): [Fronteir AI](https://fronteir.ai/mcp/paulieb14-graph-aave-mcp)

---

## V2/V3 Tools (The Graph Subgraphs)

15 tools + 1 raw query escape hatch. Requires `GRAPH_API_KEY`.

> **Response size.** `get_aave_reserves` returns every active reserve by default —
> on Ethereum that is 67 reserves, ~28k tokens. Pass `symbols: ["USDC"]` for one
> asset (~675 tokens), `compact: true` for rates only, or `limit` to cap the rows.
> `get_v4_reserves` takes the same three options.

### Discovery

| Tool | Description |
|------|-------------|
| `list_aave_chains` | All supported chains with subgraph IDs, versions, 30d query volumes |
| `get_aave_schema` | Full GraphQL schema introspection for any chain |

### Lending Markets

| Tool | Description |
|------|-------------|
| `get_aave_reserves` | All active markets — TVL, compounded supply/borrow APY, derived available liquidity, LTV |
| `get_aave_reserve` | Deep detail on one asset: lifetime stats, config, token addresses, `_freshness` lag |
| `get_reserve_rate_history` | Historical APY, utilization, TVL snapshots |

### User Positions

| Tool | Description |
|------|-------------|
| `get_aave_user_position` | Wallet's supplied/borrowed assets, collateral flags, e-mode |
| `simulate_health_factor` | Simulate price changes on a user's health factor. On V3 the current health factor is `Pool.getUserAccountData` when RPC is reachable. An unknown symbol is an error; an asset the wallet does not hold leaves the health factor unchanged and returns a warning. |

### Protocol Events

| Tool | Description |
|------|-------------|
| `get_recent_borrows` | Recent borrows — filter by user or asset |
| `get_recent_supplies` | Recent supplies/deposits (auto-handles V2 vs V3 schema) |
| `get_aave_repays` | Recent repayments |
| `get_aave_liquidations` | Recent liquidations — filter by user or liquidator |
| `get_aave_flash_loans` | Recent flash loans with fees |

### Governance

| Tool | Description |
|------|-------------|
| `get_governance_proposals` | Proposals with titles, vote counts, and Governance V3 `stateName` (Executed=4, Failed=5) |
| `get_proposal_votes` | Per-voter breakdown by voting power |

### Advanced

| Tool | Description |
|------|-------------|
| `query_aave_subgraph` | Raw GraphQL — execute any query against any chain |

### Supported Chains (V2/V3)

| Chain | Version | 30d Queries |
|-------|---------|-------------|
| Ethereum | V3 | 21.6M |
| Base | V3 | 5.6M |
| Arbitrum | V3 | 5.6M |
| Polygon | V3 | 2.0M |
| Optimism | V3 | 1.8M |
| Avalanche | V3 | 1.2M |
| Ethereum | V2 | 701K |
| Polygon | V2 | 216K |
| Avalanche | V2 | 133K |
| Ethereum | Governance V3 | 486K |

Avalanche V3 and V2 are queried by subgraph ID (`https://gateway.thegraph.com/api/subgraphs/id/…` with `GRAPH_API_KEY`), so a republish stays current. V3 is `2h9woxy8RTjHu1HJsCEnmzpPHFArU33avmUh4f71JpVn`. V2 is `EZvK18pMhwiCjxwesRLTg81fP33WnR6BnZe5Cvma3H1C`. On Avalanche V2, `totalLiquidity` and `totalDeposits` are negative for USDC.e, WAVAX, USDT.e, and DAI.e; reserve tools report TVL as available liquidity plus total debt.

---

## Liquidation Risk Tools

10 tools powered by Risk Intelligence subgraphs across 5 chains. Requires `GRAPH_API_KEY`.

Real-time liquidation risk monitoring with health factors, risk scores (0–100), risk level classifications (safe/warning/danger/critical), cross-chain risk summaries, liquidator leaderboards, and per-account risk history.

Each chain is queried by permanent subgraph ID (`https://gateway.thegraph.com/api/subgraphs/id/…`, `GRAPH_API_KEY` in the Authorization header), so a republish stays current — including Risk Intelligence v5.1.0. v5.1.0 keeps `positions`, `protocolStats_collection`, `riskAlerts`, `liquidationCalls`, and `healthFactorSnapshots` with the same field names and types. Position also exposes `debtUSD`, `collateralUSD`, `hasDebt`, and `riskSource`. New entities: `aaveLiquidators`, `aaveLiquidatorAssets`, `aaveRiskHistories`, `aaveAccountStates`, `aaveAccountObservations`, `aaveReserveAssets`.

### Risk Monitoring

| Tool | Description |
|------|-------------|
| `get_at_risk_positions` | Positions at risk of liquidation — filter by risk level, sorted by risk score. Default `minDebtUsd` is 1000; pass `0` to include dust. The response reports the applied filter. |
| `get_user_risk_profile` | Full risk profile for a wallet — all positions with health factors and risk scores |
| `get_protocol_risk_stats` | Aggregate stats: total positions, danger/warning/critical counts |
| `get_cross_chain_risk_summary` | Risk overview across all 5 chains in one call |

### Risk Events

| Tool | Description |
|------|-------------|
| `get_risk_alerts` | Risk level transitions — when positions move between safe/warning/danger/critical |
| `get_risk_liquidations` | Liquidation events with collateral/debt assets, amounts, and tx hashes |
| `get_health_factor_history` | Health factor trend over time for a specific wallet |
| `get_top_liquidators` | Liquidators ranked by `liquidationCount`. Optional `liquidator` address. Top rows include per-asset debt repaid / collateral seized with symbols from `aaveReserveAssets`. Each liquidator returns at most `assetsLimit` asset legs (default 5, max 50) plus `totalAssetsCount`. Legacy Ethereum MKR falls back to symbol `MKR`. Default chain `risk-ethereum`, default `limit` 15, max 50. |
| `get_account_risk_history` | Lifetime min observed health factor, risk-category transitions, liquidation count, latest account state (collateral/debt USD and raw base, LTV/LT bps, HF, riskCategory), and recent observations. `NO_DEBT` / `uint256.max` health factor is reported as `healthFactorDisplay: "infinite"`. `user` is required and lowercased. Default `observationsLimit` 10, max 50. |

### Discovery

| Tool | Description |
|------|-------------|
| `list_risk_chains` | Available liquidation risk chains with permanent subgraph IDs and query volumes |

### Supported Chains (Liquidation Risk)

Queried at `https://gateway.thegraph.com/api/subgraphs/id/<id>`.

| Chain | Subgraph ID | Label | 30d Queries | Signal |
|-------|-------------|-------|-------------|--------|
| Ethereum | `AQhBTEUat8EKFz7sntqTo3fMYusJ3BbQbi4uGiwT5oD3` | Aave V3 and Compound V3 Risk Intelligence — Ethereum | 21.1K | 20.2K GRT |
| Arbitrum | `C4EGD574KuKV8GeAnaTkwjQ5fRtZYAMBMFSyimRXijqY` | Risk Intelligence — Arbitrum | 19.3K | 35.7K GRT |
| Base | `Bf9yBDX9XrpNXLkfktdaSYBbfswdxcFkXzdMmBvL83SF` | Risk Intelligence — Base | 16.2K | 15.2K GRT |
| Polygon | `FBVyahKnFFc1b6E7CpRHK59whHta3AkLCAgqfpReXAvK` | Risk Intelligence — Polygon | 13.2K | — |
| Optimism | `9hdBacnHPDmiMCNjdFUcPFgGcPPnYWrofsKvqjoEvcKu` | Risk Intelligence — Optimism | 13.0K | — |

---

## Deficit & Recovery (Ethereum)

1 tool. Requires `GRAPH_API_KEY`. Subgraph `deficit-recovery-ethereum` [`7P8rxnUoaFbEXa2vYtopJHhRE8ontaoUndH4M8Q4BpKx`](https://thegraph.com/explorer/subgraphs/7P8rxnUoaFbEXa2vYtopJHhRE8ontaoUndH4M8Q4BpKx) (Aave V3 Ethereum Deficit & Recovery v0.2.0).

| Tool | Description |
|------|-------------|
| `get_protocol_deficit` | Per-reserve bad debt created, covered, still outstanding, and peak deficit, plus active/recent episodes and recent movements. Optional `activeOnly` (also restricts movements to active episodes), case-insensitive `symbol`, and `limit` (default 20). |

---

## Governance Risk (Ethereum)

1 tool. Requires `GRAPH_API_KEY`. Subgraph `governance-risk-ethereum` [`9tCMX6S4hPFZeg6WXQf5WJFR8ZWuKZfETB2PsuZCpV57`](https://thegraph.com/explorer/subgraphs/9tCMX6S4hPFZeg6WXQf5WJFR8ZWuKZfETB2PsuZCpV57) (Aave V3 Ethereum Governance Risk v0.2.0).

| Tool | Description |
|------|-------------|
| `get_risk_parameter_changes` | Current `parameters` and recent `parameterChanges` (LTV, liquidation threshold, caps, and related keys). Optional case-insensitive `symbol`, `key` (e.g. `borrowCap`, `ltv`), and `limit` (default 25). ParameterChange uses `transaction`, `previous`, `previousSource`, `value`, `delta`, `eventName`, and `configurator`, plus `timestampIso`. |

---

## Live on-chain tools

3 tools. No Graph API key. `ETHEREUM_RPC_URL`, `BASE_RPC_URL`, `ARBITRUM_RPC_URL`, `POLYGON_RPC_URL`, `OPTIMISM_RPC_URL`, and `AVALANCHE_RPC_URL` are optional. When unset, public RPCs are tried in order; Ethereum starts at `https://ethereum-rpc.publicnode.com`. `get_v3_position_risk` also accepts `rpcUrl` for one call.

| Tool | Description |
|------|-------------|
| `get_live_user_account_data` | Current-block health factor, collateral, and debt via `Pool.getUserAccountData` |
| `get_live_reserve_detail` | One reserve: rates, config, caps, token addresses |
| `get_v3_position_risk` | Live position risk: per-asset collateral and debt, shock HF, drop to HF 1, per-asset liquidation price, repay or collateral add to a target HF (default 1.8), headroom, and risk flags. Compares oracle prices to the V3 subgraph when `GRAPH_API_KEY` is set and warns above a 2% gap. |

`get_v3_position_risk` is the read to use before quoting liquidation distance. The V3 subgraph's oracle snapshot can lag AaveOracle (on 22 Nov 2026 the Ethereum subgraph still had cbBTC near $104k while the oracle was near $61k). E-mode categories replace LTV and liquidation threshold for assets on the category collateral bitmap. Markets are a config map (Pool, PoolDataProvider, Oracle) for Ethereum, Base, Arbitrum, Polygon, Optimism, and Avalanche.

A malformed address returns an invalid-address error and does not claim that RPC endpoints were tried. A wallet with no supplies and no debt is summarized as no open position. Supply-cap flags are omitted for dust (under $1, or under 0.1% of collateral), for frozen reserves (those only say frozen), and when the cap utilization is not a sane percentage.

---

## Aave V3 rates (public API)

1 tool. No Graph API key and no RPC. Reads [`https://api.v3.aave.com/graphql`](https://api.v3.aave.com/graphql) (override with `AAVE_V3_API_URL`). The call times out after 20s.

| Tool | Description |
|------|-------------|
| `compare_aave_rates` | Live borrow and supply APY for a symbol list across every Aave V3 mainnet market, cheapest borrow first. Default symbols are USDC, USDT, USDT0, USDC.e, GHO, DAI, USDS, RLUSD, PYUSD, and USDe. `minLiquidityUsd` and `amountUsd` drop markets that cannot fill the size and warn when the size is more than 20% of available liquidity. Horizon is marked permissioned; EtherFi and Lido are marked restricted-collateral. `excludePermissioned` drops Horizon. |

`find_best_rates` still compares the V2/V3 subgraph deployments and needs `GRAPH_API_KEY`. Use `compare_aave_rates` for the live Aave V3 quote, including Lido, EtherFi, Horizon, and chains the subgraph list does not cover.

---

## Where it's cheaper

1 tool. Ethereum mainnet. Compares an Aave V3 position with the other lending protocols DeFi Saver users move between, and recommends a move only when the destination is actually usable.

| Tool | Description |
|------|-------------|
| `where_is_cheaper` | Read a wallet's Aave V3 Ethereum Core position, or pass collateral and debt amounts. Compare borrow APY, collateral acceptance, max LTV, liquidation threshold, available liquidity, and the health factor the position would have. Default bar is 0.25 percentage points and a destination health factor of at least 1.2. |

Pass `userAddress`, or `collateral` and `debt` (`{ symbol, amount, amountUsd? }`). `chain` accepts `base`, `arbitrum`, `optimism`, and `polygon` as extension points; those return a coverage gap and no rates.

A suggestion looks like: "Compound v3 borrows USDC against WETH and cbBTC 1.14% cheaper than your Aave V3 Ethereum Core USDC borrow (3.32% vs 4.46%); est. savings $685/yr on $60,132 debt." Collateral yield is netted. If the cheaper borrow gives up more supply yield than it saves, `recommendMove` is false and the text says so. BOLD (Liquity V2) and DAI (Maker) are reported under `otherDebtAsset` and are not treated as a saving on a USDC borrow.

`draft_defisaver_recipe` encodes an unsigned move for the user's own Safe or DSProxy. It uses `@defisaver/sdk` and checks every action id against [defisaver/defisaver-v3-contracts](https://github.com/defisaver/defisaver-v3-contracts) `addresses/mainnet.json` (commit `1cd803df4023a0e892fcf6aa6e5b72cdeea68a62`). The recipe is a Balancer flash loan, payback, full withdraw, supply or Fluid open, an Aave/Spark collateral switch, and a borrow sized to repay the flash loan. It does not simulate, sign, or submit.

| Source | Destination | Encoded |
|--------|-------------|---------|
| Aave V3 Core, Lido, EtherFi, or Spark | Aave V3 Core, Lido, EtherFi, or Spark | Yes. Actions `AaveV3*` / `Spark*` payback, withdraw, supply, borrow, collateral switch |
| Aave V3 or Spark | Compound v3 (USDC, WETH, USDT, wstETH debt) | Yes. `CompV3Supply`, `CompV3Borrow` |
| Aave V3 or Spark | Morpho Blue, one collateral | Yes, when `morphoMarket` params are supplied. `MorphoBlueSupplyCollateral`, `MorphoBlueBorrow` |
| Aave V3 or Spark | One Fluid Vault T1 | Yes, when `fluidVault` is supplied. `FluidVaultT1Open`. Native-ETH vaults are not encoded from WETH |
| — | Liquity V2 | No. `LiquityV2Open` exists; debt is BOLD and the rate is user-set |
| — | Maker | No. `McdSupply` / `McdGenerate` borrow DAI |
| — | Sky | No. Staking actions only |
| — | Aave V4 | No. The repo has delegate actions, not a simple supply/borrow move |

### Data source for each protocol

| Protocol | What is compared | Source | Gap |
|----------|------------------|--------|-----|
| Aave V3 | Position, Core rates, Lido / EtherFi / Horizon | Aave V3 Ethereum subgraph (`QmX2VfvEspbShTdcjefWeG3CKBVXKWm9naxH6TVhqPb9qY`) when `GRAPH_API_KEY` is set. Otherwise the public [Aave V3 API](https://api.v3.aave.com/graphql). USD notionals are then repriced from the live Aave V3 oracle. Max LTV and liquidation threshold from each market's `AaveProtocolDataProvider`. | Other chains are not queried. |
| Aave V4 | Ethereum spoke borrow and supply APY | [Aave V4 API](https://api.v4.aave.com/graphql) | The payload has no max LTV or liquidation threshold, so a V4 move is not recommended. |
| Spark | SparkLend Ethereum borrow, collateral factors, liquidity | Spark `ProtocolDataProvider` `0xFc21d6d146E6086B8359705C8b28512a983db0cb` via Ethereum RPC | Subgraph `GbKdmBe4ycCYCQLQSjqGg6UHYoYfbyJyq5WrG35pv1si` was last published years ago and had no gateway queries in 30 days, so it is not used. |
| Compound v3 | USDC, WETH, USDT, and wstETH Comet markets | Comet `getBorrowRate` / `getAssetInfo` via Ethereum RPC | Same for subgraph `AwoxEZbiWLvv6e3QdvdMZw4WDURdGbvPfHmZRc8Dpfz9`. Collateral supply caps are not compared. Collateral does not earn the base-asset supply rate. |
| Morpho Blue | Listed markets for the position's collateral and debt | [Morpho GraphQL](https://api.morpho.org/graphql) | Not a Graph subgraph. The GraphQL API shuts down on 2027-01-31. One market is one collateral. |
| Morpho vaults | Listed vault supply APY | Same Morpho API | Supply only. Not treated as a new home for collateral that is backing a borrow. |
| Fluid | Single-collateral vaults and fToken supply | [Fluid API](https://api.fluid.instadapp.io) `v2/borrowing/1/vaults` and `v2/lending/1/tokens` | No lending subgraph was found. Two-token smart vaults are omitted. ETH is matched to WETH and the wrap is called out. |
| Liquity V2 | Average interest on WETH, wstETH, and rETH branches | [Liquity stats](https://api.liquity.org/v2/ethereum.json) | No protocol borrow APY. Debt is BOLD. The stats payload has no minimum collateral ratio, so max LTV is not reported. |
| Maker | Stability fee, debt ceiling, liquidation ratio for the major ilks | Maker `vat` `0x35D1b3F3D7966A1DFe207aa4514C12a259A0492B`, `jug` `0x19c0976f590D67707E62397C87829d896Dc0f1F1`, `spot` `0x65C79fcB50Ca1594B025960e539eD7A9a6D434A3` | Debt is DAI. The MakerDAO Ethereum subgraph had no recent gateway queries and is not used. |
| Sky | Sky Savings Rate | `sUSDS` `0xa3931d71877C0E7a3148CB7Eb4463524FEc27fbD` `ssr()` | Supply-only for USDS. No borrow market in this read. |

Missing fields stay missing. The tool does not invent a rate when a source is down or a parameter is absent.

---

## V4 Tools (Aave API)

16 tools powered by `api.v4.aave.com/graphql`. **No API key needed.** (`api.aave.com/graphql` is an alias for the same schema; override either with `AAVE_V4_API_URL`.)

Hub, spoke, reserve, and user reads default to **Ethereum + Base + Avalanche**. Pass `chainId` to narrow. Responses include `chainsCovered`. `get_v4_user_summary` still aggregates every chain when `chainId` is omitted. An unsupported `chainId` is an error.

> **Note:** the V4 Omnigraph tools (next section) cover gaps the REST API doesn't expose and **require `GRAPH_API_KEY`**. The 16 tools listed below remain key-free.

### Liquidity Model

| Tool | Description |
|------|-------------|
| `get_v4_hubs` | Liquidity hubs (Ethereum Core, Plus, Prime, Global Dollar, Sentora; Base Coinbase Stocks; Avalanche Core) with TVL and utilization |
| `get_v4_spokes` | Spokes, including two Ethereum spokes both named Bluechip. Use the address, or `Bluechip Sentora` for `0xA37e7cdC557f3C7f745FB3F337b6439979662c46`. |
| `get_v4_reserves` | Per-spoke reserves with supply/borrow APYs, risk params, caps |
| `get_v4_chains` | Supported V4 chains |
| `get_v4_asset` | Cross-hub asset summary with average APYs and price |
| `get_v4_exchange_rate` | Any token price via Chainlink oracles (ERC-20, native, or fiat) |
| `get_v4_asset_price_history` | Historical token prices |
| `get_v4_protocol_history` | Total deposits/borrows over time |

### User Data

| Tool | Description |
|------|-------------|
| `get_v4_user_positions` | Cross-chain positions — health factor, collateral, debt, borrowing power |
| `get_v4_user_summary` | Aggregated portfolio: total positions, net balance, net APY |
| `get_v4_user_supplies` | Supply positions with principal and interest |
| `get_v4_user_borrows` | Borrow positions with debt breakdown |
| `get_v4_user_balances` | Cross-chain token holdings with best APYs per token |
| `get_v4_user_activities` | Transaction history. `types` is optional and defaults to every activity, including `BORROW_SWAP` |
| `get_v4_claimable_rewards` | Claimable Merkl rewards: token amounts, USD values, claim chain, campaign window, and expired vs still-claimable totals |
| `get_v4_swap_quote` | Read-only swap pricing via CoW Protocol (MEV-protected): amounts, USD values, rate, fees, and slippage |

## Loan swaps (Aave V4 borrow swaps)

3 read-only tools. Loan swaps went live on 2026-11-12 for V4 Ethereum, Base, and Avalanche on Aave Pro, routed through CoW Swap. The API records `ActivityType.BORROW_SWAP`. The V4 subgraphs have no swap entity; the same transaction is a `REPAY` plus a `BORROW`.

| Tool | Description |
|------|-------------|
| `get_v4_loan_swaps` | Recent loan swaps (from-asset, to-asset, amounts, user, tx, time, chain). Optional `chainId` and `user`. Cross-checks Ethereum and Base subgraphs. |
| `get_v4_loan_swap_stats` | Windowed totals: top from→to pairs, USD volume, unique users |
| `get_v4_borrow_swap_quote` | Pricing quote only. Does not prepare or sign an order |

## Base equities (gap shock + oracle status)

2 tools for the Coinbase tokenized-stock hub on Base. The health-factor model is simplified (`collateralUsd × (1+gap) × collateralFactor / debtUsd`) and is not an Aave liquidation quote.

| Tool | Description |
|------|-------------|
| `simulate_stock_gap_shock` | Monday-open gap on AAPLc, AMZNc, GOOGLc, METAc, MSFTc, NVDAc, TSLAc, SPCXc. Needs `GRAPH_API_KEY`. |
| `get_oracle_status` | Chainlink 24/5 feeds for TSLAc, NVDAc, and AAPLc. Flags a feed that updates during the Friday 20:00–Sunday 20:00 ET freeze. |

---

## V4 Omnigraph Tools (subgraph — fills gaps the Aave API doesn't expose)

5 tools powered by the Aave V4 Ethereum subgraph [`2Gu5HCAnWrNk2pXidscdhNEQhrwLgMKmssuCe9JhZhAe`](https://thegraph.com/explorer/subgraphs/2Gu5HCAnWrNk2pXidscdhNEQhrwLgMKmssuCe9JhZhAe) (current deployment `QmaUJeaN88TthufWAiCwBiUjoMrqNP9C7ugS7KGgyoq7wT`). Pass `network: "avalanche"` for [`HeQQebaaFeS8vTU8aKiTYwYgzDnK2TZh9XBPXcyVkVwh`](https://thegraph.com/explorer/subgraphs/HeQQebaaFeS8vTU8aKiTYwYgzDnK2TZh9XBPXcyVkVwh). **Requires `GRAPH_API_KEY`**. Default network stays Ethereum.

These cover what `api.aave.com/graphql` structurally can't return: Hub↔Spoke flow events, per-user risk-premium trajectories, liquidation post-mortems with full premium-delta context, treasury/fee/deficit accounting, and governance-trail snapshots.

| Tool | Description |
|------|-------------|
| `get_v4_hub_flows` | Hub↔Spoke routing events (Add, Remove, Draw, Restore, RefreshPremium, ReportDeficit, TransferShares) with AaveKit-joined spoke names and asset symbols |
| `get_v4_user_risk_trajectory` | Per-user risk-premium snapshot history — every RefreshPremium event for a user, plus the latest premium and the spoke it was set on |
| `get_v4_liquidation_postmortem` | Full liquidation event by tx hash or user — collateral/debt amounts, liquidator, premium-share / offset-ray / restored-premium deltas |
| `get_v4_treasury_flows` | Merged stream of FeeMint / Sweep / Reclaim / DeficitEliminated events ordered by block desc, optionally filtered by hub (Core/Plus/Prime/Global Dollar/Sentora) and time window |
| `get_v4_spoke_config_history` | Spoke liquidation-config governance trail — current and historical targetHealthFactor, healthFactorForMaxBonus, liquidationBonusFactor per spoke |

## V4 Subgraph Tools — Base (Coinbase tokenized stocks) + Ethereum

6 network-aware tools backed by the Aave V4 subgraph. **Default `network: "base"`** — the Coinbase Stocks hub on Base ([subgraph `9x1tg7KX3RXspnK7R1mahAZsM5gTmFhLrmJSbkoBsDdq`](https://thegraph.com/explorer/subgraphs/9x1tg7KX3RXspnK7R1mahAZsM5gTmFhLrmJSbkoBsDdq)). Pass `network: "ethereum"` or `network: "avalanche"`. **Requires `GRAPH_API_KEY`.**

| Tool | Description |
|------|-------------|
| `get_v4_recent_liquidations` | Liquidations newest-first, filter by `liquidator` / `user` / `sinceHours`; collateral seized, debt restored, shares, premium deltas, per-liquidator counts |
| `get_v4_hub_assets` | Per-asset borrow rate %, liquidity fee %, accrued protocol fees, fee receiver, IR strategy |
| `get_v4_config_changes` | Hub↔spoke cap snapshots, reserve config snapshots, liquidation-config snapshots, position-manager whitelist (optional `spoke`) |
| `get_v4_hub_daily_flows` | Daily supplied/withdrawn/borrowed/repaid/deficit per hub asset, optional raw flow events |
| `get_v4_user_activity` | User risk premium + history, liquidations suffered, supply/withdraw/borrow/repay/collateral activity |
| `get_v4_treasury_events` | Merged FeeMint / Sweep / Reclaim / DeficitEliminated / ReportDeficit stream |

Example: *"Who's liquidating tokenized stocks on Aave V4 Base?"* → `get_v4_recent_liquidations`. *"What's the USDC borrow rate and fees on the Base stocks hub?"* → `get_v4_hub_assets` (≈2.1%, 10% liquidity fee).

### V4 Architecture

```
Hubs (Ethereum: Core, Plus, Prime, Global Dollar, Sentora; Avalanche: Core; Base: Coinbase Stocks)
  └── Assets (WETH, USDC, GHO, cbBTC, etc.)
       └── Spokes (Main, Bluechip, Bluechip on Sentora, Kelp, Lido, Ethena, ...)
            └── Reserves (per-spoke lending markets)
                 └── User Positions (health factor, collateral, debt)
```

V4 enables cross-chain lending: supply on one spoke, borrow on another. Hubs aggregate liquidity across spokes.

---

## Guided Prompts

7 pre-built workflows that guide agents through multi-step analysis:

| Prompt | Description |
|--------|-------------|
| `analyze_aave_user` | Full wallet analysis: positions, health factor, liquidation risk |
| `aave_chain_overview` | Protocol overview: top markets, rates, recent activity |
| `compare_aave_rates` | Compare APY for one asset across all chains |
| `aave_liquidation_analysis` | Liquidation patterns, top liquidators, at-risk markets |
| `aave_governance_overview` | Recent proposals, voting results, active decisions |
| `aave_full_stack_analysis` | Cross-version comparison: V2 vs V3 vs V4 rates and positions |
| `cross_chain_risk_monitor` | **NEW** — Cross-chain liquidation risk: riskiest positions, alerts, protocol health |

---

## Example Questions

**Liquidation Risk (new):**
- *"Which Aave positions on Arbitrum are closest to liquidation?"*
- *"Give me a cross-chain risk dashboard — which network has the most at-risk positions?"*
- *"Is wallet 0x... at risk of liquidation on any chain?"*
- *"Show me recent risk alerts — which positions just became critical?"*
- *"How has this wallet's health factor changed over time on Base?"*
- *"Who are the top Aave liquidators on Ethereum, and what assets did they seize?"*
- *"What is the lowest health factor wallet 0x... has ever had on Arbitrum?"*
- *"How much Aave Ethereum bad debt is still outstanding on WETH?"*
- *"What USDC borrow-cap changes happened recently on Aave Ethereum?"*

**V4:**
- *"What are the Aave V4 hubs and their utilization?"*
- *"Show me V4 reserves with the highest supply APY"*
- *"What's the current ETH price on Aave V4?"*
- *"Compare V3 vs V4 USDC supply rates"*
- *"What spokes does Aave V4 have on Ethereum?"*

**V2/V3:**
- *"What are the top AAVE markets on Ethereum by TVL?"*
- *"Where is the cheapest USDC borrow on Aave V3 with at least $1M available?"*
- *"Compare WETH borrow rates across all V3 chains"*
- *"Analyze the AAVE position for wallet 0x..."*
- *"If ETH drops 30%, will address 0x... get liquidated?"*
- *"Show me the last 20 liquidations on Ethereum"*
- *"What AAVE governance proposals are active?"*

## Development

```bash
git clone https://github.com/PaulieB14/graph-aave-mcp.git
cd graph-aave-mcp
npm install
npm run build
GRAPH_API_KEY=your-key node build/index.js
```

### Tests

```bash
npm test                                     # V4 tools only
GRAPH_API_KEY=... ETHEREUM_RPC_URL=... npm test   # everything
```

`test/smoke.mjs` starts the server over stdio and calls every registered tool,
failing if any returns an error or an unexpectedly empty collection. Tools whose
backend is unavailable in the current environment (no Graph key, no reachable
RPC) are skipped rather than failed, so the suite is meaningful without
credentials and thorough with them.

It exists because `get_v4_hub_flows` shipped pointing at an undeployed subgraph
and nobody noticed: Graph Studio answers a missing subgraph with HTTP 200 and
`{"message":"Not found"}`, the client only checked for a GraphQL `errors` key,
and the tool returned `flows: []` — indistinguishable from "no activity on
chain". Every backend call now fails loudly instead.

## Environment variables

| Variable | Needed for | Notes |
|---|---|---|
| `GRAPH_API_KEY` | all subgraph + Omnigraph tools | [Free key](https://thegraph.com/studio/apikeys/). V4 AaveKit tools work without it. |
| `ETHEREUM_RPC_URL` (and `BASE_`, `ARBITRUM_`, `POLYGON_`, `OPTIMISM_`, `AVALANCHE_`) | live on-chain tools and `get_oracle_status` | Optional. When unset, several public RPCs are tried in order with backoff. A dedicated URL is still what you want in production. |
| `AAVE_V4_API_URL` | V4 AaveKit tools | Defaults to `https://api.v4.aave.com/graphql`. |
| `AAVE_V3_API_URL` | `compare_aave_rates`, `where_is_cheaper` | Defaults to `https://api.v3.aave.com/graphql`. No key. `where_is_cheaper` uses it when `GRAPH_API_KEY` is unset, and always for non-Core Ethereum markets. |
| `AAVE_V4_ETHEREUM_SUBGRAPH_ID` | V4 Ethereum / Omnigraph tools | Defaults to subgraph `2Gu5HCAnWrNk2pXidscdhNEQhrwLgMKmssuCe9JhZhAe` (queried by subgraph ID, follows republishes). |
| `AAVE_V4_OMNIGRAPH_DEPLOYMENT_ID` | V4 Ethereum / Omnigraph tools | Optional: pin a specific deployment (IPFS hash) instead of the subgraph ID. |
| `AAVE_V4_BASE_SUBGRAPH_ID` | V4 subgraph tools (`network: base`) | Defaults to `9x1tg7KX3RXspnK7R1mahAZsM5gTmFhLrmJSbkoBsDdq`. |
| `AAVE_V4_AVALANCHE_SUBGRAPH_ID` | V4 subgraph tools (`network: avalanche`) | Defaults to `HeQQebaaFeS8vTU8aKiTYwYgzDnK2TZh9XBPXcyVkVwh`. |
| `AAVE_V4_OMNIGRAPH_URL` | Omnigraph tools | Set only to bypass the gateway for a self-hosted/Studio deployment. |

## License

MIT
