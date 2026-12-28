// Solana, through a public RPC or one of your own: reading accounts, trying a transaction out, and sending one the wallet signed.
import {
  appendTransactionMessageInstructions, compileTransaction, createTransactionMessage, decompileTransactionMessage, getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder, getTransactionDecoder, pipe, setTransactionMessageComputeUnitLimit, setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash, setTransactionMessageLoadedAccountsDataSizeLimit, setTransactionMessagePriorityFeeLamports,
} from '@solana/kit';
import { PROGRAM } from './vault.js';

// Free ones that take requests from web pages (Solana's own does not). Where the first gives no answer, the next is asked.
const PUBLIC_RPCS = ['https://solana-rpc.publicnode.com', 'https://solana.api.pocket.network'];
export const MAINNET = 'solana:mainnet';

const MOST_UNITS = 1_400_000; // the most compute one transaction may use
const toBytes = base64 => Uint8Array.from(atob(base64), c => c.charCodeAt(0));
const toBase64 = bytes => btoa(Array.from(bytes, b => String.fromCharCode(b)).join(''));
const print = x => JSON.stringify(x, (_, v) => typeof v === 'bigint' ? String(v) : v);
const wait = ms => new Promise(done => setTimeout(done, ms));
let landed = 0; // the last slot in which a transaction of this page landed: nothing read after it may be older

/** `rpc`: your own RPC's address, or none for the public ones. `payer`: the owner's address. `priority`: a fee in millionths of a lamport for each unit of compute. */
export function solanaAt({ rpc, payer, priority = 0 }) {
  const call = async (method, params) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
    for (let round = 0; ; round++) {
      let refusal = 'gave no answer', behind = false;
      for (const url of rpc ? [rpc] : PUBLIC_RPCS) {
        const answer = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(20_000) })
          .then(r => r.json()).catch(() => ({}));
        if (answer.result !== undefined) return answer.result;
        if (answer.error) refusal = `refused ${method}: ${answer.error.message ?? answer.error}`;
        if (answer.error?.code === -32016) behind = true; // it has not reached `minContextSlot` yet
      }
      if (!behind || round === 15) throw Error(`The Solana RPC ${refusal}. Try again in a minute, or use another RPC under Connections.`);
      await wait(1_000);
    }
  };
  const fresh = () => ({ commitment: 'confirmed', ...(landed && { minContextSlot: landed }) });
  /** The data of these accounts, null for one that does not exist. `slice`: only that part of each, { offset, length }. */
  const accounts = async (addresses, slice) =>
    (await call('getMultipleAccounts', [addresses, { encoding: 'base64', ...fresh(), ...(slice && { dataSlice: slice }) }])).value.map(a => a && toBytes(a.data[0]));

  // The vault's instructions name more accounts than the older transaction formats hold, so these are version 1.
  const build = async (instructions, units) => {
    const { blockhash, lastValidBlockHeight } = (await call('getLatestBlockhash', [{ commitment: 'confirmed' }])).value;
    const fee = BigInt(Math.max(0, Math.round(priority))) * BigInt(units) / 1_000_000n;
    const transaction = compileTransaction(pipe(
      createTransactionMessage({ version: 1 }),
      m => setTransactionMessageFeePayer(payer, m),
      m => setTransactionMessageLifetimeUsingBlockhash({ blockhash, lastValidBlockHeight: BigInt(lastValidBlockHeight) }, m),
      m => appendTransactionMessageInstructions(instructions, m),
      m => setTransactionMessageComputeUnitLimit(units, m),
      m => setTransactionMessageLoadedAccountsDataSizeLimit(64 * 1024 * 1024, m),
      m => fee > 0n ? setTransactionMessagePriorityFeeLamports(fee, m) : m,
    ));
    return { wire: getBase64EncodedWireTransaction(transaction), lastValidBlockHeight };
  };

  /** What the chain would do with these instructions, before anyone signs them. */
  const simulate = async instructions => {
    const { wire } = await build(instructions, MOST_UNITS);
    const { err, logs, unitsConsumed } = (await call('simulateTransaction', [wire, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, ...fresh() }])).value;
    return { ok: !err, error: err, logs: logs ?? [], units: Number(unitsConsumed ?? 0) };
  };

  /**
   * Has the wallet sign, checks that what came back is what was built, and sends it until it lands or can no longer land
   * (about half a minute). Returns its signature.
   */
  const send = async (instructions, result, wallet, sent = () => {}) => {
    const units = result.units ? Math.min(MOST_UNITS, Math.ceil(result.units * 1.2) + 10_000) : MOST_UNITS;
    const { wire, lastValidBlockHeight } = await build(instructions, units);
    const signed = toBase64(await wallet.sign(toBytes(wire)));
    if (signed !== wire && !sameTransaction(wire, signed)) throw Error('Your wallet changed the transaction, so it was not sent.');
    const post = () => call('sendTransaction', [signed, { encoding: 'base64', skipPreflight: true, maxRetries: 0 }]);
    const signature = await post();
    sent(signature);
    for (let round = 0, late = 0; round < 60; round++) { // two minutes at most; an answer the RPC misses is asked for again
      const status = (await call('getSignatureStatuses', [[signature]]).catch(() => null))?.value[0];
      if (status?.err) throw Error(`The chain refused it: ${print(status.err)}`);
      if (['confirmed', 'finalized'].includes(status?.confirmationStatus)) { landed = Math.max(landed, Number(status.slot) || 0); return signature }
      if (late > 1) throw Error('It expired before it landed, so nothing changed. Try again.');
      if (Number(await call('getBlockHeight', [{ commitment: 'confirmed' }]).catch(() => 0)) > Number(lastValidBlockHeight)) late++;
      await wait(2_000);
      await post().catch(() => {});
    }
    throw Error('The Solana RPC does not say whether it landed. Load the vault again to see.');
  };
  return { accounts, simulate, send };
}

export const reasonOf = result => [print(result.error), ...result.logs.slice(-3)].join('\n');

// ---- what a wallet may change ----

const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';
const LIGHTHOUSE = 'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95'; // checks some wallets add; they move nothing
/** Whether a signed transaction does exactly what the built one does. A wallet may add its own safety checks and set the fee. */
function sameTransaction(built, signed) {
  try {
    const [a, b] = [built, signed].map(wire => {
      const compiled = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(toBytes(wire)).messageBytes);
      const message = decompileTransactionMessage(compiled);
      return print([message.version, message.lifetimeConstraint?.blockhash,
        compiled.staticAccounts.slice(0, compiled.header.numSignerAccounts), // who signs, the payer first
        message.instructions.filter(i => ![COMPUTE_BUDGET, LIGHTHOUSE].includes(i.programAddress))
          .map(i => [i.programAddress, [...(i.data ?? [])], (i.accounts ?? []).map(k => [k.address, k.role >> 1])])]);
    });
    return a === b;
  } catch { return false }
}

// ---- what a simulated update would change ----

const SYNC = 8, GAS = 14, PLACE = 6, WITHDRAW = 5; // the vault's own events, by their number
/** Whether an update would change nothing yet: no fill, no order, no payout. Sending it would only cost its fee. */
export function changesNothing(logs) {
  if (logs.includes('Log truncated')) return false; // Solana cuts a long log: the rest is not known
  const running = [], events = [];
  for (const line of logs) { // only what the vault program itself logged counts
    const program = /^Program (\w+) (invoke \[|success$|failed)/.exec(line);
    if (program) { if (program[2] === 'invoke [') running.push(program[1]); else running.pop() }
    else if (line.startsWith('Program data: ') && running.at(-1) === PROGRAM) {
      const [name, kind, , payload] = line.slice(14).split(' ');
      if (atob(name) === 'zf' && payload) events.push([toBytes(kind)[0], toBytes(payload)]);
    }
  }
  const none = (payload, ...at) => at.every(o => new DataView(payload.buffer).getBigUint64(o, true) === 0n);
  return events.every(([kind, payload]) => kind === SYNC || kind === GAS
    || (kind === PLACE && none(payload, 11, 35)) // nothing placed, nothing filled
    || (kind === WITHDRAW && none(payload, 0, 8))); // nothing asked of Phoenix, nothing paid
}
