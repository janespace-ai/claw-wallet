import { ethers } from "ethers";

// Base KyberSwap MetaAggregationRouterV2 swap. The desktop reads the actual
// calldata and constructs the fields to sign, ignoring any agent-supplied labels.
const kyber = new ethers.Interface([
  "function swap((address callTarget,address approveTarget,bytes targetData,(address srcToken,address dstToken,address[] srcReceivers,uint256[] srcAmounts,address[] feeReceivers,uint256[] feeAmounts,address dstReceiver,uint256 amount,uint256 minReturnAmount,uint256 flags,bytes permit) desc,bytes clientData) execution)",
]);
const router = "0x6131b5fae19ea4f9d964eac0408e4408b66337b5";
const executor = "0x8f10b468b06c6fd214b65f87778827f7d113f996";
const collector = "0x4a0f8dbdf1118dcf9c69baf1cb486599d6dbc677";
const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

function uint(value: unknown): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,77})$/.test(value)) throw new Error("Invalid base units");
  return BigInt(value);
}

export function reviewBaseUsdc(request: Record<string, unknown>, account: string) {
  const { data, expiresAt, nonce } = request;
  if (!ethers.isAddress(account) || account === ethers.ZeroAddress ||
      typeof data !== "string" || data.length > 131074 || !/^0xe21fd0e9([a-f0-9]{2})+$/i.test(data) ||
      typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) ||
      expiresAt <= Date.now() || expiresAt > Date.now() + 60000 ||
      typeof nonce !== "number" || !Number.isSafeInteger(nonce) || nonce < 0) {
    throw new Error("Invalid or expired Base swap");
  }
  const input = uint(request.value);
  const minimum = uint(request.minimum);
  const gas = uint(request.gas);
  const maxFee = uint(request.maxFeePerGas);
  const tip = uint(request.maxPriorityFeePerGas);
  const [call] = kyber.decodeFunctionData("swap", data);
  const d = call.desc;
  if (kyber.encodeFunctionData("swap", [call]) !== data.toLowerCase() ||
      call.callTarget.toLowerCase() !== executor || call.approveTarget !== ethers.ZeroAddress ||
      d.srcToken.toLowerCase() !== "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" ||
      d.dstToken.toLowerCase() !== usdc || d.dstReceiver.toLowerCase() !== account.toLowerCase() ||
      d.srcReceivers.length || d.srcAmounts.length || d.permit !== "0x" || d.flags !== 640n ||
      d.feeReceivers.length !== 1 || d.feeReceivers[0].toLowerCase() !== collector ||
      d.feeAmounts.length !== 1 || d.feeAmounts[0] !== 40n ||
      input < 250n || d.amount !== input || minimum === 0n || d.minReturnAmount !== minimum ||
      gas < 21000n || gas > 3000000n || !maxFee || tip > maxFee) {
    throw new Error("Unexpected Base swap details");
  }

  return {
    expiresAt,
    params: {
      data, to: router, value: input.toString(), gasLimit: gas.toString(), nonce,
      chain: "base", chainId: 8453, type: 2, token: "ETH", amount_token: ethers.formatEther(input),
      maxFeePerGas: maxFee.toString(), maxPriorityFeePerGas: tip.toString(),
    },
    display: `${ethers.formatEther(input)} ETH → ≥ ${ethers.formatUnits(minimum, 6)} USDC · Bitpont 0.40% · L2 gas ≤ ${ethers.formatEther(gas * maxFee)} ETH`,
  };
}
