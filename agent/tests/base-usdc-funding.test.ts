import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeEventTopics, erc20Abi, keccak256, numberToHex, serializeTransaction, type Address } from "viem";
import { createBaseFundingTool, prepareFunding } from "../src/tools/base-usdc-funding.js";
import type { ToolDependencies } from "../src/tool-registry.js";

const owner = "0x1111111111111111111111111111111111111111";
const router = "0x6131b5fae19ea4f9d964eac0408e4408b66337b5";
const collector = "0x4a0f8dbdf1118dcf9c69baf1cb486599d6dbc677";
const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const native = "0x0000000000000000000000000000000000000000";
const amount = "1000000000000000";
const request = { spendEth: "0.001", reserveEth: "0.0001", targetUsdc: "5", minUsdcOut: "1", confirmFunding: true };
const tx = {
  type: "eip1559" as const, chainId: 8453, nonce: 3, to: router as Address,
  gas: 240000n, maxFeePerGas: 4000000n, maxPriorityFeePerGas: 1000000n,
  data: "0xe21fd0e901" as const, value: BigInt(amount),
};
const signedTx = serializeTransaction(tx);
const hash = keccak256(signedTx);

function transfer(from: Address, to: Address, value: bigint, address = usdc as Address) {
  return {
    address, topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from, to } }),
    data: numberToHex(value, { size: 32 }), removed: false,
  };
}
const receipt = {
  status: "success", gasUsed: 200000n, blockNumber: 123n, from: owner, to: router, transactionHash: hash,
  logs: [transfer(router, owner, 1700000n), transfer(owner, router, 100000n)],
};

vi.mock("viem/op-stack", () => ({
  estimateL1Fee: vi.fn(async () => 100000n), estimateOperatorFee: vi.fn(async () => 0n),
}));
vi.mock("viem", async importOriginal => ({
  ...await importOriginal<typeof import("viem")>(),
  // No keys or real signatures in this test. Only the serialized fields are exercised.
  recoverTransactionAddress: vi.fn(async () => "0x1111111111111111111111111111111111111111"),
}));

function setup() {
  const market = {
    network: "base", wallet: owner, amount, slippageBps: 50, expiresAt: Date.now() + 45000,
    from: { chainId: "evm:8453", address: native, decimals: 18 },
    to: { chainId: "evm:8453", address: usdc, decimals: 6 },
  };
  const id = "11b914bb-3fc3-4867-83e4-19dc6be7cffa";
  const route = {
    id: "kyber", provider: "kyber", partnerPreparation: true, approvalSpender: null,
    feeRecipient: collector, feeBps: 40, expectedFeeBaseUnits: "4000000000000",
    feeToken: native, feeBasis: "input", inputUSD: 1.6, gasExceedsInput: false,
    minOut: "1592000", amountOut: "1600000",
  };
  const quote = { ...market, id, routes: [route] };
  const prepared = {
    ...market, quoteId: id, chainId: 8453, routeId: "kyber", route: { ...route }, spender: router,
    mode: "unsigned-transaction", submitted: false,
    fee: { state: "encoded", bps: 40, basis: "input", expectedBaseUnits: route.expectedFeeBaseUnits,
      token: native, recipient: collector },
    transaction: { to: router, from: owner, chainId: "0x2105", value: amount, minimum: route.minOut, data: "0xe21fd0e901" },
  };
  const post = vi.fn(async (url: string, _init: RequestInit) => {
    const isQuote = url.endsWith("/quote");
    return Response.json({ state: "available", resource: isQuote ? "agent.swapQuote" : "agent.swapPrepare",
      data: isQuote ? quote : prepared });
  });
  vi.stubGlobal("fetch", post);
  const broadcast = vi.fn().mockResolvedValue(receipt);
  const sign = vi.fn().mockRejectedValue(new Error("Rejected by user"));
  const chain = {
    getChain: () => ({ id: 8453 }), getChainId: vi.fn(async () => 8453),
    getBalance: vi.fn(async () => ({ wei: 2000000000000000n })),
    getTokenBalance: vi.fn(async () => ({ decimals: 6, raw: 4000000n })), getClient: () => ({}),
    estimateGas: vi.fn(async () => ({ gas: 200000n, maxFeePerGas: 4000000n, maxPriorityFeePerGas: 1000000n })),
    getNonce: vi.fn(async () => 3), broadcastTransaction: broadcast,
  };
  const policy = vi.fn().mockReturnValue({ allowed: true });
  const tool = createBaseFundingTool({
    getAddress: () => owner, chainAdapter: chain, walletConnection: { sendToWallet: sign },
    policy: { checkTransaction: policy }, history: { addRecord: vi.fn() },
  } as unknown as ToolDependencies);
  return { tool, quote, prepared, post, chain, broadcast, sign, policy };
}

afterEach(() => vi.unstubAllGlobals());

describe("separate Base funding action", () => {
  it("does not call Bitpont without permission, a real shortfall and a sufficient minimum", async () => {
    const { tool, post, chain } = setup();
    for (const change of [{ confirmFunding: false }, { spendEth: "1.00000000000000000001" },
      { targetUsdc: "4" }, { minUsdcOut: "0.99" }]) {
      await tool.execute({ ...request, ...change });
    }
    chain.getChainId.mockResolvedValue(1);
    await tool.execute(request);
    expect(post).not.toHaveBeenCalled();
  });

  it("requests only the quote and preparation, then honors a desktop rejection", async () => {
    const { tool, post, quote, sign, broadcast } = setup();
    expect(await tool.execute(request)).toMatchObject({ error: "Rejected by user" });
    expect(post.mock.calls.map(([url, init]) => [url, JSON.parse(String(init.body))])).toEqual([
      ["https://www.bitpont.com/api/v1/agent/swap/quote",
        { network: "base", from: native, to: usdc, wallet: owner, amount, slippageBps: 50 }],
      ["https://www.bitpont.com/api/v1/agent/swap/prepare", { wallet: owner, quoteId: quote.id, routeId: "kyber" }],
    ]);
    expect(sign).toHaveBeenCalledWith("sign_base_usdc_swap", expect.objectContaining({ value: amount }));
    expect(broadcast).not.toHaveBeenCalled();
  });

  it("fails closed on route drift, expired data, fee changes, policy or gas failures", async () => {
    const cases: Array<(fixture: ReturnType<typeof setup>) => void> = [
      f => { f.quote.expiresAt = Date.now() - 10; },
      f => { f.quote.routes[0].partnerPreparation = false; },
      f => { f.prepared.fee.recipient = owner; },
      f => { f.prepared.transaction.minimum = "20"; },
      f => { f.prepared.transaction.to = owner; },
      f => { f.prepared.wallet = router; },
      f => { f.prepared.chainId = 1; },
      f => { f.prepared.submitted = true; },
      f => { f.policy.mockReturnValue({ allowed: false }); },
      f => { f.chain.getTokenBalance.mockResolvedValueOnce({ raw: 4000000n, decimals: 6 })
        .mockResolvedValueOnce({ raw: 5000000n, decimals: 6 }); },
      f => { f.chain.getBalance.mockResolvedValue({ wei: 1100000000000001n }); },
    ];
    for (const change of cases) {
      const fixture = setup();
      change(fixture);
      await fixture.tool.execute(request);
      expect(fixture.sign).not.toHaveBeenCalled();
      expect(fixture.broadcast).not.toHaveBeenCalled();
    }
  });

  it("submits only matching wallet output once and never sends the original payment", async () => {
    const { tool, sign, broadcast } = setup();
    sign.mockResolvedValueOnce({ signedTx: serializeTransaction({ ...tx, nonce: 4 }) });
    await tool.execute(request);
    expect(broadcast).not.toHaveBeenCalled();
    sign.mockResolvedValueOnce({ signedTx, requestId: "review" }).mockResolvedValueOnce({ ok: true });
    expect(await tool.execute(request)).toMatchObject({
      status: "confirmed", receivedUsdc: "1.6", desktopSynced: true, originalPaymentSent: false,
    });
    expect(broadcast.mock.calls).toEqual([[signedTx, "base"]]);
    expect(sign).toHaveBeenLastCalledWith("wallet_notify_tx_result", {
      requestId: "review", success: true, txHash: hash, chain: "base",
    });
  });

  it("keeps the mined result when the desktop goes offline", async () => {
    const { tool, sign, broadcast } = setup();
    sign.mockResolvedValueOnce({ signedTx, requestId: "review" }).mockRejectedValueOnce(new Error("offline"));
    expect(await tool.execute(request)).toMatchObject({
      hash, status: "confirmed", receivedUsdc: "1.6", desktopSynced: false,
    });
    expect(broadcast).toHaveBeenCalledOnce();
  });

  it("does not mistake another token, account, self-transfer or insufficient net output for funding", async () => {
    const { tool, sign, broadcast } = setup();
    sign.mockResolvedValueOnce({ signedTx, requestId: "review" }).mockResolvedValueOnce({ ok: true });
    broadcast.mockResolvedValueOnce({ ...receipt, logs: [
      transfer(router, owner, 2000000n, collector), transfer(router, collector, 3000000n),
      transfer(owner, owner, 2000000n), transfer(router, owner, 1600000n), transfer(owner, router, 20000n),
      { ...transfer(router, owner, 9000000n), removed: true },
    ] });
    expect(await tool.execute(request)).toMatchObject({ hash, status: "unverified", originalPaymentSent: false });
    expect(broadcast).toHaveBeenCalledOnce();
  });

  it.each(["wrong hash", "wrong router", "wrong sender", "timeout", "reverted"])("preserves the original hash on %s", async kind => {
    const { tool, sign, broadcast } = setup();
    sign.mockResolvedValueOnce({ signedTx, requestId: "review" }).mockResolvedValueOnce({ ok: true });
    if (kind === "timeout") broadcast.mockRejectedValueOnce(new Error("timeout"));
    else broadcast.mockResolvedValueOnce({
      ...receipt, transactionHash: kind === "wrong hash" ? "0xdead" : hash,
      from: kind === "wrong sender" ? router : owner, to: kind === "wrong router" ? owner : router,
      status: kind === "reverted" ? "reverted" : "success",
    });
    expect(await tool.execute(request)).toMatchObject({
      hash, status: kind === "reverted" ? "failed" : "unknown", originalPaymentSent: false,
    });
    expect(broadcast).toHaveBeenCalledOnce();
  });

  it.runIf(process.env.BITPONT_LIVE_PREPARE === "true")("prepares only with a synthetic address", async () => {
    const plan = await prepareFunding(owner, BigInt(amount), 1n);
    expect(plan.fee).toBe("4000000000000");
    expect(plan.data.startsWith("0xe21fd0e9")).toBe(true);
  }, 20000);
});
