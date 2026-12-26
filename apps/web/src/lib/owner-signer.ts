/** Who signs the owner's transactions: the owner alone, or the owner and then a second person (lib/co-sign.ts). */
import { coSignedSigner, type Signer } from "@ledgerline/core";
import { api } from "./api";
import { askSecondPerson } from "./co-sign";
import { identitySigner, type Identity } from "./identity";

export function ownerSigner(id: Identity, ws: string, two: boolean): Signer {
  const own = identitySigner(id);
  return two ? coSignedSigner(own, (payload) => askSecondPerson(ws, { kind: "transaction", payload }, api)) : own;
}
