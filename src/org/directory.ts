import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { cachedStmt } from "../db/database.js";
import {
  formatTokenHint,
  generateCsprngToken,
  hashBearerToken,
  ORG_TOKEN_PREFIX,
} from "../security/policy.js";
import type { StudioPrincipal } from "../types.js";

/**
 * Company mode: a member directory stored beside the hub tables. People belong to teams, teams
 * and people receive grants on exact scopes, and each person holds revocable bearer tokens.
 * A member resolves to a StudioPrincipal that owns nothing, so every owner gate in the hub
 * (policies, purge, promotion, eval) stays closed to them.
 */

export const ORG_MEMBER_PRINCIPAL_PREFIX = "member:";
export const DAY_MS = 86_400_000;
export const DEFAULT_ORG_TOKEN_TTL_DAYS = 90;
export const MAX_ORG_TOKEN_TTL_DAYS = 365;
export const DEFAULT_ORG_TOKEN_IDLE_DAYS = 30;
export const MAX_ORG_TOKEN_IDLE_DAYS = 365;
const MAX_IMPORT_ROWS = 50_000;
const MAX_SCOPE_BYTES = 256;

const ORG_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS org_state (
  key   TEXT PRIMARY KEY,
  value INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS org_member (
  id           TEXT PRIMARY KEY,
  email        TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at   INTEGER NOT NULL,
  disabled_at  INTEGER,
  CHECK ((status = 'disabled') = (disabled_at IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS org_team (
  id         TEXT PRIMARY KEY,
  slug       TEXT NOT NULL UNIQUE,
  name       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS org_team_member (
  team_id   TEXT NOT NULL REFERENCES org_team(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES org_member(id) ON DELETE CASCADE,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, member_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS org_team_member_by_member ON org_team_member(member_id);

CREATE TABLE IF NOT EXISTS org_grant (
  id         TEXT PRIMARY KEY,
  member_id  TEXT REFERENCES org_member(id) ON DELETE CASCADE,
  team_id    TEXT REFERENCES org_team(id) ON DELETE CASCADE,
  scope      TEXT NOT NULL,
  access     TEXT NOT NULL CHECK (access IN ('read','write')),
  created_at INTEGER NOT NULL,
  CHECK ((member_id IS NULL) <> (team_id IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS org_grant_member_scope
  ON org_grant(member_id, scope) WHERE member_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS org_grant_team_scope
  ON org_grant(team_id, scope) WHERE team_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS org_grant_by_scope ON org_grant(scope);

CREATE TABLE IF NOT EXISTS org_token (
  id           TEXT PRIMARY KEY,
  member_id    TEXT NOT NULL REFERENCES org_member(id) ON DELETE CASCADE,
  token_hash   TEXT NOT NULL UNIQUE,
  hint         TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('human','agent')),
  label        TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  idle_ttl_ms  INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  revoked_at   INTEGER
);

CREATE INDEX IF NOT EXISTS org_token_by_member ON org_token(member_id);

CREATE TABLE IF NOT EXISTS org_event (
  id     TEXT PRIMARY KEY,
  at     INTEGER NOT NULL,
  actor  TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  detail TEXT
);

CREATE INDEX IF NOT EXISTS org_event_at ON org_event(at);

INSERT OR IGNORE INTO org_state(key, value) VALUES ('generation', 0);
`;

export type OrgAccess = "read" | "write";
export type OrgTokenKind = "human" | "agent";

export interface OrgMember {
  readonly id: string;
  readonly email: string;
  readonly displayName: string;
  readonly status: "active" | "disabled";
  readonly createdAt: number;
  readonly disabledAt: number | null;
}

export interface OrgTeam {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly createdAt: number;
  readonly memberCount: number;
}

export interface OrgGrant {
  readonly id: string;
  readonly subjectKind: "member" | "team";
  /** Member e-mail or team slug. */
  readonly subject: string;
  readonly scope: string;
  readonly access: OrgAccess;
  readonly createdAt: number;
}

export interface OrgTokenInfo {
  readonly id: string;
  readonly memberId: string;
  readonly kind: OrgTokenKind;
  readonly label: string;
  readonly hint: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly idleTtlMs: number;
  readonly lastUsedAt: number;
  readonly revokedAt: number | null;
}

export interface IssueOrgTokenOptions {
  readonly kind?: OrgTokenKind | undefined;
  readonly label?: string | undefined;
  readonly ttlDays?: number | undefined;
  readonly ttlMs?: number | undefined;
  readonly idleDays?: number | undefined;
  readonly idleTtlMs?: number | undefined;
}

export interface IssuedOrgToken extends OrgTokenInfo {
  /** Shown once; only its SHA-256 is stored. */
  readonly token: string;
}

export interface OrgEvent {
  readonly id: string;
  readonly at: number;
  readonly actor: string;
  readonly action: string;
  readonly target: string;
  readonly detail: string | null;
}

export interface OrgMemberInput {
  readonly email: string;
  readonly displayName: string;
  readonly teams?: readonly string[] | undefined;
}

export interface OrgGrantSubject {
  readonly member?: string | undefined;
  readonly team?: string | undefined;
}

export interface OrgScopeAccessRow {
  readonly email: string;
  readonly access: OrgAccess;
  /** "direct" or "team:<slug>". */
  readonly via: string;
}

export class OrgDirectoryError extends Error {
  override readonly name = "OrgDirectoryError";
  readonly code: "not_found" | "conflict" | "invalid";
  constructor(code: "not_found" | "conflict" | "invalid", message: string) {
    super(message);
    this.code = code;
  }
}

const EMAIL_RE = /^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+\.[^\s@\p{Cc}]+$/u;
const TEAM_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SCOPE_RE = /^[^\s\p{Cc}]+$/u;
const CONTROL_RE = /\p{Cc}/u;

function normalizeEmail(raw: string): string {
  const email = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (email.length > 254 || !EMAIL_RE.test(email)) {
    throw new OrgDirectoryError("invalid", "member e-mail must look like name@domain.tld");
  }
  return email;
}

function normalizeLabel(raw: string, what: string, max: number, allowEmpty = false): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if ((!allowEmpty && value === "") || value.length > max || CONTROL_RE.test(value)) {
    throw new OrgDirectoryError(
      "invalid",
      `${what} must be ${allowEmpty ? 0 : 1} to ${max} printable characters`,
    );
  }
  return value;
}

function normalizeTeamSlug(raw: string): string {
  const slug = typeof raw === "string" ? raw.trim() : "";
  if (!TEAM_SLUG_RE.test(slug)) {
    throw new OrgDirectoryError(
      "invalid",
      "team slug must be 1 to 63 lowercase letters, digits or hyphens",
    );
  }
  return slug;
}

function normalizeScope(raw: string): string {
  if (
    typeof raw !== "string" ||
    !SCOPE_RE.test(raw) ||
    Buffer.byteLength(raw, "utf8") > MAX_SCOPE_BYTES
  ) {
    throw new OrgDirectoryError(
      "invalid",
      `scope must be 1 to ${MAX_SCOPE_BYTES} UTF-8 bytes without whitespace`,
    );
  }
  return raw;
}

function mapMember(row: Record<string, unknown>): OrgMember {
  return {
    id: row["id"] as string,
    email: row["email"] as string,
    displayName: row["display_name"] as string,
    status: row["status"] as "active" | "disabled",
    createdAt: row["created_at"] as number,
    disabledAt: (row["disabled_at"] as number | null) ?? null,
  };
}

function mapToken(row: Record<string, unknown>): OrgTokenInfo {
  return {
    id: row["id"] as string,
    memberId: row["member_id"] as string,
    kind: row["kind"] as OrgTokenKind,
    label: row["label"] as string,
    hint: row["hint"] as string,
    createdAt: row["created_at"] as number,
    expiresAt: row["expires_at"] as number,
    idleTtlMs: row["idle_ttl_ms"] as number,
    lastUsedAt: row["last_used_at"] as number,
    revokedAt: (row["revoked_at"] as number | null) ?? null,
  };
}

function resolveDurationMs(
  what: string,
  days: number | undefined,
  ms: number | undefined,
  defaultMs: number,
  maxDays: number,
): number {
  if (days !== undefined && ms !== undefined) {
    throw new OrgDirectoryError("invalid", `${what} cannot specify both days and milliseconds`);
  }
  const maxMs = maxDays * DAY_MS;
  if (days !== undefined) {
    if (!Number.isInteger(days) || days < 1 || days > maxDays) {
      throw new OrgDirectoryError(
        "invalid",
        `${what} days must be an integer between 1 and ${maxDays}`,
      );
    }
    return days * DAY_MS;
  }
  if (ms !== undefined) {
    if (!Number.isInteger(ms) || ms < 1 || ms > maxMs) {
      throw new OrgDirectoryError(
        "invalid",
        `${what} duration must be an integer between 1 and ${maxMs} ms`,
      );
    }
    return ms;
  }
  return defaultMs;
}

function newId(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString("hex")}`;
}

function accessLists(rows: readonly { scope: string; access: string }[]): {
  readonly readable: string[];
  readonly writable: string[];
} {
  const readable = new Set<string>();
  const writable = new Set<string>();
  for (const row of rows) {
    readable.add(row.scope);
    if (row.access === "write") writable.add(row.scope);
  }
  return { readable: [...readable].sort(), writable: [...writable].sort() };
}

export interface OrgDirectoryOptions {
  /** Who is changing the directory; recorded on every event. */
  readonly actor?: string | undefined;
  readonly clock?: { now(): number } | undefined;
}

export class OrgDirectory {
  private readonly db: DatabaseSync;
  private readonly actor: string;
  private readonly clock: { now(): number };
  private readonly authStmt: StatementSync;
  private readonly touchTokenStmt: StatementSync;
  private readonly accessStmt: StatementSync;
  private readonly generationStmt: StatementSync;
  private readonly hasTickets: boolean;

  constructor(db: DatabaseSync, options: OrgDirectoryOptions = {}) {
    this.db = db;
    this.actor = options.actor ?? "owner";
    this.clock = options.clock ?? { now: () => Date.now() };
    this.tx(() => {
      this.db.exec(ORG_SCHEMA_SQL);
      const tokenCols = new Set(
        (this.db.prepare("PRAGMA table_info(org_token)").all() as { name: string }[]).map(
          (c) => c.name,
        ),
      );
      if (!tokenCols.has("expires_at")) {
        this.db.exec("ALTER TABLE org_token ADD COLUMN expires_at INTEGER");
        this.db
          .prepare("UPDATE org_token SET expires_at = created_at + ? WHERE expires_at IS NULL")
          .run(DEFAULT_ORG_TOKEN_TTL_DAYS * DAY_MS);
      }
      if (!tokenCols.has("idle_ttl_ms")) {
        this.db.exec("ALTER TABLE org_token ADD COLUMN idle_ttl_ms INTEGER");
        this.db
          .prepare("UPDATE org_token SET idle_ttl_ms = ? WHERE idle_ttl_ms IS NULL")
          .run(DEFAULT_ORG_TOKEN_IDLE_DAYS * DAY_MS);
      }
      if (!tokenCols.has("last_used_at")) {
        this.db.exec("ALTER TABLE org_token ADD COLUMN last_used_at INTEGER");
        this.db
          .prepare("UPDATE org_token SET last_used_at = created_at WHERE last_used_at IS NULL")
          .run();
      }
      this.db.exec("CREATE INDEX IF NOT EXISTS org_token_by_expires ON org_token(expires_at)");
    });
    this.authStmt = db.prepare(
      `SELECT t.id AS token_id, t.kind AS kind, m.id AS member_id,
              t.idle_ttl_ms AS idle_ttl_ms, t.last_used_at AS last_used_at
       FROM org_token t
       JOIN org_member m ON m.id = t.member_id
       WHERE t.token_hash = ?
         AND t.revoked_at IS NULL
         AND m.status = 'active'
         AND t.expires_at > ?
         AND (t.last_used_at + t.idle_ttl_ms) > ?`,
    );
    this.touchTokenStmt = db.prepare("UPDATE org_token SET last_used_at = ? WHERE id = ?");
    this.accessStmt = db.prepare(
      `SELECT scope, access FROM org_grant WHERE member_id = ?
       UNION ALL
       SELECT g.scope, g.access
       FROM org_grant g
       JOIN org_team_member tm ON tm.team_id = g.team_id
       WHERE tm.member_id = ?`,
    );
    this.generationStmt = db.prepare("SELECT value FROM org_state WHERE key = 'generation'");
    this.hasTickets =
      (
        db
          .prepare(
            "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'attachment_ticket'",
          )
          .get() as { n: number }
      ).n === 1;
  }

  private tx<T>(fn: () => T): T {
    if (this.db.isTransaction) {
      throw new OrgDirectoryError("invalid", "directory change attempted inside a transaction");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      if (this.db.isTransaction) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // the original error is the one worth reporting
        }
      }
      throw err;
    }
  }

  /** Records the change and moves the generation so live sessions are re-checked. */
  private record(action: string, target: string, detail?: string): void {
    cachedStmt(
      this.db,
      "INSERT INTO org_event(id, at, actor, action, target, detail) VALUES (?,?,?,?,?,?)",
    ).run(`evt_${randomUUID()}`, this.clock.now(), this.actor, action, target, detail ?? null);
    cachedStmt(this.db, "UPDATE org_state SET value = value + 1 WHERE key = 'generation'").run();
  }

  /** Changes on every directory mutation, including ones made by another process. */
  generation(): number {
    return (this.generationStmt.get() as { value: number } | undefined)?.value ?? 0;
  }

  // ------------------------------------------------------------------ members

  getMember(ref: string): OrgMember | undefined {
    const key = typeof ref === "string" ? ref.trim() : "";
    const row = cachedStmt(this.db, "SELECT * FROM org_member WHERE id = ? OR email = ?").get(
      key,
      key.toLowerCase(),
    ) as Record<string, unknown> | undefined;
    return row ? mapMember(row) : undefined;
  }

  private requireMember(ref: string): OrgMember {
    const member = this.getMember(ref);
    if (!member) throw new OrgDirectoryError("not_found", `member not found: ${ref}`);
    return member;
  }

  private requireTeam(slug: string): { readonly id: string; readonly slug: string } {
    const row = cachedStmt(this.db, "SELECT id, slug FROM org_team WHERE slug = ?").get(
      typeof slug === "string" ? slug.trim() : "",
    ) as { id: string; slug: string } | undefined;
    if (!row) throw new OrgDirectoryError("not_found", `team not found: ${slug}`);
    return row;
  }

  private insertMember(email: string, displayName: string): OrgMember {
    const id = newId("mem");
    cachedStmt(
      this.db,
      "INSERT INTO org_member(id, email, display_name, created_at) VALUES (?,?,?,?)",
    ).run(id, email, displayName, this.clock.now());
    this.record("member.add", id);
    return this.requireMember(id);
  }

  private joinTeam(teamId: string, memberId: string): boolean {
    const res = cachedStmt(
      this.db,
      "INSERT OR IGNORE INTO org_team_member(team_id, member_id, joined_at) VALUES (?,?,?)",
    ).run(teamId, memberId, this.clock.now());
    return res.changes === 1;
  }

  addMember(input: OrgMemberInput): OrgMember {
    const email = normalizeEmail(input.email);
    const displayName = normalizeLabel(input.displayName, "member name", 200);
    const teams = (input.teams ?? []).map(normalizeTeamSlug);
    return this.tx(() => {
      if (this.getMember(email)) {
        throw new OrgDirectoryError("conflict", `member already exists: ${email}`);
      }
      const member = this.insertMember(email, displayName);
      for (const slug of teams) {
        const team = this.requireTeam(slug);
        if (this.joinTeam(team.id, member.id)) this.record("team.join", member.id, slug);
      }
      return member;
    });
  }

  /**
   * Onboards a roster in one transaction. An e-mail already in the directory takes the roster's
   * name and keeps its status, tokens and existing teams; teams named in the roster are created
   * when missing. Importing never removes a membership.
   */
  importMembers(rows: readonly OrgMemberInput[]): {
    readonly created: number;
    readonly updated: number;
    readonly teamsCreated: number;
    readonly memberships: number;
  } {
    if (rows.length > MAX_IMPORT_ROWS) {
      throw new OrgDirectoryError("invalid", `import is limited to ${MAX_IMPORT_ROWS} rows`);
    }
    const normalized = rows.map((row, index) => {
      try {
        return {
          email: normalizeEmail(row.email),
          displayName: normalizeLabel(row.displayName, "member name", 200),
          teams: [...new Set((row.teams ?? []).map(normalizeTeamSlug))],
        };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new OrgDirectoryError("invalid", `row ${index + 1}: ${reason}`);
      }
    });
    return this.tx(() => {
      let created = 0;
      let updated = 0;
      let teamsCreated = 0;
      let memberships = 0;
      const teamIds = new Map<string, string>();
      for (const row of normalized) {
        let member = this.getMember(row.email);
        if (member) {
          updated += 1;
          if (member.displayName !== row.displayName) {
            cachedStmt(this.db, "UPDATE org_member SET display_name = ? WHERE id = ?").run(
              row.displayName,
              member.id,
            );
            this.record("member.rename", member.id);
          }
        } else {
          member = this.insertMember(row.email, row.displayName);
          created += 1;
        }
        for (const slug of row.teams) {
          let teamId = teamIds.get(slug);
          if (!teamId) {
            const found = cachedStmt(this.db, "SELECT id FROM org_team WHERE slug = ?").get(slug) as
              | { id: string }
              | undefined;
            if (found) {
              teamId = found.id;
            } else {
              teamId = newId("team");
              cachedStmt(
                this.db,
                "INSERT INTO org_team(id, slug, name, created_at) VALUES (?,?,?,?)",
              ).run(teamId, slug, slug, this.clock.now());
              this.record("team.add", teamId, slug);
              teamsCreated += 1;
            }
            teamIds.set(slug, teamId);
          }
          if (this.joinTeam(teamId, member.id)) {
            this.record("team.join", member.id, slug);
            memberships += 1;
          }
        }
      }
      return { created, updated, teamsCreated, memberships };
    });
  }

  listMembers(
    options: {
      readonly status?: "active" | "disabled" | undefined;
      readonly limit?: number | undefined;
      readonly offset?: number | undefined;
    } = {},
  ): OrgMember[] {
    const limit = Math.max(1, Math.min(1_000, Math.trunc(options.limit ?? 100)));
    const offset = Math.max(0, Math.trunc(options.offset ?? 0));
    const rows = (
      options.status
        ? cachedStmt(
            this.db,
            "SELECT * FROM org_member WHERE status = ? ORDER BY email LIMIT ? OFFSET ?",
          ).all(options.status, limit, offset)
        : cachedStmt(this.db, "SELECT * FROM org_member ORDER BY email LIMIT ? OFFSET ?").all(
            limit,
            offset,
          )
    ) as Record<string, unknown>[];
    return rows.map(mapMember);
  }

  /** Offboarding: the next request fails, every credential dies, pending tickets are voided. */
  disableMember(ref: string): OrgMember {
    return this.tx(() => {
      const member = this.requireMember(ref);
      const now = this.clock.now();
      cachedStmt(
        this.db,
        "UPDATE org_member SET status = 'disabled', disabled_at = ? WHERE id = ?",
      ).run(now, member.id);
      this.dropCredentials(member.id, now);
      this.record("member.disable", member.id);
      return this.requireMember(member.id);
    });
  }

  /** Restores the membership only; the person needs a newly issued token. */
  enableMember(ref: string): OrgMember {
    return this.tx(() => {
      const member = this.requireMember(ref);
      cachedStmt(
        this.db,
        "UPDATE org_member SET status = 'active', disabled_at = NULL WHERE id = ?",
      ).run(member.id);
      this.record("member.enable", member.id);
      return this.requireMember(member.id);
    });
  }

  /** Erases the person's directory record; hub content they wrote keeps the opaque member id. */
  removeMember(ref: string): boolean {
    return this.tx(() => {
      const member = this.getMember(ref);
      if (!member) return false;
      this.dropCredentials(member.id, this.clock.now());
      cachedStmt(this.db, "DELETE FROM org_member WHERE id = ?").run(member.id);
      this.record("member.remove", member.id);
      return true;
    });
  }

  private dropCredentials(memberId: string, now: number): void {
    cachedStmt(
      this.db,
      "UPDATE org_token SET revoked_at = ? WHERE member_id = ? AND revoked_at IS NULL",
    ).run(now, memberId);
    if (this.hasTickets) {
      cachedStmt(this.db, "DELETE FROM attachment_ticket WHERE principal_id = ?").run(
        `${ORG_MEMBER_PRINCIPAL_PREFIX}${memberId}`,
      );
    }
  }

  // -------------------------------------------------------------------- teams

  createTeam(input: { readonly slug: string; readonly name: string }): OrgTeam {
    const slug = normalizeTeamSlug(input.slug);
    const name = normalizeLabel(input.name, "team name", 200);
    return this.tx(() => {
      if (this.db.prepare("SELECT 1 FROM org_team WHERE slug = ?").get(slug)) {
        throw new OrgDirectoryError("conflict", `team already exists: ${slug}`);
      }
      const id = newId("team");
      const createdAt = this.clock.now();
      this.db
        .prepare("INSERT INTO org_team(id, slug, name, created_at) VALUES (?,?,?,?)")
        .run(id, slug, name, createdAt);
      this.record("team.add", id, slug);
      return { id, slug, name, createdAt, memberCount: 0 };
    });
  }

  listTeams(): OrgTeam[] {
    const rows = this.db
      .prepare(
        `SELECT t.id, t.slug, t.name, t.created_at,
                (SELECT count(*) FROM org_team_member tm WHERE tm.team_id = t.id) AS member_count
         FROM org_team t ORDER BY t.slug`,
      )
      .all() as Record<string, unknown>[];
    return rows.map((r) => ({
      id: r["id"] as string,
      slug: r["slug"] as string,
      name: r["name"] as string,
      createdAt: r["created_at"] as number,
      memberCount: r["member_count"] as number,
    }));
  }

  addTeamMember(teamSlug: string, memberRef: string): void {
    this.tx(() => {
      const team = this.requireTeam(teamSlug);
      const member = this.requireMember(memberRef);
      if (this.joinTeam(team.id, member.id)) this.record("team.join", member.id, team.slug);
    });
  }

  removeTeamMember(teamSlug: string, memberRef: string): boolean {
    return this.tx(() => {
      const team = this.requireTeam(teamSlug);
      const member = this.requireMember(memberRef);
      const res = this.db
        .prepare("DELETE FROM org_team_member WHERE team_id = ? AND member_id = ?")
        .run(team.id, member.id);
      if (res.changes === 0) return false;
      this.record("team.leave", member.id, team.slug);
      return true;
    });
  }

  // ------------------------------------------------------------------- grants

  private resolveSubject(subject: OrgGrantSubject): {
    readonly column: "member_id" | "team_id";
    readonly id: string;
    readonly label: string;
  } {
    const hasMember = typeof subject.member === "string" && subject.member.trim() !== "";
    const hasTeam = typeof subject.team === "string" && subject.team.trim() !== "";
    if (hasMember === hasTeam) {
      throw new OrgDirectoryError("invalid", "a grant names exactly one member or one team");
    }
    if (hasMember) {
      const member = this.requireMember(subject.member as string);
      return { column: "member_id", id: member.id, label: `member:${member.id}` };
    }
    const team = this.requireTeam(subject.team as string);
    return { column: "team_id", id: team.id, label: `team:${team.slug}` };
  }

  /** Sets the access a member or team has on one exact scope; "write" includes "read". */
  grant(input: OrgGrantSubject & { readonly scope: string; readonly access: OrgAccess }): void {
    const scope = normalizeScope(input.scope);
    if (input.access !== "read" && input.access !== "write") {
      throw new OrgDirectoryError("invalid", 'access must be "read" or "write"');
    }
    this.tx(() => {
      const subject = this.resolveSubject(input);
      const existing = cachedStmt(
        this.db,
        `SELECT id FROM org_grant WHERE ${subject.column} = ? AND scope = ?`,
      ).get(subject.id, scope) as { id: string } | undefined;
      if (existing) {
        cachedStmt(this.db, "UPDATE org_grant SET access = ? WHERE id = ?").run(
          input.access,
          existing.id,
        );
      } else {
        cachedStmt(
          this.db,
          `INSERT INTO org_grant(id, ${subject.column}, scope, access, created_at) VALUES (?,?,?,?,?)`,
        ).run(newId("grt"), subject.id, scope, input.access, this.clock.now());
      }
      this.record("grant.set", subject.label, `${input.access} ${scope}`);
    });
  }

  revokeGrant(input: OrgGrantSubject & { readonly scope: string }): boolean {
    const scope = normalizeScope(input.scope);
    return this.tx(() => {
      const subject = this.resolveSubject(input);
      const res = this.db
        .prepare(`DELETE FROM org_grant WHERE ${subject.column} = ? AND scope = ?`)
        .run(subject.id, scope);
      if (res.changes === 0) return false;
      this.record("grant.revoke", subject.label, scope);
      return true;
    });
  }

  listGrants(filter: OrgGrantSubject & { readonly scope?: string | undefined } = {}): OrgGrant[] {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.member !== undefined) {
      where.push("g.member_id = ?");
      params.push(this.requireMember(filter.member).id);
    }
    if (filter.team !== undefined) {
      where.push("g.team_id = ?");
      params.push(this.requireTeam(filter.team).id);
    }
    if (filter.scope !== undefined) {
      where.push("g.scope = ?");
      params.push(filter.scope);
    }
    const rows = this.db
      .prepare(
        `SELECT g.id, g.scope, g.access, g.created_at, m.email AS email, t.slug AS slug
         FROM org_grant g
         LEFT JOIN org_member m ON m.id = g.member_id
         LEFT JOIN org_team t ON t.id = g.team_id
         ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY g.scope, COALESCE(t.slug, m.email)
         LIMIT 5000`,
      )
      .all(...params) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: r["id"] as string,
      subjectKind: r["slug"] === null ? "member" : "team",
      subject: (r["slug"] ?? r["email"]) as string,
      scope: r["scope"] as string,
      access: r["access"] as OrgAccess,
      createdAt: r["created_at"] as number,
    }));
  }

  /** What one person can reach, whatever their current status. */
  effectiveAccess(memberRef: string): {
    readonly readable: string[];
    readonly writable: string[];
  } {
    const member = this.requireMember(memberRef);
    return accessLists(
      this.accessStmt.all(member.id, member.id) as { scope: string; access: string }[],
    );
  }

  /** Which active people can reach one scope, and through which grant. */
  scopeAccess(scope: string): OrgScopeAccessRow[] {
    const rows = this.db
      .prepare(
        `SELECT m.email AS email, g.access AS access, 'direct' AS via
         FROM org_grant g JOIN org_member m ON m.id = g.member_id
         WHERE g.scope = ? AND m.status = 'active'
         UNION ALL
         SELECT m.email, g.access, 'team:' || t.slug
         FROM org_grant g
         JOIN org_team t ON t.id = g.team_id
         JOIN org_team_member tm ON tm.team_id = t.id
         JOIN org_member m ON m.id = tm.member_id
         WHERE g.scope = ? AND m.status = 'active'`,
      )
      .all(scope, scope) as { email: string; access: OrgAccess; via: string }[];
    const best = new Map<string, OrgScopeAccessRow>();
    for (const row of rows) {
      const current = best.get(row.email);
      const stronger =
        current === undefined || (current.access === "read" && row.access === "write");
      const sameButDirect =
        current !== undefined && current.access === row.access && row.via === "direct";
      if (stronger || sameButDirect) {
        best.set(row.email, { email: row.email, access: row.access, via: row.via });
      }
    }
    return [...best.values()].sort((a, b) => a.email.localeCompare(b.email));
  }

  // ------------------------------------------------------------------- tokens

  issueToken(memberRef: string, options: IssueOrgTokenOptions = {}): IssuedOrgToken {
    const kind = options.kind ?? "agent";
    if (kind !== "human" && kind !== "agent") {
      throw new OrgDirectoryError("invalid", 'token kind must be "human" or "agent"');
    }
    const label = normalizeLabel(options.label ?? "", "token label", 100, true);
    const ttlMs = resolveDurationMs(
      "token ttl",
      options.ttlDays,
      options.ttlMs,
      DEFAULT_ORG_TOKEN_TTL_DAYS * DAY_MS,
      MAX_ORG_TOKEN_TTL_DAYS,
    );
    const idleTtlMs = resolveDurationMs(
      "token idle ttl",
      options.idleDays,
      options.idleTtlMs,
      Math.min(DEFAULT_ORG_TOKEN_IDLE_DAYS * DAY_MS, ttlMs),
      MAX_ORG_TOKEN_IDLE_DAYS,
    );
    if (idleTtlMs > ttlMs) {
      throw new OrgDirectoryError("invalid", "token idle ttl cannot exceed absolute token ttl");
    }
    return this.tx(() => {
      const member = this.requireMember(memberRef);
      if (member.status !== "active") {
        throw new OrgDirectoryError("conflict", `member is disabled: ${member.email}`);
      }
      const token = generateCsprngToken(ORG_TOKEN_PREFIX);
      const now = this.clock.now();
      const info: OrgTokenInfo = {
        id: newId("tok"),
        memberId: member.id,
        kind,
        label,
        hint: formatTokenHint(token),
        createdAt: now,
        expiresAt: now + ttlMs,
        idleTtlMs,
        lastUsedAt: now,
        revokedAt: null,
      };
      cachedStmt(
        this.db,
        `INSERT INTO org_token(
           id, member_id, token_hash, hint, kind, label,
           created_at, expires_at, idle_ttl_ms, last_used_at
         ) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        info.id,
        member.id,
        hashBearerToken(token),
        info.hint,
        kind,
        label,
        info.createdAt,
        info.expiresAt,
        info.idleTtlMs,
        info.lastUsedAt,
      );
      this.record("token.issue", member.id, info.id);
      return { ...info, token };
    });
  }

  revokeToken(tokenId: string): boolean {
    return this.tx(() => {
      const row = this.db
        .prepare("SELECT member_id FROM org_token WHERE id = ? AND revoked_at IS NULL")
        .get(tokenId) as { member_id: string } | undefined;
      if (!row) return false;
      this.db
        .prepare("UPDATE org_token SET revoked_at = ? WHERE id = ?")
        .run(this.clock.now(), tokenId);
      this.record("token.revoke", row.member_id, tokenId);
      return true;
    });
  }

  listTokens(memberRef: string): OrgTokenInfo[] {
    const member = this.requireMember(memberRef);
    const rows = this.db
      .prepare(
        `SELECT id, member_id, kind, label, hint, created_at, expires_at, idle_ttl_ms, last_used_at, revoked_at
         FROM org_token WHERE member_id = ? ORDER BY created_at, id`,
      )
      .all(member.id) as Record<string, unknown>[];
    return rows.map(mapToken);
  }

  /**
   * Resolves a bearer token against the database on every call, so a disabled member, a revoked
   * or expired token, or a changed grant takes effect on the very next request, from any process.
   */
  authenticate(
    authorizationHeader: string | undefined,
    options?: { readonly touchLastUsed?: boolean | undefined },
  ): StudioPrincipal | undefined {
    if (!authorizationHeader?.startsWith("Bearer ")) return undefined;
    const token = authorizationHeader.slice("Bearer ".length).trim();
    if (!token.startsWith(`${ORG_TOKEN_PREFIX}_`)) return undefined;
    const now = this.clock.now();
    const row = this.authStmt.get(hashBearerToken(token), now, now) as
      | {
          token_id: string;
          kind: OrgTokenKind;
          member_id: string;
          idle_ttl_ms: number;
          last_used_at: number;
        }
      | undefined;
    if (!row) return undefined;
    if (options?.touchLastUsed !== false) {
      // Throttled touch keeps idle expiry accurate without turning burst reads into write contention.
      const touchStep = Math.min(60_000, Math.floor(row.idle_ttl_ms / 4));
      if (now - row.last_used_at >= touchStep) {
        this.touchTokenStmt.run(now, row.token_id);
      }
    }
    const access = accessLists(
      this.accessStmt.all(row.member_id, row.member_id) as { scope: string; access: string }[],
    );
    return {
      id: `${ORG_MEMBER_PRINCIPAL_PREFIX}${row.member_id}`,
      readable: access.readable,
      writable: access.writable,
      promotable: [],
      owned: [],
      pinnable: [],
      trustCeiling: "agent",
      cleanRoomMode: "strict_mit",
      actorKind: row.kind,
      provenance: {
        agent: row.kind === "human" ? "member" : "member-agent",
        harness: "relembra-studio",
        model: "external",
        host: "org",
      },
    };
  }

  /**
   * Re-resolves a principal captured earlier (an ingest job still in flight). Principals that are
   * not members pass through; a member gets today's grants, or `undefined` once no longer active.
   */
  refresh(principal: StudioPrincipal): StudioPrincipal | undefined {
    if (!principal.id.startsWith(ORG_MEMBER_PRINCIPAL_PREFIX)) return principal;
    const memberId = principal.id.slice(ORG_MEMBER_PRINCIPAL_PREFIX.length);
    const active = cachedStmt(
      this.db,
      "SELECT 1 FROM org_member WHERE id = ? AND status = 'active'",
    ).get(memberId);
    if (!active) return undefined;
    const access = accessLists(
      this.accessStmt.all(memberId, memberId) as { scope: string; access: string }[],
    );
    return { ...principal, readable: access.readable, writable: access.writable };
  }

  // ------------------------------------------------------------------ reports

  stats(): {
    readonly members: number;
    readonly activeMembers: number;
    readonly teams: number;
    readonly grants: number;
    readonly activeTokens: number;
  } {
    const now = this.clock.now();
    const row = this.db
      .prepare(
        `SELECT
           (SELECT count(*) FROM org_member) AS members,
           (SELECT count(*) FROM org_member WHERE status = 'active') AS active_members,
           (SELECT count(*) FROM org_team) AS teams,
           (SELECT count(*) FROM org_grant) AS grants,
           (SELECT count(*) FROM org_token t JOIN org_member m ON m.id = t.member_id
             WHERE t.revoked_at IS NULL
               AND m.status = 'active'
               AND t.expires_at > ?
               AND (t.last_used_at + t.idle_ttl_ms) > ?) AS active_tokens`,
      )
      .get(now, now) as Record<string, number>;
    return {
      members: row["members"] ?? 0,
      activeMembers: row["active_members"] ?? 0,
      teams: row["teams"] ?? 0,
      grants: row["grants"] ?? 0,
      activeTokens: row["active_tokens"] ?? 0,
    };
  }

  listEvents(limit = 100): OrgEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM org_event ORDER BY at DESC, rowid DESC LIMIT ?")
      .all(Math.max(1, Math.min(1_000, Math.trunc(limit)))) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: r["id"] as string,
      at: r["at"] as number,
      actor: r["actor"] as string,
      action: r["action"] as string,
      target: r["target"] as string,
      detail: (r["detail"] as string | null) ?? null,
    }));
  }
}
