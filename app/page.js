'use client';

import { useEffect, useState } from 'react';
import { marketOf } from '../lib/phoenix.js';
import { changesNothing, reasonOf, solanaAt } from '../lib/solana.js';
import * as steps from '../lib/steps.js';
import { readVault, stateOf, vaultsOf } from '../lib/vault.js';
import { connectWallet, watchWallets } from '../lib/wallet.js';

const STATES = {
  open: ['Open', 'The vault is trading.'],
  unfunded: ['Never funded', 'No USDC went into this vault. Close it to get its SOL back.'],
  exiting: ['Exiting', 'Update until this says “Paid out”. Each update closes as much as the market takes.'],
  settled: ['Paid out', 'Your USDC is in your wallet. Close the vault to get its SOL back.'],
  detached: ['Detached', 'Its updates have ended. Take the rest out below, until nothing is left.'],
  emptied: ['Emptied', 'Nothing is left at Phoenix. Close the vault to get its SOL back.'],
  closed: ['No vault here', 'Nothing is at this address. The vault was already closed, or the address is wrong.'],
};
const isAddress = text => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text);
const short = text => `${text.slice(0, 4)}…${text.slice(-4)}`;
const sizeOf = (position, market) => `${Math.abs(Number(position)) / 10 ** market.lotDecimals} ${market.symbol ?? 'lots'}`;
const priceOf = (ticks, market) => Number((Number(ticks * market.tick) * 10 ** market.lotDecimals / 1e6).toPrecision(6));
/** What the owner agrees to before the wallet asks: the worst price of a sale, and that there is no way back. */
const question = (vault, market, { position, whole, limit }) => [
  position && `${position > 0n ? 'Sell' : 'Buy back'} ${whole ? '' : 'up to '}${sizeOf(position, market)} at Phoenix, at $${priceOf(limit, market)} each or better.`,
  !vault.detached && 'This ends the vault’s updates for good.',
].filter(Boolean).join('\n\n');
/** What a step can change, to tell whether one did. */
const standing = vault => [stateOf(vault), vault.position, vault.orders, vault.left.position, vault.left.usdc].join();

export default function Recovery() {
  const [connections, setConnections] = useState({ rpc: '', priority: '10000' });
  const [wallets, setWallets] = useState([]);
  const [wallet, setWallet] = useState(null);
  const [own, setOwn] = useState(null); // the wallet's vaults, once they are read
  const [address, setAddress] = useState('');
  const [found, setFound] = useState(null); // { address, vault, market }, the vault as last read
  const [quiet, setQuiet] = useState(null); // the vault whose orders this page has cancelled itself, for `leave`
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState([]);

  const say = (text, { tone = '', signature = null } = {}) =>
    setLog(lines => [...lines, { time: new Date().toLocaleTimeString([], { hour12: false }), text, tone, signature }]);
  const connection = payer => solanaAt({ rpc: connections.rpc.trim(), payer, priority: Number(connections.priority) || 0 });
  /** Runs one thing at a time, and says what went wrong. */
  const alone = async work => {
    setBusy(true);
    try { await work() } catch (e) { say(e.message, { tone: 'bad' }) }
    setBusy(false);
  };

  async function read(at) {
    const { accounts } = connection();
    const [data] = await accounts([at]);
    const vault = data ? readVault(data) : null;
    if (vault) vault.left = await steps.leftAtPhoenix(vault, accounts);
    if (vault?.detached) vault.position = vault.left.position; // its own books no longer count
    const next = { address: at, vault, market: vault && await marketOf(vault, accounts) };
    setFound(next);
    return next;
  }
  const load = at => alone(async () => {
    setAddress(at);
    setFound(null);
    if (!isAddress(at)) throw Error('That is not a Solana address.');
    await read(at);
  });
  async function find(owner) {
    const vaults = await vaultsOf(owner, connection().accounts);
    setOwn(vaults);
    return vaults;
  }
  const connect = w => alone(async () => {
    const connected = await connectWallet(w);
    setWallet(connected);
    if (!connected.signsVersion1) say(`${w.name} may be too old to sign these transactions. Update it if a step is refused.`, { tone: 'bad' });
    const [first] = await find(connected.address);
    if (first && !address) { setAddress(first); await read(first) }
  });
  const run = name => alone(async () => {
    try {
      const { address: at, vault, market } = await read(found.address), solana = connection(wallet.address);
      if (stateOf(vault) !== stateOf(found.vault)) throw Error('The vault has changed since it was loaded. Check its status, then choose the next step.');
      const step = await steps[name]({ address: at, vault, market, solana, quiet: quiet === at });
      if (!step.result.ok) throw Error(`This would fail right now, so nothing was sent. Try again in a minute, or once the market is open if it keeps trading hours.\n${reasonOf(step.result)}`);
      if (name === 'update' && changesNothing(step.result.logs))
        return say('Nothing to do yet: Phoenix has not filled or released anything new. Try again in a minute, or once the market is open if it keeps trading hours.');
      const asks = name === 'leave' && question(vault, market, step);
      if (asks && !confirm(`${asks}\n\nContinue?`)) return;
      const signature = await solana.send(step.instructions, step.result, wallet, sent => say('Sent. Waiting for Solana…', { signature: sent }));
      if (step.quiet) setQuiet(at);
      const { vault: after } = await read(at);
      if (!after) await find(wallet.address);
      say(!after ? 'Closed. Everything the vault held is in your wallet.'
        : standing(after) === standing(vault) ? 'It went through, but changed nothing. Try again in a minute.'
        : `Done. The status is now “${STATES[stateOf(after)][0]}”.`, { tone: 'good', signature });
    } catch (e) {
      await read(found.address).catch(() => {});
      throw e;
    }
  });

  useEffect(() => watchWallets(setWallets), []);
  useEffect(() => { // a link may name the vault (?vault=…), and nothing else
    const named = new URLSearchParams(location.search).get('vault');
    if (named) load(named);
  }, []);

  const vault = found?.vault, market = found?.market, state = found && stateOf(vault), mine = !!vault && wallet?.address === vault.owner;
  /** A step's button: only the vault's owner can press it, and only in the states it is for. `next`: drawn as the one to press now. */
  const button = (name, label, states, next = true) => {
    const ready = states.includes(state);
    return <button type="button" id={name} className={ready && next ? 'main' : ''} disabled={busy || !mine || !ready} onClick={() => run(name)}>{label}</button>;
  };
  const field = (name, label, props) => <label>{label}
    <input id={name} value={connections[name]} onChange={e => setConnections({ ...connections, [name]: e.target.value })} autoComplete="off" spellCheck={false} {...props} /></label>;

  return <>
    <header><img src="/mark.png" alt="" width="32" height="32" /><b>zerofear</b><span>vault recovery</span></header>
    <main aria-busy={busy}>
      <h1>Close your vault and take your money out</h1>
      <p>This works without ZeroFear’s website or keeper. The page talks only to Solana and to your wallet. Every step is a
        transaction you sign, and costs a small network fee in SOL. The fees you signed for with the vault still apply.</p>

      <section>
        <h2>1. Your wallet</h2>
        {wallet ? <p id="wallet">{wallet.name}: <span className="address">{wallet.address}</span></p>
          : wallets.length ? <><p>Connect the wallet that owns the vault.</p>
            <div className="row">{wallets.map(w => <button key={w.name} type="button" className="main" disabled={busy} onClick={() => connect(w)}>Connect {w.name}</button>)}</div></>
          : <p>No Solana wallet found in this browser. Install one, then reload this page.</p>}
      </section>

      <section>
        <h2>2. Your vault</h2>
        {own?.length > 0 && <div className="row" id="own">{own.map(v => <button key={v} type="button" className="address" aria-pressed={v === found?.address} disabled={busy} onClick={() => load(v)}>{short(v)}</button>)}</div>}
        {own?.length === 0 && <p>This wallet has no vault left to close.</p>}
        {wallet && !own && !busy && <div className="row"><button type="button" className="main" onClick={() => alone(() => find(wallet.address))}>Find my vaults</button></div>}
        <form onSubmit={e => { e.preventDefault(); load(address.trim()) }}>
          <label>{own?.length ? 'Or enter a vault’s address' : 'Vault address'}
            <input id="vault" value={address} onChange={e => setAddress(e.target.value)} autoComplete="off" spellCheck={false} /></label>
          <button id="load" disabled={busy || !address.trim()}>Load vault</button>
        </form>
        {found && <dl id="state">
          <div><dt>Status</dt><dd><b>{STATES[state][0]}</b><br />{STATES[state][1]}{state === 'exiting' && vault.orders > 0 && ' Its open orders can still trade until then.'}</dd></div>
          {vault && <>
            <div><dt>Market</dt><dd>{market.listed ? `${market.symbol} on Phoenix`
              : `${market.symbol ? `${market.symbol}, no` : 'No'} longer listed at Phoenix. Updates cannot pay out there: exit, then take everything out below.`}</dd></div>
            <div><dt>Position</dt><dd>{vault.position ? `${vault.position > 0n ? 'Long' : 'Short'} ${sizeOf(vault.position, market)}` : 'None'}</dd></div>
            {!vault.detached && <div><dt>Open orders</dt><dd>{vault.orders}</dd></div>}
            <div><dt>At Phoenix</dt><dd>{(Number(vault.left.usdc) / 1e6).toFixed(2)} USDC</dd></div>
            <div><dt>Owner</dt><dd className="address">{vault.owner}</dd></div>
          </>}
        </dl>}
        {wallet && vault && !mine && <p id="stranger" className="bad">This wallet does not own the vault. Switch to {short(vault.owner)} and reload this page.</p>}
        <details>
          <summary>Connections</summary>
          {field('rpc', 'Your own Solana RPC (optional)', { placeholder: 'https://' })}
          {field('priority', 'Priority fee, in micro-lamports per compute unit', { inputMode: 'numeric' })}
          <p className="note">Without an RPC of your own, the page uses free public ones.</p>
        </details>
      </section>

      <section>
        <h2>3. Your money</h2>
        <ol>
          <li><div><h3>Exit</h3><p>Cancels the vault’s orders and starts closing its position.</p></div>{button('exit', 'Exit', ['open'])}</li>
          <li><div><h3>Update</h3><p>Closes what is left of the position, then pays your USDC to your wallet. Repeat it until the status says paid out.</p></div>{button('update', 'Update', ['exiting'])}</li>
          <li><div><h3>Close the vault</h3><p>Sends you the SOL the vault holds.</p></div>{button('close', 'Close vault', ['unfunded', 'settled', 'emptied'])}</li>
        </ol>
        <details open={state === 'detached' || market?.listed === false}>
          <summary>If updates keep failing</summary>
          <p>After the exit, this goes around the updates and ends them for good. In one transaction it cancels the vault’s orders, closes its
            position at Phoenix within the price limit you signed for it, sends you the USDC and closes the vault. What the market does not
            take at once goes in parts: repeat it until the vault is closed.</p>
          <div className="row">{button('leave', 'Take everything out', ['exiting', 'detached'], state === 'detached' || market?.listed === false)}</div>
        </details>
      </section>

      {log.length > 0 && <section>
        <h2>Activity</h2>
        <ul id="log" aria-live="polite">{log.map((l, i) => <li key={i} className={l.tone}><time>{l.time}</time><span>{l.text}
          {l.signature && <> <a href={`https://explorer.solana.com/tx/${l.signature}`} target="_blank" rel="noreferrer">{short(l.signature)}</a></>}</span></li>)}</ul>
      </section>}
    </main>
    <footer><a href="https://github.com/zerofear-trade/zerofear-recovery" target="_blank" rel="noreferrer">Source code</a><span>Run your own copy at any time.</span></footer>
  </>;
}
