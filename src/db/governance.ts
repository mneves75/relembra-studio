import { type Clock, ScopeDeniedError } from "relembra";
import {
  ExternalFetchBlockedError,
  isStudioOwner,
  requireOwned,
  strictestCleanRoomMode,
} from "../security/policy.js";
import { sanitizeDiagnosticMessage } from "../security/secrets.js";
import type {
  AuditReadEntry,
  CleanRoomMode,
  ScopePolicy,
  SecurityAuditEvent,
  StudioPrincipal,
} from "../types.js";
import { columns, IN, list, newId, type Sql } from "./sql.js";

const POLICY = columns(
  "p",
  "scope allow_external_fetch clean_room_mode default_freshness_days updated_at",
);
const AUDIT = columns("r", "id at actor action scope query_hash result_count egress detail");
const EVENT = columns("e", "id at actor event_type scope outcome detail");

type Stored<T, Flag extends keyof T> = Omit<T, Flag> & Readonly<Record<Flag, 0 | 1>>;

/** What applies to each of these scopes. One nobody configured has the defaults below. */
export function scopePolicies(sql: Sql, scopes: readonly string[]): ScopePolicy[] {
  const rows = sql.all<Stored<ScopePolicy, "allowExternalFetch">>(
    `SELECT ${POLICY} FROM scope_policy p WHERE p.scope ${IN}`,
    list(scopes),
  );
  const saved = new Map(rows.map((row) => [row.scope, row]));
  return scopes.map((scope) => {
    const row = saved.get(scope);
    const isClient = scope.startsWith("client/");
    if (row) return { ...row, allowExternalFetch: row.allowExternalFetch === 1 && !isClient };
    return {
      scope,
      allowExternalFetch: !isClient,
      cleanRoomMode: isClient ? "strict_mit" : "standard",
      defaultFreshnessDays: 30,
      updatedAt: 0,
    };
  });
}

/** The strictest of the reader's own mode, the policy of each scope, and what was asked for. */
export function cleanRoomModeFor(
  sql: Sql,
  principal: StudioPrincipal,
  scopes: readonly string[],
  requested: CleanRoomMode = "unrestricted",
): CleanRoomMode {
  const policies = scopePolicies(sql, scopes).map((policy) => policy.cleanRoomMode);
  return strictestCleanRoomMode([principal.cleanRoomMode, requested, ...policies]);
}

const DENIALS = ["auth_denied", "host_origin_denied", "launch_code_denied"];
const DENIAL = `(${DENIALS.map((type) => `'${type}'`).join(", ")})`;
// Limited like a denial but never pruned with them: it takes a valid owner or agent token to cause
// one, so a flood of anonymous denials must not push it out of the trail.
const RATE_LIMITED_EVENT_TYPES = new Set([...DENIALS, "local_credential_on_public_origin"]);
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 10;
const MAX_DENIAL_ROWS = 500;

/** Scope policies, and the record of who read and who was refused. */
export function governance({ sql, clock }: { readonly sql: Sql; readonly clock: Clock }) {
  const windows = new Map<string, { readonly start: number; count: number }>();

  /** A refused request must not cost one database write each. */
  const isOverLimit = (eventType: string, now: number) => {
    if (!RATE_LIMITED_EVENT_TYPES.has(eventType)) return false;
    const window = windows.get(eventType);
    if (window && now - window.start < WINDOW_MS) return ++window.count > MAX_PER_WINDOW;
    windows.set(eventType, { start: now, count: 1 });
    return false;
  };

  const recordSecurityEvent = (event: {
    readonly actor: string;
    readonly eventType: string;
    readonly scope?: string | null | undefined;
    readonly outcome: string;
    readonly detail?: string | undefined;
  }): void => {
    const now = clock.now();
    if (isOverLimit(event.eventType, now)) return;
    sql.insert("security_audit_event", {
      id: newId("sec"),
      at: now,
      actor: event.actor,
      event_type: event.eventType,
      scope: event.scope,
      outcome: event.outcome,
      detail: event.detail && sanitizeDiagnosticMessage(event.detail, 240),
    });
    if (DENIALS.includes(event.eventType)) {
      sql.run(
        `DELETE FROM security_audit_event WHERE id IN (
           SELECT id FROM security_audit_event WHERE event_type IN ${DENIAL}
           ORDER BY at DESC, id DESC LIMIT -1 OFFSET ?)`,
        MAX_DENIAL_ROWS,
      );
    }
  };

  const getScopePolicy = (principal: StudioPrincipal, scope: string): ScopePolicy => {
    if (!principal.readable.includes(scope) && !principal.owned.includes(scope)) {
      throw new ScopeDeniedError("read");
    }
    return scopePolicies(sql, [scope])[0] as ScopePolicy;
  };

  return {
    getScopePolicy,

    requireFetchAllowed(principal: StudioPrincipal, scope: string): void {
      if (getScopePolicy(principal, scope).allowExternalFetch) return;
      throw new ExternalFetchBlockedError(
        `external fetch is blocked in scope "${scope}" (client/* or allow_external_fetch=0)`,
      );
    },

    listScopePolicies(principal: StudioPrincipal): ScopePolicy[] {
      return scopePolicies(sql, [...new Set([...principal.readable, ...principal.owned])].sort());
    },

    setScopePolicy(
      principal: StudioPrincipal,
      input: {
        readonly scope: string;
        readonly allowExternalFetch?: boolean | undefined;
        readonly cleanRoomMode?: CleanRoomMode | undefined;
        readonly defaultFreshnessDays?: number | undefined;
      },
    ): ScopePolicy {
      const { scope } = input;
      requireOwned(principal, scope);
      const current = getScopePolicy(principal, scope);
      const allowExternalFetch = input.allowExternalFetch ?? current.allowExternalFetch;
      const cleanRoomMode = input.cleanRoomMode ?? current.cleanRoomMode;
      if (scope.startsWith("client/") && allowExternalFetch) throw new ScopeDeniedError("own");
      sql.transaction(() => {
        sql.run("DELETE FROM scope_policy WHERE scope = ?", scope);
        sql.insert("scope_policy", {
          scope,
          allow_external_fetch: allowExternalFetch,
          clean_room_mode: cleanRoomMode,
          default_freshness_days: input.defaultFreshnessDays ?? current.defaultFreshnessDays,
          updated_at: clock.now(),
        });
        recordSecurityEvent({
          actor: principal.id,
          eventType: "policy_updated",
          scope,
          outcome: "ok",
          detail: `mode=${cleanRoomMode} fetch=${Number(allowExternalFetch)}`,
        });
      });
      return getScopePolicy(principal, scope);
    },

    recordSecurityEvent,

    /** At least 60 of every 100 rows are not denials, so a flood of those hides nothing else. */
    listSecurityEvents(principal: StudioPrincipal, limit = 100): SecurityAuditEvent[] {
      if (!isStudioOwner(principal)) return [];
      const most = Math.max(1, Math.trunc(limit));
      const newest = (which: "IN" | "NOT IN") =>
        sql.all<SecurityAuditEvent>(
          `SELECT ${EVENT} FROM security_audit_event e WHERE e.event_type ${which} ${DENIAL}
           ORDER BY e.at DESC, e.id DESC LIMIT ?`,
          most,
        );
      const denials = newest("IN");
      const room = Math.max(Math.ceil(most * 0.6), most - denials.length);
      const others = newest("NOT IN").slice(0, room);
      return [...others, ...denials.slice(0, most - others.length)].sort((a, b) => b.at - a.at);
    },

    recordAudit(entry: {
      readonly actor: string;
      readonly action: string;
      readonly scope: string;
      readonly queryHash?: string | undefined;
      readonly resultCount?: number | undefined;
      readonly egress?: boolean | undefined;
      readonly detail?: string | undefined;
    }): string {
      const id = newId("aud");
      sql.insert("audit_read", {
        id,
        at: clock.now(),
        actor: entry.actor,
        action: entry.action,
        scope: entry.scope,
        query_hash: entry.queryHash,
        result_count: entry.resultCount,
        egress: entry.egress ?? false,
        detail: entry.detail,
      });
      return id;
    },

    /** Says how something ended that was recorded before it began. */
    updateAudit(id: string, detail: string): void {
      sql.update("audit_read", id, { detail });
    },

    /**
     * A scope's owner sees every reader's trail there. Anyone else sees only the rows they caused,
     * so sharing a scope never reveals what colleagues searched for.
     */
    listAuditReads(principal: StudioPrincipal, limit = 100): AuditReadEntry[] {
      const rows = sql.all<Stored<AuditReadEntry, "egress">>(
        `SELECT ${AUDIT} FROM audit_read r
         WHERE r.scope ${IN} OR (r.actor = ? AND r.scope ${IN})
         ORDER BY r.at DESC LIMIT ?`,
        list(principal.owned),
        principal.id,
        list(principal.readable),
        limit,
      );
      return rows.map((row) => ({ ...row, egress: row.egress === 1 }));
    },

    /** Changes whenever another connection or process commits to this database. */
    externalVersion(): unknown {
      return sql.get<{ data_version: number }>("PRAGMA data_version")?.data_version;
    },
  };
}
