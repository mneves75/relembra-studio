type Read = (path: string) => Promise<unknown>;

/** How far one run of the server has counted. Numbers of two runs say nothing about each other. */
export interface EventMark {
  readonly run: string;
  readonly seq: number;
}

export function parseMark(raw: string | null | undefined): EventMark | null {
  const [, run, seq] = /^(\w+)\.(\d+)$/.exec(raw ?? "") ?? [];
  return run && seq ? { run, seq: Number(seq) } : null;
}

/** The last event that every contributing response includes, or null if one of them cannot tell. */
export async function loadSnapshot(
  load: (read: Read) => Promise<void>,
  request: (path: string) => Promise<{ body: unknown; mark: EventMark | null }>,
): Promise<EventMark | null> {
  const marks: (EventMark | null)[] = [];
  await load(async (path) => {
    const { body, mark } = await request(path);
    marks.push(mark);
    return body;
  });
  return marks.reduce((low, mark) => {
    if (!low || !mark || low.run !== mark.run) return null;
    return mark.seq < low.seq ? mark : low;
  }, marks[0] ?? null);
}
