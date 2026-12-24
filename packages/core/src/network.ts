/** Stellar network settings. Testnet is the only supported network for now. */
export interface NetworkConfig {
  name: "testnet";
  rpcUrl: string;
  passphrase: string;
  friendbotUrl: string;
  /** Knows every transaction since the network began; the RPC above only the last 7 days. */
  horizonUrl: string;
  explorerTx: (hash: string) => string;
  explorerContract: (id: string) => string;
}

export const TESTNET: NetworkConfig = {
  name: "testnet",
  rpcUrl: "https://soroban-testnet.stellar.org",
  passphrase: "Test SDF Network ; September 2015",
  friendbotUrl: "https://friendbot.stellar.org",
  horizonUrl: "https://horizon-testnet.stellar.org",
  explorerTx: (hash) => `https://stellar.expert/explorer/testnet/tx/${hash}`,
  explorerContract: (id) => `https://stellar.expert/explorer/testnet/contract/${id}`,
};

/** Fund a testnet account with Friendbot. Idempotent: an already-funded account is fine. */
export async function friendbotFund(address: string, net: NetworkConfig = TESTNET): Promise<void> {
  const res = await fetch(`${net.friendbotUrl}?addr=${encodeURIComponent(address)}`);
  if (res.ok) return;
  const body = await res.text();
  // Friendbot answers 400 "createAccountAlreadyExist" for funded accounts.
  if (res.status === 400 && body.includes("already")) return;
  throw new Error(`friendbot ${res.status}: ${body.slice(0, 200)}`);
}
