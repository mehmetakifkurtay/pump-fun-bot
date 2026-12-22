import {
  Connection,
  PublicKey,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
  ComputeBudgetProgram,
  SystemProgram,
  TransactionInstruction,
  LAMPORTS_PER_SOL,
} from '@solana/web3.js';
import {
  getAssociatedTokenAddress,
  createAssociatedTokenAccountInstruction,
  getAccount,
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
} from '@solana/spl-token';
import { getConnection, getWallet, solToLamports } from '../utils/solana.js';
import { logger } from '../utils/logger.js';
import { config } from '../config/index.js';
import {
  BondingCurveAccount,
  fetchBondingCurve,
  fetchGlobalAccount,
  getBondingCurvePDA,
  getGlobalAccountPDA,
  calculateWithSlippageBuy,
  calculateWithSlippageSell,
} from './bonding-curve.js';

const PUMP_PROGRAM_ID = new PublicKey(config.pump.programId);
const PUMP_FEE_RECIPIENT = new PublicKey(config.pump.feeRecipient);
const PUMP_EVENT_AUTHORITY = new PublicKey(config.pump.eventAuthority);

// Anchor discriminators
const BUY_DISCRIMINATOR = Buffer.from([102, 6, 61, 18, 1, 218, 235, 234]);
const SELL_DISCRIMINATOR = Buffer.from([51, 230, 133, 164, 1, 127, 131, 173]);

// SOL mint for Jupiter
const SOL_MINT = 'So11111111111111111111111111111111111111112';
const JUPITER_BASE_URL = 'https://api.jup.ag/swap/v2';

export interface SwapResult {
  success: boolean;
  signature?: string;
  tokensReceived?: bigint;
  solReceived?: number;
  error?: string;
}

export class SwapExecutor {
  private connection: Connection;

  constructor() {
    this.connection = getConnection();
  }

  // =========================================================
  //  BUY — Direct bonding curve interaction (fastest)
  // =========================================================
  async buyOnBondingCurve(
    mintAddress: string,
    solAmount: number,
    slippageBps: number = config.bot.slippageBps,
  ): Promise<SwapResult> {
    try {
      const wallet = getWallet();
      const mint = new PublicKey(mintAddress);
      const bondingCurve = await fetchBondingCurve(mint);

      if (!bondingCurve) {
        return { success: false, error: 'Bonding curve not found' };
      }

      if (bondingCurve.complete) {
        logger.info({ mint: mintAddress }, 'Bonding curve complete, falling back to Jupiter');
        return this.buyOnJupiter(mintAddress, solAmount, slippageBps);
      }

      const solAmountLamports = BigInt(solToLamports(solAmount));
      const tokenAmount = bondingCurve.getBuyPrice(solAmountLamports);
      const maxSolCost = calculateWithSlippageBuy(solAmountLamports, BigInt(slippageBps));

      logger.info(
        {
          mint: mintAddress,
          solAmount,
          estimatedTokens: tokenAmount.toString(),
          maxSolCost: Number(maxSolCost) / LAMPORTS_PER_SOL,
        },
        'Executing bonding curve buy',
      );

      const bondingCurvePDA = getBondingCurvePDA(mint);
      const associatedBondingCurve = await getAssociatedTokenAddress(mint, bondingCurvePDA, true);
      const associatedUser = await getAssociatedTokenAddress(mint, wallet.publicKey, false);

      const tx = new Transaction();

      // Priority fee
      tx.add(
        ComputeBudgetProgram.setComputeUnitLimit({ units: 250_000 }),
        ComputeBudgetProgram.setComputeUnitPrice({
          microLamports: config.bot.priorityFeeLamports,
        }),
      );

      // Create ATA if needed
      try {
        await getAccount(this.connection, associatedUser, 'confirmed');
      } catch {
        tx.add(
          createAssociatedTokenAccountInstruction(
            wallet.publicKey,
            associatedUser,
            wallet.publicKey,
            mint,
          ),
        );
      }

      // Build buy instruction
      const buyData = Buffer.alloc(8 + 8 + 8);
      BUY_DISCRIMINATOR.copy(buyData, 0);
      buyData.writeBigUInt64LE(tokenAmount, 8);
      buyData.writeBigUInt64LE(maxSolCost, 16);

      const globalPDA = getGlobalAccountPDA();

      const buyIx = new TransactionInstruction({
        programId: PUMP_PROGRAM_ID,
        keys: [
          { pubkey: globalPDA, isSigner: false, isWritable: false },
          { pubkey: PUMP_FEE_RECIPIENT, isSigner: false, isWritable: true },
          { pubkey: mint, isSigner: false, isWritable: false },
          { pubkey: bondingCurvePDA, isSigner: false, isWritable: true },
          { pubkey: associatedBondingCurve, isSigner: false, isWritable: true },
          { pubkey: associatedUser, isSigner: false, isWritable: true },
          { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
          { pubkey: new PublicKey('SysvarRent111111111111111111111111111111111'), isSigner: false, isWritable: false },
          { pubkey: PUMP_EVENT_AUTHORITY, isSigner: false, isWritable: false },
          { pubkey: PUMP_PROGRAM_ID, isSigner: false, isWritable: false },
        ],
        data: buyData,
      });

      tx.add(buyIx);

      const signature = await this.sendAndConfirm(tx);

      logger.info({ signature, mint: mintAddress }, 'Buy transaction confirmed');
      return {
        success: true,
        signature,
        tokensReceived: tokenAmount,
      };
    } catch (err: any) {
      logger.error({ err, mint: mintAddress }, 'Bonding curve buy failed');
      return { success: false, error: err.message };
    }
  }

  // =========================================================
  //  SELL — Direct bonding curve interaction
  // =========================================================
  async sellOnBondingCurve(
    mintAddress: string,
    tokenAmount?: bigint, // if undefined, sells all
    slippageBps: number = config.bot.slippageBps,
  ): Promise<SwapResult> {
    try {
      const wallet = getWallet();
      const mint = new PublicKey(mintAddress);

      // Get token balance if selling all
      if (!tokenAmount) {
        const ata = await getAssociatedTokenAddress(mint, wallet.publicKey, false);
        const account = await getAccount(this.connection, ata, 'confirmed');
        tokenAmount = account.amount;
      }

      if (tokenAmount === 0n) {
        return { success: false, error: 'No tokens to sell' };
      }

      const bondingCurve = await fetchBondingCurve(mint);

      if (!bondingCurve) {
        return { success: false, error: 'Bonding curve not found' };
      }

      if (bondingCurve.complete) {
        logger.info({ mint: mintAddress }, 'Bonding curve complete, falling back to Jupiter');
        return this.sellOnJupiter(mintAddress, tokenAmount, slippageBps);
      }

      const globalAccount = await fetchGlobalAccount();
      const minSolOutput = bondingCurve.getSellPrice(tokenAmount, globalAccount.feeBasisPoints);
      const minSolWithSlippage = calculateWithSlippageSell(minSolOutput, BigInt(slippageBps));

      logger.info(
        {
          mint: mintAddress,
          tokenAmount: tokenAmount.toString(),
          estimatedSOL: Number(minSolOutput) / LAMPORTS_PER_SOL,
          minSOL: Number(minSolWithSlippage) / LAMPORTS_PER_SOL,
        },
        'Executing bonding curve sell',
      );

      const bondingCurvePDA = getBondingCurvePDA(mint);
      const associatedBondingCurve = await getAssociatedTokenAddress(mint, bondingCurvePDA, true);
      const associatedUser = await getAssociatedTokenAddress(mint, wallet.publicKey, false);

      const tx = new Transaction();

      // Priority fee
      tx.add(
        ComputeBudgetProgram.setComputeUnitLimit({ units: 250_000 }),
        ComputeBudgetProgram.setComputeUnitPrice({
          microLamports: config.bot.priorityFeeLamports,
        }),
      );

      // Build sell instruction
      const sellData = Buffer.alloc(8 + 8 + 8);
      SELL_DISCRIMINATOR.copy(sellData, 0);
      sellData.writeBigUInt64LE(tokenAmount, 8);
      sellData.writeBigUInt64LE(minSolWithSlippage, 16);

      const globalPDA = getGlobalAccountPDA();

      const sellIx = new TransactionInstruction({
        programId: PUMP_PROGRAM_ID,
        keys: [
          { pubkey: globalPDA, isSigner: false, isWritable: false },
          { pubkey: PUMP_FEE_RECIPIENT, isSigner: false, isWritable: true },
          { pubkey: mint, isSigner: false, isWritable: false },
          { pubkey: bondingCurvePDA, isSigner: false, isWritable: true },
          { pubkey: associatedBondingCurve, isSigner: false, isWritable: true },
          { pubkey: associatedUser, isSigner: false, isWritable: true },
          { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
          { pubkey: PUMP_EVENT_AUTHORITY, isSigner: false, isWritable: false },
          { pubkey: PUMP_PROGRAM_ID, isSigner: false, isWritable: false },
        ],
        data: sellData,
      });

      tx.add(sellIx);

      const signature = await this.sendAndConfirm(tx);

      logger.info({ signature, mint: mintAddress }, 'Sell transaction confirmed');
      return {
        success: true,
        signature,
        solReceived: Number(minSolOutput) / LAMPORTS_PER_SOL,
      };
    } catch (err: any) {
      logger.error({ err, mint: mintAddress }, 'Bonding curve sell failed');
      return { success: false, error: err.message };
    }
  }

  // =========================================================
  //  BUY — Jupiter Swap API v2 (for graduated tokens)
  // =========================================================
  async buyOnJupiter(
    mintAddress: string,
    solAmount: number,
    slippageBps: number = config.bot.slippageBps,
  ): Promise<SwapResult> {
    try {
      const wallet = getWallet();
      const amountLamports = solToLamports(solAmount);

      logger.info({ mint: mintAddress, solAmount }, 'Jupiter buy: requesting order');

      // Step 1: Get order (quote + unsigned tx)
      const orderParams = new URLSearchParams({
        inputMint: SOL_MINT,
        outputMint: mintAddress,
        amount: amountLamports.toString(),
        slippageBps: slippageBps.toString(),
        taker: wallet.publicKey.toBase58(),
      });

      const orderRes = await fetch(`${JUPITER_BASE_URL}/order?${orderParams}`, {
        headers: { 'Accept': 'application/json' },
      });

      if (!orderRes.ok) {
        const errText = await orderRes.text();
        return { success: false, error: `Jupiter order failed: ${orderRes.status} ${errText}` };
      }

      const orderData = await orderRes.json() as any;
      const { transaction: txBase64, requestId } = orderData;

      if (!txBase64 || !requestId) {
        return { success: false, error: 'Jupiter order returned no transaction' };
      }

      // Step 2: Deserialize, sign, serialize
      const txBuffer = Buffer.from(txBase64, 'base64');
      const versionedTx = VersionedTransaction.deserialize(txBuffer);
      versionedTx.sign([wallet]);
      const signedTxBase64 = Buffer.from(versionedTx.serialize()).toString('base64');

      // Step 3: Execute
      const executeRes = await fetch(`${JUPITER_BASE_URL}/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          signedTransaction: signedTxBase64,
          requestId,
        }),
      });

      if (!executeRes.ok) {
        const errText = await executeRes.text();
        return { success: false, error: `Jupiter execute failed: ${executeRes.status} ${errText}` };
      }

      const executeData = await executeRes.json() as any;
      const signature = executeData.signature ?? executeData.txid;

      logger.info({ signature, mint: mintAddress }, 'Jupiter buy confirmed');
      return { success: true, signature };
    } catch (err: any) {
      logger.error({ err, mint: mintAddress }, 'Jupiter buy failed');
      return { success: false, error: err.message };
    }
  }

  // =========================================================
  //  SELL — Jupiter Swap API v2 (for graduated tokens)
  // =========================================================
  async sellOnJupiter(
    mintAddress: string,
    tokenAmount: bigint,
    slippageBps: number = config.bot.slippageBps,
  ): Promise<SwapResult> {
    try {
      const wallet = getWallet();

      logger.info(
        { mint: mintAddress, amount: tokenAmount.toString() },
        'Jupiter sell: requesting order',
      );

      const orderParams = new URLSearchParams({
        inputMint: mintAddress,
        outputMint: SOL_MINT,
        amount: tokenAmount.toString(),
        slippageBps: slippageBps.toString(),
        taker: wallet.publicKey.toBase58(),
      });

      const orderRes = await fetch(`${JUPITER_BASE_URL}/order?${orderParams}`, {
        headers: { 'Accept': 'application/json' },
      });

      if (!orderRes.ok) {
        const errText = await orderRes.text();
        return { success: false, error: `Jupiter order failed: ${orderRes.status} ${errText}` };
      }

      const orderData = await orderRes.json() as any;
      const { transaction: txBase64, requestId } = orderData;

      if (!txBase64 || !requestId) {
        return { success: false, error: 'Jupiter order returned no transaction' };
      }

      const txBuffer = Buffer.from(txBase64, 'base64');
      const versionedTx = VersionedTransaction.deserialize(txBuffer);
      versionedTx.sign([wallet]);
      const signedTxBase64 = Buffer.from(versionedTx.serialize()).toString('base64');

      const executeRes = await fetch(`${JUPITER_BASE_URL}/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          signedTransaction: signedTxBase64,
          requestId,
        }),
      });

      if (!executeRes.ok) {
        const errText = await executeRes.text();
        return { success: false, error: `Jupiter execute failed: ${executeRes.status} ${errText}` };
      }

      const executeData = await executeRes.json() as any;
      const signature = executeData.signature ?? executeData.txid;

      logger.info({ signature, mint: mintAddress }, 'Jupiter sell confirmed');
      return { success: true, signature };
    } catch (err: any) {
      logger.error({ err, mint: mintAddress }, 'Jupiter sell failed');
      return { success: false, error: err.message };
    }
  }

  // =========================================================
  //  Helpers
  // =========================================================

  async getTokenBalance(mintAddress: string): Promise<bigint> {
    const wallet = getWallet();
    const mint = new PublicKey(mintAddress);
    const ata = await getAssociatedTokenAddress(mint, wallet.publicKey, false);
    try {
      const account = await getAccount(this.connection, ata, 'confirmed');
      return account.amount;
    } catch {
      return 0n;
    }
  }

  private async sendAndConfirm(tx: Transaction): Promise<string> {
    const wallet = getWallet();
    const { blockhash, lastValidBlockHeight } = await this.connection.getLatestBlockhash('confirmed');

    const messageV0 = new TransactionMessage({
      payerKey: wallet.publicKey,
      recentBlockhash: blockhash,
      instructions: tx.instructions,
    }).compileToV0Message();

    const versionedTx = new VersionedTransaction(messageV0);
    versionedTx.sign([wallet]);

    const signature = await this.connection.sendRawTransaction(versionedTx.serialize(), {
      skipPreflight: false,
      maxRetries: 3,
    });

    await this.connection.confirmTransaction(
      { signature, blockhash, lastValidBlockHeight },
      'confirmed',
    );

    return signature;
  }
}
