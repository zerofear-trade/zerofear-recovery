// The Solana wallets in this browser, found through the Wallet Standard: the two window events every wallet answers.
import { MAINNET } from './solana.js';

/** Calls `found` with the list each time it grows. Returns a function that stops listening. */
export function watchWallets(found) {
  const wallets = [];
  const register = (...added) => {
    for (const w of added) {
      const usable = w.chains?.includes(MAINNET) && w.features?.['standard:connect'] && w.features?.['solana:signTransaction'];
      if (usable && !wallets.some(x => x.name === w.name)) wallets.push(w);
    }
    found([...wallets]);
    return () => {};
  };
  const onRegister = event => { try { event.detail({ register }) } catch { /* a wallet's own error */ } };
  window.addEventListener('wallet-standard:register-wallet', onRegister);
  window.dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: { register } }));
  return () => window.removeEventListener('wallet-standard:register-wallet', onRegister);
}

export async function connectWallet(wallet) {
  const answer = await wallet.features['standard:connect'].connect();
  const accounts = answer?.accounts?.length ? answer.accounts : wallet.accounts;
  const account = accounts.find(a => a.chains?.includes(MAINNET)) ?? accounts.find(a => !a.chains?.length);
  if (!account) throw Error('This wallet has no Solana mainnet account. Switch it to mainnet and connect again.');
  const signer = wallet.features['solana:signTransaction'];
  return {
    name: wallet.name,
    address: account.address,
    signsVersion1: signer.supportedTransactionVersions?.includes(1) ?? false,
    sign: async transaction => (await signer.signTransaction({ account, transaction, chain: MAINNET }))[0].signedTransaction,
  };
}
