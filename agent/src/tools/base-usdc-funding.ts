import {
  formatEther, formatUnits, isAddress, keccak256, parseTransaction, parseUnits, recoverTransactionAddress,
  erc20Abi, parseEventLogs, type Address, type Hex, type Log, type TransactionReceipt,
} from "viem";
import { estimateL1Fee, estimateOperatorFee } from "viem/op-stack";
import type { ToolDependencies } from "../tool-registry.js";
import { KNOWN_TOKENS, type ToolDefinition } from "../types.js";

const native = "0x0000000000000000000000000000000000000000";
const usdc = KNOWN_TOKENS.base.USDC.toLowerCase() as Address;
const router = "0x6131b5fae19ea4f9d964eac0408e4408b66337b5";
const collector = "0x4a0f8dbdf1118dcf9c69baf1cb486599d6dbc677";

function requireValid(value: unknown, reason = "Invalid Base funding route"): asserts value {
  if (!value) throw new Error(reason);
}

function units(value: unknown, decimals: number) {
  requireValid(typeof value === "string" && value.length <= 40 &&
    /^(0|[1-9]\d*)(\.\d+)?$/.test(value) && (value.split(".")[1]?.length ?? 0) <= decimals,
    "Use a decimal amount in whole token units without rounding");
  const amount = parseUnits(value, decimals);
  requireValid(amount > 0n, "Amount must be positive");
  return amount;
}

async function bitpont(path: "quote" | "prepare", body: object) {
  const response = await fetch("https://www.bitpont.com/api/v1/agent/swap/" + path, {
    method: "POST", headers: { "Content-Type": "application/json" },
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(8000), body: JSON.stringify(body),
  });
  requireValid(response.ok, "Bitpont funding route unavailable");
  const result = await response.json() as { resource: string; state: string; data: Record<string, any> };
  requireValid(result?.resource === (path === "quote" ? "agent.swapQuote" : "agent.swapPrepare") &&
    result.state === "available" && result.data);
  return result.data;
}

/** Quote and prepare only. The desktop independently decodes the transaction before showing a prompt. */
export async function prepareFunding(owner: Address, spend: bigint, floor: bigint) {
  const wallet = owner.toLowerCase();
  const amount = spend.toString();
  const fee = (spend * 40n / 10000n).toString();
  requireValid(isAddress(wallet) && wallet !== native && floor > 0n && spend >= 250n);
  const started = Date.now();
  const quote = await bitpont("quote", { network: "base", from: native, to: usdc, amount, wallet, slippageBps: 50 });

  function checkMarket(data: typeof quote, route: typeof quote.route) {
    requireValid(data.network === "base" && data.wallet?.toLowerCase() === wallet &&
      data.amount === amount && data.slippageBps === 50 &&
      data.from?.address === native && data.from.chainId === "evm:8453" && data.from.decimals === 18 &&
      data.to?.address?.toLowerCase() === usdc && data.to.chainId === "evm:8453" && data.to.decimals === 6 &&
      Number.isSafeInteger(data.expiresAt) && data.expiresAt > Date.now() &&
      route?.provider === "kyber" && route.partnerPreparation === true && route.approvalSpender === null &&
      route.feeBps === 40 && route.feeRecipient?.toLowerCase() === collector &&
      route.feeBasis === "input" && route.feeToken === native && route.expectedFeeBaseUnits === fee &&
      route.gasExceedsInput === false && Number.isFinite(route.inputUSD) && route.inputUSD > 0 &&
      typeof route.minOut === "string" && /^[1-9]\d{0,77}$/.test(route.minOut) &&
      typeof route.amountOut === "string" && /^[1-9]\d{0,77}$/.test(route.amountOut));
    const minimum = BigInt(route.minOut);
    // Separate fee and slippage rounding can differ by one USDC base unit.
    // The owner's absolute floor below never gets a rounding tolerance.
    requireValid(minimum <= BigInt(route.amountOut) && minimum + 1n >= BigInt(route.amountOut) * 9950n / 10000n);
    requireValid(minimum >= floor, "Minimum USDC output cannot cover the requested shortfall");
    return minimum;
  }

  requireValid(typeof quote.id === "string" && /^[0-9a-f-]{36}$/.test(quote.id) && Array.isArray(quote.routes));
  const route = quote.routes.find((row: { id: string }) => row.id === "kyber");
  const minimum = checkMarket(quote, route);
  const data = await bitpont("prepare", { wallet, quoteId: quote.id, routeId: "kyber" });
  const preparedMin = checkMarket(data, data.route);
  const tx = data.transaction;
  const expiresAt = Math.min(quote.expiresAt, data.expiresAt, started + 60000);
  requireValid(preparedMin >= minimum && data.quoteId === quote.id && data.routeId === "kyber" &&
    data.chainId === 8453 && data.spender?.toLowerCase() === router && data.mode === "unsigned-transaction" &&
    data.submitted === false && data.fee?.state === "encoded" && data.fee.bps === 40 &&
    data.fee.recipient?.toLowerCase() === collector && data.fee.expectedBaseUnits === fee &&
    data.fee.basis === "input" && data.fee.token === native && expiresAt > Date.now() &&
    tx?.to?.toLowerCase() === router && tx.from?.toLowerCase() === wallet && tx.chainId === "0x2105" &&
    BigInt(tx.value) === spend && tx.minimum === preparedMin.toString() &&
    typeof tx.data === "string" && tx.data.length <= 131074 && /^0xe21fd0e9([a-f0-9]{2})+$/i.test(tx.data));
  return { data: tx.data as Hex, minimum: preparedMin, expiresAt, fee, usd: Math.max(route.inputUSD, data.route.inputUSD) };
}

// A router receipt alone cannot establish what the paired account received.
// Count only this asset and owner, net of any outgoing transfers in the same call.
export function receivedBaseUsdc(owner: Address, logs: Log[]) {
  const transfers = parseEventLogs({
    abi: erc20Abi, eventName: "Transfer", strict: true,
    logs: logs.filter(log => !log.removed && log.address.toLowerCase() === usdc),
  });
  let net = 0n;
  for (const { args } of transfers) {
    if (args.to.toLowerCase() === owner.toLowerCase()) net += args.value;
    if (args.from.toLowerCase() === owner.toLowerCase()) net -= args.value;
  }
  return net;
}

export function createBaseFundingTool(deps: ToolDependencies): ToolDefinition {
  let pending = false;
  return {
    name: "wallet_fund_base_usdc",
    description: "Only on an explicit request to swap a specified ETH amount for a Base USDC shortfall. " +
      "Shares the public wallet address and ETH amount with Bitpont. Includes a 0.40% Bitpont fee. " +
      "Requires a separate desktop review. Never sends the original payment or retries a swap.",
    parameters: {
      type: "object", additionalProperties: false,
      required: ["targetUsdc", "spendEth", "minUsdcOut", "reserveEth", "confirmFunding"],
      properties: {
        targetUsdc: { type: "string", description: "Required total balance in Base USDC" },
        spendEth: { type: "string", description: "Exact ETH input authorized by the owner" },
        minUsdcOut: { type: "string", description: "Owner's minimum amount of new USDC" },
        reserveEth: { type: "string", description: "ETH to keep after the swap and estimated gas" },
        confirmFunding: { type: "boolean", description: "True only with explicit permission for this separate swap and sharing" },
      },
    },
    async execute(args) {
      if (pending) return { error: "Funding review already pending" };
      pending = true;
      try {
        requireValid(args.confirmFunding === true, "Explicit funding confirmation required");
        const owner = deps.getAddress();
        requireValid(owner, "Pair the desktop wallet first");
        const chain = deps.chainAdapter;
        const spend = units(args.spendEth, 18);
        const reserve = units(args.reserveEth, 18);
        const target = units(args.targetUsdc, 6);
        const floor = units(args.minUsdcOut, 6);
        requireValid(await chain.getChainId("base") === 8453, "Base mainnet required");
        const balance = await chain.getTokenBalance(owner, usdc, "base");
        requireValid(balance.decimals === 6 && balance.raw >= 0n);
        if (balance.raw >= target) return { status: "already_funded" };
        const gap = target - balance.raw;
        requireValid(floor >= gap, "The requested minimum must cover the USDC shortfall");
        const eth = await chain.getBalance(owner, "base");
        requireValid(eth.wei > spend + reserve, "Insufficient ETH for input, reserve and gas");
        const plan = await prepareFunding(owner, spend, floor);
        const tx = { from: owner, to: router as Address, data: plan.data, value: spend };
        const estimate = await chain.estimateGas(tx, "base");
        const gas = (estimate.gas * 120n + 99n) / 100n;
        const maxFee = estimate.maxFeePerGas;
        const tip = estimate.maxPriorityFeePerGas;
        requireValid(maxFee && maxFee > 0n && tip != null && tip >= 0n && tip <= maxFee &&
          gas > 0n && gas <= 3000000n && eth.wei >= spend + reserve + gas * maxFee,
          "Insufficient reserve or incomplete fee estimate");
        const nonce = await chain.getNonce(owner, "base");
        const client = chain.getClient("base");
        const request = { chain: chain.getChain("base"), account: owner, to: tx.to, value: spend, data: plan.data,
          gas, maxFeePerGas: maxFee, maxPriorityFeePerGas: tip, nonce };
        const [l1, operator] = await Promise.all([
          estimateL1Fee(client, request), estimateOperatorFee(client, request),
        ]);
        requireValid(eth.wei >= spend + reserve + gas * maxFee + l1 + operator,
          "Insufficient reserve after Base data and operator fees");
        const latest = await chain.getTokenBalance(owner, usdc, "base");
        requireValid(latest.decimals === 6 && latest.raw === balance.raw,
          "USDC balance changed. Check the remaining shortfall before requesting another swap.");
        requireValid(deps.getAddress() === owner && plan.expiresAt > Date.now(), "Funding review expired");
        const decision = deps.policy.checkTransaction(router, Math.ceil(plan.usd * 100) / 100, "ETH", "base");
        if (!decision.allowed) return { blocked: true, reason: decision.reason };
        // A distinct method makes older desktops fail closed. Never fall back to a normal send.
        const signed = await deps.walletConnection.sendToWallet("sign_base_usdc_swap", {
          data: plan.data, value: spend.toString(), minimum: plan.minimum.toString(), expiresAt: plan.expiresAt,
          gas: gas.toString(), maxFeePerGas: maxFee.toString(), maxPriorityFeePerGas: tip.toString(), nonce,
        }) as { signedTx: `0x02${string}`; requestId: string };
        requireValid(signed.signedTx?.startsWith("0x02"), "Expected a reviewed Base transaction");
        const parsed = parseTransaction(signed.signedTx);
        const sender = await recoverTransactionAddress({ serializedTransaction: signed.signedTx });
        requireValid(sender.toLowerCase() === owner.toLowerCase() &&
          deps.getAddress() === owner && plan.expiresAt > Date.now() &&
          parsed.type === "eip1559" && parsed.chainId === 8453 && parsed.nonce === nonce &&
          parsed.to?.toLowerCase() === router && parsed.data === tx.data && parsed.value === spend &&
          !parsed.accessList?.length && parsed.gas === gas && parsed.maxFeePerGas === maxFee && parsed.maxPriorityFeePerGas === tip,
          "Review expired or transaction changed");
        const hash = keccak256(signed.signedTx);
        const result = { hash, minimumUsdc: formatUnits(plan.minimum, 6), originalPaymentSent: false };
        let receipt: TransactionReceipt;
        try {
          receipt = await chain.broadcastTransaction(signed.signedTx, "base");
          requireValid(receipt.transactionHash.toLowerCase() === hash &&
            receipt.from.toLowerCase() === owner.toLowerCase() && receipt.to?.toLowerCase() === router &&
            (receipt.status === "success" || receipt.status === "reverted"));
        } catch {
          return { ...result, status: "unknown", message: "Check this hash on Base. Do not repeat the swap." };
        }

        const success = receipt.status === "success";
        deps.history.addRecord({
          hash, direction: "sent", from: owner, to: router, amount: formatEther(spend), token: "ETH",
          chain: "base", status: success ? "confirmed" : "failed", blockNumber: receipt.blockNumber,
          gasUsed: receipt.gasUsed, timestamp: Date.now(),
        });
        // Keep desktop history tied to the exact approval. A disconnected desktop
        // must never turn a mined transaction into a failed or retryable send.
        const desktopSynced = await deps.walletConnection.sendToWallet("wallet_notify_tx_result", {
          requestId: signed.requestId, success, txHash: hash, chain: "base",
        }).then(reply => (reply as { ok?: boolean })?.ok === true, () => false);
        if (!success) return { ...result, status: "failed", desktopSynced };
        const net = receivedBaseUsdc(owner, receipt.logs);
        if (net < plan.minimum) return {
          ...result, status: "unverified", desktopSynced,
          message: "The swap was mined but the minimum USDC credit could not be verified. Check the hash and balance. Do not retry.",
        };
        return { ...result, status: "confirmed", desktopSynced, receivedUsdc: formatUnits(net, 6) };
      } catch (error) {
        return { error: error instanceof Error ? error.message : "Funding unavailable" };
      } finally {
        pending = false;
      }
    },
  };
}
