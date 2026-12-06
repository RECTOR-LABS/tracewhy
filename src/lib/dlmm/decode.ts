/**
 * DLMM pool account decode (SPEC-BE §14, Task 27).
 *
 * The pinned @meteora-ag/dlmm SDK's anchor coder is the only decoder for the
 * pre-registered pool account — never a hand-rolled layout. The account bytes
 * must match the pinned SDK's expected LbPair size before decoding, so a
 * layout drift fails loudly instead of decoding garbage. Purely offline: no
 * network call exists on this path.
 */

import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import { Connection } from '@solana/web3.js';
import type { ClmmProgram } from '@meteora-ag/dlmm';

export interface DlmmPoolDecoded {
  tokenXMint: string;
  tokenYMint: string;
  reserveX: string;
  reserveY: string;
  activeId: number;
  binStep: number;
  status: number;
  layoutVersion: number;
}

type DlmmModule = typeof import('@meteora-ag/dlmm');

interface DlmmSdk {
  dlmm: DlmmModule;
  program: ClmmProgram;
}

let sdk: DlmmSdk | null = null;

/**
 * The SDK loads through its CommonJS entry — its ESM entry directory-imports
 * @coral-xyz/anchor files, which Node ESM forbids (the proven G4 gate path).
 * Connection construction performs no I/O; the sentinel endpoint is never
 * dialed, because decoding is pure offline byte work.
 */
function loadSdk(): DlmmSdk {
  if (sdk === null) {
    const requireCjs = createRequire(import.meta.url);
    const dlmm = requireCjs('@meteora-ag/dlmm') as DlmmModule;
    sdk = { dlmm, program: dlmm.createProgram(new Connection('http://127.0.0.1.invalid')) };
  }
  return sdk;
}

const base58 = (key: { toBase58(): string }): string => key.toBase58();

export function decodeDlmmPool(data: Uint8Array): DlmmPoolDecoded {
  const { dlmm, program } = loadSdk();
  const expectedSize = program.account.lbPair.size;
  if (data.length !== expectedSize) {
    throw new TypeError(
      `DLMM pool account layout drift: ${data.length} bytes, the pinned SDK expects ${expectedSize}`,
    );
  }
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const decoded = dlmm.decodeAccount(program, 'lbPair', bytes);
  return {
    tokenXMint: base58(decoded.tokenXMint),
    tokenYMint: base58(decoded.tokenYMint),
    reserveX: base58(decoded.reserveX),
    reserveY: base58(decoded.reserveY),
    activeId: decoded.activeId,
    binStep: decoded.binStep,
    status: decoded.status,
    layoutVersion: decoded.version,
  };
}
