import { ethers } from "ethers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reviewBaseUsdc } from "./base-usdc-review.js";
import { SigningEngine } from "./signing-engine.js";
import { RelayAccountChannel, type RelayAccountChannelOptions } from "./relay-account-channel.js";
import type { KeyManager } from "./key-manager.js";

const owner = "0x1111111111111111111111111111111111111111";
const executor = "0x8f10b468b06c6fd214b65f87778827f7d113f996";
const collector = "0x4a0f8dbdf1118dcf9c69baf1cb486599d6dbc677";
const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const abi = new ethers.Interface([
  "function swap((address,address,bytes,(address,address,address[],uint256[],address[],uint256[],address,uint256,uint256,uint256,bytes),bytes))",
]);

function request(change: Record<number, unknown> = {}) {
  const values = Object.assign([
    "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", usdc, [], [], [collector], [40n],
    owner, 1000000000000000n, 1500000n, 640n, "0x",
  ], change);
  return {
    data: abi.encodeFunctionData("swap", [[executor, ethers.ZeroAddress, "0x1234", values, "0x"]]),
    value: "1000000000000000", minimum: "1500000", gas: "340000", maxFeePerGas: "4000000",
    maxPriorityFeePerGas: "1000000", nonce: 5, expiresAt: Date.now() + 30000,
  };
}

afterEach(() => vi.useRealTimers());

describe("Base USDC desktop review", () => {
  it("uses the actual swap fields and discards agent metadata", () => {
    const checked = reviewBaseUsdc({ ...request(), chainId: 1, to: owner, authorizationList: [{}] }, owner);
    expect(checked.params.chainId).toBe(8453);
    expect(checked.params.to).toBe("0x6131b5fae19ea4f9d964eac0408e4408b66337b5");
    expect(checked.params).not.toHaveProperty("authorizationList");
    expect(checked.display).toContain("0.001 ETH → ≥ 1.5 USDC · Bitpont 0.40%");
  });

  it("rejects a different token, payee, amount, fee, permit or minimum", () => {
    for (const change of [{ 0: owner }, { 1: owner }, { 4: [owner] }, { 5: [41n] }, { 6: usdc },
      { 7: 42n }, { 8: 100n }, { 9: 0n }, { 10: "0x11" }]) {
      expect(() => reviewBaseUsdc(request(change), owner)).toThrow();
    }
    expect(() => reviewBaseUsdc({ ...request(), expiresAt: Date.now() - 1 }, owner)).toThrow();
    expect(() => reviewBaseUsdc({ ...request(), data: request().data + "00" }, owner)).toThrow();
  });

  it("requires a manual decision even for trusted routers and expires before signing", async () => {
    vi.useFakeTimers();
    const getKey = vi.fn();
    const engine = new SigningEngine({ isUnlocked: () => true, getPrivateKey: getKey } as unknown as KeyManager,
      { autoApproveWithinBudget: true });
    const checked = reviewBaseUsdc(request(), owner);
    await engine.setAllowance({ addressWhitelist: [checked.params.to] });
    const prompt = vi.fn();
    const result = engine.handleSignRequest("top-up", "sign_transaction", checked.params, 2, prompt,
      { priceAvailable: true, interactiveUntil: checked.expiresAt });
    expect(prompt).toHaveBeenCalledOnce();
    const rejected = expect(result).rejects.toThrow("swap expired");
    await vi.advanceTimersByTimeAsync(30001);
    await rejected;
    await expect(engine.approve("top-up")).rejects.toThrow("No pending request");
    expect(getKey).not.toHaveBeenCalled();
  });

  it("shows a verified transfer on the paired desktop and lets the owner reject it", async () => {
    const keyManager = { getAddressForAccountIndex: () => owner, isUnlocked: () => true };
    const signingEngine = new SigningEngine(keyManager as unknown as KeyManager, { autoApproveWithinBudget: true });
    const show = vi.fn(() => signingEngine.reject("funding"));
    const channel = new RelayAccountChannel("", {} as ConstructorParameters<typeof RelayAccountChannel>[1], {
      accountIndex: 0, keyManager, signingEngine, onTransactionRequest: show,
      authorityStore: { isTrustedRecipientForChain: () => false, lookupContactByAddressChain: () => null },
      priceService: { getTokenPrices: async () => ({ ETH: 1500 }) },
    } as unknown as RelayAccountChannelOptions);
    // In-memory transport only. No desktop data, network, signing or broadcasting.
    const reply = vi.fn();
    Object.assign(channel, {
      devices: [{ deviceId: "test" }], sessions: new Map([["test", {}]]), sendEncrypted: reply,
    });
    const send = (params: ReturnType<typeof request>) => channel["handleSignRequest"]("test", {
      method: "sign_base_usdc_swap", requestId: "funding", params,
    }, "127.0.0.1");
    await send(request({ 6: usdc }));
    expect(show).not.toHaveBeenCalled();
    await send(request());
    expect(show).toHaveBeenCalledWith(expect.objectContaining({
      allowSaveTrustedContact: false, transferDisplay: expect.stringContaining("1.5 USDC · Bitpont 0.40%"),
      chain: "base", method: "sign_transaction", fromAccountAddress: owner,
    }));
    expect(reply.mock.calls.at(-1)?.[1]).toMatchObject({ errorCode: "USER_REJECTED" });
  });
});
