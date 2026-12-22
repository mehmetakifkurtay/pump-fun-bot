import { PublicKey } from '@solana/web3.js';
import { struct, bool, u64, publicKey, Layout } from '@coral-xyz/borsh';
import { getConnection } from '../utils/solana.js';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';

const PUMP_PROGRAM_ID = new PublicKey(config.pump.programId);
const BONDING_CURVE_SEED = 'bonding-curve';
const GLOBAL_ACCOUNT_SEED = 'global';

export class BondingCurveAccount {
  constructor(
    public discriminator: bigint,
    public virtualTokenReserves: bigint,
    public virtualSolReserves: bigint,
    public realTokenReserves: bigint,
    public realSolReserves: bigint,
    public tokenTotalSupply: bigint,
    public complete: boolean,
  ) {}

  getBuyPrice(solAmount: bigint): bigint {
    if (this.complete) throw new Error('Curve is complete');
    if (solAmount <= 0n) return 0n;

    const product = this.virtualSolReserves * this.virtualTokenReserves;
    const newSolReserves = this.virtualSolReserves + solAmount;
    const newTokenReserves = product / newSolReserves + 1n;
    const tokensOut = this.virtualTokenReserves - newTokenReserves;
    return tokensOut < this.realTokenReserves ? tokensOut : this.realTokenReserves;
  }

  getSellPrice(tokenAmount: bigint, feeBasisPoints: bigint): bigint {
    if (this.complete) throw new Error('Curve is complete');
    if (tokenAmount <= 0n) return 0n;

    const solOut = (tokenAmount * this.virtualSolReserves) /
      (this.virtualTokenReserves + tokenAmount);
    const fee = (solOut * feeBasisPoints) / 10000n;
    return solOut - fee;
  }

  getMarketCapSOL(): bigint {
    if (this.virtualTokenReserves === 0n) return 0n;
    return (this.tokenTotalSupply * this.virtualSolReserves) / this.virtualTokenReserves;
  }

  static fromBuffer(buffer: Buffer): BondingCurveAccount {
    const structure: Layout<BondingCurveAccount> = struct([
      u64('discriminator'),
      u64('virtualTokenReserves'),
      u64('virtualSolReserves'),
      u64('realTokenReserves'),
      u64('realSolReserves'),
      u64('tokenTotalSupply'),
      bool('complete'),
    ]);
    const v = structure.decode(buffer);
    return new BondingCurveAccount(
      BigInt(v.discriminator),
      BigInt(v.virtualTokenReserves),
      BigInt(v.virtualSolReserves),
      BigInt(v.realTokenReserves),
      BigInt(v.realSolReserves),
      BigInt(v.tokenTotalSupply),
      v.complete,
    );
  }
}

export class GlobalAccount {
  constructor(
    public discriminator: bigint,
    public initialized: boolean,
    public authority: PublicKey,
    public feeRecipient: PublicKey,
    public initialVirtualTokenReserves: bigint,
    public initialVirtualSolReserves: bigint,
    public initialRealTokenReserves: bigint,
    public tokenTotalSupply: bigint,
    public feeBasisPoints: bigint,
  ) {}

  static fromBuffer(buffer: Buffer): GlobalAccount {
    const structure: Layout<GlobalAccount> = struct([
      u64('discriminator'),
      bool('initialized'),
      publicKey('authority'),
      publicKey('feeRecipient'),
      u64('initialVirtualTokenReserves'),
      u64('initialVirtualSolReserves'),
      u64('initialRealTokenReserves'),
      u64('tokenTotalSupply'),
      u64('feeBasisPoints'),
    ]);
    const v = structure.decode(buffer);
    return new GlobalAccount(
      BigInt(v.discriminator),
      v.initialized,
      v.authority,
      v.feeRecipient,
      BigInt(v.initialVirtualTokenReserves),
      BigInt(v.initialVirtualSolReserves),
      BigInt(v.initialRealTokenReserves),
      BigInt(v.tokenTotalSupply),
      BigInt(v.feeBasisPoints),
    );
  }
}

export function getBondingCurvePDA(mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from(BONDING_CURVE_SEED), mint.toBuffer()],
    PUMP_PROGRAM_ID,
  )[0];
}

export function getGlobalAccountPDA(): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from(GLOBAL_ACCOUNT_SEED)],
    PUMP_PROGRAM_ID,
  )[0];
}

export async function fetchBondingCurve(mint: PublicKey): Promise<BondingCurveAccount | null> {
  const conn = getConnection();
  const pda = getBondingCurvePDA(mint);
  const info = await conn.getAccountInfo(pda, 'confirmed');
  if (!info) return null;
  return BondingCurveAccount.fromBuffer(info.data);
}

export async function fetchGlobalAccount(): Promise<GlobalAccount> {
  const conn = getConnection();
  const pda = getGlobalAccountPDA();
  const info = await conn.getAccountInfo(pda, 'confirmed');
  if (!info) throw new Error('Global account not found');
  return GlobalAccount.fromBuffer(info.data);
}

export function calculateWithSlippageBuy(amount: bigint, basisPoints: bigint): bigint {
  return amount + (amount * basisPoints) / 10000n;
}

export function calculateWithSlippageSell(amount: bigint, basisPoints: bigint): bigint {
  return amount - (amount * basisPoints) / 10000n;
}
