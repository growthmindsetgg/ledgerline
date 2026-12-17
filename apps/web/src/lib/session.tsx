/**
 * App session: which person is active on this device, their API session,
 * the open workspace, and their confidential wallet for it (keys derived in
 * this browser from their Stellar key; proofs made in this tab).
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ConfidentialWallet, LocalStorageStore, type Deployments, type WorkspaceContracts } from "@ledgerline/core";
import { api, ApiError, setSessionToken } from "./api";
import { activeKey, listIdentities, loadToken, saveToken, setActiveKey, signMessage, type Identity } from "./identity";
import { browserProvers } from "./prover";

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
  nextPayrollAt: string | null;
  payrollAuto: boolean;
  me: { role: Role; status: Membership["status"]; onchain_status: Membership["onchain_status"]; user_id: string };
  deployments: Deployments;
}

interface SessionValue {
  identity: Identity | null;
  user: { id: string; display_name: string; stellar_address: string } | null;
  memberships: Membership[];
  workspace: WorkspaceInfo | null;
  wallet: ConfidentialWallet | null;
  ready: boolean;
  /** Set when the API could not be reached while loading the person's session. */
  /** Set when the start-up load failed; `unreachable` means no answer or a server error (not a refusal). */
  loadError: { message: string; unreachable: boolean } | null;
  switchIdentity: (pk: string | null) => Promise<void>;
  openWorkspace: (id: string | null) => Promise<void>;
  refresh: () => Promise<void>;
}

const Ctx = createContext<SessionValue | null>(null);
const WS_KEY = (pk: string) => `ledgerline:ws:${pk}`;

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
  const ch = await api<{ message: string }>("/api/auth/challenge", { body: { address: id.publicKey } });
  const { token } = await api<{ token: string }>("/api/auth/verify", {
    body: { address: id.publicKey, signature: signMessage(id, ch.message), displayName: id.name },
  });
  saveToken(id.publicKey, token);
  return token;
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [user, setUser] = useState<SessionValue["user"]>(null);
  const [memberships, setMemberships] = useState<Membership[]>([]);
  const [workspace, setWorkspace] = useState<WorkspaceInfo | null>(null);
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState<SessionValue["loadError"]>(null);
  // Read the active person through a ref so callbacks captured before a switch never act as the previous person.
  const identityRef = useRef<Identity | null>(null);
  const workspaceRef = useRef<WorkspaceInfo | null>(null);
  workspaceRef.current = workspace;

  const loadMe = useCallback(async (id: Identity) => {
    let token = loadToken(id.publicKey);
    if (!token) token = await signIn(id);
    setSessionToken(token);
    try {
      const me = await api<{ user: SessionValue["user"]; memberships: Membership[] }>("/api/me");
      setUser(me.user);
      setMemberships(me.memberships);
      return me.memberships;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setSessionToken(await signIn(id));
        const me = await api<{ user: SessionValue["user"]; memberships: Membership[] }>("/api/me");
        setUser(me.user);
        setMemberships(me.memberships);
        return me.memberships;
      }
      throw e;
    }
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
      const info = await api<WorkspaceInfo>(`/api/workspaces/${wsId}`);
      localStorage.setItem(WS_KEY(identity.publicKey), wsId);
      workspaceRef.current = info;
      setWorkspace(info);
    },
    [],
  );

  const switchIdentity = useCallback(
    async (pk: string | null) => {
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
      if (!id) return;
      let ms: Membership[];
      try {
        ms = await loadMe(id);
      } catch (e) {
        setLoadError({ message: e instanceof Error ? e.message : String(e), unreachable: !(e instanceof ApiError) || e.status >= 500 });
        throw e;
      }
      const saved = localStorage.getItem(WS_KEY(id.publicKey));
      const target = ms.find((m) => m.workspace_id === saved)?.workspace_id ?? ms[0]?.workspace_id;
      if (target) {
        const info = await api<WorkspaceInfo>(`/api/workspaces/${target}`);
        localStorage.setItem(WS_KEY(id.publicKey), target);
        workspaceRef.current = info;
        setWorkspace(info);
      }
    },
    [loadMe],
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

  useEffect(() => {
    switchIdentity(activeKey())
      .catch((e) => console.error(e))
      .finally(() => setReady(true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const wallet = useMemo(() => {
    if (!identity || !workspace) return null;
    return new ConfidentialWallet({
      secret: identity.secret,
      workspace: workspace.contracts,
      deployments: workspace.deployments,
      provers: browserProvers,
      fromLedger: workspace.fromLedger,
      store: new LocalStorageStore(`ledgerline:state:${workspace.contracts.token}:`),
    });
  }, [identity, workspace?.id, workspace?.contracts.token]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <Ctx.Provider value={{ identity, user, memberships, workspace, wallet, ready, loadError, switchIdentity, openWorkspace, refresh }}>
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
