import type { Client } from "@libsql/client";
import { createHash, createPublicKey, verify } from "node:crypto";
import { canonical } from "./portable";

/**
 * Single-node remote relay (remote/relay.rs, sqlite_remote_relay.rs,
 * sqlite_remote_cluster.rs). Hosts and controllers connect over one WSS,
 * authenticate with a single-use ticket as the first frame, then exchange
 * bounded command frames. Leases/fencing keep the Rust ownership semantics
 * on one node; cross-node frame queues are not needed locally.
 *
 * Signaling and tunnel frames share the same authenticated hub.
 */

const MAX_FRAME_BYTES = 128 * 1024;
const MAX_CONTROLLERS_PER_HOST = 32;
const MAX_INFLIGHT_PER_SESSION = 8;
const MAX_COMMAND_LIFETIME_MS = 60_000;
const MAX_COMMAND_ARGS_BYTES = 16 * 1024;
const MAX_RESULT_BYTES = 64 * 1024;
const LEASE_TTL_MS = 30_000;
const NODE_ID = "bun-local";

const OPERATION_CLASS: Record<string, "read" | "moderation" | "draft"> = {
  "live.status": "read", "workflow.list": "read", "competition.list": "read",
  "points.read": "read", "automation.list": "read", "command.outcome": "read",
  "workflow.disable": "moderation", "workflow.delete": "moderation",
  "points.adjust": "moderation", "automation.toggle": "moderation",
  "automation.delete": "moderation", "competition.control": "moderation",
  "automation.draft.submit": "draft",
};
function roleAdmits(role: string, policy: any, operation: string): boolean {
  const cls = OPERATION_CLASS[operation];
  if (!cls) return false;
  if (role === "observer") return cls === "read";
  if (role === "moderator") return cls === "read" || cls === "moderation";
  if (role === "automationEditor") return cls === "read" || cls === "draft";
  if (role === "custom") {
    return Array.isArray(policy?.allowedOperations) &&
      policy.allowedOperations.includes(operation);
  }
  return false;
}

const frame = (kind: string, fields: Record<string, unknown> = {}): string =>
  JSON.stringify({ type: kind, ...fields });
const isCommandId = (v: string) =>
  v.length >= 8 && v.length <= 128 && /^[A-Za-z0-9\-_.:]+$/.test(v);
const sha256Hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const SPKI_ED25519_PREFIX = "302a300506032b6570032100";
function verifyRawProof(raw32: Buffer, message: Buffer, signatureB64: string): boolean {
  try {
    const der = Buffer.concat([Buffer.from(SPKI_ED25519_PREFIX, "hex"), raw32]);
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    const sig = Buffer.from(signatureB64, "base64url");
    if (sig.length !== 64) return false;
    return verify(null, message, key, sig);
  } catch { return false; }
}
const RTC_DOMAIN = Buffer.from("tiktools.webrtc.signal.v1\0", "utf8");
function rtcSignalValid(signal: any): boolean {
  if (!signal || typeof signal !== "object" || Array.isArray(signal)) return false;
  const noControl = (s: string) => [...s].every((ch) => ch >= " ");
  const optField = (v: any, limit: number) =>
    v === undefined || v === null || (typeof v === "string" && Buffer.byteLength(v, "utf8") <= limit && noControl(v));
  if (signal.type === "offer" || signal.type === "answer") {
    if (Object.keys(signal).some((k) => !["type", "sdp"].includes(k))) return false;
    const sdp = signal.sdp;
    return typeof sdp === "string" && Buffer.byteLength(sdp, "utf8") <= 65536 &&
      !sdp.includes("\0") && (sdp.startsWith("v=0\r\n") || sdp.startsWith("v=0\n")) &&
      sdp.split("\n").some((line) => line.startsWith("a=fingerprint:"));
  }
  if (signal.type === "candidate") {
    if (Object.keys(signal).some((k) =>
      !["type", "candidate", "sdpMid", "sdpMLineIndex", "usernameFragment"].includes(k))) return false;
    return typeof signal.candidate === "string" && signal.candidate.startsWith("candidate:") &&
      Buffer.byteLength(signal.candidate, "utf8") <= 2048 && noControl(signal.candidate) &&
      optField(signal.sdpMid, 64) &&
      (signal.sdpMLineIndex === undefined || signal.sdpMLineIndex === null ||
        (Number.isInteger(signal.sdpMLineIndex) && signal.sdpMLineIndex >= 0 && signal.sdpMLineIndex < 32)) &&
      optField(signal.usernameFragment, 256);
  }
  if (signal.type === "endOfCandidates") return Object.keys(signal).length === 1;
  return false;
}
function rtcSignalNormalized(signal: any): any {
  if (signal.type === "offer" || signal.type === "answer") {
    return { type: signal.type, sdp: signal.sdp };
  }
  if (signal.type === "candidate") {
    return {
      type: "candidate", candidate: signal.candidate,
      sdpMid: signal.sdpMid ?? null,
      sdpMLineIndex: signal.sdpMLineIndex ?? null,
      usernameFragment: signal.usernameFragment ?? null,
    };
  }
  return { type: "endOfCandidates" };
}

interface Authorized {
  role: "host" | "controller";
  hostId: string;
  deviceId: string;
  sessionId: string | null;
  grantRevision: number;
}

interface Conn {
  id: number;
  send: (text: string) => void;
  close: () => void;
  auth: Authorized | null;
  fencing: number;
  linkId: string | null; // hostId for hosts, sessionId for controllers
  authTimer?: ReturnType<typeof setTimeout>;
  idleTimer?: ReturnType<typeof setTimeout>;
  closed: boolean;
}

export class RelayHub {
  private hosts = new Map<string, Conn>();
  private sessions = new Map<string, Conn>();
  private nextId = 1;
  private renewTimer?: ReturnType<typeof setInterval>;
  private reapTimer?: ReturnType<typeof setInterval>;

  constructor(private client: Client) {
    this.renewTimer = setInterval(() => { void this.renewLocal(); }, 10_000);
    this.renewTimer.unref?.();
    this.reapTimer = setInterval(() => { void this.expireStale(true); }, 60_000);
    this.reapTimer.unref?.();
  }

  // -- Bun websocket adapter -------------------------------------------------
  wsOpen(ws: any): void {
    const conn: Conn = {
      id: this.nextId++, auth: null, fencing: 0, linkId: null, closed: false,
      send: (t) => { try { ws.send(t); } catch { /* socket gone */ } },
      close: () => { try { ws.close(); } catch { /* socket gone */ } },
    };
    ws.__relayConn = conn;
    conn.authTimer = setTimeout(() => {
      if (!conn.auth && !conn.closed) {
        conn.send(frame("error", { code: "authRequired" }));
        conn.close();
      }
    }, 10_000);
    conn.authTimer.unref?.();
  }

  async wsMessage(ws: any, data: unknown): Promise<void> {
    const conn = ws.__relayConn as Conn | undefined;
    if (!conn || conn.closed) return;
    const text = typeof data === "string" ? data
      : data instanceof Uint8Array ? Buffer.from(data).toString("utf8")
      : String(data);
    if (!conn.auth) {
      await this.handleAuthFrame(conn, text);
      return;
    }
    this.armIdle(conn);
    if (typeof data !== "string" && !(data instanceof Uint8Array)) {
      conn.send(frame("error", { code: "binaryUnsupported" }));
      return;
    }
    const reply = await this.handleFrame(conn, text);
    if (reply !== null) conn.send(reply);
  }

  async wsClose(ws: any): Promise<void> {
    const conn = ws.__relayConn as Conn | undefined;
    if (conn) await this.disconnect(conn);
  }

  // -- Connection lifecycle ---------------------------------------------------
  private armIdle(conn: Conn): void {
    if (conn.idleTimer) clearTimeout(conn.idleTimer);
    conn.idleTimer = setTimeout(() => { void this.disconnect(conn); }, 45_000);
    conn.idleTimer.unref?.();
  }

  private async handleAuthFrame(conn: Conn, text: string): Promise<void> {
    let ticket: string | null = null;
    try {
      const value = JSON.parse(text) as any;
      if (value?.type === "auth" && typeof value.ticket === "string") ticket = value.ticket;
    } catch { /* ticket stays null */ }
    if (!ticket) {
      conn.send(frame("error", { code: "authRequired" }));
      conn.close();
      return;
    }
    const result = await this.authenticate(ticket);
    if (typeof result === "string") {
      conn.send(frame("error", { code: result }));
      conn.close();
      return;
    }
    const auth = result;
    conn.auth = auth;
    if (conn.authTimer) clearTimeout(conn.authTimer);
    if (auth.role === "controller" && auth.sessionId) {
      if (this.controllersFor(auth.hostId) >= MAX_CONTROLLERS_PER_HOST) {
        conn.send(frame("error", { code: "capacity" }));
        conn.close();
        await this.closeSessionRow(auth.sessionId);
        return;
      }
    }
    const kind = auth.role === "host" ? "host" : "session";
    const linkId = auth.role === "host" ? auth.hostId : (auth.sessionId ?? crypto.randomUUID());
    const fencing = await this.acquireLease(kind, linkId, auth.deviceId);
    if (fencing === null) {
      conn.send(frame("error", { code: "busy" }));
      conn.close();
      return;
    }
    conn.fencing = fencing;
    conn.linkId = linkId;
    if (auth.role === "host") {
      const previous = this.hosts.get(auth.hostId);
      this.hosts.set(auth.hostId, conn);
      if (previous && previous !== conn) {
        previous.send(frame("closed", { reason: "replaced" }));
        previous.close();
      }
    } else if (auth.sessionId) {
      this.sessions.set(auth.sessionId, conn);
    }
    this.armIdle(conn);
    conn.send(auth.role === "host"
      ? frame("ready", { role: "host", hostId: auth.hostId })
      : frame("ready", { role: "controller", hostId: auth.hostId,
          sessionId: auth.sessionId, grantRevision: auth.grantRevision }));
    if (auth.role === "host") this.sendToHost(auth.hostId, { type: "grants.changed" });
  }

  async disconnect(conn: Conn): Promise<void> {
    if (conn.closed) return;
    conn.closed = true;
    if (conn.authTimer) clearTimeout(conn.authTimer);
    if (conn.idleTimer) clearTimeout(conn.idleTimer);
    const auth = conn.auth;
    if (!auth || !conn.linkId) return;
    if (auth.role === "host") {
      if (this.hosts.get(auth.hostId) === conn) this.hosts.delete(auth.hostId);
      await this.releaseLease("host", auth.hostId, conn.fencing);
      const lost = await this.client.execute({
        sql: "UPDATE cloud_remote_commands SET status='unknown', code='hostDisconnected', updated_at=? WHERE host_id=? AND status IN ('accepted','running') RETURNING command_id,session_id",
        args: [new Date().toISOString(), auth.hostId],
      }).catch(() => ({ rows: [] as any[] }));
      for (const row of lost.rows as any[]) {
        this.sendToSession(String(row.session_id), {
          type: "result", commandId: String(row.command_id),
          status: "unknown", code: "hostDisconnected",
        });
      }
    } else {
      if (auth.sessionId && this.sessions.get(auth.sessionId) === conn) {
        this.sessions.delete(auth.sessionId);
      }
      await this.releaseLease("session", conn.linkId, conn.fencing);
      if (auth.sessionId) await this.closeSessionRow(auth.sessionId);
    }
  }

  // -- Routing ------------------------------------------------------------------
  hostOnline(hostId: string): boolean {
    return this.hosts.has(hostId);
  }
  private controllersFor(hostId: string): number {
    let n = 0;
    for (const conn of this.sessions.values()) if (conn.auth?.hostId === hostId) n++;
    return n;
  }
  sendToHost(hostId: string, value: unknown): boolean {
    const conn = this.hosts.get(hostId);
    if (!conn || conn.closed) return false;
    conn.send(JSON.stringify(value));
    return true;
  }
  sendToSession(sessionId: string, value: unknown): boolean {
    const conn = this.sessions.get(sessionId);
    if (!conn || conn.closed) return false;
    conn.send(JSON.stringify(value));
    return true;
  }
  notifyGrantsChanged(hostId: string): void {
    this.sendToHost(hostId, { type: "grants.changed" });
  }
  closeSession(sessionId: string, reason: string): void {
    const conn = this.sessions.get(sessionId);
    if (!conn) return;
    this.sessions.delete(sessionId);
    conn.send(frame("closed", { reason }));
    conn.close();
  }
  closeHost(hostId: string, reason: string): void {
    const conn = this.hosts.get(hostId);
    if (!conn) return;
    this.hosts.delete(hostId);
    conn.send(frame("closed", { reason }));
    conn.close();
  }
  closeDevice(deviceId: string, hostId: string | null, reason: string): void {
    for (const [id, conn] of [...this.hosts.entries()]) {
      if (conn.auth?.deviceId === deviceId) {
        this.hosts.delete(id);
        conn.send(frame("closed", { reason }));
        conn.close();
      }
    }
    for (const [id, conn] of [...this.sessions.entries()]) {
      if (conn.auth?.deviceId === deviceId) {
        this.sessions.delete(id);
        conn.send(frame("closed", { reason }));
        conn.close();
      }
    }
    void hostId;
  }

  // -- Leases ---------------------------------------------------------------------
  private async heartbeat(): Promise<void> {
    await this.client.execute({
      sql: "INSERT INTO cloud_relay_nodes(node_id,heartbeat_at) VALUES(?,?) ON CONFLICT(node_id) DO UPDATE SET heartbeat_at=excluded.heartbeat_at",
      args: [NODE_ID, new Date().toISOString()],
    }).catch(() => {});
  }
  private async acquireLease(kind: string, id: string, deviceId: string): Promise<number | null> {
    await this.heartbeat();
    const tx = await this.client.transaction("write");
    try {
      const existing = await tx.execute({
        sql: "SELECT node_id,expires_at FROM cloud_relay_leases WHERE resource_kind=? AND resource_id=?",
        args: [kind, id],
      });
      const row = existing.rows[0] as any | undefined;
      if (row) {
        const live = String(row.expires_at) > new Date().toISOString();
        const replaceableSameHost = kind === "host" && String(row.node_id) === NODE_ID;
        if (live && !replaceableSameHost) { await tx.rollback(); return null; }
      }
      const fencingRow = await tx.execute({
        sql: "UPDATE cloud_relay_counters SET value=value+1 WHERE name='relay_fencing' RETURNING value",
      });
      const fencing = Number((fencingRow.rows[0] as any).value);
      await tx.execute({
        sql: "INSERT INTO cloud_relay_leases(resource_kind,resource_id,node_id,fencing_token,expires_at,device_id) VALUES(?,?,?,?,?,?) ON CONFLICT(resource_kind,resource_id) DO UPDATE SET node_id=excluded.node_id,device_id=excluded.device_id,fencing_token=excluded.fencing_token,expires_at=excluded.expires_at",
        args: [kind, id, NODE_ID, fencing, new Date(Date.now() + LEASE_TTL_MS).toISOString(), deviceId],
      });
      await tx.commit();
      return fencing;
    } catch {
      await tx.rollback().catch(() => {});
      return null;
    }
  }
  private async releaseLease(kind: string, id: string, fencing: number): Promise<void> {
    await this.client.execute({
      sql: "DELETE FROM cloud_relay_leases WHERE resource_kind=? AND resource_id=? AND node_id=? AND fencing_token=?",
      args: [kind, id, NODE_ID, fencing],
    }).catch(() => {});
  }
  private async renewLocal(): Promise<void> {
    const conns = [...this.hosts.values(), ...this.sessions.values()];
    if (conns.length === 0) return;
    await this.heartbeat();
    for (const conn of conns) {
      if (conn.closed || !conn.linkId || !conn.auth) continue;
      const kind = conn.auth.role === "host" ? "host" : "session";
      const r = await this.client.execute({
        sql: "UPDATE cloud_relay_leases SET expires_at=? WHERE resource_kind=? AND resource_id=? AND node_id=? AND fencing_token=? AND expires_at>?",
        args: [new Date(Date.now() + LEASE_TTL_MS).toISOString(), kind, conn.linkId,
          NODE_ID, conn.fencing, new Date().toISOString()],
      }).catch(() => ({ rowsAffected: 0 }));
      if (r.rowsAffected !== 1) {
        conn.send(frame("closed", { reason: "leaseLost" }));
        conn.close();
      }
    }
  }

  // -- Ticket authentication --------------------------------------------------------
  async authenticate(ticket: string): Promise<Authorized | string> {
    const tokenHash = sha256Hex(ticket);
    const now = new Date().toISOString();
    const consumed = await this.client.execute({
      sql: "UPDATE cloud_remote_tickets SET consumed_at=? WHERE token_sha256=? AND consumed_at IS NULL AND expires_at>? RETURNING role,owner_user_id,host_id,device_id,grant_id,grant_revision",
      args: [now, tokenHash, now],
    }).catch(() => null);
    if (!consumed || !consumed.rows[0]) return "ticketInvalid";
    const t = consumed.rows[0] as any;
    const role = String(t.role);
    const owner = String(t.owner_user_id);
    const hostId = String(t.host_id);
    const deviceId = String(t.device_id);
    const hostRow = await this.client.execute({
      sql: "SELECT status,owner_user_id FROM cloud_remote_hosts WHERE id=?", args: [hostId],
    });
    if (!hostRow.rows[0] || String((hostRow.rows[0] as any).status) !== "active") {
      return "hostUnavailable";
    }
    if (role === "host" && String((hostRow.rows[0] as any).owner_user_id) !== owner) {
      return "ticketInvalid";
    }
    const devRow = await this.client.execute({
      sql: "SELECT kind,host_id,status FROM cloud_remote_devices WHERE id=? AND owner_user_id=?",
      args: [deviceId, owner],
    });
    if (!devRow.rows[0] || String((devRow.rows[0] as any).status) !== "active") {
      return "deviceRevoked";
    }
    const dev = devRow.rows[0] as any;
    if (role === "host") {
      if (String(dev.kind) !== "host" || String(dev.host_id ?? "") !== hostId) return "ticketInvalid";
      return { role: "host", hostId, deviceId, sessionId: null, grantRevision: 0 };
    }
    if (String(dev.kind) !== "controller") return "ticketInvalid";
    const grantId = String(t.grant_id);
    const revision = Number(t.grant_revision);
    const grant = await this.client.execute({
      sql: "SELECT status,revision FROM cloud_remote_grants WHERE id=? AND host_id=? AND device_id=? AND requester_user_id=?",
      args: [grantId, hostId, deviceId, owner],
    });
    if (!grant.rows[0] || String((grant.rows[0] as any).status) !== "active" ||
        Number((grant.rows[0] as any).revision) !== revision) {
      return "grantNotCurrent";
    }
    const sessionId = crypto.randomUUID();
    await this.client.execute({
      sql: "INSERT INTO cloud_remote_sessions(id,host_id,grant_id,device_id,grant_revision,opened_at,status) VALUES(?,?,?,?,?,?,'active')",
      args: [sessionId, hostId, grantId, deviceId, revision, now],
    });
    return { role: "controller", hostId, deviceId, sessionId, grantRevision: revision };
  }

  private async closeSessionRow(sessionId: string): Promise<void> {
    await this.client.execute({
      sql: "UPDATE cloud_remote_sessions SET status='closed', closed_at=? WHERE id=? AND status='active'",
      args: [new Date().toISOString(), sessionId],
    }).catch(() => {});
  }

  // -- Stale expiry -------------------------------------------------------------------
  async expireStale(routeFrames: boolean): Promise<number> {
    const now = new Date().toISOString();
    await this.client.execute({
      sql: "DELETE FROM cloud_remote_relay_tunnels WHERE expires_at<=? OR closed",
      args: [now],
    }).catch(() => {});
    await this.client.execute({
      sql: "DELETE FROM cloud_remote_rtc_negotiations WHERE expires_at<=?",
      args: [now],
    }).catch(() => {});
    const rows = await this.client.execute({
      sql: "UPDATE cloud_remote_commands SET status='expired', updated_at=? WHERE status='accepted' AND expires_at<? RETURNING command_id,session_id",
      args: [now, now],
    }).catch(() => ({ rows: [] as any[] }));
    for (const row of rows.rows as any[]) {
      if (routeFrames) {
        this.sendToSession(String(row.session_id), {
          type: "result", commandId: String(row.command_id), status: "expired",
        });
      }
    }
    return rows.rows.length;
  }

  // -- Frames ----------------------------------------------------------------------------
  async handleFrame(conn: Conn, text: string): Promise<string | null> {
    const auth = conn.auth;
    if (!auth) return null;
    if (Buffer.byteLength(text, "utf8") > MAX_FRAME_BYTES) {
      return frame("error", { code: "frameTooLarge" });
    }
    let value: any;
    try { value = JSON.parse(text); } catch { return frame("error", { code: "invalidFrame" }); }
    const kind = typeof value?.type === "string" ? value.type : "";
    if (kind === "ping") return frame("pong", {});
    if (kind === "rtc.signal") return this.handleSignal(conn, value);
    if (kind === "relay.open" || kind === "relay.data" || kind === "relay.close") {
      return this.handleTunnel(conn, value);
    }
    if (auth.role === "host" && kind === "grant.confirmed") return this.confirmGrant(auth, value);
    if (auth.role === "host" && kind === "result") return this.hostResult(auth, value);
    if (auth.role === "controller" && kind === "command") return this.controllerCommand(auth, value);
    return frame("error", { code: "unsupportedFrame" });
  }

  private async confirmGrant(auth: Authorized, value: any): Promise<string> {
    const grantId = value.grantId;
    const revision = value.revision;
    if (typeof grantId !== "string" || !Number.isInteger(revision)) {
      return frame("error", { code: "invalidFrame" });
    }
    const r = await this.client.execute({
      sql: "UPDATE cloud_remote_grants SET status='active', confirmed_revision=?, updated_at=? WHERE id=? AND host_id=? AND status='pendingHost' AND revision=?",
      args: [revision, new Date().toISOString(), grantId, auth.hostId, revision],
    }).catch(() => ({ rowsAffected: 0 }));
    if (r.rowsAffected === 1) {
      return frame("ack", { grantId, revision, status: "active" });
    }
    return frame("error", { code: "conflict" });
  }

  private transitionAllowed(from: string, to: string): boolean {
    if (from === "accepted") {
      return ["running", "completed", "failed", "cancelled", "expired", "unknown"].includes(to);
    }
    if (from === "running") return ["completed", "failed", "cancelled", "unknown"].includes(to);
    if (from === "unknown") return ["completed", "failed", "cancelled"].includes(to);
    return false;
  }

  private async hostResult(auth: Authorized, value: any): Promise<string> {
    const command = value.commandId;
    if (typeof command !== "string" || !isCommandId(command)) {
      return frame("error", { code: "invalidFrame" });
    }
    const to = typeof value.status === "string" ? value.status : "";
    if (!["running", "completed", "failed", "cancelled", "expired", "unknown"].includes(to)) {
      return frame("error", { code: "invalidFrame" });
    }
    const code = typeof value.code === "string" && [...value.code].length <= 64 ? value.code : null;
    let result: unknown = null;
    if (value.result !== undefined && value.result !== null) {
      if (Buffer.byteLength(canonical(value.result), "utf8") > MAX_RESULT_BYTES) {
        return frame("error", { code: "resultTooLarge" });
      }
      result = value.result;
    }
    const row = await this.client.execute({
      sql: "SELECT status,session_id FROM cloud_remote_commands WHERE host_id=? AND command_id=?",
      args: [auth.hostId, command],
    }).catch(() => ({ rows: [] as any[] }));
    if (!row.rows[0]) return frame("error", { code: "unknownCommand" });
    const from = String((row.rows[0] as any).status);
    const sessionId = String((row.rows[0] as any).session_id);
    if (from === to) return frame("ack", { commandId: command, status: to });
    if (!this.transitionAllowed(from, to)) {
      return frame("error", { code: "invalidTransition" });
    }
    const upd = await this.client.execute({
      sql: "UPDATE cloud_remote_commands SET status=?, code=?, result=?, updated_at=? WHERE host_id=? AND command_id=? AND status=?",
      args: [to, code, result === null ? null : JSON.stringify(result),
        new Date().toISOString(), auth.hostId, command, from],
    }).catch(() => ({ rowsAffected: 0 }));
    if (upd.rowsAffected !== 1) return frame("error", { code: "conflict" });
    this.sendToSession(sessionId, {
      type: "result", commandId: command, status: to, code, result,
    });
    return frame("ack", { commandId: command, status: to });
  }

  private async loadReceipt(hostId: string, command: string) {
    const r = await this.client.execute({
      sql: "SELECT status,session_id,args_sha256 FROM cloud_remote_commands WHERE host_id=? AND command_id=?",
      args: [hostId, command],
    }).catch(() => ({ rows: [] as any[] }));
    return r.rows[0] as any | undefined;
  }

  private async insertReceipt(
    hostId: string, command: string, sessionId: string, operation: string,
    digest: string, status: string, code: string | null, expiresAtMs: number,
  ): Promise<void> {
    const now = new Date().toISOString();
    await this.client.execute({
      sql: "INSERT INTO cloud_remote_commands(host_id,command_id,session_id,operation,args_sha256,status,code,expires_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(host_id,command_id) DO NOTHING",
      args: [hostId, command, sessionId, operation, digest, status, code,
        new Date(expiresAtMs).toISOString(), now, now],
    }).catch(() => {});
  }

  private async controllerCommand(auth: Authorized, value: any): Promise<string> {
    await this.expireStale(true);
    const sessionId = auth.sessionId;
    if (!sessionId) return frame("error", { code: "unsupportedFrame" });
    const command = typeof value.commandId === "string" ? value.commandId : "";
    if (!isCommandId(command)) return frame("error", { code: "invalidFrame" });
    const operation = typeof value.operation === "string" ? value.operation : "";
    const args = value.args === undefined ? {} : value.args;
    const expiresAt = Number.isInteger(value.expiresAt) ? value.expiresAt as number : null;
    const policyRevision = Number.isInteger(value.policyRevision) ? value.policyRevision as number : null;
    const reject = (code: string) => frame("command.rejected", { commandId: command, code });
    if (!args || typeof args !== "object" || Array.isArray(args) ||
        Buffer.byteLength(canonical(args), "utf8") > MAX_COMMAND_ARGS_BYTES) {
      return reject("invalidArguments");
    }
    const digest = createHash("sha256")
      .update(canonical({ operation, args }), "utf8").digest("hex");
    const existing = await this.loadReceipt(auth.hostId, command);
    if (existing) {
      return String(existing.session_id) === sessionId && String(existing.args_sha256) === digest
        ? frame("command.status", { commandId: command, status: String(existing.status) })
        : reject("conflict");
    }
    const nowMs = Date.now();
    const admitError = await this.admit(auth, operation, expiresAt, policyRevision, nowMs);
    if (admitError) {
      await this.insertReceipt(auth.hostId, command, sessionId, operation, digest,
        "rejected", admitError, expiresAt ?? nowMs);
      return reject(admitError);
    }
    if (!this.hostOnline(auth.hostId)) {
      await this.insertReceipt(auth.hostId, command, sessionId, operation, digest,
        "rejected", "offline", expiresAt ?? nowMs);
      return reject("offline");
    }
    const nowIso = new Date().toISOString();
    const ins = await this.client.execute({
      sql: "INSERT INTO cloud_remote_commands(host_id,command_id,session_id,operation,args_sha256,status,expires_at,created_at,updated_at) VALUES(?,?,?,?,?,'accepted',?,?,?) ON CONFLICT(host_id,command_id) DO NOTHING",
      args: [auth.hostId, command, sessionId, operation, digest,
        new Date(expiresAt ?? nowMs).toISOString(), nowIso, nowIso],
    }).catch(() => ({ rowsAffected: 0 }));
    if (ins.rowsAffected !== 1) {
      const receipt = await this.loadReceipt(auth.hostId, command);
      if (receipt && String(receipt.session_id) === sessionId &&
          String(receipt.args_sha256) === digest) {
        return frame("command.status", { commandId: command, status: String(receipt.status) });
      }
      return reject("temporaryFailure");
    }
    const envelope = {
      type: "command", protocolVersion: 1, commandId: command, sessionId,
      policyRevision: auth.grantRevision, operation, args,
      issuedAt: nowMs, expiresAt, requestId: crypto.randomUUID(),
    };
    if (!this.sendToHost(auth.hostId, envelope)) {
      await this.client.execute({
        sql: "UPDATE cloud_remote_commands SET status='rejected', code='offline', updated_at=? WHERE host_id=? AND command_id=? AND status='accepted'",
        args: [nowIso, auth.hostId, command],
      }).catch(() => {});
      return reject("offline");
    }
    return frame("command.accepted", { commandId: command });
  }

  private async admit(
    auth: Authorized, operation: string,
    expiresAt: number | null, policyRevision: number | null, nowMs: number,
  ): Promise<string | null> {
    if (expiresAt === null || expiresAt <= nowMs || expiresAt > nowMs + MAX_COMMAND_LIFETIME_MS) {
      return "expired";
    }
    if (policyRevision !== auth.grantRevision) return "stale";
    if (!OPERATION_CLASS[operation]) return "unknownOperation";
    const sessionId = auth.sessionId;
    if (!sessionId) return "forbidden";
    const inflight = await this.client.execute({
      sql: "SELECT count(*) AS n FROM cloud_remote_commands WHERE session_id=? AND status IN ('accepted','running')",
      args: [sessionId],
    }).catch(() => null);
    if (!inflight) return "temporaryFailure";
    if (Number((inflight.rows[0] as any)?.n ?? 0) >= MAX_INFLIGHT_PER_SESSION) return "busy";
    const grant = await this.client.execute({
      sql: "SELECT g.role,g.policy,g.status,g.revision FROM cloud_remote_grants g JOIN cloud_remote_sessions s ON s.grant_id=g.id WHERE s.id=?",
      args: [sessionId],
    }).catch(() => null);
    if (!grant) return "temporaryFailure";
    if (!grant.rows[0]) return "revoked";
    const grow = grant.rows[0] as any;
    if (String(grow.status) !== "active" || Number(grow.revision) !== auth.grantRevision) {
      return "revoked";
    }
    let policy: any = {};
    try { policy = JSON.parse(String(grow.policy)); } catch { policy = {}; }
    if (!roleAdmits(String(grow.role), policy, operation)) return "forbidden";
    return null;
  }
  private async handleSignal(conn: Conn, value: any): Promise<string> {
    const auth = conn.auth!;
    const negotiationId = value.negotiationId;
    const fail = (code: string, withId = true) =>
      frame("error", withId && typeof negotiationId === "string"
        ? { code, negotiationId } : { code });
    const keys = Object.keys(value ?? {});
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        keys.some((k) => !["type", "negotiationId", "sessionId", "hostDeviceId", "sequence", "signal", "signature"].includes(k)) ||
        typeof value.negotiationId !== "string" || !/^[0-9a-f-]{36}$/i.test(value.negotiationId) ||
        typeof value.sessionId !== "string" || !/^[0-9a-f-]{36}$/i.test(value.sessionId) ||
        typeof value.hostDeviceId !== "string" || !/^[0-9a-f-]{36}$/i.test(value.hostDeviceId) ||
        !Number.isInteger(value.sequence) || typeof value.signature !== "string") {
      return frame("error", { code: "invalidFrame" });
    }
    if (process.env.RTC_RELAY_ONLY === "true") {
      return frame("error", { code: "directUnavailable", negotiationId: value.negotiationId });
    }
    const offer = value.signal?.type === "offer";
    const answer = value.signal?.type === "answer";
    if (!rtcSignalValid(value.signal) || value.sequence > 64 || value.signature.length !== 86) {
      return fail("invalidFrame");
    }
    if ((auth.role === "controller" && auth.sessionId !== value.sessionId) ||
        (auth.role === "host" && auth.deviceId !== value.hostDeviceId)) {
      return fail("forbidden");
    }
    if ((offer && (auth.role !== "controller" || value.sequence !== 0)) ||
        (answer && (auth.role !== "host" || value.sequence !== 0))) {
      return fail("invalidFrame");
    }
    const resourceKind = auth.role === "host" ? "host" : "session";
    const resourceId = auth.role === "host" ? auth.hostId : value.sessionId;
    const tx = await this.client.transaction("write");
    let forwarded: Record<string, unknown>;
    try {
      const ctx = await tx.execute({
        sql: "SELECT s.device_id,g.revision,cp.endpoint_id AS controller_endpoint,hp.endpoint_id AS host_endpoint FROM cloud_remote_sessions s JOIN cloud_remote_grants g ON g.id=s.grant_id JOIN cloud_remote_hosts h ON h.id=s.host_id JOIN cloud_remote_devices cd ON cd.id=s.device_id JOIN cloud_remote_devices hd ON hd.id=? JOIN cloud_remote_peer_endpoints cp ON cp.device_id=cd.id JOIN cloud_remote_peer_endpoints hp ON hp.device_id=hd.id WHERE s.id=? AND s.host_id=? AND s.status='active' AND g.status='active' AND g.revision=s.grant_revision AND g.confirmed_revision=g.revision AND h.status='active' AND cd.status='active' AND hd.status='active' AND hd.kind='host' AND hd.host_id=h.id AND hd.owner_user_id=h.owner_user_id AND cp.expires_at>? AND hp.expires_at>? AND EXISTS(SELECT 1 FROM cloud_relay_leases l WHERE l.resource_kind=? AND l.resource_id=? AND l.node_id=? AND l.fencing_token=? AND l.expires_at>?)",
        args: [value.hostDeviceId, value.sessionId, auth.hostId,
          new Date().toISOString(), new Date().toISOString(),
          resourceKind, resourceId, NODE_ID, conn.fencing, new Date().toISOString()],
      });
      if (!ctx.rows[0]) { await tx.rollback(); return fail("revoked"); }
      const ctxRow = ctx.rows[0] as any;
      const revision = Number(ctxRow.revision);
      if (auth.role === "controller" &&
          (auth.deviceId !== String(ctxRow.device_id) || auth.grantRevision !== revision)) {
        await tx.rollback();
        return fail("revoked");
      }
      const online = await tx.execute({
        sql: "SELECT 1 AS ok FROM cloud_relay_leases WHERE resource_kind='host' AND resource_id=? AND device_id=? AND expires_at>?",
        args: [auth.hostId, value.hostDeviceId, new Date().toISOString()],
      });
      if (!online.rows[0]) { await tx.rollback(); return fail("peerOffline"); }
      const controllerEndpoint = String(ctxRow.controller_endpoint);
      const hostEndpoint = String(ctxRow.host_endpoint);
      const endpoint = auth.role === "controller" ? controllerEndpoint : hostEndpoint;
      const signal = rtcSignalNormalized(value.signal);
      const signed: Record<string, unknown> = {
        hostId: auth.hostId, sessionId: value.sessionId, hostDeviceId: value.hostDeviceId,
        fromDeviceId: auth.deviceId, negotiationId: value.negotiationId,
        grantRevision: revision, sequence: value.sequence, signal,
      };
      const message = Buffer.concat([RTC_DOMAIN, Buffer.from(canonical(signed), "utf8")]);
      let keyBytes: Buffer;
      try { keyBytes = Buffer.from(endpoint, "hex"); } catch { keyBytes = Buffer.alloc(0); }
      if (keyBytes.length !== 32 ||
          !verifyRawProof(keyBytes, message, value.signature)) {
        await tx.rollback();
        return fail("forbidden");
      }
      const now = new Date().toISOString();
      let expiresAtMs: number;
      if (offer) {
        await tx.execute({
          sql: "DELETE FROM cloud_remote_rtc_negotiations WHERE session_id=? AND expires_at<=?",
          args: [value.sessionId, now],
        });
        const count = await tx.execute({
          sql: "SELECT count(*) AS n FROM cloud_remote_rtc_negotiations WHERE session_id=?",
          args: [value.sessionId],
        });
        if (Number((count.rows[0] as any)?.n ?? 0) >= 4) { await tx.rollback(); return fail("busy"); }
        expiresAtMs = Date.now() + 60_000;
        const ins = await tx.execute({
          sql: "INSERT INTO cloud_remote_rtc_negotiations(id,session_id,host_device_id,controller_endpoint,host_endpoint,grant_revision,controller_sequence,host_sequence,answered,created_at,expires_at) VALUES(?,?,?,?,?,?,1,0,0,?,?) ON CONFLICT(id) DO NOTHING",
          args: [value.negotiationId, value.sessionId, value.hostDeviceId,
            controllerEndpoint, hostEndpoint, revision, now, new Date(expiresAtMs).toISOString()],
        });
        if (ins.rowsAffected !== 1) { await tx.rollback(); return fail("stale"); }
      } else {
        const actorKind = auth.role === "controller" ? "controller"
          : answer ? "hostAnswer" : "hostContinuation";
        const query = actorKind === "controller"
          ? "UPDATE cloud_remote_rtc_negotiations SET controller_sequence=controller_sequence+1 WHERE id=? AND session_id=? AND host_device_id=? AND grant_revision=? AND controller_endpoint=? AND host_endpoint=? AND expires_at>? AND controller_sequence=? RETURNING expires_at"
          : actorKind === "hostAnswer"
          ? "UPDATE cloud_remote_rtc_negotiations SET host_sequence=1,answered=1 WHERE id=? AND session_id=? AND host_device_id=? AND grant_revision=? AND controller_endpoint=? AND host_endpoint=? AND expires_at>? AND host_sequence=? AND answered=0 RETURNING expires_at"
          : "UPDATE cloud_remote_rtc_negotiations SET host_sequence=host_sequence+1 WHERE id=? AND session_id=? AND host_device_id=? AND grant_revision=? AND controller_endpoint=? AND host_endpoint=? AND expires_at>? AND host_sequence=? AND answered=1 RETURNING expires_at";
        const adv = await tx.execute({
          sql: query,
          args: [value.negotiationId, value.sessionId, value.hostDeviceId, revision,
            controllerEndpoint, hostEndpoint, now, value.sequence],
        });
        if (!adv.rows[0]) { await tx.rollback(); return fail("stale"); }
        expiresAtMs = new Date(String((adv.rows[0] as any).expires_at)).getTime();
      }
      await tx.commit();
      forwarded = {
        ...signed, type: "rtc.signal", fromEndpointId: endpoint,
        signature: value.signature, expiresAt: expiresAtMs,
      };
    } catch {
      await tx.rollback().catch(() => {});
      return fail("temporaryFailure");
    }
    const sent = auth.role === "controller"
      ? this.sendToHost(auth.hostId, forwarded)
      : this.sendToSession(value.sessionId, forwarded);
    if (!sent) return fail("peerOffline");
    return frame("rtc.accepted", { negotiationId: value.negotiationId, sequence: value.sequence });
  }

  private async handleTunnel(conn: Conn, value: any): Promise<string> {
    const auth = conn.auth!;
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const exactKeys = (obj: any, keys: string[]) =>
      obj && typeof obj === "object" && !Array.isArray(obj) &&
      Object.keys(obj).length === keys.length && keys.every((k) => k in obj);
    // Parse into a normalized input or reject invalidFrame (tunnel.rs Input).
    let input: any = null;
    let tunnelId: string | null = null;
    let sessionId: string | null = null;
    let sequence: number | null = null;
    if (value?.type === "relay.open" && exactKeys(value, ["type", "announcement"])) {
      const a = value.announcement;
      const cx = a?.context;
      if (exactKeys(a, ["context", "certificate", "signature"]) &&
          exactKeys(cx, ["hostId", "sessionId", "hostDeviceId", "fromDeviceId", "negotiationId", "grantRevision"]) &&
          UUID.test(cx.hostId) && UUID.test(cx.sessionId) && UUID.test(cx.hostDeviceId) &&
          UUID.test(cx.fromDeviceId) && UUID.test(cx.negotiationId) &&
          Number.isInteger(cx.grantRevision) &&
          typeof a.certificate === "string" && typeof a.signature === "string") {
        input = { kind: "open", announcement: a };
        tunnelId = cx.negotiationId;
        sessionId = cx.sessionId;
      }
    } else if (value?.type === "relay.data" && exactKeys(value, ["type", "tunnelId", "sessionId", "sequence", "data"]) &&
        UUID.test(value.tunnelId) && UUID.test(value.sessionId) &&
        Number.isInteger(value.sequence) && typeof value.data === "string") {
      input = { kind: "data", tunnelId: value.tunnelId, sessionId: value.sessionId, sequence: value.sequence, data: value.data };
      tunnelId = value.tunnelId; sessionId = value.sessionId; sequence = value.sequence;
    } else if (value?.type === "relay.close" && exactKeys(value, ["type", "tunnelId", "sessionId", "sequence"]) &&
        UUID.test(value.tunnelId) && UUID.test(value.sessionId) && Number.isInteger(value.sequence)) {
      input = { kind: "close", tunnelId: value.tunnelId, sessionId: value.sessionId, sequence: value.sequence };
      tunnelId = value.tunnelId; sessionId = value.sessionId; sequence = value.sequence;
    }
    if (!input) return frame("error", { code: "invalidFrame" });
    const fail = (code: string) => frame("error", { code, tunnelId });
    if (auth.role === "controller" && auth.sessionId !== sessionId) return fail("forbidden");

    const tx = await this.client.transaction("write");
    try {
      let hostDeviceId: string;
      if (input.kind === "open") {
        hostDeviceId = input.announcement.context.hostDeviceId;
      } else {
        const found = await tx.execute({
          sql: "SELECT host_device_id FROM cloud_remote_relay_tunnels WHERE id=? AND session_id=?",
          args: [input.tunnelId, input.sessionId],
        });
        if (!found.rows[0]) { await tx.rollback(); return fail("stale"); }
        hostDeviceId = String((found.rows[0] as any).host_device_id);
      }
      if (auth.role === "controller" && auth.sessionId !== sessionId) { await tx.rollback(); return fail("forbidden"); }
      if (auth.role === "host" && auth.deviceId !== hostDeviceId) { await tx.rollback(); return fail("forbidden"); }
      const now = new Date().toISOString();
      const scopeRow = await tx.execute({
        sql: "SELECT s.device_id,g.revision,cp.endpoint_id AS controller_endpoint,hp.endpoint_id AS host_endpoint,cl.node_id AS controller_node,cl.fencing_token AS controller_fencing FROM cloud_remote_sessions s JOIN cloud_remote_grants g ON g.id=s.grant_id JOIN cloud_remote_hosts h ON h.id=s.host_id JOIN cloud_remote_devices cd ON cd.id=s.device_id JOIN cloud_remote_devices hd ON hd.id=? JOIN cloud_remote_peer_endpoints cp ON cp.device_id=cd.id JOIN cloud_remote_peer_endpoints hp ON hp.device_id=hd.id JOIN cloud_relay_leases cl ON cl.resource_kind='session' AND cl.resource_id=s.id AND cl.device_id=cd.id WHERE s.id=? AND s.host_id=? AND s.status='active' AND g.status='active' AND g.revision=s.grant_revision AND g.confirmed_revision=g.revision AND h.status='active' AND cd.status='active' AND hd.status='active' AND hd.kind='host' AND hd.host_id=h.id AND hd.owner_user_id=h.owner_user_id AND cp.expires_at>? AND hp.expires_at>? AND cl.expires_at>?",
        args: [hostDeviceId, sessionId, auth.hostId, now, now, now],
      });
      if (!scopeRow.rows[0]) { await tx.rollback(); return fail("revoked"); }
      const srow = scopeRow.rows[0] as any;
      const revision = Number(srow.revision);
      if (auth.role === "controller" &&
          (auth.deviceId !== String(srow.device_id) || auth.grantRevision !== revision ||
           String(srow.controller_node) !== NODE_ID || Number(srow.controller_fencing) !== conn.fencing)) {
        await tx.rollback();
        return fail("revoked");
      }
      const hostLease = await tx.execute({
        sql: "SELECT node_id,fencing_token FROM cloud_relay_leases WHERE resource_kind='host' AND resource_id=? AND device_id=? AND expires_at>?",
        args: [auth.hostId, hostDeviceId, now],
      });
      if (!hostLease.rows[0]) {
        await tx.rollback();
        return fail(auth.role === "host" ? "revoked" : "peerOffline");
      }
      const hrow = hostLease.rows[0] as any;
      if (auth.role === "host" &&
          (String(hrow.node_id) !== NODE_ID || Number(hrow.fencing_token) !== conn.fencing)) {
        await tx.rollback();
        return fail("revoked");
      }
      const scope = {
        hostDeviceId, revision,
        controllerEndpoint: String(srow.controller_endpoint),
        hostEndpoint: String(srow.host_endpoint),
        controllerNode: String(srow.controller_node),
        controllerFencing: Number(srow.controller_fencing),
        hostNode: String(hrow.node_id),
        hostFencing: Number(hrow.fencing_token),
      };
      const lockTunnel = async () => {
        const r = await tx.execute({
          sql: "SELECT answered,controller_sequence,host_sequence FROM cloud_remote_relay_tunnels WHERE id=? AND session_id=? AND host_device_id=? AND grant_revision=? AND controller_endpoint=? AND host_endpoint=? AND host_node=? AND controller_node=? AND host_fencing=? AND controller_fencing=? AND expires_at>? AND NOT closed",
          args: [tunnelId, sessionId, scope.hostDeviceId, scope.revision,
            scope.controllerEndpoint, scope.hostEndpoint, scope.hostNode, scope.controllerNode,
            scope.hostFencing, scope.controllerFencing, now],
        });
        return r.rows[0] as any | undefined;
      };

      let forwarded: Record<string, unknown>;
      if (input.kind === "open") {
        const a = input.announcement;
        const c = a.context;
        if (c.hostId !== auth.hostId || c.fromDeviceId !== auth.deviceId ||
            c.grantRevision !== scope.revision ||
            c.negotiationId === "00000000-0000-0000-0000-000000000000" ||
            a.signature.length !== 86 || a.certificate.length > Math.floor(4096 * 4 / 3) + 4) {
          await tx.rollback();
          return fail("invalidFrame");
        }
        if (!/^[A-Za-z0-9_-]*$/.test(a.certificate) || a.certificate.length % 4 === 1) {
          await tx.rollback();
          return fail("invalidFrame");
        }
        const certBytes = Buffer.from(a.certificate, "base64url");
        if (certBytes.length === 0 || certBytes.length > 4096) {
          await tx.rollback();
          return fail("invalidFrame");
        }
        const endpoint = auth.role === "host" ? scope.hostEndpoint : scope.controllerEndpoint;
        const signedObj = { ...c, certificate: a.certificate };
        const message = Buffer.concat([
          Buffer.from("tiktools.relay.tls.v1\0", "utf8"),
          Buffer.from(canonical(signedObj), "utf8"),
        ]);
        let keyBytes: Buffer;
        try { keyBytes = Buffer.from(endpoint, "hex"); } catch { keyBytes = Buffer.alloc(0); }
        if (keyBytes.length !== 32 || !verifyRawProof(keyBytes, message, a.signature)) {
          await tx.rollback();
          return fail("forbidden");
        }
        let expiresAtMs: number;
        if (auth.role === "controller") {
          const count = await tx.execute({
            sql: "SELECT count(*) AS n FROM cloud_remote_relay_tunnels WHERE session_id=? AND expires_at>? AND NOT closed",
            args: [sessionId, now],
          });
          if (Number((count.rows[0] as any)?.n ?? 0) >= 2) { await tx.rollback(); return fail("busy"); }
          expiresAtMs = Date.now() + 60_000;
          const ins = await tx.execute({
            sql: "INSERT INTO cloud_remote_relay_tunnels(id,session_id,host_device_id,controller_endpoint,host_endpoint,grant_revision,host_node,controller_node,host_fencing,controller_fencing,controller_sequence,host_sequence,answered,closed,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,0,0,0,0,?,?) ON CONFLICT(id) DO NOTHING",
            args: [tunnelId, sessionId, scope.hostDeviceId, scope.controllerEndpoint,
              scope.hostEndpoint, scope.revision, scope.hostNode, scope.controllerNode,
              scope.hostFencing, scope.controllerFencing, now, new Date(expiresAtMs).toISOString()],
          });
          if (ins.rowsAffected !== 1) { await tx.rollback(); return fail("stale"); }
        } else {
          const row = await lockTunnel();
          if (!row) { await tx.rollback(); return fail("stale"); }
          if (Number(row.answered) !== 0) { await tx.rollback(); return fail("stale"); }
          const created = (await tx.execute({
            sql: "SELECT created_at FROM cloud_remote_relay_tunnels WHERE id=?",
            args: [tunnelId],
          })).rows[0] as any;
          expiresAtMs = new Date(String(created.created_at)).getTime() + 8 * 3600_000;
          await tx.execute({
            sql: "UPDATE cloud_remote_relay_tunnels SET answered=1,expires_at=? WHERE id=?",
            args: [new Date(expiresAtMs).toISOString(), tunnelId],
          });
        }
        forwarded = { type: "relay.open", announcement: a, fromEndpointId: endpoint, expiresAt: expiresAtMs };
      } else if (input.kind === "data") {
        if (input.sequence < 0 || input.sequence >= Number.MAX_SAFE_INTEGER ||
            input.data.length > Math.floor(16 * 1024 * 4 / 3) + 4) {
          await tx.rollback();
          return fail("invalidFrame");
        }
        if (!/^[A-Za-z0-9_-]*$/.test(input.data) || input.data.length % 4 === 1) {
          await tx.rollback();
          return fail("invalidFrame");
        }
        const decoded = Buffer.from(input.data, "base64url");
        if (decoded.length === 0 || decoded.length > 16 * 1024) {
          await tx.rollback();
          return fail("invalidFrame");
        }
        const row = await lockTunnel();
        if (!row) { await tx.rollback(); return fail("stale"); }
        const current = auth.role === "host" ? Number(row.host_sequence) : Number(row.controller_sequence);
        if (Number(row.answered) === 0 || input.sequence !== current) {
          await tx.rollback();
          return fail("stale");
        }
        await tx.execute({
          sql: auth.role === "host"
            ? "UPDATE cloud_remote_relay_tunnels SET host_sequence=host_sequence+1,closed=0 WHERE id=?"
            : "UPDATE cloud_remote_relay_tunnels SET controller_sequence=controller_sequence+1,closed=0 WHERE id=?",
          args: [tunnelId],
        });
        forwarded = {
          type: "relay.data", tunnelId, sessionId,
          fromDeviceId: auth.deviceId, sequence: input.sequence, data: input.data,
        };
      } else {
        if (input.sequence < 0 || input.sequence >= Number.MAX_SAFE_INTEGER) {
          await tx.rollback();
          return fail("invalidFrame");
        }
        const row = await lockTunnel();
        if (!row) { await tx.rollback(); return fail("stale"); }
        const current = auth.role === "host" ? Number(row.host_sequence) : Number(row.controller_sequence);
        if (input.sequence !== current) { await tx.rollback(); return fail("stale"); }
        await tx.execute({
          sql: auth.role === "host"
            ? "UPDATE cloud_remote_relay_tunnels SET host_sequence=host_sequence+1,closed=1 WHERE id=?"
            : "UPDATE cloud_remote_relay_tunnels SET controller_sequence=controller_sequence+1,closed=1 WHERE id=?",
          args: [tunnelId],
        });
        forwarded = {
          type: "relay.close", tunnelId, sessionId,
          fromDeviceId: auth.deviceId, sequence: input.sequence,
        };
      }

      await tx.commit();
      // Single-node delivery after commit mirrors routing::prepare+send:
      // the state change stands even if the peer socket just dropped.
      if (auth.role === "controller") this.sendToHost(auth.hostId, forwarded);
      else this.sendToSession(sessionId!, forwarded);
      return frame("relay.accepted", { tunnelId, sequence });
    } catch {
      await tx.rollback().catch(() => {});
      return fail("temporaryFailure");
    }
  }

}
