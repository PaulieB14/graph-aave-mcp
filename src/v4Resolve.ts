import { looksLikeAddress, requireAddress } from "./inputCheck.js";
import {
  resolveHub,
  resolveSpoke,
  type V4HubInfo,
  type V4SpokeInfo,
  type V4SubgraphNetwork,
} from "./v4Registry.js";

export { requireAddress, optionalAddress } from "./inputCheck.js";

export function resolveHubOrAddress(network: V4SubgraphNetwork, input: string): V4HubInfo {
  return resolveHub(network, input);
}

export function resolveSpokeOrAddress(network: V4SubgraphNetwork, input: string): V4SpokeInfo {
  if (looksLikeAddress(input)) {
    try {
      return resolveSpoke(network, input);
    } catch {
      // Known-name lookup failed; still accept a well-formed address so a newly
      // published spoke can be queried before the registry is updated.
      return {
        name: "unknown",
        address: requireAddress(input, "spoke"),
        network,
        hubs: [],
        displayName: requireAddress(input, "spoke"),
        aliases: [],
      };
    }
  }
  return resolveSpoke(network, input);
}
