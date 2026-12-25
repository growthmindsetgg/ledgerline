/**
 * App session: which person is active on this device, their API session,
 * the open workspace, and their confidential wallet for it (keys derived in
 * this browser from their Stellar key; proofs made in this tab).
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ConfidentialWallet, LocalStorageStore, confidentialKeysFromRoot, signerRootMessage, type Deployments, type KeyPair, type WorkspaceContracts } from "@ledgerline/core";
import { api, ApiError, eventArchive, serverAway, setSessionToken } from "./api";
import { forgetKeys, recallKeys, rememberKeys } from "./key-vault";
import { sameData, useLivePulse } from "./live";
import { activeKey, identitySigner, listIdentities, loadToken, saveToken, setActiveKey, signMessage, signMessageRaw, type Identity } from "./identity";
import { browserProvers } from "./prover";
import { companySponsor, feesCovered } from "./sponsor";

export type Role = "owner" | "manager" | "employee" | "auditor";

export interface Membership {
  workspace_id: string;
  role: Role;
  status: "active" | "offboarding";
  onchain_status: "pending" | "allowlisted" | "registered" | "removed";
  name: string;
}

export interface WorkspaceInfo {
  id: string;
  name: string;
  contracts: WorkspaceContracts;
  fromLedger: number;
  ownerAddress: string;
  agent: string;
  payrollOperator: string;
  expenseOperator: string;
  operatorsStatus: string;
  /** The SealedPay contract that pays what a person approved, once the owner has set it up. `payroll`: it can take pay runs too (earlier ones can't). */
  sealed: { contract: string; status: "pending" | "ready"; payroll: boolean } | null;
  nextPayrollAt: string | null;
  payrollAuto: boolean;
  me: { role: Role; status: Membership["status"]; onchain_status: Membership["onchain_status"]; user_id: string; wallet_approved?: boolean };
  deployments: Deployments;
}

interface SessionValue {
  identity: Identity | null;
  user: { id: string; display_name: string; stellar_address: string } | null;
  memberships: Membership[];
  workspace: WorkspaceInfo | null;
  wallet: ConfidentialWallet | null;
  /** A connected-wallet person whose confidential keys need one wallet signature for this workspace. */
  walletLocked: boolean;
  unlockWallet: () => Promise<void>;
  ready: boolean;
  /**
   * A person is being opened, so "no company" isn't known yet; "wallet" while their wallet waits for a
   * signature. Pages show a placeholder, never the one for people without a company.
   */
  opening: false | "loading" | "wallet";
  /** Set when the start-up load failed; `unreachable` means no answer or a server error (not a refusal). */
  loadError: { message: string; unreachable: boolean } | null;
  /**
   * Switch the active person; resolves with their memberships (empty when signing out). Opens `company` if
   * they are in it, else the one they last had open. To land on a page of theirs, go to it right after
   * calling this, not once it's done: the page that's open may be closed to them.
   */
  switchIdentity: (pk: string | null, company?: string) => Promise<Membership[]>;
  openWorkspace: (id: string | null) => Promise<void>;
  refresh: () => Promise<void>;
}

const Ctx = createContext<SessionValue | null>(null);
const WS_KEY = (pk: string) => `ledgerline:ws:${pk}`;

/** Load once more, twice, when the server didn't answer: one dropped request must not look like "no company". */
async function sturdy<T>(load: () => Promise<T>): Promise<T> {
  for (const wait of [400, 1500]) {
    try {
      return await load();
    } catch (e) {
      // Anything else, such as a declined wallet signature, must not be asked for again by itself.
      if (!serverAway(e)) throw e;
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  return load();
}

// One sign-in per person at a time: React's dev double-mount and quick switches would otherwise race.
const inFlight = new Map<string, Promise<string>>();
function signIn(id: Identity): Promise<string> {
  let p = inFlight.get(id.publicKey);
  if (!p) {
    p = signInOnce(id).finally(() => inFlight.delete(id.publicKey));
    inFlight.set(id.publicKey, p);
  }
  return p;
}

async function signInOnce(id: Identity): Promise<string> {
  const ch = await api<{ message: string; nonce: string }>("/api/auth/challenge", { body: { address: id.publicKey } });
  const signature = await signMessage(id, ch.message);
  let lost = false;
  const verify = () =>
    api<{ token: string }>("/api/auth/verify", { body: { address: id.publicKey, signature, displayName: id.name, nonce: ch.nonce } }).catch((e) => {
      lost ||= serverAway(e);
      throw e;
    });
  try {
    const { token } = await sturdy(verify); // the same signature again: a wallet shows a prompt for each one
    saveToken(id.publicKey, token);
    return token;
  } catch (e) {
    if (!lost) throw e;
    // The signature may be used up. Signing in from the start is silent for a demo person; a wallet's owner has to ask for it.
    throw id.kind === "wallet"
      ? new Error("You signed in, but Ledgerline didn't answer. Try again.")
      : new ApiError("Couldn't reach Ledgerline. Check your connection and try again.", 0);
  }
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [user, setUser] = useState<SessionValue["user"]>(null);
  const [memberships, setMemberships] = useState<Membership[]>([]);
  const [workspace, setWorkspace] = useState<WorkspaceInfo | null>(null);
  const [ready, setReady] = useState(false);
  const [opening, setOpening] = useState<SessionValue["opening"]>(false);
  const [loadError, setLoadError] = useState<SessionValue["loadError"]>(null);
  // Read the active person through a ref so callbacks captured before a switch never act as the previous person.
  const identityRef = useRef<Identity | null>(null);
  const workspaceRef = useRef<WorkspaceInfo | null>(null);
  workspaceRef.current = workspace;

  // Confidential keys of wallet users, per account and token. Kept for this tab across a reload (key-vault.ts).
  const walletKeys = useRef(new Map<string, KeyPair>());
  const [unlocked, setUnlocked] = useState(0);

  /** Open a loaded workspace, with the keys this tab already has for it, so nothing asks for them again. */
  const showWorkspace = useCallback(async (id: Identity, info: WorkspaceInfo) => {
    const name = `${id.publicKey}:${info.contracts.token}`;
    if (id.kind === "wallet" && !walletKeys.current.has(name)) {
      const keys = await recallKeys(id.publicKey, info.contracts.token);
      if (keys) walletKeys.current.set(name, keys);
    }
    if (identityRef.current?.publicKey !== id.publicKey) return; // switched person meanwhile
    localStorage.setItem(WS_KEY(id.publicKey), info.id);
    workspaceRef.current = info;
    setWorkspace(info);
  }, []);

  const loadMe = useCallback(async (id: Identity): Promise<Membership[]> => {
    // Signing in can wait on a wallet prompt. If another person was chosen meanwhile, this one changes nothing.
    const left = () => identityRef.current?.publicKey !== id.publicKey;
    const load = async (token: string): Promise<Membership[]> => {
      if (left()) return [];
      setSessionToken(token);
      const me = await api<{ user: SessionValue["user"]; memberships: Membership[] }>("/api/me");
      if (left()) return [];
      setUser(me.user);
      setMemberships(me.memberships);
      return me.memberships;
    };
    const saved = loadToken(id.publicKey);
    try {
      if (saved) return await load(saved);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 401)) throw e;
    }
    // No session yet, or it has ended. Signed in once: a wallet asks for every signature.
    if (id.kind === "wallet") setOpening((now) => now && "wallet");
    const token = await signIn(id);
    if (!left()) setOpening((now) => now && "loading");
    return load(token);
  }, []);

  const openWorkspace = useCallback(
    async (wsId: string | null) => {
      const identity = identityRef.current;
      if (!identity) return;
      if (!wsId) {
        localStorage.removeItem(WS_KEY(identity.publicKey));
        workspaceRef.current = null;
        setWorkspace(null);
        return;
      }
      await showWorkspace(identity, await api<WorkspaceInfo>(`/api/workspaces/${wsId}`));
    },
    [showWorkspace],
  );

  const switchIdentity = useCallback(
    async (pk: string | null, company?: string): Promise<Membership[]> => {
      setLoadError(null);
      setActiveKey(pk);
      workspaceRef.current = null;
      setWorkspace(null);
      setUser(null);
      setMemberships([]);
      setSessionToken(null);
      const id = pk ? (listIdentities().find((i) => i.publicKey === pk) ?? null) : null;
      identityRef.current = id;
      setIdentity(id);
      setOpening(id ? "loading" : false);
      if (!id) {
        // Signed out: nothing of theirs stays unlocked in this tab.
        walletKeys.current.clear();
        forgetKeys();
        return [];
      }
      let ms: Membership[];
      try {
        ms = await sturdy(() => loadMe(id));
        const theirs = (ws?: string | null) => ms.find((m) => m.workspace_id === ws)?.workspace_id;
        const target = theirs(company) ?? theirs(localStorage.getItem(WS_KEY(id.publicKey))) ?? ms[0]?.workspace_id;
        // Inside the try: a company that couldn't be loaded is an error to retry, not "you have no company yet".
        if (target) await showWorkspace(id, await sturdy(() => api<WorkspaceInfo>(`/api/workspaces/${target}`)));
      } catch (e) {
        if (identityRef.current?.publicKey !== id.publicKey) return []; // switched person meanwhile
        setLoadError({ message: e instanceof Error ? e.message : String(e), unreachable: serverAway(e) });
        throw e;
      } finally {
        // Another switch may have begun meanwhile, even to the same person: that one ends it.
        if (identityRef.current === id) setOpening(false);
      }
      return ms;
    },
    [loadMe, showWorkspace],
  );

  const refresh = useCallback(async () => {
    const identity = identityRef.current;
    if (!identity) return;
    await loadMe(identity);
    const ws = workspaceRef.current;
    if (ws) {
      const info = await api<WorkspaceInfo>(`/api/workspaces/${ws.id}`);
      workspaceRef.current = info;
      setWorkspace(info);
    }
  }, [loadMe]);

  /**
   * Background refresh of the person's companies and the open one (live.ts). Never signs in again, so it
   * can't open a wallet prompt on its own, and it only updates state that changed.
   */
  const refreshQuietly = useCallback(async () => {
    const id = identityRef.current;
    const ws = workspaceRef.current;
    if (!id) return;
    const still = () => identityRef.current?.publicKey === id.publicKey && workspaceRef.current?.id === ws?.id;
    try {
      const me = await api<{ user: SessionValue["user"]; memberships: Membership[] }>("/api/me");
      if (!still()) return;
      setUser((u) => (sameData(u, me.user) ? u : me.user));
      setMemberships((m) => (sameData(m, me.memberships) ? m : me.memberships));
      if (!ws) return;
      const info = await api<WorkspaceInfo>(`/api/workspaces/${ws.id}`);
      if (!still() || sameData(workspaceRef.current, info)) return;
      workspaceRef.current = info;
      setWorkspace(info);
    } catch {
      /* the next one tries again; what is on screen stays */
    }
  }, []);
  useLivePulse(identity && workspace ? workspace.id : null, () => void refreshQuietly());

  useEffect(() => {
    switchIdentity(activeKey())
      .catch((e) => console.error(e))
      .finally(() => setReady(true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const wallet = useMemo(() => {
    if (!identity || !workspace) return null;
    const common = {
      workspace: workspace.contracts,
      deployments: workspace.deployments,
      provers: browserProvers,
      fromLedger: workspace.fromLedger,
      archive: eventArchive,
      store: new LocalStorageStore(`ledgerline:state:${workspace.contracts.token}:`),
      sponsor: feesCovered(workspace.me.role) ? companySponsor(workspace.id) : undefined,
    };
    if (identity.kind === "demo") return new ConfidentialWallet({ ...common, secret: identity.secret });
    const keys = walletKeys.current.get(`${identity.publicKey}:${workspace.contracts.token}`);
    return keys ? new ConfidentialWallet({ ...common, signer: identitySigner(identity), keys }) : null;
  }, [identity, workspace?.id, workspace?.contracts.token, workspace?.me.role, unlocked]); // eslint-disable-line react-hooks/exhaustive-deps

  const walletLocked = !!identity && identity.kind === "wallet" && !!workspace && !wallet;

  /**
   * Derive a wallet user's confidential keys from one SEP-53 signature (the
   * SDK's signer root). Registration binds the keys on chain once, so before
   * that the wallet must sign twice identically; after it, the derived key must
   * match the registered one.
   */
  const unlockWallet = useCallback(async () => {
    const id = identityRef.current;
    const ws = workspaceRef.current;
    if (!id || id.kind !== "wallet" || !ws) return;
    const token = ws.contracts.token;
    const message = signerRootMessage(token, id.publicKey);
    const root = await signMessageRaw(id, message);
    const keys = confidentialKeysFromRoot(root, token, id.publicKey);
    const probe = new ConfidentialWallet({
      workspace: ws.contracts,
      deployments: ws.deployments,
      provers: browserProvers,
      fromLedger: ws.fromLedger,
      signer: identitySigner(id),
      keys,
    });
    const onChain = await probe.client.confidentialBalance(id.publicKey);
    if (onChain) {
      if (!onChain.spendingKey.equals(keys.Y))
        throw new Error("The keys from this wallet don't match the ones registered for this account. Use the same wallet and account you registered with.");
    } else {
      const again = await signMessageRaw(id, message);
      if (!Buffer.from(again).equals(Buffer.from(root)))
        throw new Error("This wallet signed the same message in two different ways, so it can't keep private amounts safely. Use Freighter or a demo account.");
    }
    if (identityRef.current?.publicKey !== id.publicKey || workspaceRef.current?.id !== ws.id) return;
    walletKeys.current.set(`${id.publicKey}:${token}`, keys);
    await rememberKeys(id.publicKey, token, keys);
    setUnlocked((n) => n + 1);
  }, []);

  return (
    <Ctx.Provider value={{ identity, user, memberships, workspace, wallet, walletLocked, unlockWallet, ready, opening, loadError, switchIdentity, openWorkspace, refresh }}>
      {children}
    </Ctx.Provider>
  );
}

export function useSession(): SessionValue {
  const v = useContext(Ctx);
  if (!v) throw new Error("useSession outside SessionProvider");
  return v;
}

export const can = (ws: WorkspaceInfo | null, ...roles: Role[]) => !!ws && roles.includes(ws.me.role);

/**
 * Every person saved on this device with their companies and roles, for the Business/Employee
 * switcher. Uses only sessions already saved here: nobody is asked to sign anything, and a person
 * whose session has expired is listed without companies (null) until they are switched to.
 */
export async function deviceMemberships(): Promise<{ identity: Identity; memberships: Membership[] | null }[]> {
  return Promise.all(
    listIdentities().map(async (identity) => {
      const token = loadToken(identity.publicKey);
      if (!token) return { identity, memberships: null };
      try {
        const res = await fetch("/api/me", { headers: { authorization: `Bearer ${token}` } });
        if (!res.ok) return { identity, memberships: null };
        const me = (await res.json()) as { memberships: Membership[] };
        return { identity, memberships: me.memberships };
      } catch {
        return { identity, memberships: null };
      }
    }),
  );
}
