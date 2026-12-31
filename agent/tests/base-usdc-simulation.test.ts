import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { createPublicClient, erc20Abi, http, parseEventLogs, type Address } from "viem";
import { base } from "viem/chains";
import { prepareFunding, receivedBaseUsdc } from "../src/tools/base-usdc-funding.js";

// Run in agent/ with BITPONT_LIVE_SIMULATION=true and
// npm test -- tests/base-usdc-simulation.test.ts
// A public client, a synthetic sender and one simulated block. No signer,
// wallet pairing, approvals, transaction submissions or funded account.
it.runIf(process.env.BITPONT_LIVE_SIMULATION === "true")(
  "simulates Bitpont on Base and checks both the USDC credit and the native fee transfer",
  async () => {
    const client = createPublicClient({ chain: base, transport: http("https://mainnet.base.org", { retryCount: 0 }) });
    expect(await client.getChainId()).toBe(8453);
    const owner: Address = `0x${randomBytes(20).toString("hex")}`;
    const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
    const router = "0x6131b5fae19ea4f9d964eac0408e4408b66337b5";
    const collector = "0x4a0f8dbdf1118dcf9c69baf1cb486599d6dbc677";
    const spend = 10n ** 16n;
    const plan = await prepareFunding(owner, spend, 1n);
    const balance = {
      account: owner, to: usdc, abi: erc20Abi, functionName: "balanceOf", args: [owner], gas: 130000n,
    } as const;
    const [block] = await client.simulateBlocks({
      blocks: [{
        stateOverrides: [{ address: owner, balance: 10n ** 18n }],
        calls: [balance, { account: owner, to: router, data: plan.data, value: spend, gas: 1500000n }, balance],
      }],
      validation: false, traceTransfers: true,
    });
    const [before, swap, after] = block.calls;
    if (before.status !== "success" || swap.status !== "success" || after.status !== "success") {
      throw new Error("Simulation failed. Refresh the market before trying again.");
    }
    const output = after.result - before.result;
    const logs = swap.logs ?? [];
    expect(output).toBeGreaterThanOrEqual(plan.minimum);
    expect(receivedBaseUsdc(owner, logs)).toBe(output);
    // eth_simulateV1 represents native transfers as synthetic Transfer logs.
    // These are not ERC-20 fee events in an ordinary mined receipt.
    const native = parseEventLogs({
      abi: erc20Abi, eventName: "Transfer", strict: true,
      logs: logs.filter(log => log.address.toLowerCase() === "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"),
    });
    const fee = native.filter(({ args }) =>
      args.from.toLowerCase() === router && args.to.toLowerCase() === collector
    ).reduce((sum, { args }) => sum + args.value, 0n);
    expect(fee).toBe(spend * 40n / 10000n);
    expect(fee.toString()).toBe(plan.fee);
  },
  35000,
);
