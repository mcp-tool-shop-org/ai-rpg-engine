import { describe, it, expect, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createSidecar,
  putSeed,
  getSeed,
  deserializeSidecar,
  saveSidecar,
  redactSeedsInText,
  assertTestnetHost,
  assertTestnetLedgerIdentity,
} from './security/index.js';
import { buildSettlementMemo, buildItemNFTUri } from './contracts.js';
import { TestnetTransport } from './transport/testnet.js';
import { reconcileAgainstLedger } from './settle/reconcile-ledger.js';
import { settleEquipmentNFTs } from './settle/nft.js';
import { createLedgerAdapter } from './settle/adapter.js';
import { createInitialState } from './state/index.js';
import type { LedgerTransport, NFTTransport, TxEntry } from './contracts.js';

const SAMPLE_SEED = 'sEd7TEST123456789ABCDEFGHJKLMNPQ';
const SAMPLE_FAMILY_SEED = 'sn3nxiW7v8KXzPzAqzyHXbSSKNuN9';

describe('external-io wave-2 regressions (ledger-adapter)', () => {
  it('F-7c6e064e: deserializeSidecar never leaks raw JSON or seeds in error messages', () => {
    const badShape = JSON.stringify({ seeds: { rValid: SAMPLE_SEED, rBad: 42 } });
    expect(() => deserializeSidecar(badShape)).toThrow(/expected string value/);
    try {
      deserializeSidecar(badShape);
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).not.toContain(SAMPLE_SEED);
      expect(msg).not.toContain('rValid');
    }

    const malformed = `{"seeds":{"rValid":"${SAMPLE_SEED}",`;
    try {
      deserializeSidecar(malformed);
      expect.unreachable('should have thrown');
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toContain('redacted');
      expect(msg).not.toContain(SAMPLE_SEED);
    }
  });

  it('F-30787de7: rejects prototype-polluting keys and uses own-property lookup', () => {
    const sc = createSidecar();
    expect(() => putSeed(sc, '__proto__', 'x')).toThrow(/forbidden/);
    expect(() => putSeed(sc, 'constructor', 'x')).toThrow(/forbidden/);
    expect(() => putSeed(sc, 'prototype', 'x')).toThrow(/forbidden/);
    expect(getSeed(sc, 'toString')).toBeUndefined();
    expect(getSeed(sc, '__proto__')).toBeUndefined();
    expect(() => deserializeSidecar('{"seeds":{"__proto__":"evil"}}')).toThrow(/forbidden/);
  });

  it('F-fc738f74: saveSidecar writes atomically without leaving temp files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ledger-sec-'));
    try {
      const file = join(dir, '.secrets', 'ledger-secrets.json');
      const sc = createSidecar();
      putSeed(sc, 'rTest1', SAMPLE_SEED);
      saveSidecar(file, sc);
      expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual({ seeds: { rTest1: SAMPLE_SEED } });
      expect(statSync(file).size).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F-e14fe921: redactSeedsInText scrubs family and Ed25519 seeds', () => {
    const out = redactSeedsInText(`signing failed for ${SAMPLE_FAMILY_SEED} and ${SAMPLE_SEED}`);
    expect(out).not.toContain(SAMPLE_FAMILY_SEED);
    expect(out).not.toContain(SAMPLE_SEED);
    expect(out).toContain('...');
  });

  it('F-a342c601: assertTestnetLedgerIdentity requires consistency when both fields are present', () => {
    expect(() => assertTestnetLedgerIdentity({ network_id: 999, network: 'testnet' })).toThrow();
    expect(() => assertTestnetLedgerIdentity({ network_id: 1, network: 'unknown' })).toThrow();
    expect(() => assertTestnetLedgerIdentity({ network_id: 1, network: 'testnet' })).not.toThrow();
    expect(() => assertTestnetLedgerIdentity({ network_id: 2, network: 'devnet' })).not.toThrow();
    expect(() => assertTestnetLedgerIdentity({ network_id: 1 })).not.toThrow();
    expect(() => assertTestnetLedgerIdentity({ network: 'testnet' })).not.toThrow();
  });

  it('F-4f6bfe2d: buildSettlementMemo and buildItemNFTUri reject delimiter characters', () => {
    expect(() => buildSettlementMemo('game|spoof', 'run1', 1, { coin: 5 }, 'settle')).toThrow();
    expect(() => buildSettlementMemo('game1', 'run:spoof', 1, { coin: 5 }, 'settle')).toThrow();
    expect(() => buildSettlementMemo('game1', 'run1', 1, { 'coin,1+2': 5 }, 'settle')).toThrow();
    expect(() => buildItemNFTUri('game|x', 'item1', 1, 1)).toThrow();
    expect(() => buildItemNFTUri('game1', 'item:x', 1, 1)).toThrow();
    expect(buildSettlementMemo('pirate_1', 'run-2.0', 1, { coin: -5 }, 'sell')).toContain('GAME:pirate_1');
  });

  it('F-206988cf: validates URI/memo UTF-8 limits, transferFee, and accountTx NaN limit', async () => {
    const request = vi.fn().mockImplementation(async (req: { command: string; limit?: number }) => {
      if (req.command === 'server_info') return { result: { info: { network_id: 1 } } };
      if (req.command === 'account_tx') {
        expect(Number.isFinite(req.limit)).toBe(true);
        return { result: { transactions: [] } };
      }
      throw new Error(`unexpected ${req.command}`);
    });
    const transport = TestnetTransport.forTests('wss://s.altnet.rippletest.net:51233', {
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockResolvedValue(undefined),
      fundWallet: vi.fn(),
      submitAndWait: vi.fn(),
      request,
    });
    const longUri = 'a'.repeat(257);
    await expect(
      transport.nftMint(SAMPLE_FAMILY_SEED, longUri, 7777, { transferable: true, mutable: true }),
    ).rejects.toThrow(/256-byte/);
    await expect(
      transport.nftModify(SAMPLE_FAMILY_SEED, 'NFT1', longUri, 'rOwner'),
    ).rejects.toThrow(/256-byte/);
    await expect(
      transport.nftMint(SAMPLE_FAMILY_SEED, 'ok', 7777, { transferable: false, mutable: true }, 100),
    ).rejects.toThrow(/transferable/);
    await expect(
      transport.nftMint(SAMPLE_FAMILY_SEED, 'ok', 7777, { transferable: true, mutable: true }, 60_000),
    ).rejects.toThrow(/transferFee/);
    await expect(
      transport.anchorMemo(SAMPLE_FAMILY_SEED, 'm'.repeat(1025)),
    ).rejects.toThrow(/1024-byte/);
    await transport.accountTx('rAddr', Number.NaN);
  });

  it('F-9e71e229: collectPages throws when MAX_LEDGER_PAGES is exceeded and reconcileAgainstLedger omits 50 cap', async () => {
    let calls = 0;
    const request = vi.fn().mockImplementation(async (req: { command: string }) => {
      if (req.command === 'server_info') return { result: { info: { network_id: 1 } } };
      if (req.command === 'account_tx') {
        calls++;
        return { result: { transactions: [], marker: `m${calls}` } };
      }
      return { result: {} };
    });
    const transport = TestnetTransport.forTests('wss://s.altnet.rippletest.net:51233', {
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockResolvedValue(undefined),
      fundWallet: vi.fn(),
      submitAndWait: vi.fn(),
      request,
    });
    await expect(transport.accountTx('rAddr')).rejects.toThrow(/truncated/);

    const accountTxSpy = vi.fn().mockResolvedValue([]);
    const fakeLedger: LedgerTransport = {
      networkName: 'dry-run',
      connect: vi.fn(),
      disconnect: vi.fn(),
      fundWallet: vi.fn(),
      walletFromSeed: vi.fn(),
      setAccountFlag: vi.fn(),
      trustSet: vi.fn(),
      payment: vi.fn(),
      escrowCreate: vi.fn(),
      escrowFinish: vi.fn(),
      anchorMemo: vi.fn(),
      accountLines: vi.fn().mockResolvedValue([]),
      accountTx: accountTxSpy,
    };
    const state = createInitialState({ mode: 'ledger', issuerMode: 'per-run', settlement: 'token-escrow', network: 'testnet' });
    state.issuerAddress = 'rIssuer';
    state.playerAddress = 'rPlayer';
    await reconcileAgainstLedger(fakeLedger, state, { runId: 'r1', seed: 1 });
    expect(accountTxSpy).toHaveBeenCalledWith('rIssuer');
  });

  it('F-8652b7f8: recoverOfferIndex ignores undirected, wrong-owner, or non-zero sell offers', async () => {
    const acceptSpy = vi.fn();
    const createSpy = vi.fn().mockResolvedValue({ ok: false, hash: '', code: 'tecTEST' });
    const nftTransport: NFTTransport = {
      nftMint: vi.fn(),
      nftBurn: vi.fn(),
      nftModify: vi.fn(),
      nftCreateSellOffer: createSpy,
      nftAcceptSellOffer: acceptSpy,
      nftSellOffers: vi.fn().mockResolvedValue([
        // undirected public offer
        { offerIndex: 'PUB', nftId: 'NFT1', owner: 'rIssuer', amount: '0' },
        // wrong owner
        { offerIndex: 'WRONG_OWNER', nftId: 'NFT1', owner: 'rOther', destination: 'rPlayer', amount: '0' },
        // non-zero price
        { offerIndex: 'PAID', nftId: 'NFT1', owner: 'rIssuer', destination: 'rPlayer', amount: '1000' },
      ]),
      accountNfts: vi.fn().mockResolvedValue([]),
    };
    const state = createInitialState({ mode: 'ledger', issuerMode: 'per-run', settlement: 'token-escrow', network: 'testnet' });
    state.issuerAddress = 'rIssuer';
    state.playerAddress = 'rPlayer';
    state.nfts = {
      blade: {
        gameItemId: 'blade',
        nftId: 'NFT1',
        uri: 'ARPG-NFT|GAME:g|ITEM:blade|RELIC:0|TIER:0|V:1',
        relicVersion: 0,
        taxon: 7777,
        mutable: true,
        mintTxid: 'H1',
        status: 'pending',
        offerIndex: '', // tesSUCCESS without offerIndex -> forces recovery
      },
    };
    const res = await settleEquipmentNFTs(
      nftTransport,
      state,
      { items: [{ itemId: 'blade', name: 'Blade', slot: 'weapon', rarity: 'rare', equipped: true, relicTier: 0, relicVersion: 0 }] },
      { gameId: 'g', issuerAddress: 'rIssuer', playerAddress: 'rPlayer', issuerSeed: 'sI', playerSeed: 'sP' },
    );
    expect(res.success).toBe(false);
    expect(acceptSpy).not.toHaveBeenCalled();
    expect(createSpy).not.toHaveBeenCalled();
  });

  it('F-8610be50: recoverOfferSequence ignores non-tesSUCCESS EscrowCreate entries', async () => {
    const escrowFinishSpy = vi.fn().mockResolvedValue({ ok: true, hash: 'FIN', code: 'tesSUCCESS' });
    const entries: TxEntry[] = [
      { hash: 'FAIL_TX', type: 'EscrowCreate', sequence: 99, destination: 'rMerchant', currency: 'COI', value: '5', result: 'tecUNFUNDED' },
    ];
    const transport: LedgerTransport = {
      networkName: 'dry-run',
      connect: vi.fn(),
      disconnect: vi.fn(),
      fundWallet: vi.fn(),
      walletFromSeed: vi.fn((s: string) => ({ address: s === 'sI' ? 'rIssuer' : s === 'sP' ? 'rPlayer' : 'rMerchant', seed: s })),
      setAccountFlag: vi.fn(),
      trustSet: vi.fn(),
      payment: vi.fn(),
      escrowCreate: vi.fn().mockResolvedValue({ ok: false, hash: '', code: 'telNETWORK' }),
      escrowFinish: escrowFinishSpy,
      anchorMemo: vi.fn(),
      accountLines: vi.fn().mockResolvedValue([{ account: 'rIssuer', currency: 'COI', balance: '10', limit: '100' }]),
      accountTx: vi.fn().mockResolvedValue(entries),
    };
    const state = createInitialState({ mode: 'ledger', issuerMode: 'per-run', settlement: 'token-escrow', network: 'testnet' });
    state.enabled = true;
    state.trustLinesReady = true;
    state.issuerAddress = 'rIssuer';
    state.playerAddress = 'rPlayer';
    state.merchantAddress = 'rMerchant';
    state.tokenMap = { coin: 'COI' };
    state.lastSettled = { coin: 10 };
    state.mintedInitial = { coin: 10 };
    const adapter = createLedgerAdapter(transport, { mode: 'ledger', network: 'testnet', issuerMode: 'per-run', settlement: 'token-escrow' }, {
      getSeed: (addr) => (addr === 'rIssuer' ? 'sI' : addr === 'rPlayer' ? 'sP' : 'sM'),
    });
    const res = await adapter.settle(state, { coin: 5, items: {} }, 1, 'dock');
    expect(res.success).toBe(false);
    expect(escrowFinishSpy).not.toHaveBeenCalled();
  });
});

describe('external-io wave-4 regressions (ledger-adapter)', () => {
  it('F-2aeda297: transport source files contain no raw NUL (0x00) bytes', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const rel of ['transport/testnet.ts', 'transport/dry-run.ts']) {
      const bytes = readFileSync(join(here, rel));
      expect(bytes.includes(0)).toBe(false);
    }
  });

  it('F-3b1af010: TestnetTransport redacts XRPL seeds in connect, collectPages, and submit errors', async () => {
    const connectTransport = TestnetTransport.forTests('wss://s.altnet.rippletest.net:51233', {
      connect: vi.fn().mockRejectedValue(new Error(`ws failed for seed ${SAMPLE_SEED}`)),
      disconnect: vi.fn().mockResolvedValue(undefined),
      fundWallet: vi.fn(),
      submitAndWait: vi.fn(),
      request: vi.fn(),
    });
    try {
      await connectTransport.connect();
      expect.unreachable('should reject');
    } catch (err) {
      expect((err as Error).message).not.toContain(SAMPLE_SEED);
      expect((err as Error).message).toContain('...');
    }

    const pageTransport = TestnetTransport.forTests('wss://s.altnet.rippletest.net:51233', {
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockResolvedValue(undefined),
      fundWallet: vi.fn(),
      submitAndWait: vi.fn(),
      request: vi.fn().mockImplementation(async (req: { command: string }) => {
        if (req.command === 'server_info') return { result: { info: { network_id: 1 } } };
        throw new Error(`rpc failed with ${SAMPLE_FAMILY_SEED}`);
      }),
    });
    try {
      await pageTransport.accountTx('rAddr');
      expect.unreachable('should reject');
    } catch (err) {
      expect((err as Error).message).not.toContain(SAMPLE_FAMILY_SEED);
      expect((err as Error).message).toContain('...');
    }
  });

  it('F-3f7772dd: describeSidecarShapeError redacts seed-shaped keys in malformed sidecars', () => {
    const malformed = JSON.stringify({ seeds: { [SAMPLE_SEED]: 42 } });
    try {
      deserializeSidecar(malformed);
      expect.unreachable('should throw');
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toContain('expected string value');
      expect(msg).not.toContain(SAMPLE_SEED);
      expect(msg).toContain('...');
    }
  });
});

describe('external-io wave-6 regressions (ledger-adapter)', () => {
  it('F-3ff1f4fe: settleEquipmentNFTs redacts XRPL seeds from thrown errors and transport failure strings', async () => {
    const throwingTransport: NFTTransport = {
      nftMint: vi.fn().mockRejectedValue(new Error(`mint boom for ${SAMPLE_SEED}`)),
      nftBurn: vi.fn(),
      nftModify: vi.fn(),
      nftCreateSellOffer: vi.fn(),
      nftAcceptSellOffer: vi.fn(),
      nftSellOffers: vi.fn().mockResolvedValue([]),
      accountNfts: vi.fn().mockResolvedValue([]),
    };
    const state1 = createInitialState({ mode: 'ledger', issuerMode: 'per-run', settlement: 'token-escrow', network: 'testnet' });
    state1.issuerAddress = 'rIssuer';
    state1.playerAddress = 'rPlayer';
    const res1 = await settleEquipmentNFTs(
      throwingTransport,
      state1,
      { items: [{ itemId: 'sword', name: 'Sword', slot: 'weapon', rarity: 'rare', equipped: true, relicTier: 0, relicVersion: 0 }] },
      { gameId: 'g', issuerAddress: 'rIssuer', playerAddress: 'rPlayer', issuerSeed: SAMPLE_SEED, playerSeed: SAMPLE_FAMILY_SEED },
    );
    expect(res1.success).toBe(false);
    expect(res1.message).not.toContain(SAMPLE_SEED);
    expect(res1.message).toContain('...');

    const codeLeakTransport: NFTTransport = {
      nftMint: vi.fn().mockResolvedValue({ ok: false, hash: '', code: `tecFAIL ${SAMPLE_FAMILY_SEED}` }),
      nftBurn: vi.fn(),
      nftModify: vi.fn(),
      nftCreateSellOffer: vi.fn(),
      nftAcceptSellOffer: vi.fn(),
      nftSellOffers: vi.fn().mockResolvedValue([]),
      accountNfts: vi.fn().mockResolvedValue([]),
    };
    const state2 = createInitialState({ mode: 'ledger', issuerMode: 'per-run', settlement: 'token-escrow', network: 'testnet' });
    state2.issuerAddress = 'rIssuer';
    state2.playerAddress = 'rPlayer';
    const res2 = await settleEquipmentNFTs(
      codeLeakTransport,
      state2,
      { items: [{ itemId: 'shield', name: 'Shield', slot: 'armor', rarity: 'rare', equipped: true, relicTier: 0, relicVersion: 0 }] },
      { gameId: 'g', issuerAddress: 'rIssuer', playerAddress: 'rPlayer', issuerSeed: SAMPLE_SEED, playerSeed: SAMPLE_FAMILY_SEED },
    );
    expect(res2.success).toBe(false);
    expect(res2.message).not.toContain(SAMPLE_FAMILY_SEED);
    expect(res2.message).toContain('...');
  });
});

describe('external-io wave-9 regressions (ledger-adapter)', () => {
  it('F-ce617986: assertTestnetHost omits raw URL TypeError cause and redacts credentials/query tokens in thrown messages', () => {
    try {
      assertTestnetHost('wss://alice:supersecret@[bad?token=leakedtoken');
      expect.unreachable('should throw');
    } catch (err) {
      const e = err as Error;
      expect(e.message).not.toContain('supersecret');
      expect(e.message).not.toContain('leakedtoken');
      expect(e.cause).toBeUndefined();
    }

    try {
      assertTestnetHost('wss://s1.ripple.com:51233/path?api_key=topsecret');
      expect.unreachable('should throw');
    } catch (err) {
      const e = err as Error;
      expect(e.message).toContain('s1.ripple.com');
      expect(e.message).not.toContain('topsecret');
      expect(e.message).not.toContain('api_key');
    }
  });

  it('F-f5770396: assertTestnetHost enforces ws/wss/http/https schemes and rejects embedded URL credentials', () => {
    expect(() => assertTestnetHost('ftp://s.altnet.rippletest.net')).toThrow(/scheme/i);
    expect(() => assertTestnetHost('file:///s.altnet.rippletest.net')).toThrow(/scheme/i);

    try {
      assertTestnetHost('wss://alice_secret_user:secretpass@s.altnet.rippletest.net:51233');
      expect.unreachable('should throw');
    } catch (err) {
      const e = err as Error;
      expect(e.message).toMatch(/credentials/i);
      expect(e.message).not.toContain('secretpass');
      expect(e.message).not.toContain('alice_secret_user');
    }

    expect(() => assertTestnetHost('ws://s.altnet.rippletest.net:51233')).not.toThrow();
    expect(() => assertTestnetHost('wss://s.altnet.rippletest.net:51233')).not.toThrow();
    expect(() => assertTestnetHost('http://s.devnet.rippletest.net:51234')).not.toThrow();
    expect(() => assertTestnetHost('https://s.devnet.rippletest.net:51234')).not.toThrow();
  });

  it('F-8f2dc78a: saveSidecar rejects directory or symlink targets and writes atomically via wx temp file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ledger-sec-w9-'));
    try {
      const sc = createSidecar();
      putSeed(sc, 'rTest1', SAMPLE_SEED);

      // Non-regular directory target is rejected
      const dirTarget = join(dir, 'dir-as-sidecar');
      mkdirSync(dirTarget);
      expect(() => saveSidecar(dirTarget, sc)).toThrow(/symbolic link|non-regular/i);

      // Symlink target is rejected (when permitted by platform)
      const victim = join(dir, 'victim.json');
      writeFileSync(victim, 'DO-NOT-TOUCH', 'utf-8');
      const linkTarget = join(dir, 'link-sidecar.json');
      let linked = false;
      try {
        symlinkSync(victim, linkTarget, 'file');
        linked = true;
      } catch {
        // Symlink creation may require elevation on Windows
      }
      if (linked) {
        expect(() => saveSidecar(linkTarget, sc)).toThrow(/symbolic link|non-regular/i);
        expect(readFileSync(victim, 'utf-8')).toBe('DO-NOT-TOUCH');
      }

      // Normal atomic write + overwrite succeeds cleanly
      const validFile = join(dir, '.secrets', 'sidecar.json');
      saveSidecar(validFile, sc);
      putSeed(sc, 'rTest2', SAMPLE_FAMILY_SEED);
      saveSidecar(validFile, sc);
      expect(JSON.parse(readFileSync(validFile, 'utf-8'))).toEqual({
        seeds: { rTest1: SAMPLE_SEED, rTest2: SAMPLE_FAMILY_SEED },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
