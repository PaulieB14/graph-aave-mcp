import { queryV4Network } from "./v4Config.js";
import { V4_DEFAULT_CHAIN_IDS } from "./aaveV4Api.js";
import { describeSpoke, resolveHub, resolveSpoke, type V4SubgraphNetwork } from "./v4Registry.js";

// Aave V4 subgraph client + AaveKit JOIN helper.
// Returns Hub<->Spoke routing events that AaveKit's GraphQL API doesn't expose,
// enriched with human spoke names + asset symbols from AaveKit.

const SUBGRAPH_URL = process.env.AAVE_V4_OMNIGRAPH_URL || "";
const AAVEKIT_URL = process.env.AAVE_V4_API_URL || "https://api.v4.aave.com/graphql";

async function gqlPost<T>(url: string, query: string, label: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query }),
    });
  } catch (err) {
    throw new Error(
      `${label} unreachable at ${url}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${label} HTTP ${res.status} from ${url}: ${text.slice(0, 200)}`);
  }
  let json: { data?: T; errors?: unknown[]; message?: string };
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${label} returned non-JSON from ${url}: ${text.slice(0, 200)}`);
  }
  if (json.errors) {
    throw new Error(`${label} error: ${JSON.stringify(json.errors).slice(0, 300)}`);
  }
  if (json.data === undefined) {
    const hint =
      url === SUBGRAPH_URL
        ? " No Aave V4 Omnigraph subgraph is deployed at this URL." +
          " Unset AAVE_V4_OMNIGRAPH_URL to use the decentralized-network" +
          " deployment via the gateway, or point it at a live one."
        : "";
    throw new Error(
      `${label} returned no data from ${url}: ${text.slice(0, 160)}.${hint}`
    );
  }
  return json.data;
}

let spokeAddressToName: Map<string, string> | null = null;
let assetAddressToSymbol: Map<string, string> | null = null;

async function loadSpokeRegistry(): Promise<Map<string, string>> {
  if (spokeAddressToName) return spokeAddressToName;
  const data = await gqlPost<{ spokes?: Array<{ name: string; address: string }> }>(
    AAVEKIT_URL,
    `{ spokes(request: { query: { chainIds: [${V4_DEFAULT_CHAIN_IDS.join(", ")}] } }) { name address } }`,
    "AaveKit spokes"
  );
  const map = new Map<string, string>();
  for (const s of data.spokes || []) {
    map.set(s.address.toLowerCase(), s.name);
  }
  spokeAddressToName = map;
  return map;
}

async function loadAssetRegistry(): Promise<Map<string, string>> {
  if (assetAddressToSymbol) return assetAddressToSymbol;
  const data = await gqlPost<{
    reserves?: Array<{
      asset: { underlying: { address: string; info: { symbol: string } | null } };
    }>;
  }>(
    AAVEKIT_URL,
    `{ reserves(request: { query: { chainIds: [${V4_DEFAULT_CHAIN_IDS.join(", ")}] } }) {
        asset { underlying { address info { symbol } } }
      } }`,
    "AaveKit reserves"
  );
  const map = new Map<string, string>();
  for (const r of data.reserves || []) {
    const addr = r.asset.underlying.address.toLowerCase();
    const symbol = r.asset.underlying.info?.symbol || "?";
    map.set(addr, symbol);
  }
  assetAddressToSymbol = map;
  return map;
}

export type FlowType =
  | "ADD"
  | "REMOVE"
  | "DRAW"
  | "RESTORE"
  | "REFRESH_PREMIUM"
  | "REPORT_DEFICIT"
  | "TRANSFER_SHARES";

export type HubName = "Core" | "Plus" | "Prime" | "Global Dollar" | "Sentora";

export interface HubFlowsArgs {
  network?: V4SubgraphNetwork;
  hubName?: string;
  spokeName?: string;
  flowTypes?: FlowType[];
  limit?: number;
  sinceMinutes?: number;
}

export interface EnrichedFlow {
  type: FlowType;
  hub: string;
  hubAddress: string | null;
  spoke: { address: string; name: string; displayName: string; hubs: string[]; marketSpoke: boolean };
  counterpartySpoke?: { address: string; name: string; displayName: string };
  asset: { address: string; symbol: string; decimals: number };
  amount: string | null;
  amountHuman: number | null;
  drawnAmount: string | null;
  drawnAmountHuman: number | null;
  premiumAmount: string | null;
  deficitAmountRay: string | null;
  block: number;
  timestamp: number;
  txHash: string;
}

interface RawFlow {
  type: FlowType;
  hub: { id: string; name: string };
  spoke: { id: string } | null;
  spokeAddress: string | null;
  counterpartySpoke: { id: string } | null;
  counterpartyAddress: string | null;
  hubAsset: { underlying: string; decimals: number };
  amount: string | null;
  drawnAmount: string | null;
  premiumAmount: string | null;
  deficitAmountRay: string | null;
  block: string;
  timestamp: string;
  txHash: string;
}

function toHuman(raw: string | null, decimals: number): number | null {
  if (!raw) return null;
  const d = decimals > 0 ? decimals : 0;
  try {
    const big = BigInt(raw);
    const divisor = 10n ** BigInt(d);
    const whole = Number(big / divisor);
    const frac = Number(big % divisor) / Number(divisor);
    return whole + frac;
  } catch {
    return null;
  }
}

function networkChainId(network: V4SubgraphNetwork): number {
  if (network === "avalanche") return 43114;
  if (network === "base") return 8453;
  return 1;
}

export async function getV4HubFlows(args: HubFlowsArgs): Promise<{
  network: V4SubgraphNetwork;
  chainId: number;
  flows: EnrichedFlow[];
  filterApplied: HubFlowsArgs & { hubAddress?: string; spokeAddress?: string };
  syncedBlock: number | null;
}> {
  const network = args.network ?? "ethereum";
  const limit = Math.min(args.limit ?? 25, 200);
  const [spokeMap, assetMap] = await Promise.all([loadSpokeRegistry(), loadAssetRegistry()]);

  const whereParts: string[] = [];
  const filterApplied: HubFlowsArgs & { hubAddress?: string; spokeAddress?: string } = { ...args, network };
  if (args.flowTypes && args.flowTypes.length > 0) {
    whereParts.push(`type_in: [${args.flowTypes.join(", ")}]`);
  }
  if (args.hubName) {
    const hub = resolveHub(network, args.hubName);
    whereParts.push(`hub: "${hub.address}"`);
    filterApplied.hubAddress = hub.address;
  }
  if (args.spokeName) {
    const spoke = resolveSpoke(network, args.spokeName);
    whereParts.push(`spoke: "${spoke.address}"`);
    filterApplied.spokeAddress = spoke.address;
  }
  if (args.sinceMinutes && args.sinceMinutes > 0) {
    const sinceTs = Math.floor(Date.now() / 1000) - args.sinceMinutes * 60;
    whereParts.push(`timestamp_gte: "${sinceTs}"`);
  }
  const whereClause = whereParts.length > 0 ? `where: { ${whereParts.join(", ")} }` : "";

  const query = `{
    _meta { block { number } }
    hubSpokeFlows(first: ${limit}, orderBy: block, orderDirection: desc${
    whereClause ? ", " + whereClause : ""
  }) {
      type
      hub { id name }
      spoke { id }
      spokeAddress
      counterpartySpoke { id }
      counterpartyAddress
      hubAsset { underlying decimals }
      amount drawnAmount premiumAmount deficitAmountRay
      block timestamp txHash
    }
  }`;

  type FlowsResult = {
    hubSpokeFlows?: RawFlow[];
    _meta?: { block?: { number: number } };
  };
  const data = SUBGRAPH_URL && network === "ethereum"
    ? await gqlPost<FlowsResult>(SUBGRAPH_URL, query, "Aave V4 Omnigraph")
    : ((await queryV4Network(network, query)) as FlowsResult);
  const raw = data.hubSpokeFlows || [];
  const syncedBlock = data._meta?.block?.number ?? null;

  const flows: EnrichedFlow[] = raw.map((f) => {
    const spokeAddr = (f.spoke?.id || f.spokeAddress || "").toLowerCase();
    const counterAddr = (f.counterpartySpoke?.id || f.counterpartyAddress || "").toLowerCase();
    const assetAddr = f.hubAsset.underlying.toLowerCase();
    const decimals = f.hubAsset.decimals;
    const described = describeSpoke(network, spokeAddr, spokeMap.get(spokeAddr));
    const marketSpoke = Boolean(f.spoke?.id);
    return {
      type: f.type,
      hub: f.hub.name,
      hubAddress: f.hub.id ?? null,
      spoke: {
        address: spokeAddr,
        name: marketSpoke ? described.name : "non-market",
        displayName: marketSpoke
          ? described.displayName
          : `non-market ${spokeAddr || "unknown"}`,
        hubs: described.hubs,
        marketSpoke,
      },
      counterpartySpoke: counterAddr
        ? {
            address: counterAddr,
            name: describeSpoke(network, counterAddr, spokeMap.get(counterAddr)).name,
            displayName: describeSpoke(network, counterAddr, spokeMap.get(counterAddr)).displayName,
          }
        : undefined,
      asset: { address: assetAddr, symbol: assetMap.get(assetAddr) || "?", decimals },
      amount: f.amount,
      amountHuman: toHuman(f.amount, decimals),
      drawnAmount: f.drawnAmount,
      drawnAmountHuman: toHuman(f.drawnAmount, decimals),
      premiumAmount: f.premiumAmount,
      deficitAmountRay: f.deficitAmountRay,
      block: parseInt(f.block, 10),
      timestamp: parseInt(f.timestamp, 10),
      txHash: f.txHash,
    };
  });

  return { network, chainId: networkChainId(network), flows, filterApplied, syncedBlock };
}
