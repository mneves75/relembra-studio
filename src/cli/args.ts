// Consume each option value once, even when it looks like another option.
const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--access",
  "--agent-token",
  "--alt",
  "--alternatives",
  "--browser",
  "--budget",
  "--confirm",
  "--consequences",
  "--context",
  "--csv",
  "--date",
  "--db",
  "--decision",
  "--dir",
  "--draft-id",
  "--email",
  "--expected-rev",
  "--file",
  "--from",
  "--from-rev",
  "--idle-days",
  "--kind",
  "--label",
  "--limit",
  "--md",
  "--member",
  "--memory-id",
  "--modality",
  "--name",
  "--offset",
  "--op-id",
  "--out",
  "--path",
  "--port",
  "--prefix",
  "--public-origin",
  "--scan-docs",
  "--scope",
  "--slug",
  "--status",
  "--suite",
  "--supersedes",
  "--team",
  "--teams",
  "--text",
  "--title",
  "--to-rev",
  "--token",
  "--ttl-days",
  "--url",
  "--vault",
  "--why",
  "--why-saved",
]);

export function parseArgs(args: readonly string[]) {
  const argv: string[] = [];
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const multiValues = new Map<string, string[]>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (!arg.startsWith("--")) {
      argv.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const key = eq < 0 ? arg : arg.slice(0, eq);
    if (VALUE_FLAGS.has(key)) {
      const value = eq < 0 ? args[++i] : arg.slice(eq + 1);
      if (value === undefined) throw new Error(`Falta o valor de ${key}`);
      if (!values.has(key)) values.set(key, value);
      const list = multiValues.get(key) ?? [];
      list.push(value);
      multiValues.set(key, list);
    } else if (eq < 0) {
      flags.add(key);
    } else {
      throw new Error(`${key} não aceita valor`);
    }
  }
  return {
    argv,
    flag: (name: string) => values.get(`--${name}`),
    flags: (name: string) => multiValues.get(`--${name}`) ?? [],
    hasFlag: (name: string) => flags.has(`--${name}`),
  };
}
