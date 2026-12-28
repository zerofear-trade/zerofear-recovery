// Phoenix, the exchange a vault trades on: the accounts of the vault's market, what a trading account holds, and the orders an
// owner can give for a detached vault. All of it is read from Solana. The layouts are the ones Phoenix publishes, in its
// crates phoenix-rise-accounts and phoenix-rise-ix.
import { AccountRole, getAddressDecoder, getAddressEncoder, getProgramDerivedAddress } from '@solana/kit';

export const PHOENIX = 'EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih';
const CONFIG = '2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ'; // the account that names the exchange's others
const LOG_AUTHORITY = 'GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS';
const RISK_VIEW = 'RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj'; // answers how much an account can withdraw
const EMBER = 'EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy'; // turns USDC into Phoenix's collateral and back
const USDC = process.env.NEXT_PUBLIC_USDC_MINT ?? 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'; // (the variable is for a test chain)
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

const { READONLY, WRITABLE, READONLY_SIGNER } = AccountRole;
const decodeKey = getAddressDecoder().decode;
const viewOf = data => new DataView(data.buffer, data.byteOffset, data.byteLength);
const derive = async (programAddress, seeds) => (await getProgramDerivedAddress({ programAddress, seeds }))[0];

// ---- what Phoenix's accounts say ----

const ENTRY = 1_584; // the size of one entry in Phoenix's map of markets

/**
 * The vault's market: its name, its units, its price now, and every account an instruction passes to Phoenix for it.
 * A market that Phoenix has taken off its list is `listed: false`, without a price: a vault there can still be paid out.
 */
export async function marketOf(vault, accounts) {
  const unknown = () => Error('Phoenix’s accounts are not laid out as this page knows them. It needs an update.');
  const [config] = await accounts([CONFIG], { offset: 0, length: 504 });
  const named = at => decodeKey(config.subarray(at, at + 32));
  if (config?.length !== 504 || named(8) !== CONFIG) throw unknown();

  const map = named(360);
  const heads = await accounts([named(392), named(424), map], { offset: 0, length: 80 });
  if (heads.some(head => head?.length !== 80)) throw unknown();
  const [index, buffer, markets] = heads.map(viewOf);
  // The index of traders and the buffer of active ones grow by whole accounts: the first of each says how many there are.
  const numbered = (name, count) => Promise.all(Array.from({ length: count }, (_, i) => derive(PHOENIX, [name, new Uint8Array([i & 255, i >> 8])])));
  const traderIndex = await numbered('global_trader_index', index.getUint16(52, true));
  const traderBuffer = await numbered('active_trader_buffer', buffer.getUint16(52, true));
  if (traderIndex[0] !== named(392) || traderBuffer[0] !== named(424)) throw unknown();

  const [entries] = await accounts([map], { offset: 48, length: ENTRY * markets.getUint32(32, true) });
  let entry = null;
  const tokens = {}; // the other tokens Phoenix takes as collateral: their mints, by the number Phoenix gives them
  for (let at = 0; at < entries.length; at += ENTRY) {
    const one = entries.subarray(at, at + ENTRY);
    if (one[ENTRY - 1] === 1) for (let i = 24; i < 24 + 4 * 344; i += 344) tokens[viewOf(one).getUint32(i + 16, true)] = decodeKey(one.subarray(i + 24, i + 56));
    else if (decodeKey(one.subarray(920, 952)) === vault.orderbook) entry = one;
  }
  const listed = !!entry && entry[1_466] === 0; // a market taken off the list may keep its entry, marked

  const ember = name => derive(EMBER, [getAddressEncoder().encode(PHOENIX), name]);
  return {
    listed,
    symbol: entry && String.fromCharCode(...entry.subarray(0, 16)).replace(/\0+$/, ''),
    lotDecimals: entry ? viewOf(entry).getInt8(962) : 0,
    tick: entry ? viewOf(entry).getBigUint64(952, true) : 0n, // millionths of a dollar for one lot at one tick
    mark: listed ? viewOf(entry).getBigUint64(40, true) : 0n, // the price, in ticks
    tokens,
    orderbook: vault.orderbook,
    spline: vault.spline,
    globalConfig: CONFIG,
    map,
    traderIndex,
    traderBuffer,
    logAuthority: LOG_AUTHORITY,
    riskView: RISK_VIEW,
    usdc: USDC,
    collateral: named(296),
    globalVault: named(328),
    withdrawQueue: named(472),
    ember: EMBER,
    emberState: await ember('state'),
    emberVault: await ember('vault'),
  };
}

const SOL = 0xffff0000; // Phoenix's number for SOL posted as collateral; other tokens have 0xfffe…
/** What a trading account holds: USDC (in millionths), a position in `asset` (in lots, short below zero), the SOL and other tokens posted there, and how many `entries` it has. */
export function holdingOf(data, asset) {
  const holding = { usdc: 0n, position: 0n, posted: [], entries: 0 };
  if (!data || data.length < 240) return holding; // it was never opened
  const view = viewOf(data);
  holding.usdc = view.getBigInt64(88, true);
  holding.entries = Number(view.getBigUint64(224, true));
  for (let i = 0; i < holding.entries && 280 + 40 * i <= data.length; i++) {
    const held = view.getUint32(240 + 40 * i, true), amount = view.getBigInt64(248 + 40 * i, true);
    if (held === asset) holding.position = amount;
    if (held === SOL || held >>> 16 === 0xfffe) holding.posted.push({ token: held, amount });
  }
  return holding;
}

// ---- instructions for Phoenix itself, which a detached vault's signer signs (see `asSigner` in vault.js) ----

const account = (address, role) => ({ address, role });
const u64Bytes = n => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, n, true); return b };
const orderAccounts = ({ market, signer, trader }) => [
  account(PHOENIX, READONLY), account(market.logAuthority, READONLY), account(market.globalConfig, WRITABLE), account(signer, READONLY_SIGNER),
  account(trader, WRITABLE), account(market.map, WRITABLE), ...[...market.traderIndex, ...market.traderBuffer].map(a => account(a, WRITABLE)),
  account(market.orderbook, WRITABLE), account(market.spline, WRITABLE),
];

/** Cancels every order the account has in the market. */
export const cancelAllInstruction = known => ({
  programAddress: PHOENIX,
  accounts: orderAccounts(known),
  data: new Uint8Array([98, 191, 75, 220, 115, 40, 71, 237]),
});

/** The worst price a close may take, in ticks: `slip` hundredths of a percent off the market's price. */
export const limitOf = (market, position, slip) => market.mark * (10_000n + (position > 0n ? -slip : slip)) / 10_000n;

/** Closes `position` at once, as far as the market goes within its limit: `least` lots, or Phoenix refuses it. It can only make a position smaller. */
export const closePositionInstruction = (known, position, slip, least) => ({
  programAddress: PHOENIX,
  accounts: orderAccounts(known),
  data: new Uint8Array([
    90, 118, 192, 252, 192, 99, 39, 145, // place_market_order
    2, position > 0n ? 1 : 0, // fill now or cancel; sell a long, buy back a short
    1, ...u64Bytes(limitOf(known.market, position, slip)), ...u64Bytes(position > 0n ? position : -position),
    0, ...u64Bytes(least), ...u64Bytes(0n), // no size in USDC; the least to fill, in lots
    1, 0, // an own order in the way is cancelled; no limit on matches
    ...new Uint8Array(16), 0, // no order id of ours, no expiry
    128, 0, // reduce only
  ]),
});

const phoenixAnd = (market, signer, trader) => [account(PHOENIX, READONLY), account(market.logAuthority, READONLY), account(market.globalConfig, WRITABLE),
  account(signer, READONLY_SIGNER), account(trader, WRITABLE), account(market.map, WRITABLE)];
const indexes = market => [...market.traderIndex, ...market.traderBuffer].map(a => account(a, WRITABLE));

/** Has Phoenix bring a trading account up to date, as anyone may: it books what traded, and clears what an order that filled nothing has left there. */
export const refreshInstruction = (market, trader) => ({
  programAddress: PHOENIX,
  accounts: [account(PHOENIX, READONLY), account(market.logAuthority, READONLY), account(market.globalConfig, READONLY), account(trader, WRITABLE), account(market.map, READONLY), ...indexes(market)],
  data: new Uint8Array([249, 139, 82, 44, 126, 66, 133, 220]),
});

/** Takes `amount` of the account's USDC out of Phoenix, as Phoenix's collateral token. Phoenix refuses what a position still needs. */
export const withdrawFundsInstruction = ({ market, signer, usdc }, trader, amount) => ({
  programAddress: PHOENIX,
  accounts: [...phoenixAnd(market, signer, trader), account(market.globalVault, WRITABLE), account(usdc.signerCollateral, WRITABLE), account(TOKEN, READONLY),
    ...indexes(market), account(market.withdrawQueue, WRITABLE)],
  data: new Uint8Array([241, 36, 29, 111, 208, 31, 104, 217, ...u64Bytes(amount)]),
});
/** Turns all of the signer's collateral token into USDC. */
export const toUsdcInstruction = ({ market, signer, usdc }) => ({
  programAddress: EMBER,
  accounts: [account(signer, READONLY_SIGNER), account(market.emberState, READONLY), account(market.usdc, READONLY), account(market.collateral, WRITABLE),
    account(usdc.signer, WRITABLE), account(usdc.signerCollateral, WRITABLE), account(market.emberVault, WRITABLE), account(TOKEN, READONLY)],
  data: new Uint8Array([183, 18, 70, 156, 148, 109, 161, 34, 0]),
});

/** Sends SOL that someone posted as collateral to `to`. */
export const withdrawSolInstruction = ({ market, signer }, trader, to, lamports) => ({
  programAddress: PHOENIX,
  accounts: [...phoenixAnd(market, signer, trader), account(to, WRITABLE), account(market.withdrawQueue, WRITABLE), ...indexes(market)],
  data: new Uint8Array([201, 104, 187, 105, 80, 204, 84, 138, 2, ...u64Bytes(lamports)]),
});
/** The same for another token: `custody` is where Phoenix keeps it, `to` a token account. */
export const withdrawTokenInstruction = ({ market, signer }, trader, mint, custody, to, amount) => ({
  programAddress: PHOENIX,
  accounts: [...phoenixAnd(market, signer, trader), account(mint, READONLY), account(custody.owner, READONLY), account(custody.address, WRITABLE), account(to, WRITABLE),
    account(TOKEN, READONLY), account(market.withdrawQueue, WRITABLE), ...indexes(market)],
  data: new Uint8Array([228, 41, 126, 4, 112, 18, 221, 112, 2, ...u64Bytes(amount)]),
});
