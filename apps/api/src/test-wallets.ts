/**
 * For tests: everyone signs the confirmations they are asked for, as their wallet would. It knows the keys made with
 * Keypair.random() and whose session each token is. Import it before any key is made.
 */
import { Keypair } from "@stellar/stellar-sdk";
import { sep53Digest } from "./auth.ts";
import { NONCE_HEADER, SIGNATURE_HEADER } from "./confirm.ts";

const keys = new Map<string, Keypair>();
const addressOf = new Map<string, string>();
const random = Keypair.random.bind(Keypair);
Keypair.random = () => {
  const kp = random();
  keys.set(kp.publicKey(), kp);
  return kp;
};

type App = { request: (path: string, init?: RequestInit) => Response | Promise<Response> };

/** What each person was asked to sign, newest last. */
export const signedTexts: string[] = [];

export function withWallets<T extends App>(app: T): T {
  const ask = app.request.bind(app);
  app.request = async (path: string, init?: RequestInit) => {
    const res = await ask(path, init);
    if (String(path).endsWith("/auth/verify") && res.ok) {
      const { token } = (await res.clone().json()) as { token: string };
      addressOf.set(token, (JSON.parse(String(init?.body)) as { address: string }).address);
    }
    if (res.status !== 428) return res;
    const { confirm } = (await res.clone().json()) as { confirm: { nonce: string; message: string } };
    const headers = new Headers(init?.headers);
    const kp = keys.get(addressOf.get(headers.get("authorization")?.slice("Bearer ".length) ?? "") ?? "");
    if (!kp) return res;
    signedTexts.push(confirm.message);
    headers.set(NONCE_HEADER, confirm.nonce);
    headers.set(SIGNATURE_HEADER, kp.sign(sep53Digest(confirm.message)).toString("base64"));
    return ask(path, { ...init, headers });
  };
  return app;
}
