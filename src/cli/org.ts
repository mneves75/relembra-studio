import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { OrgDirectory, OrgMemberInput } from "../org/directory.js";

const MAX_CSV_BYTES = 8 * 1024 * 1024;

export const ORG_HELP = `  org member add --email e --name n [--teams a;b]   Cadastra uma pessoa
  org member import --csv arquivo.csv            Importa email,name,teams (times separados por ;)
  org member list [--status active|disabled] [--limit n] [--offset n]
  org member disable|enable|remove <email>       Desliga (revoga tokens na hora), religa ou apaga
  org team add --slug s --name n | list | join|leave --team s --member e
  org grant --team s|--member e --scope x --access read|write
  org revoke --team s|--member e --scope x
  org grants [--team s] [--member e] [--scope x]
  org token issue --member e [--kind agent|human] [--label l] [--ttl-days n] [--idle-days n]   Mostra o token uma única vez (90d / idle 30d)
  org token list --member e | revoke <tokenId>
  org access --member e | --scope x              Quem enxerga o quê, e por qual concessão
  org stats | events [--limit n]                 Totais e trilha de mudanças do diretório`;

/** RFC 4180 fields: a quoted value may hold commas, line breaks and doubled quotes. */
function parseCsv(text: string): string[][] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i] as string;
    if (quoted) {
      if (ch !== '"') {
        field += ch;
      } else if (src[i + 1] === '"') {
        field += '"';
        i += 1;
      } else {
        quoted = false;
      }
    } else if (ch === '"' && field === "") {
      quoted = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (quoted) throw new Error("CSV has an unterminated quoted field");
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((cells) => cells.some((cell) => cell.trim() !== ""));
}

function readRoster(csvPath: string): OrgMemberInput[] {
  const path = resolve(csvPath);
  if (statSync(path).size > MAX_CSV_BYTES) {
    throw new Error(`CSV is larger than ${MAX_CSV_BYTES} bytes`);
  }
  const [header, ...rows] = parseCsv(readFileSync(path, "utf8"));
  const columns = (header ?? []).map((name) => name.trim().toLowerCase());
  const emailAt = columns.indexOf("email");
  const nameAt = columns.indexOf("name");
  const teamsAt = columns.indexOf("teams");
  if (emailAt === -1 || nameAt === -1) {
    throw new Error('CSV header must name the columns "email" and "name" (optional: "teams")');
  }
  return rows.map((cells) => ({
    email: cells[emailAt] ?? "",
    displayName: cells[nameAt] ?? "",
    teams: splitTeams(teamsAt === -1 ? "" : (cells[teamsAt] ?? "")),
  }));
}

function splitTeams(raw: string): string[] {
  return raw
    .split(";")
    .map((slug) => slug.trim())
    .filter((slug) => slug !== "");
}

/** Runs one `org ...` command and returns its JSON-serializable result. */
export function runOrgCommand(
  openDirectory: () => OrgDirectory,
  argv: readonly string[],
  flag: (name: string) => string | undefined,
): unknown {
  const group = argv[1];
  const action = argv[2];
  for (const name of ["member", "team"]) {
    if (flag(name)?.trim() === "") throw new Error(`--${name} must be non-empty`);
  }
  const need = (name: string): string => {
    const value = flag(name);
    if (value === undefined || value.trim() === "") throw new Error(`--${name} is required`);
    return value;
  };
  const target = (name: string): string => {
    const value = flag(name) ?? argv[3];
    if (value === undefined || value.trim() === "") {
      throw new Error(`org ${group} ${action} needs a ${name}`);
    }
    return value;
  };
  const count = (name: string): number | undefined => {
    const raw = flag(name);
    if (raw === undefined) return undefined;
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed)) throw new Error(`--${name} must be a number`);
    return parsed;
  };
  const positiveDays = (name: string): number | undefined => {
    const raw = flag(name);
    if (raw === undefined) return undefined;
    if (!/^\d+$/.test(raw.trim())) {
      throw new Error(`--${name} must be a positive integer`);
    }
    const parsed = Number.parseInt(raw.trim(), 10);
    if (parsed < 1) throw new Error(`--${name} must be >= 1`);
    return parsed;
  };
  const subject = () => ({ member: flag("member"), team: flag("team") });
  const grantSubject = () => {
    const selected = subject();
    if (Boolean(selected.member?.trim()) === Boolean(selected.team?.trim())) {
      throw new Error("A grant requires exactly one of --member or --team");
    }
    return selected;
  };
  const unknown = (): never => {
    throw new Error(
      `Unknown org command "${[group, action].filter(Boolean).join(" ")}". Run "relembra-studio --help".`,
    );
  };

  switch (group) {
    case "member":
      switch (action) {
        case "add": {
          const email = need("email");
          const displayName = need("name");
          const teams = splitTeams(flag("teams") ?? "");
          return { member: openDirectory().addMember({ email, displayName, teams }) };
        }
        case "import": {
          const roster = readRoster(need("csv"));
          return openDirectory().importMembers(roster);
        }
        case "list": {
          const status = flag("status");
          if (status !== undefined && status !== "active" && status !== "disabled") {
            throw new Error('--status must be "active" or "disabled"');
          }
          const limit = count("limit");
          const offset = count("offset");
          return { members: openDirectory().listMembers({ status, limit, offset }) };
        }
        case "disable":
        case "enable":
        case "remove": {
          const member = target("member");
          const org = openDirectory();
          if (action === "remove") return { removed: org.removeMember(member) };
          return {
            member: action === "enable" ? org.enableMember(member) : org.disableMember(member),
          };
        }
        default:
          return unknown();
      }

    case "team":
      switch (action) {
        case "add": {
          const team = { slug: need("slug"), name: need("name") };
          return { team: openDirectory().createTeam(team) };
        }
        case "list":
          return { teams: openDirectory().listTeams() };
        case "join":
        case "leave": {
          const team = need("team");
          const member = need("member");
          const org = openDirectory();
          if (action === "leave") return { left: org.removeTeamMember(team, member) };
          org.addTeamMember(team, member);
          return { joined: true };
        }
        default:
          return unknown();
      }

    case "grant": {
      const access = need("access");
      if (access !== "read" && access !== "write") {
        throw new Error('--access must be "read" or "write"');
      }
      const scope = need("scope");
      const selected = grantSubject();
      openDirectory().grant({ ...selected, scope, access });
      return { granted: true, scope, access };
    }

    case "revoke": {
      const scope = need("scope");
      const selected = grantSubject();
      return { revoked: openDirectory().revokeGrant({ ...selected, scope }), scope };
    }

    case "grants":
      return { grants: openDirectory().listGrants({ ...subject(), scope: flag("scope") }) };

    case "token":
      switch (action) {
        case "issue": {
          const member = need("member");
          const kind = flag("kind");
          if (kind !== undefined && kind !== "human" && kind !== "agent") {
            throw new Error('--kind must be "human" or "agent"');
          }
          const ttlDays = positiveDays("ttl-days");
          const idleDays = positiveDays("idle-days");
          const issued = openDirectory().issueToken(member, {
            kind,
            label: flag("label"),
            ttlDays,
            idleDays,
          });
          return {
            token: issued.token,
            tokenId: issued.id,
            kind: issued.kind,
            label: issued.label,
            expiresAt: issued.expiresAt,
            idleTtlMs: issued.idleTtlMs,
            note: "Shown once. Only its hash is stored; issue a new token if it is lost.",
          };
        }
        case "list": {
          const member = need("member");
          return {
            tokens: openDirectory()
              .listTokens(member)
              .map((t) => ({
                tokenId: t.id,
                kind: t.kind,
                label: t.label,
                hint: t.hint,
                createdAt: t.createdAt,
                expiresAt: t.expiresAt,
                idleTtlMs: t.idleTtlMs,
                lastUsedAt: t.lastUsedAt,
                idleExpiresAt: t.lastUsedAt + t.idleTtlMs,
                revokedAt: t.revokedAt,
              })),
          };
        }
        case "revoke": {
          const token = target("token");
          return { revoked: openDirectory().revokeToken(token) };
        }
        default:
          return unknown();
      }

    case "access": {
      const member = flag("member");
      if (member !== undefined) {
        const org = openDirectory();
        const found = org.getMember(member);
        return { member: found?.email, status: found?.status, ...org.effectiveAccess(member) };
      }
      const scope = need("scope");
      return { scope, members: openDirectory().scopeAccess(scope) };
    }

    case "stats": {
      const org = openDirectory();
      return { ...org.stats(), generation: org.generation() };
    }

    case "events": {
      const limit = count("limit");
      return { events: openDirectory().listEvents(limit) };
    }

    default:
      return unknown();
  }
}
