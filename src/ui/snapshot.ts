type Read = (path: string) => Promise<unknown>;

/** A panel covers an event only if every contributing response includes it. */
export async function loadSnapshot(
  load: (read: Read) => Promise<void>,
  request: (path: string) => Promise<{ body: unknown; seq: number }>,
): Promise<number> {
  let through = Infinity;
  await load(async (path) => {
    const { body, seq } = await request(path);
    through = Math.min(through, Number.isSafeInteger(seq) && seq >= 0 ? seq : 0);
    return body;
  });
  return through === Infinity ? 0 : through;
}
