import type { AnyAgentTool, OpenClawPluginApi } from "openclaw/plugin-sdk";
import { expect, it, vi } from "vitest";
import plugin from "../src/openclaw-plugin.js";
import { createWalletSendTool } from "../src/tools/wallet-send.js";
import { InsufficientTokenBalanceError, type TransferService } from "../src/transfer.js";
import { KNOWN_TOKENS } from "../src/types.js";

const send = vi.fn();
vi.mock("openclaw/plugin-sdk", () => ({ emptyPluginConfigSchema: () => ({}) }));
vi.mock("../src/index.js", () => ({
  ClawWallet: class {
    async initialize() {}
    getTools() {
      return [createWalletSendTool(() => ({ send } as unknown as TransferService), "base")];
    }
  },
}));

it("uses the SDK params, exposes the shortfall as text and details, and never retries", async () => {
  const registerTool = vi.fn();
  plugin.register({ registerTool } as unknown as OpenClawPluginApi);
  const tool: AnyAgentTool = registerTool.mock.calls[0][0];
  expect(tool.name).toBe("wallet_send");
  send.mockRejectedValueOnce(new InsufficientTokenBalanceError(
    "Insufficient USDC", 8453, KNOWN_TOKENS.base.USDC, 6, "1.25"
  ));
  const params = { to: "0x2222222222222222222222222222222222222222", token: "USDC", amount: "5" };
  const result = await tool.execute("call-id", { ...params, includeFundingOptions: true });
  expect(send).toHaveBeenCalledExactlyOnceWith({ ...params, chain: "base" });
  expect(result.details).toMatchObject({
    error: "Insufficient USDC",
    shortfall: "1.25",
    fundingOptions: { notice: expect.stringContaining("Do not retry") },
  });
  expect(result.content).toEqual([{ type: "text", text: JSON.stringify(result.details) }]);
});
