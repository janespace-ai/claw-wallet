import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ethers } from "ethers";
import { RPCProviderManager } from "./rpc-provider-manager";
import type { NetworkConfigService, RPCProvider } from "./network-config-service";

const CHAIN_ID = 424242;

function rpcUrl(path: string): string {
  return `http://rpc-test.invalid/${path}`;
}

function mockNetworkConfig(rpcs: RPCProvider[]): NetworkConfigService {
  return {
    getSupportedChainIds: () => [CHAIN_ID],
    getRPCProviders: (chainId: number) => (chainId === CHAIN_ID ? rpcs : []),
    getNetwork: (chainId: number) => ({ name: "Mock", chainId: chainId }),
  } as NetworkConfigService;
}

function providerUrl(p: ethers.JsonRpcProvider): string {
  return (p as unknown as { _getConnection: () => { url: string } })._getConnection().url;
}

describe("RPCProviderManager failover", () => {
  let getBlockSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    getBlockSpy = vi.spyOn(ethers.JsonRpcProvider.prototype, "getBlockNumber");
  });

  afterEach(() => {
    getBlockSpy.mockRestore();
  });

  it("switches after three consecutive failures and restores a recovered primary", async () => {
    const primary = rpcUrl("primary");
    const secondary = rpcUrl("secondary");
    const rpcs: RPCProvider[] = [
      { url: primary, priority: 0, custom: false },
      { url: secondary, priority: 1, custom: false },
    ];
    const manager = new RPCProviderManager(mockNetworkConfig(rpcs));

    getBlockSpy.mockImplementation(async function (this: ethers.JsonRpcProvider) {
      const url = (this as unknown as { _getConnection: () => { url: string } })._getConnection().url;
      if (url.includes("/primary")) throw new Error("unreachable");
      return 12345;
    });

    await manager.manualHealthCheck(secondary, CHAIN_ID);
    for (const failures of [1, 2, 3]) {
      const metrics = await manager.manualHealthCheck(primary, CHAIN_ID);
      expect(metrics.consecutiveFailures).toBe(failures);
      expect(providerUrl(await manager.getProvider(CHAIN_ID))).toBe(failures < 3 ? primary : secondary);
    }
    getBlockSpy.mockResolvedValue(12346);
    const recovered = await manager.manualHealthCheck(primary, CHAIN_ID);
    expect(recovered.consecutiveFailures).toBe(0);
    expect(providerUrl(await manager.getProvider(CHAIN_ID))).toBe(primary);
  });

  it("throws when the chain has no configured provider", async () => {
    const manager = new RPCProviderManager(mockNetworkConfig([]));
    await expect(manager.getProvider(CHAIN_ID)).rejects.toThrow(/No RPC providers configured/);
  });

  it("warns once and tries the highest priority RPC when all providers are down", async () => {
    const a = rpcUrl("a");
    const b = rpcUrl("b");
    const rpcs: RPCProvider[] = [
      { url: b, priority: 1, custom: false },
      { url: a, priority: 0, custom: false },
    ];
    const manager = new RPCProviderManager(mockNetworkConfig(rpcs));

    getBlockSpy.mockResolvedValueOnce(12345).mockRejectedValue(new Error("down"));
    await manager.manualHealthCheck(b, CHAIN_ID);

    const notify = vi.spyOn(
      manager as unknown as { notifyAllProvidersFailed(chainId: number): void },
      "notifyAllProvidersFailed",
    ).mockImplementation(() => {});
    for (let i = 0; i < 3; i++) await manager.manualHealthCheck(a, CHAIN_ID);
    expect(notify).not.toHaveBeenCalled();
    expect(providerUrl(await manager.getProvider(CHAIN_ID))).toBe(b);
    for (let i = 0; i < 4; i++) await manager.manualHealthCheck(b, CHAIN_ID);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(CHAIN_ID);
    expect(providerUrl(await manager.getProvider(CHAIN_ID))).toBe(a);
  });

  it("among same priority, prefers lower-latency healthy RPC", async () => {
    const fast = rpcUrl("fast");
    const slow = rpcUrl("slow");
    const rpcs: RPCProvider[] = [
      { url: slow, priority: 0, custom: false },
      { url: fast, priority: 0, custom: false },
    ];
    const manager = new RPCProviderManager(mockNetworkConfig(rpcs));

    getBlockSpy.mockImplementation(async function (this: ethers.JsonRpcProvider) {
      const url = (this as unknown as { _getConnection: () => { url: string } })._getConnection().url;
      if (url.includes("/slow")) {
        await new Promise((r) => setTimeout(r, 120));
        return 1;
      }
      await new Promise((r) => setTimeout(r, 5));
      return 1;
    });

    await manager.manualHealthCheck(slow, CHAIN_ID);
    await manager.manualHealthCheck(fast, CHAIN_ID);

    const selected = await manager.getProvider(CHAIN_ID);
    expect(providerUrl(selected)).toBe(fast);
  });

  it("reuses cached JsonRpcProvider until failover target URL changes", async () => {
    const primary = rpcUrl("p1");
    const secondary = rpcUrl("p2");
    const rpcs: RPCProvider[] = [
      { url: primary, priority: 0, custom: false },
      { url: secondary, priority: 1, custom: false },
    ];
    const manager = new RPCProviderManager(mockNetworkConfig(rpcs));

    getBlockSpy.mockImplementation(async function (this: ethers.JsonRpcProvider) {
      const url = (this as unknown as { _getConnection: () => { url: string } })._getConnection().url;
      if (url.includes("/p1")) throw new Error("down");
      return 1;
    });

    getBlockSpy.mockResolvedValueOnce(12345);
    await manager.manualHealthCheck(primary, CHAIN_ID);
    await manager.manualHealthCheck(secondary, CHAIN_ID);
    const original = await manager.getProvider(CHAIN_ID);
    expect(providerUrl(original)).toBe(primary);
    for (let i = 0; i < 2; i++) {
      await manager.manualHealthCheck(primary, CHAIN_ID);
      expect(await manager.getProvider(CHAIN_ID)).toBe(original);
    }
    await manager.manualHealthCheck(primary, CHAIN_ID);

    const first = await manager.getProvider(CHAIN_ID);
    expect(first).not.toBe(original);
    const second = await manager.getProvider(CHAIN_ID);
    expect(first).toBe(second);
    expect(providerUrl(first)).toBe(secondary);
  });
});
