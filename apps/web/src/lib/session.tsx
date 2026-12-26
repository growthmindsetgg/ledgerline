/**
 * App session: which person is active on this device, their API session,
 * the open workspace, and their confidential wallet for it (keys derived in
 * this browser from their Stellar key; proofs made in this tab).
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ConfidentialWallet, LocalStorageStore, confidentialKeysFromRoot, deriveConfidentialKeys, signerRootMessage, type Deployments, type KeyPair, type WorkspaceContracts } from "@ledgerline/core";
import { api, ApiError, eventArchive, getSessionToken, setConfirmSigner, setSessionToken } from "./api";
import { forgetKeys, recallKeys, rememberKeys } from "./key-vault";
import { reloadPages, sameData, useLivePulse } from "./live";
import { activeKey, identitySigner, listIdentities, loadToken, saveToken, setActiveKey, signMessage, signMessageRaw, type Identity } from "./identity";
import { ownerSigner } from "./owner-signer";
import { browserProvers } from "./prover";
import { companyToOpen, loadErrorKind, sturdy, WalletSignError, type LoadErrorKind } from "./session-rules";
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
  /** The owner's time zone when the payday was saved. Older companies have none. */
  paydayZone?: string | null;
  payrollAuto: boolean;
  me: { role: Role; status: Membership["status"]; onchain_status: Membership["onchain_status"]; user_id: string; wallet_approved?: boolean; awaiting_owner?: number };
  /** For the owner: something on Stellar changed who controls the company. */
  ownershipAlert?: string | null;
  /** For the owner: who has to sign with them (components/two-person.tsx). Empty: they sign alone. */
  cosigners?: string[];
  /** Whether this person signs with the owner. */
  coSigns?: boolean;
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
  /** Another person (or the first one) is being loaded: nobody's company is open yet, which doesn't mean they have none. */
  switching: boolean;
  /** `openWorkspace` is still loading a company. */
  opening: boolean;
  /**
   * Set when loading a person failed, with whose side it failed on. `recovers`: the server didn't answer and loading
   * again asks nothing of them, so the app may do it by itself.
   */
  loadError: { kind: LoadErrorKind; message: string; recovers: boolean } | null;
  /** A wallet person is being opened and their wallet has a sign-in to confirm. */
  confirming: boolean;
  /** The session ran out while the app was open, and only the person can start a new one (`signInAgain`). */
  ended: boolean;
  signInAgain: () => Promise<void>;
  /** The company they had open here and are no longer in, by name ("" when the name isn't known). */
  closedCompany: string | null;
  /** Switch the active person; resolves with their memberships (empty when signing out). `quiet`: nobody asked for it, so no wallet prompt. */
  switchIdentity: (pk: string | null, quiet?: boolean) => Promise<Membership[]>;
  /** Resolves to false when another person or company was chosen before this one was open. */
  openWorkspace: (id: string) => Promise<boolean>;
  refresh: () => Promise<void>;
}

const Ctx = createContext<SessionValue | null>(null);
const WS_KEY = (pk: string) => `ledgerline:ws:${pk}`;
const WS_NAME = (pk: string) => `ledgerline:ws-name:${pk}`;
const rememberCompany = (pk: string, ws: WorkspaceInfo) => {
  localStorage.setItem(WS_KEY(pk), ws.id);
  localStorage.setItem(WS_NAME(pk), ws.name);
};
const expired = (e: unknown) => e instanceof ApiError && e.status === 401;

// One sign-in per person at a time: React's dev double-mount and quick switches would otherwise race.
const inFlight = new Map<string, Promise<string>>();
function signIn(id: Identity): Promise<string> {
  let p = inFlight.get(id.publicKey);
  if (!p) {
    p = signInOnce(id)
      .catch((e: unknown) => {
        // A lost answer uses up the challenge. A key kept in this browser can sign a new one; a wallet isn't asked twice.
        if (id.kind === "demo" && expired(e)) return signInOnce(id);
        throw e;
      })
      .finally(() => inFlight.delete(id.publicKey));
    inFlight.set(id.publicKey, p);
  }
  return p;
}

async function signInOnce(id: Identity): Promise<string> {
  const ch = await sturdy(() => api<{ message: string; nonce: string }>("/api/auth/challenge", { body: { address: id.publicKey } }));
  // Outside the retries: a wallet that was declined must not be asked again by itself.
  const signature = await signMessage(id, ch.message).catch((e: unknown) => {
    throw id.kind === "wallet" ? new WalletSignError(e instanceof Error ? e.message : String(e)) : e;
  });
  const { token } = await sturdy(() =>
    api<{ token: string }>("/api/auth/verify", { body: { address: id.publicKey, signature, displayName: id.name, nonce: ch.nonce } }),
  );
  saveToken(id.publicKey, token);
  return token;
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [user, setUser] = useState<SessionValue["user"]>(null);
  const [memberships, setMemberships] = useState<Membership[]>([]);
  const [workspace, setWorkspace] = useState<WorkspaceInfo | null>(null);
  const [ready, setReady] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [opening, setOpening] = useState(false);
  const [loadError, setLoadError] = useState<SessionValue["loadError"]>(null);
  const [confirming, setConfirming] = useState(false);
  const [ended, setEnded] = useState(false);
  const [closedCompany, setClosedCompany] = useState<string | null>(null);
  // Read the active person through a ref so callbacks captured before a switch never act as the previous person.
  const identityRef = useRef<Identity | null>(null);
  const workspaceRef = useRef<WorkspaceInfo | null>(null);
  workspaceRef.current = workspace;
  useEffect(() => {
    setConfirmSigner((message) => {
      const id = identityRef.current;
      return id ? signMessage(id, message) : Promise.reject(new Error("Sign in again to confirm this."));
    });
    return () => setConfirmSigner(null);
  }, []);
  // Count the choices of person and of company. An answer that belongs to an earlier choice changes nothing.
  const personChoice = useRef(0);
  const companyChoice = useRef(0);
  // True until the person being loaded has a company open, or turns out to have none.
  const loadingPerson = useRef(false);

  // Confidential keys of wallet users, per account and token. Kept for this tab across a reload (key-vault.ts).
  const walletKeys = useRef(new Map<string, KeyPair>());
  const [unlocked, setUnlocked] = useState(0);

  /** Open a loaded workspace, with the keys this tab already has for it, so nothing asks for them again. */
  const showWorkspace = useCallback(async (id: Identity, info: WorkspaceInfo, choice: number) => {
    const name = `${id.publicKey}:${info.contracts.token}`;
    if (id.kind === "wallet" && !walletKeys.current.has(name)) {
      const keys = await recallKeys(id.publicKey, info.contracts.token);
      if (keys) walletKeys.current.set(name, keys);
    }
    if (companyChoice.current !== choice) return; // another person or company was chosen meanwhile
    rememberCompany(id.publicKey, info);
    workspaceRef.current = info;
    setWorkspace(info);
  }, []);

  /** Who the session belongs to and the companies they are in; only what changed is updated. */
  const readMe = useCallback(async (still: () => boolean): Promise<Membership[]> => {
    const me = await api<{ user: SessionValue["user"]; memberships: Membership[] }>("/api/me");
    if (still()) {
      setUser((u) => (sameData(u, me.user) ? u : me.user));
      setMemberships((m) => (sameData(m, me.memberships) ? m : me.memberships));
      setEnded(false);
    }
    return me.memberships;
  }, []);

  const loadMe = useCallback(
    async (id: Identity, still: () => boolean, asked: () => void, quiet: boolean): Promise<Membership[]> => {
      const load = async (token: string): Promise<Membership[]> => {
        // Signing in can wait on a wallet prompt. If another person was chosen meanwhile, this one changes nothing.
        if (!still()) return [];
        setSessionToken(token);
        return sturdy(() => readMe(still));
      };
      const saved = loadToken(id.publicKey);
      if (saved) {
        try {
          return await load(saved);
        } catch (e) {
          if (!expired(e) || !still()) throw e;
        }
      }
      const wallet = id.kind === "wallet";
      if (wallet) {
        if (quiet) throw new WalletSignError("Your sign-in has run out.");
        asked();
        setConfirming(true);
      }
      return load(await signIn(id).finally(() => wallet && still() && setConfirming(false)));
    },
    [readMe],
  );

  const openWorkspace = useCallback(
    async (wsId: string): Promise<boolean> => {
      const id = identityRef.current;
      if (!id) return false;
      const choice = ++companyChoice.current;
      const last = () => companyChoice.current === choice;
      setOpening(true);
      try {
        // Choosing the company on screen only drops the one that was still loading.
        if (workspaceRef.current?.id !== wsId) await showWorkspace(id, await api<WorkspaceInfo>(`/api/workspaces/${wsId}`), choice);
        if (last()) setClosedCompany(null);
        return last();
      } catch (e) {
        if (!last()) return false;
        // Chosen while the person was still loading, so there is no company to fall back on: an error to retry, not "you have no company yet".
        const kind = loadErrorKind(e);
        if (loadingPerson.current) setLoadError({ kind, message: e instanceof Error ? e.message : String(e), recovers: kind === "unreachable" });
        throw e;
      } finally {
        if (last()) {
          setOpening(false);
          loadingPerson.current = false;
          setSwitching(false);
        }
      }
    },
    [showWorkspace],
  );

  const switchIdentity = useCallback(
    async (pk: string | null, quiet = false): Promise<Membership[]> => {
      const person = ++personChoice.current;
      const choice = ++companyChoice.current;
      const still = () => personChoice.current === person;
      setLoadError(null);
      setConfirming(false);
      setEnded(false);
      setClosedCompany(null);
      setActiveKey(pk);
      workspaceRef.current = null;
      setWorkspace(null);
      setUser(null);
      setMemberships([]);
      setSessionToken(null);
      const id = pk ? (listIdentities().find((i) => i.publicKey === pk) ?? null) : null;
      identityRef.current = id;
      setIdentity(id);
      loadingPerson.current = !!id;
      setSwitching(!!id);
      setOpening(false);
      if (!id) {
        // Signed out: nothing of theirs stays unlocked in this tab.
        walletKeys.current.clear();
        forgetKeys();
        return [];
      }
      let asked = false;
      try {
        const ms = await loadMe(id, still, () => (asked = true), quiet);
        if (!still()) return [];
        const { open, closed } = companyToOpen(ms, localStorage.getItem(WS_KEY(id.publicKey)));
        const closedName = localStorage.getItem(WS_NAME(id.publicKey)) ?? "";
        // Inside the try: a company that couldn't be loaded is an error to retry, not "you have no company yet".
        if (open)
          await sturdy(() => api<WorkspaceInfo>(`/api/workspaces/${open}`))
            .then((info) => showWorkspace(id, info, choice))
            .catch((e: unknown) => {
              if (companyChoice.current === choice) throw e; // otherwise they chose another company, which reports for itself
            });
        if (!still()) return [];
        if (closed && companyChoice.current === choice) setClosedCompany(closedName);
        return ms;
      } catch (e) {
        if (!still()) return []; // switched person meanwhile
        const kind = loadErrorKind(e);
        // Once their wallet has been asked, loading again could ask it again: that is for them to start.
        setLoadError({ kind, message: e instanceof Error ? e.message : String(e), recovers: kind === "unreachable" && !asked });
        throw e;
      } finally {
        // If they chose another company meanwhile, the page waits for that one.
        if (companyChoice.current === choice) {
          loadingPerson.current = false;
          setSwitching(false);
        }
      }
    },
    [loadMe, showWorkspace],
  );

  /**
   * Load the person's companies and the open one again; also runs in the background (live.ts). It never opens a
   * wallet prompt: when the session has ended, a demo account signs in again with the key in this browser, and
   * a wallet account gets `ended`, so the app can offer to sign in.
   */
  const refresh = useCallback(async (): Promise<void> => {
    const id = identityRef.current;
    const used = getSessionToken();
    if (!id || !used) return; // nobody here, or still signing in, which loads all of this itself
    const person = personChoice.current;
    const still = () => personChoice.current === person;
    const load = async () => {
      const ms = await readMe(still);
      const ws = workspaceRef.current;
      const choice = companyChoice.current;
      if (!still() || !ws) return;
      const same = () => companyChoice.current === choice && workspaceRef.current?.id === ws.id;
      try {
        const info = await api<WorkspaceInfo>(`/api/workspaces/${ws.id}`);
        if (!same() || sameData(workspaceRef.current, info)) return;
        workspaceRef.current = info;
        setWorkspace(info);
      } catch (e) {
        if (!same()) return;
        const out = e instanceof ApiError && e.status === 403 && !ms.some((m) => m.workspace_id === ws.id);
        if (!out) throw e;
        // Their account there was closed: leave it, say so and open the next one. Another tab may have saved a different company since.
        rememberCompany(id.publicKey, ws);
        await switchIdentity(id.publicKey);
      }
    };
    try {
      await load();
    } catch (e) {
      if (!expired(e) || !still()) throw e;
      const saved = loadToken(id.publicKey);
      if (saved && saved !== used) {
        setSessionToken(saved); // signed in again in another tab, or by a refresh a moment ago
        await refresh();
      } else if (saved && id.kind === "demo") {
        const token = await signIn(id);
        if (!still()) return;
        setSessionToken(token);
        await load();
      } else {
        setEnded(true); // a wallet has to sign, or they signed out in another tab
        throw e;
      }
      reloadPages();
    }
  }, [readMe, switchIdentity]);
  useLivePulse(identity && workspace ? workspace.id : null, () => void refresh().catch(() => {})); // the next one tries again

  const signInAgain = useCallback(async () => {
    const id = identityRef.current;
    if (!id) return;
    const person = personChoice.current;
    const token = await signIn(id);
    if (personChoice.current !== person) return;
    setSessionToken(token);
    await refresh();
    reloadPages();
  }, [refresh]);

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
    const two = workspace.me.role === "owner" && !!workspace.cosigners?.length;
    if (identity.kind === "demo")
      return new ConfidentialWallet({ ...common, ...(two ? { signer: ownerSigner(identity, workspace.id, true), keys: deriveConfidentialKeys(identity.secret, workspace.contracts.token) } : { secret: identity.secret }) });
    const keys = walletKeys.current.get(`${identity.publicKey}:${workspace.contracts.token}`);
    return keys ? new ConfidentialWallet({ ...common, signer: ownerSigner(identity, workspace.id, two), keys }) : null;
  }, [identity, workspace?.id, workspace?.contracts.token, workspace?.me.role, workspace?.cosigners?.join(), unlocked]); // eslint-disable-line react-hooks/exhaustive-deps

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
    <Ctx.Provider
      value={{ identity, user, memberships, workspace, wallet, walletLocked, unlockWallet, ready, switching, opening, confirming, loadError, ended, signInAgain, closedCompany, switchIdentity, openWorkspace, refresh }}
    >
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
