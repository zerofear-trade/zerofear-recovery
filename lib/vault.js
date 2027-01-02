// The vault: how to read its account, which addresses belong to it, and the instructions its owner can send.
import { AccountRole, getAddressDecoder, getAddressEncoder, getProgramDerivedAddress } from '@solana/kit';
import { PHOENIX } from './phoenix.js';

// The ZeroFear vault program on Solana mainnet. It is fixed when the page is built and never read from the
// address bar, so a link cannot make you sign for another program. (The variable is for a test chain.)
export const PROGRAM = process.env.NEXT_PUBLIC_PROGRAM ?? 'FjBVbA3GJ6jBFWcbGrhV8cqfrtz1t2dhWjYbLAqNRp6Z';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const ASSOCIATED_TOKEN = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const SYSTEM = '11111111111111111111111111111111';

const { READONLY, WRITABLE, READONLY_SIGNER, WRITABLE_SIGNER } = AccountRole;
const encodeKey = getAddressEncoder().encode;
const decodeKey = getAddressDecoder().decode;

// ---- the account ----

const SIZE = 27_328;
const NAME = 'ZFVAULT2'; // the first eight bytes: the account's layout
const STATE = 9_584; // the state follows the header; the plan its owner signed comes first in it
const ORDERS = STATE + 12_232;
const LEVELS = STATE + 17_432;
const HELMETS = STATE + 16_728;

/** What this page needs of a vault's account. An account of any other size or layout is refused. */
export function readVault(data) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.length !== SIZE || String.fromCharCode(...data.subarray(0, 8)) !== NAME)
    throw Error('This account is not a ZeroFear vault of a version this page can read.');
  const u32 = at => view.getUint32(at, true);
  const u64 = at => view.getBigUint64(at, true);
  const key = at => decodeKey(data.subarray(at, at + 32));

  // An order rests at Phoenix for each order slot in use, and for each level of the plan that holds one.
  let orders = 0;
  for (let i = 0; i < 64; i++) if (data[ORDERS + 48 * i + 40]) orders++;
  const oneAccount = data[STATE + 1_785] === 1, twoAccounts = u32(STATE + 1_744) > 0 && !oneAccount;
  if (oneAccount) for (let i = 0; i < data[STATE + 1_120]; i++) if (data[LEVELS + i]) orders++;

  const vault = {
    owner: key(8),
    orderbook: key(72), // its market at Phoenix
    spline: key(104),
    signerUsdc: key(168),
    signerWrappedSol: key(200),
    detached: data[346] === 1,
    slot: data.slice(348, 350), // which of the owner's vault slots this one uses
    status: data[STATE + 16_604], // 0 open, 1 exiting, 2 settled
    funded: u64(STATE + 15_344) > 0n, // whether USDC was ever deposited
    position: view.getBigInt64(STATE + 15_376, true), // in Phoenix lots, short below zero
    orders,
    asset: u32(STATE + 1_116),
    subaccount: data[STATE + 1_729], // 0 for a shared margin account, 1 for an isolated one
    twoAccounts,
    slip: BigInt(u32(STATE + 1_108)), // how far from the market price it may close, in hundredths of a percent, as its owner signed
    treasury: key(STATE + 1_688),
    // whether ZeroFear's fees can come out of a payout: the exit fee (a rate or a fixed part), or a trading fee
    tradingFee: u32(STATE + 1_736) > 0 || u32(STATE + 1_740) > 0,
    exitFee: u32(STATE + 1_724) > 0 || u64(STATE + 1_664) > 0n,
    exitFeeCap: u64(STATE + 1_672) > 0n,
    // helmets the vault has seen its owner hold: they lower the fees of a payout
    helmets: Array.from({ length: 6 }, (_, i) => key(HELMETS + 32 * i)).filter(k => k !== SYSTEM),
  };
  // The first vaults could keep their Offsets in a second Phoenix account, which this page does not manage. Every one
  // of them had already been paid out when this page was written (28 December 2026): what is left for them is the close.
  if (twoAccounts && vault.status !== 2)
    throw Error('This older vault uses a second Phoenix account, which this page cannot manage.');
  return vault;
}

export const stateOf = vault => {
  if (!vault) return 'closed';
  if (vault.detached) return vault.left.position || vault.left.usdc ? 'detached' : 'emptied'; // `leftAtPhoenix` in steps.js
  if (vault.status !== 2 && !vault.funded && vault.position === 0n) return 'unfunded';
  return ['open', 'exiting', 'settled'][vault.status];
};

// ---- addresses ----

const derive = async (programAddress, seeds) => (await getProgramDerivedAddress({ programAddress, seeds }))[0];

export const tokenAccountOf = (owner, mint) => derive(ASSOCIATED_TOKEN, [encodeKey(owner), encodeKey(TOKEN), encodeKey(mint)]);
/** The vault's signer: the address that holds its Phoenix account and its tokens, and that only the program can sign for. */
export const signerOf = vault => derive(PROGRAM, ['signer', encodeKey(vault.owner), vault.slot]);
/** The account of one of an owner's vault slots: it names the vault that uses the slot, until that vault is closed. */
export const slotOf = (owner, slot) => derive(PROGRAM, ['slot', encodeKey(owner), slot]);
export const settingsOf = () => derive(PROGRAM, ['settings']);
/** The owner's record of traded volume, with the bump its instruction needs. */
export const recordOf = vault => getProgramDerivedAddress({ programAddress: PROGRAM, seeds: ['owner', encodeKey(vault.owner)] });
/** The vaults an owner has not closed yet, read from the owner's first fifty slots: a new vault takes a low free one. */
export async function vaultsOf(owner, accounts) {
  const read = async (addresses, slice) => { // ten at a time: free RPCs take no more
    const tens = Array.from({ length: Math.ceil(addresses.length / 10) }, (_, i) => addresses.slice(10 * i, 10 * i + 10));
    return (await Promise.all(tens.map(ten => accounts(ten, slice)))).flat();
  };
  const slots = await Promise.all(Array.from({ length: 50 }, (_, i) => slotOf(owner, new Uint8Array([i, 0]))));
  const named = (await read(slots)).filter(data => data?.length === 32).map(data => decodeKey(data));
  const found = await read(named, { offset: 0, length: 8 }); // a detached vault's slot goes on naming it after its close
  return named.filter((_, i) => found[i] && String.fromCharCode(...found[i]) === NAME);
}
/** A signer's trading account at Phoenix: its shared margin account (0), or another one under it. */
export const traderOf = (signer, subaccount) => derive(PHOENIX, ['trader', encodeKey(signer), new Uint8Array([0, subaccount])]);
/** Where Phoenix keeps the tokens posted on a trading account. */
export const custodyOf = async (trader, mint) => {
  const owner = await derive(PHOENIX, ['wallet', encodeKey(trader)]);
  return { owner, address: await tokenAccountOf(owner, mint) };
};

// ---- instructions ----

const account = (address, role) => ({ address, role });
const u64Bytes = n => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, n, true); return b };
const bytes = (...parts) => Uint8Array.from(parts.flatMap(p => typeof p === 'number' ? [p] : [...p]));

/** Phoenix's accounts for one market and one trader, in the order the program passes them on. */
const phoenixAccounts = (market, trader) => [
  account(PHOENIX, READONLY), account(market.logAuthority, READONLY), account(market.globalConfig, WRITABLE), account(market.map, WRITABLE),
  account(trader, WRITABLE), account(market.orderbook, WRITABLE), account(market.spline, WRITABLE),
  ...market.traderIndex.map(a => account(a, WRITABLE)), ...market.traderBuffer.map(a => account(a, WRITABLE)),
];
/** The accounts that turn Phoenix's collateral into USDC and back. USDC's mint is only read: a wallet may pin what an account it
 *  writes held a moment before, and USDC's supply changes every few seconds. */
const cashAccounts = (market, signerUsdc, signerCollateral) => [
  account(market.ember, READONLY), account(market.emberState, READONLY), account(market.usdc, READONLY), account(market.collateral, WRITABLE),
  account(signerUsdc, WRITABLE), account(signerCollateral, WRITABLE), account(market.emberVault, WRITABLE), account(TOKEN, READONLY),
  account(market.globalVault, WRITABLE), account(market.withdrawQueue, WRITABLE),
];
const counts = market => [market.traderIndex.length, market.traderBuffer.length];

/** Helmets go last, each once and in ascending order, with their number in the data. */
const inOrder = helmets => [...new Set(helmets)].map(k => [k, encodeKey(k)])
  .sort(([, a], [, b]) => { const i = a.findIndex((x, n) => x !== b[n]); return i < 0 ? 0 : a[i] - b[i] }).map(([k]) => k);
const helmetAccounts = helmets => inOrder(helmets).map(k => account(k, READONLY));
const helmetCount = helmets => helmets.length ? [inOrder(helmets).length] : [];

/** 4: the owner asks for the exit. */
export const exitInstruction = ({ address, vault, signer }) => ({
  programAddress: PROGRAM,
  accounts: [account(vault.owner, READONLY_SIGNER), account(address, WRITABLE), account(signer, READONLY)],
  data: bytes(4, 1, 0),
});

/**
 * 2: one update: the vault reads Phoenix, books what traded, and closes what is left. `gentler` asks less of it, for a
 * market where a whole update does not fit: see `update` in steps.js.
 */
export const updateInstruction = ({ address, vault, signer, trader, parent, market, gentler }) => ({
  programAddress: PROGRAM,
  accounts: [account(address, WRITABLE), account(signer, WRITABLE), account(vault.owner, WRITABLE_SIGNER), account(SYSTEM, READONLY),
    ...phoenixAccounts(market, trader), ...(parent ? [account(parent, WRITABLE)] : []), ...helmetAccounts(vault.helmets)],
  data: bytes(2, counts(market), (gentler.noNewRisk ? 1 : 0) | gentler.orders << 1 | gentler.cancels << 4 | (gentler.noClose ? 0x80 : 0), helmetCount(vault.helmets)),
});

/**
 * 3: the settlement: a flat vault takes its money out of Phoenix and pays it to its owner's USDC account.
 * 5: the owner's own withdrawal, of at most `amount` (atoms of USDC): the way out of a detached vault.
 */
export const payoutInstruction = ({ address, vault, signer, trader, parent, offset, market, usdc, settings, treasuryUsdc, amount = null, helmets = [] }) => ({
  programAddress: PROGRAM,
  accounts: [account(address, WRITABLE), account(signer, WRITABLE), account(usdc.owner, WRITABLE), account(market.riskView, READONLY), account(settings, WRITABLE),
    ...phoenixAccounts(market, trader), ...cashAccounts(market, usdc.signer, usdc.signerCollateral),
    ...(amount === null ? [] : [account(vault.owner, READONLY_SIGNER)]), ...(treasuryUsdc ? [account(treasuryUsdc, WRITABLE)] : []),
    ...(amount === null ? [account(vault.owner, READONLY_SIGNER)] : []), ...[parent, offset].filter(Boolean).map(a => account(a, WRITABLE)), ...helmetAccounts(helmets)],
  data: bytes(amount === null ? 3 : 5, counts(market), amount === null ? [] : u64Bytes(amount), helmetCount(helmets)),
});

/** Opens the owner's own account for a token, `at` its address. It does nothing if the account is open. */
export const openAccountInstruction = (owner, at, mint) => ({
  programAddress: ASSOCIATED_TOKEN,
  accounts: [account(owner, WRITABLE_SIGNER), account(at, WRITABLE), account(owner, READONLY), account(mint, READONLY), account(SYSTEM, READONLY), account(TOKEN, READONLY)],
  data: bytes(1),
});
/** Sends `amount` of a token that `from`'s owner, `authority`, holds. */
export const sendInstruction = (from, to, authority, amount) => ({
  programAddress: TOKEN,
  accounts: [account(from, WRITABLE), account(to, WRITABLE), account(authority, READONLY_SIGNER)],
  data: bytes(3, u64Bytes(amount)),
});

/** 14: the vault's traded volume goes into its owner's record. The program asks for it before a close. */
export const recordInstruction = ({ address, vault, signer, record, bump }) => ({
  programAddress: PROGRAM,
  accounts: [account(vault.owner, WRITABLE_SIGNER), account(address, WRITABLE), account(signer, WRITABLE), account(record, WRITABLE), account(SYSTEM, READONLY)],
  data: bytes(14, bump),
});

/** 7: the close: the vault's rent and what is left of its SOL go to the owner. `traders`: a detached vault's Phoenix accounts, shown to be empty. */
export const closeInstruction = ({ address, vault, signer, slot, signerCollateral, traders }) => ({
  programAddress: PROGRAM,
  accounts: [account(vault.owner, WRITABLE_SIGNER), account(address, WRITABLE), account(signer, WRITABLE), account(SYSTEM, READONLY), account(slot, WRITABLE),
    account(TOKEN, READONLY), account(vault.signerUsdc, WRITABLE), account(signerCollateral, WRITABLE), account(vault.signerWrappedSol, WRITABLE),
    ...traders.map(t => account(t, READONLY))],
  data: bytes(7),
});

/** 6: the vault's signer signs `inner`, an instruction of the owner's own. The first one detaches the vault for good. */
export const asSigner = ({ address, vault, signer, settings, treasuryUsdc, market }, inner) => ({
  programAddress: PROGRAM,
  accounts: [account(vault.owner, WRITABLE_SIGNER), account(address, WRITABLE), account(signer, WRITABLE), account(TOKEN, READONLY),
    account(vault.signerUsdc, WRITABLE), account(treasuryUsdc, WRITABLE), account(market.usdc, READONLY), account(settings, WRITABLE),
    account(inner.programAddress, READONLY), ...inner.accounts.map(a => a.address === signer ? account(signer, WRITABLE) : a)],
  data: bytes(6, 0, inner.data),
});
