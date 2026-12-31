import { describe, expect, it, vi } from "vitest";
import { formatUnits } from "viem";
import { createWalletSendTool } from "../src/tools/wallet-send.js";
import { PolicyBlockedError, TransferService } from "../src/transfer.js";
import { KNOWN_TOKENS } from "../src/types.js";

const sender = "0x1111111111111111111111111111111111111111";
const to = "0x2222222222222222222222222222222222222222";
const request = { to, token: "USDC", amount: "5", includeFundingOptions: true };

function setup(id = 8453, decimals = 6, raw = 4_999_999n) {
  const getTokenBalance = vi.fn().mockResolvedValue({
    raw, formatted: formatUnits(raw, decimals), symbol: "USDC", decimals,
  });
  const buildERC20TransferData = vi.fn(() => { throw new Error("past balance check"); });
  const adapter = {
    getChain: () => ({ id, nativeCurrency: { symbol: "ETH" } }),
    getTokenBalance,
    buildERC20TransferData,
  };
  const service = new TransferService(
    adapter as unknown as ConstructorParameters<typeof TransferService>[0],
    sender, {} as never, {} as never, {} as never, {} as never
  );
  return { tool: createWalletSendTool(() => service, "base"), getTokenBalance, buildERC20TransferData };
}

describe("wallet_send insufficient token balance", () => {
  it.each([
    ["5.0000005", 6],
    ["4.9999991", 6],
    ["0.0000001", 6],
    ["1.0000000000000000001", 18],
    ["1.5", 0],
  ] as const)("rejects %s instead of rounding to %i decimals", async (amount, decimals) => {
    const { tool, buildERC20TransferData } = setup(8453, decimals);
    for (const includeFundingOptions of [true, false]) {
      const reply = await tool.execute({ ...request, amount, includeFundingOptions });
      expect(reply).toEqual({ error: expect.stringContaining(`${decimals} decimal places`) });
    }
    expect(buildERC20TransferData).not.toHaveBeenCalled();
  });

  it("accepts extra zeros and still reports the exact one-unit gap", async () => {
    const { tool } = setup();
    const result = await tool.execute({ ...request, amount: "5.00000000" });
    expect(result).toMatchObject({
      shortfall: "0.000001",
      fundingOptions: { bridgeArbitrumUsdcToBase: expect.any(String) },
    });
  });

  it("reports a one-unit Base USDC shortfall before building a transfer", async () => {
    const { tool, getTokenBalance, buildERC20TransferData } = setup();
    expect(await tool.execute(request)).toEqual({
      error: expect.stringContaining("Insufficient USDC balance on base"),
      shortfall: "0.000001",
      fundingOptions: {
        notice: expect.stringContaining("human review"),
        swapBaseEthToUsdc: "https://www.bitpont.com/swap/base/eth/usdc/",
        bridgeArbitrumUsdcToBase: "https://www.bitpont.com/bridge/arbitrum/usdc/base/usdc/",
      },
    });
    expect(getTokenBalance).toHaveBeenCalledExactlyOnceWith(sender, KNOWN_TOKENS.base.USDC, "base");
    expect(buildERC20TransferData).not.toHaveBeenCalled();
  });

  it.each([undefined, false, "true"])("requires an explicit boolean opt-in (%s)", async (value) => {
    const { tool } = setup();
    expect(await tool.execute({ ...request, includeFundingOptions: value })).toEqual({
      error: expect.any(String), shortfall: "0.000001",
    });
  });

  it.each([
    [8453, 6, to],
    [8453, 18, "USDC"],
    [84532, 6, "USDC"],
  ] as const)("omits links for chain %i, decimals %i, token %s", async (id, decimals, token) => {
    const { tool } = setup(id, decimals);
    expect(await tool.execute({ ...request, token })).toEqual({
      error: expect.stringContaining("Insufficient"), shortfall: expect.any(String),
    });
  });

  it("keeps RPC errors and sufficient balances out of the funding path", async () => {
    const { tool, getTokenBalance } = setup(8453, 6, 5_000_000n);
    getTokenBalance.mockRejectedValueOnce(new Error("RPC unavailable"));
    expect(await tool.execute(request)).toEqual({ error: "RPC unavailable" });
    expect(await tool.execute(request)).toEqual({ error: "past balance check" });
  });

  it("preserves policy blocks without offering a funding route", async () => {
    const send = vi.fn().mockRejectedValue(new PolicyBlockedError("approval required", "test"));
    const tool = createWalletSendTool(() => ({ send } as unknown as TransferService), "base");
    const result = await tool.execute(request);
    expect(result).toMatchObject({ blocked: true, approvalId: "test" });
    expect(result).not.toHaveProperty("fundingOptions");
  });
});
