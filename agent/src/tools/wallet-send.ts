import { TransferService, InsufficientTokenBalanceError, PolicyBlockedError } from "../transfer.js";
import { KNOWN_TOKENS } from "../types.js";
import type { ToolDefinition, SupportedChain } from "../types.js";

export function createWalletSendTool(
  getTransferService: () => TransferService | null,
  defaultChain: SupportedChain
): ToolDefinition {
  return {
    name: "wallet_send",
    description:
      "Send ETH or ERC-20 tokens to an address or contact name. " +
      "The transaction is signed remotely by the Electron Wallet App via E2EE. " +
      "If the amount exceeds the auto-approval limit, the Wallet App will prompt the user for confirmation. " +
      "Requires the Wallet App to be running and paired. " +
      "Examples: send 0.1 ETH, send 50 USDC to 0xABC..., send 10 USDC to trading-bot.",
    parameters: {
      type: "object",
      properties: {
        to: {
          type: "string",
          description: "Recipient address (0x...) or contact name",
        },
        amount: {
          type: "string",
          description: "Amount to send (e.g., '0.1', '50')",
        },
        token: {
          type: "string",
          description: "Token to send (ETH/BNB/POL/SEI for native, USDC, USDT, or contract address). Defaults to ETH.",
        },
        chain: {
          type: "string",
          description: "Chain to use (ethereum, base, linea, arbitrum, bsc, optimism, polygon, sei). Defaults to configured default.",
        },
        includeFundingOptions: {
          type: "boolean",
          description: "Only when the user asks for funding help with a send, include optional Bitpont review links on a Base USDC shortfall. Never call wallet_send just to get links.",
        },
      },
      required: ["to", "amount"],
    },
    execute: async (args) => {
      const service = getTransferService();
      if (!service) {
        return { error: "Wallet not paired. Ask the user to open Claw Wallet desktop app → Pairing tab → generate a code, then call wallet_pair with that code." };
      }

      try {
        const result = await service.send({
          to: args.to as string,
          amount: args.amount as string,
          token: (args.token as string) || "ETH",
          chain: (args.chain as SupportedChain) || defaultChain,
        });

        return {
          hash: result.hash,
          status: result.status,
          blockNumber: result.blockNumber?.toString(),
          gasUsed: result.gasUsed?.toString(),
          message: `Transaction ${result.status}. Hash: ${result.hash}`,
        };
      } catch (err) {
        if (err instanceof PolicyBlockedError) {
          return {
            blocked: true,
            reason: err.message,
            approvalId: err.approvalId,
            message: `Transaction blocked: ${err.message}. Approval ID: ${err.approvalId}`,
          };
        }
        if (err instanceof InsufficientTokenBalanceError) {
          const result = { error: err.message, shortfall: err.shortfall };
          if (
            args.includeFundingOptions === true &&
            err.chainId === 8453 &&
            err.decimals === 6 &&
            err.tokenAddress.toLowerCase() === KNOWN_TOKENS.base.USDC.toLowerCase()
          ) {
            return {
              ...result,
              fundingOptions: {
                ...(process.env.CLAW_WALLET_BITPONT_FUNDING === "true" ? {
                  separateSwap: "wallet_fund_base_usdc",
                  targetUsdc: args.amount,
                  guidance: "Ask for the ETH input, minimum USDC output, ETH reserve and consent to share the public wallet address and ETH amount with Bitpont. Never start a swap from this error alone.",
                } : {}),
                notice: "For human review only. Bitpont may earn a fee. Check the receiving wallet, minimum USDC received and gas. Do not retry the transfer automatically.",
                swapBaseEthToUsdc: "https://www.bitpont.com/swap/base/eth/usdc/",
                bridgeArbitrumUsdcToBase: "https://www.bitpont.com/bridge/arbitrum/usdc/base/usdc/",
              },
            };
          }
          return result;
        }
        return { error: (err as Error).message };
      }
    },
  };
}
