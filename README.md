# ZeroFear vault recovery

A backup page for owners of vaults on [ZeroFear](https://www.zerofear.trade), or Zero Fear Trade, an automated trading app
on Solana. It closes a vault and takes the money out without ZeroFear's website, keeper or servers. The page talks only to
Solana and to your wallet.

**Open it at [zerofear-recovery.vercel.app](https://zerofear-recovery.vercel.app)**, or [run your own copy](#run-your-own-copy).

Use it when the ZeroFear app is not available. While the app works, close your vault there.

## How to use it

You need the wallet that owns the vault, and a little SOL for network fees.

1. **Connect your wallet.** The page finds your vaults on Solana.
2. **Exit.** This cancels the vault's orders and starts closing its position.
3. **Update**, and repeat until the status says "Paid out". Updates close what is left of the position, then send your USDC
   to your wallet. Outside a market's trading hours, a position may close slowly or not at all.
4. **Close vault.** You get back the SOL the vault holds.

The fees you signed for with the vault still apply. A helmet lowers them only if the vault has already counted it.

### If updates keep failing

After the exit, open "If updates keep failing" and choose **Take everything out**. It goes around the updates and ends them
for good. In one transaction it cancels the vault's orders, closes its position at Phoenix, sends you the USDC and closes the
vault: all of that, or nothing.

If the market does not take the whole position at once, it goes in parts. No money leaves Phoenix while a part of the
position is open, because that part needs it. Repeat it until the vault is closed.

Before it closes a position, the page shows the worst price it will take: Phoenix's price, off by at most the slippage you
signed for with the vault. The RPC reports that price, so check that it looks right before you sign.

It also works when Phoenix has taken the vault's market off its list, where updates can no longer pay out.

## Run your own copy

With [Node.js](https://nodejs.org) 20.18 or newer:

```sh
git clone https://github.com/zerofear-trade/zerofear-recovery
cd zerofear-recovery
npm ci --ignore-scripts
npm run build
npm start
```

Then open http://localhost:3000 in a browser that has your wallet.

The build is a folder of plain files, `out/`. Any web host can serve it at the root of a domain, over https. To put it on
Vercel, import this repository there: it needs no settings.

Anyone may run their own copy.

## What keeps you in control

- The vault program is fixed in the code: `FjBVbA3GJ6jBFWcbGrhV8cqfrtz1t2dhWjYbLAqNRp6Z`. A link to the page can name a vault
  (`?vault=…`) and nothing else.
- Every transaction is tried out on Solana before your wallet is asked to sign it. If it would fail, nothing is sent.
- What your wallet hands back is compared with what the page built. A wallet may add its own safety checks or change the
  network fee. With any other change, the transaction is not sent.
- Your money goes only to accounts of the wallet that owns the vault, apart from the vault's own fees.
- The page keeps nothing, and has no analytics.

## Limits

- It needs a Solana RPC. It uses two free public ones, PublicNode and Pocket Network, and you can enter your own under
  Connections.
- It reads vaults of the current version. The few early ones that used a second Phoenix account have all been paid out, and
  can be closed here.
- It signs version 1 transactions. If your wallet refuses them, update it.

## The code

| File | What it holds |
|---|---|
| `lib/vault.js` | The vault's account, its addresses, and the instructions of the vault program |
| `lib/phoenix.js` | Phoenix's accounts, and the instructions a vault's signer can send to Phoenix |
| `lib/steps.js` | The steps: exit, update, close, and the way around the updates |
| `lib/solana.js` | The RPC, trying a transaction out, sending it, and the check of what a wallet signed |
| `lib/wallet.js` | The wallets in the browser |
| `app/page.js` | The page |
