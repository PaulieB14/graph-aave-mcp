/**
 * Known Aave V4 hubs and spokes. AaveKit names both Ethereum Bluechip spokes
 * "Bluechip", so name lookup has to keep the addresses and hubs apart.
 */

export type V4SubgraphNetwork = "base" | "ethereum" | "avalanche";

export interface V4HubInfo {
  name: string;
  address: string;
  network: V4SubgraphNetwork;
}

export interface V4SpokeInfo {
  name: string;
  address: string;
  network: V4SubgraphNetwork;
  hubs: string[];
  /** Unique caller-facing label when `name` collides on the same network. */
  displayName: string;
  aliases: string[];
}

export const V4_HUBS: V4HubInfo[] = [
  { name: "Core", address: "0xcca852bc40e560adc3b1cc58ca5b55638ce826c9", network: "ethereum" },
  { name: "Plus", address: "0x06002e9c4412cb7814a791ea3666d905871e536a", network: "ethereum" },
  { name: "Prime", address: "0x943827dca022d0f354a8a8c332da1e5eb9f9f931", network: "ethereum" },
  { name: "Global Dollar", address: "0x62d63197660c080236193ca60b70e49a08e90368", network: "ethereum" },
  { name: "Sentora", address: "0xd138fcb0e8c52fdbb2ac4573fa4d8925cf11e9c2", network: "ethereum" },
  { name: "Core", address: "0xd07369fae4a5bb13c9ce446b052c7867b1abdf6e", network: "avalanche" },
  { name: "Coinbase Stocks", address: "0xa4d5947eb727a052bae69c593ffc84247ec9864e", network: "base" },
];

export const V4_SPOKES: V4SpokeInfo[] = [
  spoke("ethereum", "Main", "0x94e7a5dcbe816e498b89ab752661904e2f56c485", ["Core"]),
  spoke("ethereum", "Lido", "0xe1900480ac69f0b296841cd01cc37546d92f35cd", ["Core"]),
  spoke("ethereum", "Etherfi", "0xbf10bdfe177de0336afd7fccf80a904e15386219", ["Core"], ["EtherFi", "EtherFi"]),
  spoke("ethereum", "Kelp", "0x3131fe68c4722e726fe6b2819ed68e514395b9a4", ["Core"]),
  spoke("ethereum", "Lombard", "0x7ec68b5695e803e98a21a9a05d744f28b0a7753d", ["Core"]),
  spoke("ethereum", "Gold", "0x65407b940966954b23dfa3caa5c0702bb42984dc", ["Core"]),
  spoke("ethereum", "Forex", "0xd8b93635b8c6d0ff98cbe90b5988e3f2d1cd9da1", ["Core"]),
  spoke("ethereum", "Bluechip", "0x973a023a77420ba610f06b3858ad991df6d85a08", ["Prime", "Core"], ["Bluechip Core", "Bluechip Prime"]),
  spoke("ethereum", "Ethena Ecosystem", "0xba1b3d55d249692b669a164024a838309b7508af", ["Plus", "Core"]),
  spoke("ethereum", "Ethena Correlated", "0x58131e79531cab1d52301228d1f7b842f26b9649", ["Plus"]),
  spoke("ethereum", "USDG Pendle", "0x956d8e0a89cfa3744428c4641b5a53b56167a7f9", ["Global Dollar", "Core"]),
  spoke("ethereum", "Maple SyrupUSDG", "0x774b9655413c34809c1f1b16b654465a89ebe989", ["Global Dollar", "Core"]),
  spoke("ethereum", "PAXG Gold", "0xad75ce6354f87f3135ce10621d385d8d1e2562c2", ["Global Dollar"]),
  spoke("ethereum", "Gold Correlated", "0x115af1c2db26cd8eca3f29055e4e424af4edf616", ["Global Dollar"]),
  spoke("ethereum", "RLUSD Yield", "0x9ebf0c19bf7dfe859820cc09e846114b53814e52", ["Sentora"]),
  spoke("ethereum", "OUSD Yield", "0xbb97b61ad6747d337e5805f2d159d275bb1f0828", ["Sentora"]),
  spoke(
    "ethereum",
    "Bluechip",
    "0xa37e7cdc557f3c7f745fb3f337b6439979662c46",
    ["Sentora"],
    ["Bluechip Sentora", "Bluechip (Sentora)", "Sentora Bluechip"]
  ),
  spoke("avalanche", "AVAX Correlated", "0x3b517594277c67307cf2d7cbe6fe1d4399b68c41", ["Core"]),
  spoke("avalanche", "Main", "0x435272ceff93a1e657e8abfdf0a13e95900a3a56", ["Core"]),
  spoke("avalanche", "Forex", "0x6a37776b5e026dbdf043b4f933c323c84dd1b514", ["Core"]),
  spoke("avalanche", "Ethena Ecosystem", "0xaf22446124e566e54845f65b722e4dcbf12b650a", ["Core"]),
  spoke("base", "Coinbase Stocks", "0x17905db0e4a3514467539956c084180616ae7b8d", ["Coinbase Stocks"]),
];

function spoke(
  network: V4SubgraphNetwork,
  name: string,
  address: string,
  hubs: string[],
  aliases: string[] = []
): V4SpokeInfo {
  const displayName = aliases.find((a) => /sentora/i.test(a)) ?? (aliases[0] && name === "Bluechip" && network === "ethereum" && hubs.includes("Sentora")
    ? "Bluechip (Sentora)"
    : name === "Bluechip" && network === "ethereum"
      ? "Bluechip"
      : name);
  return { name, address: address.toLowerCase(), network, hubs, displayName, aliases };
}

// The first Ethereum Bluechip keeps the bare name; the Sentora one is labeled.
for (const s of V4_SPOKES) {
  if (s.network === "ethereum" && s.name === "Bluechip" && s.hubs.includes("Sentora")) {
    s.displayName = "Bluechip (Sentora)";
  }
}

export const ETHEREUM_HUB_NAMES = ["Core", "Plus", "Prime", "Global Dollar", "Sentora"] as const;
export const AVALANCHE_HUB_NAMES = ["Core"] as const;

export function hubsFor(network: V4SubgraphNetwork): V4HubInfo[] {
  return V4_HUBS.filter((h) => h.network === network);
}

export function spokesFor(network: V4SubgraphNetwork): V4SpokeInfo[] {
  return V4_SPOKES.filter((s) => s.network === network);
}

export function hubByAddress(network: V4SubgraphNetwork, address: string): V4HubInfo | undefined {
  const id = address.toLowerCase();
  return hubsFor(network).find((h) => h.address === id);
}

export function spokeByAddress(network: V4SubgraphNetwork, address: string): V4SpokeInfo | undefined {
  const id = address.toLowerCase();
  return spokesFor(network).find((s) => s.address === id);
}

function norm(value: string): string {
  return value.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
}

export function resolveHub(network: V4SubgraphNetwork, input: string): V4HubInfo {
  const raw = input.trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(raw)) {
    const hit = hubByAddress(network, raw);
    if (hit) return hit;
    throw new Error(
      `Unknown hub address ${raw} on ${network}. Valid hubs: ${hubsFor(network)
        .map((h) => `${h.name} ${h.address}`)
        .join(", ")}.`
    );
  }
  const want = norm(raw);
  const matches = hubsFor(network).filter((h) => norm(h.name) === want);
  if (matches.length === 1) return matches[0];
  throw new Error(
    `Unknown hub "${input}" on ${network}. Valid hubs: ${hubsFor(network)
      .map((h) => h.name)
      .join(", ")}.`
  );
}

export function resolveSpoke(network: V4SubgraphNetwork, input: string): V4SpokeInfo {
  const raw = input.trim();
  const listed = spokesFor(network);
  if (/^0x[0-9a-fA-F]{40}$/.test(raw)) {
    const hit = spokeByAddress(network, raw);
    if (hit) return hit;
    throw new Error(
      `Unknown spoke address ${raw} on ${network}. Valid spokes: ${formatSpokeList(listed)}.`
    );
  }
  const want = norm(raw);
  const matches = listed.filter((s) => {
    if (norm(s.name) === want || norm(s.displayName) === want) return true;
    return s.aliases.some((alias) => norm(alias) === want);
  });
  const unique = [...new Map(matches.map((s) => [s.address, s])).values()];
  if (unique.length === 1) return unique[0];
  if (unique.length > 1) {
    throw new Error(
      `Spoke name "${input}" is ambiguous on ${network}. Pass an address or a unique label: ` +
        unique.map((s) => `${s.displayName} ${s.address} (hubs ${s.hubs.join("/")})`).join("; ") +
        "."
    );
  }
  throw new Error(`Unknown spoke "${input}" on ${network}. Valid spokes: ${formatSpokeList(listed)}.`);
}

export function formatSpokeList(spokes: V4SpokeInfo[]): string {
  return spokes.map((s) => `${s.displayName} ${s.address}`).join(", ");
}

export function describeSpoke(network: V4SubgraphNetwork, address: string, fallbackName?: string): {
  address: string;
  name: string;
  displayName: string;
  hubs: string[];
} {
  const id = address.toLowerCase();
  const known = spokeByAddress(network, id);
  if (known) {
    return { address: id, name: known.name, displayName: known.displayName, hubs: known.hubs };
  }
  const name = fallbackName && fallbackName !== "unknown" ? fallbackName : "unknown";
  return { address: id, name, displayName: name, hubs: [] };
}
