import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { columns, createSql, type Sql } from "../db/sql.js";
import {
  formatTokenHint,
  generateCsprngToken,
  hashBearerToken,
  ORG_TOKEN_PREFIX,
} from "../security/policy.js";
import type { StudioPrincipal } from "../types.js";

// Company mode: a member directory stored beside the library. People belong to teams, teams and
// people receive grants on exact scopes, and each person holds revocable bearer tokens. A member
// owns nothing, so every owner gate (policies, purge, promotion) stays closed to them.

export const ORG_MEMBER_PRINCIPAL_PREFIX = "member:";
export const DAY_MS = 86_400_000;
export const DEFAULT_ORG_TOKEN_TTL_DAYS = 90;
export const DEFAULT_ORG_TOKEN_IDLE_DAYS = 30;
const MAX_TOKEN_DAYS = 365;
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

/** Tokens issued before 0.3.1 never expired. Each column with the value they get. */
const TOKEN_EXPIRY = {
  expires_at: `created_at + ${DEFAULT_ORG_TOKEN_TTL_DAYS * DAY_MS}`,
  idle_ttl_ms: `${DEFAULT_ORG_TOKEN_IDLE_DAYS * DAY_MS}`,
  last_used_at: "created_at",
};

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

function assertValid(isValid: boolean, message: string): asserts isValid {
  if (!isValid) throw new OrgDirectoryError("invalid", message);
}

function normalizeEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  const isEmail = /^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+\.[^\s@\p{Cc}]+$/u.test(email);
  assertValid(isEmail && email.length <= 254, "member e-mail must look like name@domain.tld");
  return email;
}

function normalizeLabel(raw: string, what: string, min: number, max: number): string {
  const label = raw.trim();
  const isValid = label.length >= min && label.length <= max && !/\p{Cc}/u.test(label);
  assertValid(isValid, `${what} must be ${min} to ${max} printable characters`);
  return label;
}

function normalizeTeamSlug(raw: string): string {
  const slug = raw.trim();
  const isSlug = /^[a-z0-9][a-z0-9-]{0,62}$/.test(slug);
  assertValid(isSlug, "team slug must be 1 to 63 lowercase letters, digits or hyphens");
  return slug;
}

function assertScope(scope: string): void {
  const isScope = /^[^\s\p{Cc}]+$/u.test(scope) && Buffer.byteLength(scope) <= MAX_SCOPE_BYTES;
  assertValid(isScope, `scope must be 1 to ${MAX_SCOPE_BYTES} UTF-8 bytes without whitespace`);
}

const isWholeDays = (days: number) =>
  Number.isInteger(days) && days >= 1 && days <= MAX_TOKEN_DAYS;

const newId = (prefix: string) => `${prefix}_${randomBytes(8).toString("hex")}`;

const MEMBER = columns("m", "id email display_name status created_at disabled_at");
const TOKEN = columns(
  "t",
  "id member_id kind label hint created_at expires_at idle_ttl_ms last_used_at revoked_at",
);
const EVENT = columns("e", "id at actor action target detail");

/** Takes the time now, twice. */
const WORKING_TOKEN = `t.revoked_at IS NULL AND t.expires_at > ?
  AND t.last_used_at + t.idle_ttl_ms > ? AND m.status = 'active'`;

export class OrgDirectory {
  private readonly sql: Sql;
  private readonly actor: string;
  private readonly clock: { now(): number };

  constructor(
    db: DatabaseSync,
    options: {
      /** Who is changing the directory; recorded on every event. */
      readonly actor?: string | undefined;
      readonly clock?: { now(): number } | undefined;
    } = {},
  ) {
    this.actor = options.actor ?? "owner";
    this.clock = options.clock ?? { now: () => Date.now() };
    this.sql = createSql(db);
    this.sql.transaction(() => {
      db.exec(ORG_SCHEMA_SQL);
      for (const [column, value] of Object.entries(TOKEN_EXPIRY)) {
        const known = "SELECT 1 FROM pragma_table_info('org_token') WHERE name = ?";
        if (this.sql.get(known, column)) continue;
        db.exec(`ALTER TABLE org_token ADD COLUMN ${column} INTEGER`);
        db.exec(`UPDATE org_token SET ${column} = ${value}`);
      }
      db.exec("CREATE INDEX IF NOT EXISTS org_token_by_expires ON org_token(expires_at)");
    });
  }

  /** Records the change and moves the generation so live sessions are re-checked. */
  private record(action: string, target: string, detail?: string): void {
    const event = { at: this.clock.now(), actor: this.actor, action, target, detail };
    this.sql.insert("org_event", { id: newId("evt"), ...event });
    this.sql.run("UPDATE org_state SET value = value + 1 WHERE key = 'generation'");
  }

  /** Changes on every directory mutation, including ones made by another process. */
  generation(): number {
    const state = "SELECT value FROM org_state WHERE key = 'generation'";
    return this.sql.get<{ value: number }>(state)?.value ?? 0;
  }

  // ------------------------------------------------------------------ members

  getMember(ref: string): OrgMember | undefined {
    const member = `SELECT ${MEMBER} FROM org_member m WHERE m.id = ? OR m.email = ?`;
    return this.sql.get<OrgMember>(member, ref.trim(), ref.trim().toLowerCase());
  }

  private requireMember(ref: string): OrgMember {
    const member = this.getMember(ref);
    if (!member) throw new OrgDirectoryError("not_found", `member not found: ${ref}`);
    return member;
  }

  private findTeam(slug: string) {
    const team = "SELECT id, slug FROM org_team WHERE slug = ?";
    return this.sql.get<{ readonly id: string; readonly slug: string }>(team, slug.trim());
  }

  private requireTeam(slug: string) {
    const team = this.findTeam(slug);
    if (!team) throw new OrgDirectoryError("not_found", `team not found: ${slug}`);
    return team;
  }

  private insertMember(email: string, displayName: string): OrgMember {
    const id = newId("mem");
    const createdAt = this.clock.now();
    this.sql.insert("org_member", { id, email, display_name: displayName, created_at: createdAt });
    this.record("member.add", id);
    return this.requireMember(id);
  }

  private insertTeam(slug: string, name: string) {
    const team = { id: newId("team"), slug, name };
    const createdAt = this.clock.now();
    this.sql.insert("org_team", { ...team, created_at: createdAt });
    this.record("team.add", team.id, slug);
    return { ...team, createdAt };
  }

  /** Returns whether the member was not in the team yet. */
  private join(team: { readonly id: string; readonly slug: string }, memberId: string): boolean {
    const isNew = this.sql.run(
      "INSERT OR IGNORE INTO org_team_member(team_id, member_id, joined_at) VALUES (?, ?, ?)",
      team.id,
      memberId,
      this.clock.now(),
    );
    if (isNew) this.record("team.join", memberId, team.slug);
    return isNew === 1;
  }

  addMember(input: OrgMemberInput): OrgMember {
    const email = normalizeEmail(input.email);
    const displayName = normalizeLabel(input.displayName, "member name", 1, 200);
    const teams = (input.teams ?? []).map(normalizeTeamSlug);
    return this.sql.transaction(() => {
      if (this.getMember(email)) {
        throw new OrgDirectoryError("conflict", `member already exists: ${email}`);
      }
      const member = this.insertMember(email, displayName);
      for (const slug of teams) this.join(this.requireTeam(slug), member.id);
      return member;
    });
  }

  /**
   * Onboards a roster in one transaction. An e-mail already in the directory takes the roster's
   * name and keeps its status, tokens and existing teams; teams named in the roster are created
   * when missing. Importing never removes a membership.
   */
  importMembers(rows: readonly OrgMemberInput[]) {
    assertValid(rows.length <= MAX_IMPORT_ROWS, `import is limited to ${MAX_IMPORT_ROWS} rows`);
    const roster = rows.map((row, index) => {
      try {
        return {
          email: normalizeEmail(row.email),
          displayName: normalizeLabel(row.displayName, "member name", 1, 200),
          teams: new Set((row.teams ?? []).map(normalizeTeamSlug)),
        };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new OrgDirectoryError("invalid", `row ${index + 1}: ${reason}`);
      }
    });
    return this.sql.transaction(() => {
      const totals = { created: 0, updated: 0, teamsCreated: 0, memberships: 0 };
      for (const { email, displayName, teams } of roster) {
        let member = this.getMember(email);
        if (member) {
          totals.updated += 1;
          if (member.displayName !== displayName) {
            this.sql.update("org_member", member.id, { display_name: displayName });
            this.record("member.rename", member.id);
          }
        } else {
          member = this.insertMember(email, displayName);
          totals.created += 1;
        }
        for (const slug of teams) {
          let team = this.findTeam(slug);
          if (!team) {
            team = this.insertTeam(slug, slug);
            totals.teamsCreated += 1;
          }
          if (this.join(team, member.id)) totals.memberships += 1;
        }
      }
      return totals;
    });
  }

  listMembers(
    options: {
      readonly status?: "active" | "disabled" | undefined;
      readonly limit?: number | undefined;
      readonly offset?: number | undefined;
    } = {},
  ): OrgMember[] {
    const { status, limit = 100, offset = 0 } = options;
    return this.sql.all<OrgMember>(
      `SELECT ${MEMBER} FROM org_member m WHERE m.status = COALESCE(?, m.status)
       ORDER BY m.email LIMIT ? OFFSET ?`,
      status,
      Math.max(1, Math.min(1_000, Math.trunc(limit))),
      Math.max(0, Math.trunc(offset)),
    );
  }

  /** Offboarding: the next request fails, every credential dies. */
  disableMember(ref: string): OrgMember {
    return this.sql.transaction(() => {
      const { id } = this.requireMember(ref);
      this.sql.update("org_member", id, { status: "disabled", disabled_at: this.clock.now() });
      this.dropCredentials(id);
      this.record("member.disable", id);
      return this.requireMember(id);
    });
  }

  /** Restores the membership only; the person needs a newly issued token. */
  enableMember(ref: string): OrgMember {
    return this.sql.transaction(() => {
      const { id } = this.requireMember(ref);
      this.sql.update("org_member", id, { status: "active", disabled_at: null });
      this.record("member.enable", id);
      return this.requireMember(id);
    });
  }

  /** Erases the person's directory record; what they wrote keeps the opaque member id. */
  removeMember(ref: string): boolean {
    return this.sql.transaction(() => {
      const member = this.getMember(ref);
      if (!member) return false;
      this.sql.run("DELETE FROM org_member WHERE id = ?", member.id);
      this.record("member.remove", member.id);
      return true;
    });
  }

  private dropCredentials(memberId: string): void {
    this.sql.run(
      "UPDATE org_token SET revoked_at = ? WHERE member_id = ? AND revoked_at IS NULL",
      this.clock.now(),
      memberId,
    );
  }

  // -------------------------------------------------------------------- teams

  createTeam(input: { readonly slug: string; readonly name: string }): OrgTeam {
    const slug = normalizeTeamSlug(input.slug);
    const name = normalizeLabel(input.name, "team name", 1, 200);
    return this.sql.transaction(() => {
      if (this.findTeam(slug)) {
        throw new OrgDirectoryError("conflict", `team already exists: ${slug}`);
      }
      return { ...this.insertTeam(slug, name), memberCount: 0 };
    });
  }

  listTeams(): OrgTeam[] {
    return this.sql.all<OrgTeam>(
      `SELECT t.id, t.slug, t.name, t.created_at AS createdAt,
              (SELECT count(*) FROM org_team_member WHERE team_id = t.id) AS memberCount
       FROM org_team t ORDER BY t.slug`,
    );
  }

  addTeamMember(teamSlug: string, memberRef: string): void {
    this.sql.transaction(() => {
      const team = this.requireTeam(teamSlug);
      this.join(team, this.requireMember(memberRef).id);
    });
  }

  removeTeamMember(teamSlug: string, memberRef: string): boolean {
    return this.sql.transaction(() => {
      const team = this.requireTeam(teamSlug);
      const member = this.requireMember(memberRef);
      const membership = "DELETE FROM org_team_member WHERE team_id = ? AND member_id = ?";
      if (this.sql.run(membership, team.id, member.id) === 0) return false;
      this.record("team.leave", member.id, team.slug);
      return true;
    });
  }

  // ------------------------------------------------------------------- grants

  private resolveSubject({ member, team }: OrgGrantSubject) {
    const isOne = Boolean(member?.trim()) !== Boolean(team?.trim());
    assertValid(isOne, "a grant names exactly one member or one team");
    if (member?.trim()) {
      const { id } = this.requireMember(member);
      return { column: "member_id", id, label: `member:${id}` };
    }
    const { id, slug } = this.requireTeam(team ?? "");
    return { column: "team_id", id, label: `team:${slug}` };
  }

  /** Sets the access a member or team has on one exact scope; "write" includes "read". */
  grant(input: OrgGrantSubject & { readonly scope: string; readonly access: OrgAccess }): void {
    const { scope, access } = input;
    assertScope(scope);
    assertValid(access === "read" || access === "write", 'access must be "read" or "write"');
    this.sql.transaction(() => {
      const { column, id, label } = this.resolveSubject(input);
      const change = `UPDATE org_grant SET access = ? WHERE ${column} = ? AND scope = ?`;
      if (this.sql.run(change, access, id, scope) === 0) {
        const grant = { id: newId("grt"), [column]: id, scope, access };
        this.sql.insert("org_grant", { ...grant, created_at: this.clock.now() });
      }
      this.record("grant.set", label, `${access} ${scope}`);
    });
  }

  revokeGrant(input: OrgGrantSubject & { readonly scope: string }): boolean {
    const { scope } = input;
    assertScope(scope);
    return this.sql.transaction(() => {
      const { column, id, label } = this.resolveSubject(input);
      const grant = `DELETE FROM org_grant WHERE ${column} = ? AND scope = ?`;
      if (this.sql.run(grant, id, scope) === 0) return false;
      this.record("grant.revoke", label, scope);
      return true;
    });
  }

  listGrants(filter: OrgGrantSubject & { readonly scope?: string | undefined } = {}): OrgGrant[] {
    const { member, team, scope } = filter;
    const wanted = Object.entries({
      "g.member_id": member === undefined ? undefined : this.requireMember(member).id,
      "g.team_id": team === undefined ? undefined : this.requireTeam(team).id,
      "g.scope": scope,
    }).filter(([, value]) => value !== undefined);
    return this.sql.all<OrgGrant>(
      `SELECT g.id, CASE WHEN g.team_id IS NULL THEN 'member' ELSE 'team' END AS subjectKind,
              COALESCE(t.slug, m.email) AS subject, g.scope, g.access, g.created_at AS createdAt
       FROM org_grant g
       LEFT JOIN org_member m ON m.id = g.member_id LEFT JOIN org_team t ON t.id = g.team_id
       WHERE ${wanted.map(([column]) => `${column} = ?`).join(" AND ") || "TRUE"}
       ORDER BY g.scope, subject LIMIT 5000`,
      ...wanted.map(([, value]) => value),
    );
  }

  private accessOf(memberId: string) {
    const rows = this.sql.all<{ readonly scope: string; readonly canWrite: 0 | 1 }>(
      `SELECT scope, max(access = 'write') AS canWrite FROM (
         SELECT scope, access FROM org_grant WHERE member_id = ?
         UNION ALL
         SELECT g.scope, g.access FROM org_team_member tm JOIN org_grant g ON g.team_id = tm.team_id
         WHERE tm.member_id = ?)
       GROUP BY scope ORDER BY scope`,
      memberId,
      memberId,
    );
    return {
      readable: rows.map(({ scope }) => scope),
      writable: rows.filter(({ canWrite }) => canWrite).map(({ scope }) => scope),
    };
  }

  /** What one person can reach, whatever their current status. */
  effectiveAccess(memberRef: string) {
    return this.accessOf(this.requireMember(memberRef).id);
  }

  /** Which active people can reach one scope, and through which grant: their strongest one. */
  scopeAccess(scope: string): OrgScopeAccessRow[] {
    const rows = this.sql.all<OrgScopeAccessRow>(
      `SELECT m.email AS email, g.access AS access, 'direct' AS via
       FROM org_grant g JOIN org_member m ON m.id = g.member_id
       WHERE g.scope = ? AND m.status = 'active'
       UNION ALL
       SELECT m.email, g.access, 'team:' || t.slug
       FROM org_grant g JOIN org_team t ON t.id = g.team_id
       JOIN org_team_member tm ON tm.team_id = t.id JOIN org_member m ON m.id = tm.member_id
       WHERE g.scope = ? AND m.status = 'active'
       ORDER BY email, access DESC, via`,
      scope,
      scope,
    );
    return rows.filter(({ email }, at) => email !== rows[at - 1]?.email);
  }

  // ------------------------------------------------------------------- tokens

  /** `token` is shown this once. Only its SHA-256 is stored. */
  issueToken(
    memberRef: string,
    options: {
      readonly kind?: OrgTokenKind | undefined;
      readonly label?: string | undefined;
      readonly ttlDays?: number | undefined;
      readonly idleDays?: number | undefined;
    } = {},
  ): OrgTokenInfo & { readonly token: string } {
    const { kind = "agent", ttlDays = DEFAULT_ORG_TOKEN_TTL_DAYS } = options;
    const { idleDays = Math.min(DEFAULT_ORG_TOKEN_IDLE_DAYS, ttlDays) } = options;
    assertValid(kind === "human" || kind === "agent", 'token kind must be "human" or "agent"');
    const label = normalizeLabel(options.label ?? "", "token label", 0, 100);
    const areDays = [ttlDays, idleDays].every(isWholeDays);
    assertValid(areDays, `token days must be an integer between 1 and ${MAX_TOKEN_DAYS}`);
    assertValid(idleDays <= ttlDays, "token idle ttl cannot exceed absolute token ttl");
    return this.sql.transaction(() => {
      const member = this.requireMember(memberRef);
      if (member.status !== "active") {
        throw new OrgDirectoryError("conflict", `member is disabled: ${member.email}`);
      }
      const token = generateCsprngToken(ORG_TOKEN_PREFIX);
      const id = newId("tok");
      const now = this.clock.now();
      this.sql.insert("org_token", {
        id,
        member_id: member.id,
        token_hash: hashBearerToken(token),
        hint: formatTokenHint(token),
        kind,
        label,
        created_at: now,
        expires_at: now + ttlDays * DAY_MS,
        idle_ttl_ms: idleDays * DAY_MS,
        last_used_at: now,
      });
      this.record("token.issue", member.id, id);
      const info = this.sql.get<OrgTokenInfo>(
        `SELECT ${TOKEN} FROM org_token t WHERE t.id = ?`,
        id,
      ) as OrgTokenInfo;
      return { ...info, token };
    });
  }

  revokeToken(tokenId: string): boolean {
    return this.sql.transaction(() => {
      const token = this.sql.get<{ memberId: string }>(
        "SELECT member_id AS memberId FROM org_token WHERE id = ? AND revoked_at IS NULL",
        tokenId,
      );
      if (!token) return false;
      this.sql.update("org_token", tokenId, { revoked_at: this.clock.now() });
      this.record("token.revoke", token.memberId, tokenId);
      return true;
    });
  }

  listTokens(memberRef: string): OrgTokenInfo[] {
    return this.sql.all<OrgTokenInfo>(
      `SELECT ${TOKEN} FROM org_token t WHERE t.member_id = ? ORDER BY t.created_at, t.id`,
      this.requireMember(memberRef).id,
    );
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
    const known = this.sql.get<
      Pick<OrgTokenInfo, "id" | "kind" | "memberId" | "idleTtlMs" | "lastUsedAt">
    >(
      `SELECT ${TOKEN} FROM org_token t JOIN org_member m ON m.id = t.member_id
       WHERE t.token_hash = ? AND ${WORKING_TOKEN}`,
      hashBearerToken(token),
      now,
      now,
    );
    if (!known) return undefined;
    // Noted at most once a minute, so that a burst of reads does not become as many writes.
    const step = Math.min(60_000, Math.floor(known.idleTtlMs / 4));
    if (options?.touchLastUsed !== false && now - known.lastUsedAt >= step) {
      this.sql.update("org_token", known.id, { last_used_at: now });
    }
    return {
      id: `${ORG_MEMBER_PRINCIPAL_PREFIX}${known.memberId}`,
      ...this.accessOf(known.memberId),
      promotable: [],
      owned: [],
      pinnable: [],
      trustCeiling: "agent",
      cleanRoomMode: "strict_mit",
      actorKind: known.kind,
      provenance: {
        agent: known.kind === "human" ? "member" : "member-agent",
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
    const member = this.getMember(principal.id.slice(ORG_MEMBER_PRINCIPAL_PREFIX.length));
    if (member?.status !== "active") return undefined;
    return { ...principal, ...this.accessOf(member.id) };
  }

  // ------------------------------------------------------------------ reports

  stats() {
    const now = this.clock.now();
    type Totals = Record<"members" | "activeMembers" | "teams" | "grants" | "activeTokens", number>;
    return this.sql.get<Totals>(
      `SELECT
         (SELECT count(*) FROM org_member) AS members,
         (SELECT count(*) FROM org_member WHERE status = 'active') AS activeMembers,
         (SELECT count(*) FROM org_team) AS teams,
         (SELECT count(*) FROM org_grant) AS grants,
         (SELECT count(*) FROM org_token t JOIN org_member m ON m.id = t.member_id
          WHERE ${WORKING_TOKEN}) AS activeTokens`,
      now,
      now,
    ) as Totals;
  }

  listEvents(limit = 100): OrgEvent[] {
    return this.sql.all<OrgEvent>(
      `SELECT ${EVENT} FROM org_event e ORDER BY e.at DESC, e.rowid DESC LIMIT ?`,
      Math.max(1, Math.min(1_000, Math.trunc(limit))),
    );
  }
}
