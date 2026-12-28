// What the owner can do, in order: exit, update until the vault is flat and has paid out, close.
// Where updates keep failing: leave, which goes around them.
//
// Each step takes { address, vault, market, solana }, the vault as it was just read, and returns the instructions of one
// transaction with their simulation: { instructions, result }.
import {
  asSigner, closeInstruction, exitInstruction, openAccountInstruction, payoutInstruction, recordInstruction, sendInstruction, updateInstruction,
  custodyOf, recordOf, settingsOf, signerOf, slotOf, tokenAccountOf, traderOf,
} from './vault.js';
import {
  cancelAllInstruction, closePositionInstruction, holdingOf, limitOf, refreshInstruction, toUsdcInstruction, withdrawFundsInstruction, withdrawSolInstruction, withdrawTokenInstruction,
} from './phoenix.js';

/** The addresses the instructions name. */
async function known({ address, vault, market }) {
  const signer = await signerOf(vault), trading = n => traderOf(signer, n);
  return {
    address, vault, market, signer,
    trader: await trading(vault.subaccount),
    parent: vault.subaccount ? await trading(0) : null, // an isolated account's own shared one
    offset: vault.twoAccounts ? await trading(vault.subaccount + 1) : null, // the first vaults' second one
    settings: await settingsOf(),
    usdc: {
      owner: await tokenAccountOf(vault.owner, market.usdc),
      signer: await tokenAccountOf(signer, market.usdc),
      signerCollateral: await tokenAccountOf(signer, market.collateral),
    },
    treasuryUsdc: await tokenAccountOf(vault.treasury, market.usdc),
  };
}

/** The first of these transactions that Solana would take now, with room to spare where one has it; if it takes none, the last one, with its refusal. */
async function firstTaken(solana, transactions) {
  let tight, tried;
  for (const one of transactions) {
    tried = { ...one, result: await solana.simulate(one.instructions) };
    if (tried.result.ok && !tooBig(tried.result)) return tried;
    if (tried.result.ok) tight ??= tried;
  }
  return tight ?? tried;
}

/** A payout goes only to the owner's own USDC account. A wallet may close that one while it is empty, so each payout opens it first. */
const opened = k => openAccountInstruction(k.vault.owner, k.usdc.owner, k.market.usdc);
const EVERYTHING = 2n ** 64n - 1n; // whatever Phoenix lets go now
const withdrawal = (k, amount, helmets = []) => payoutInstruction({ ...k, amount, helmets, treasuryUsdc: k.vault.tradingFee || k.vault.exitFee ? k.treasuryUsdc : null });

/** The exit, with the first update in the same transaction where it can be: that one cancels the orders and closes what the market takes. */
export async function exit(at) {
  const asked = exitInstruction(await known(at)), both = await update(at, [asked]);
  return both.result.ok ? both : firstTaken(at.solana, [{ instructions: [asked] }]);
}

export async function close(at) {
  const k = await known(at), { vault, solana } = at, holdings = await holdingsOf(k, solana.accounts), loose = await looseIn(k, solana);
  const end = await ending(k, vault.detached ? holdings : []);
  if (!loose.usdc && !loose.collateral) return firstTaken(solana, [{ instructions: end }]);
  // the program refuses to close over USDC left in the vault's own accounts (anyone can send some there): it is taken out first
  return firstTaken(solana, [{ instructions: [opened(k), withdrawal(k, 0n), ...end] }, { instructions: [opened(k), ...byHand(k, holdings, loose), ...await ending(k, holdings)] }]);
}

/** What the vault has at Phoenix, by Phoenix's own accounts: its position (in lots) and its USDC (in millionths). */
export async function leftAtPhoenix(vault, accounts) {
  const signer = await signerOf(vault), k = { vault, trader: await traderOf(signer, vault.subaccount), parent: vault.subaccount ? await traderOf(signer, 0) : null };
  const holdings = await holdingsOf(k, accounts);
  return { position: holdings[0].position, usdc: holdings.reduce((sum, h) => sum + h.usdc, 0n) };
}

// ---- the way out without updates ----

/**
 * Takes everything out through the vault's own signer. Its first instruction detaches the vault: its updates stop for good.
 *
 * First all of it in one transaction: the orders cancelled, the whole position closed within the price limit its plan signed, the
 * money paid out, the vault closed. The close refuses while anything is left, and undoes the rest, so it is all or nothing.
 * Where the market does not take that much, in parts: first the orders and the position, and no money before both are gone, as
 * what is left of a position must be able to carry it. `quiet`: this page has seen its own cancel land, so no order of the vault's
 * is left that could still trade.
 */
export async function leave(at) {
  const { vault, market, solana, quiet } = at, k = await known(at), holdings = await holdingsOf(k, solana.accounts), { position } = holdings[0];
  const cancel = asSigner(k, cancelAllInstruction(k)), pay = [opened(k), withdrawal(k, EVERYTHING, vault.helmets)], end = await ending(k, holdings);
  const cancelled = quiet ? [] : [{ instructions: [cancel], quiet: true }];

  if (position) {
    const size = position > 0n ? position : -position;
    const sale = (slip, least, rest) => ({ instructions: [cancel, asSigner(k, closePositionInstruction(k, position, slip, least)), ...rest], quiet: true, position, whole: least === size, limit: limitOf(market, position, slip) });
    return firstTaken(solana, [
      sale(vault.slip, size, [...pay, ...end]),
      ...[0n, 1n, 2n, 3n, 4n].map(half => sale(vault.slip >> half, 1n, [])), // a sale too big for one transaction, or for the margin: the best part of the book
      ...cancelled,
    ]);
  }
  const loose = await looseIn(k, solana), hand = [opened(k), ...byHand(k, holdings, loose)];
  return firstTaken(solana, [
    { instructions: [cancel, ...pay, ...end] },
    { instructions: [...hand, ...end] },
    ...(quiet ? [{ instructions: pay }] : cancelled),
    { instructions: hand },
    // the signer's first instruction pays a trading fee still owed out of the vault's own USDC: with some there, what is left to send by hand is known only after it
    ...(vault.detached || !loose.usdc ? [] : [{ instructions: [opened(k), asSigner(k, sendInstruction(k.usdc.signer, k.usdc.owner, k.signer, 0n))] }]),
  ]);
}

/** What each of the vault's Phoenix accounts holds. */
async function holdingsOf(k, accounts) {
  const traders = [k.trader, k.parent, k.offset].filter(Boolean);
  return (await accounts(traders)).map((data, i) => ({ trader: traders[i], ...holdingOf(data, k.vault.asset) }));
}
/** What sits in the vault's own two token accounts. */
async function looseIn(k, solana) {
  const [usdc, collateral] = (await solana.accounts([k.usdc.signer, k.usdc.signerCollateral]))
    .map(data => data?.length >= 72 ? new DataView(data.buffer, data.byteOffset).getBigUint64(64, true) : 0n);
  return { usdc, collateral };
}

/** The close and what goes before it. `shown`: a detached vault shows that its Phoenix accounts are empty, so they are brought up to date, and what strangers posted on them goes to the owner. */
async function ending(k, shown) {
  const { vault, market } = k, instructions = [], [record, bump] = await recordOf(vault);
  for (const { trader, posted, entries } of shown) {
    if (entries) instructions.push(refreshInstruction(market, trader));
    for (const { token, amount } of posted) {
      if (amount < 10_000n) continue; // the program lets so little be, as Phoenix keeps it
      const mint = market.tokens[token];
      if (!mint) { instructions.push(asSigner(k, withdrawSolInstruction(k, trader, vault.owner, amount))); continue }
      const to = await tokenAccountOf(vault.owner, mint);
      instructions.push(openAccountInstruction(vault.owner, to, mint), asSigner(k, withdrawTokenInstruction(k, trader, mint, await custodyOf(trader, mint), to, amount)));
    }
  }
  return [...instructions, recordInstruction({ ...k, record, bump }),
    closeInstruction({ ...k, slot: await slotOf(vault.owner, vault.slot), signerCollateral: k.usdc.signerCollateral, traders: shown.map(h => h.trader) })];
}

/**
 * The money moved by the vault's signer alone, where the program's own payout is refused: on a market that Phoenix no longer lists, it
 * always is. All of a trading account's USDC or none: Phoenix refuses it while a position needs any of it.
 */
function byHand(k, holdings, loose) {
  const from = holdings.filter(h => h.usdc > 0n), collateral = from.reduce((sum, h) => sum + h.usdc, loose.collateral);
  return [
    ...from.map(h => asSigner(k, withdrawFundsInstruction(k, h.trader, h.usdc))),
    ...(collateral ? [asSigner(k, toUsdcInstruction(k))] : []),
    asSigner(k, sendInstruction(k.usdc.signer, k.usdc.owner, k.signer, loose.usdc + collateral)),
  ];
}

// ---- the update ----

const errorOf = result => JSON.stringify(result.error ?? null, (_, v) => typeof v === 'bigint' ? String(v) : v);
const ranOut = r => /ComputationalBudgetExceeded|exceeded CUs meter|omputational budget exceeded|ProgramFailedToComplete/.test(errorOf(r) + (r.logs ?? []).join('\n'));
const tooBig = r => ranOut(r) || (r.ok && Math.ceil(r.units * 1.2) + 10_000 > 1_400_000);
// Phoenix refusing an order for the account's margin, or because the market takes no such order for now
const MARGIN = /Custom(\(|":"?)(20481|20482|24581|16385|24580|24601|8449)\b/;
const refused = r => !r.ok && (MARGIN.test(errorOf(r)) || (r.logs ?? []).some(l => /insufficient|margin|InitialMargin|risk|OpenInterestCap/i.test(l)));
const failed = r => !r.ok && (refused(r) || ranOut(r));

/**
 * One update of an exiting vault. While it holds a position: the vault books what traded and closes what is left, as far as
 * the market lets it. Once it is flat with no order resting: the settlement, which pays the owner. `first`: what goes before it.
 *
 * A thin market can make a whole update too big for one transaction, or make Phoenix refuse the close. So each try is
 * simulated, and the next one asks for less: fewer orders and cancels, then no order that adds risk, then only the best part of
 * the book (its price limit halved up to four times), and at last no close at all, only what already traded and the cancels.
 */
export async function update(at, first = []) {
  const { vault, solana } = at, k = await known(at);
  if (vault.position === 0n && vault.orders === 0) {
    const settlement = payoutInstruction({ ...k, helmets: vault.helmets, treasuryUsdc: vault.tradingFee || vault.exitFeeCap ? k.treasuryUsdc : null });
    return firstTaken(solana, [{ instructions: [...first, opened(k), settlement] }]);
  }
  const attempt = async gentler => {
    const instructions = [...first, updateInstruction({ ...k, gentler })];
    return { gentler, instructions, result: await solana.simulate(instructions) };
  };
  let best = await attempt({ noNewRisk: false, orders: 0, cancels: 0, noClose: false });
  for (const [orders, cancels] of [[3, 0], [1, 0], [1, 4], [1, 1]]) {
    if (!tooBig(best.result)) break;
    const next = await attempt({ ...best.gentler, orders, cancels });
    if (!next.result.ok && best.result.ok) break;
    best = next;
  }
  if (refused(best.result)) best = await attempt({ ...best.gentler, noNewRisk: true, orders: 0 });
  for (const orders of [1, 2, 3, 4]) {
    if (!failed(best.result)) break;
    best = await attempt({ ...best.gentler, noNewRisk: true, orders });
  }
  if (failed(best.result)) {
    const last = await attempt({ ...best.gentler, noNewRisk: true, noClose: true, orders: 7 });
    if (last.result.ok) best = last;
  }
  return best;
}
