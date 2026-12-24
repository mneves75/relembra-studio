import { captureOperations } from "./capture.js";
import { documentOperations } from "./documents.js";
import { dossierOperations } from "./dossiers.js";
import { factOperations } from "./facts.js";
import { jobOperations } from "./jobs.js";
import { libraryOperations } from "./library.js";
import { purgeOperations } from "./purge.js";
import { searchOperations } from "./search.js";
import { createStore, type StudioHubOptions } from "./store.js";

/**
 * Everything one can do with a library. The server, the MCP tools and the command line go through
 * these operations, so the same principal gets the same answer from each of them.
 */
export function createStudioHub(options: StudioHubOptions) {
  const store = createStore(options);
  const { studioDb, sql, clock, egress, ...shared } = store;
  return {
    db: studioDb.db,
    ...shared,
    ...jobOperations(store),
    ...captureOperations(store),
    ...libraryOperations(store),
    ...searchOperations(store),
    ...documentOperations(store),
    ...dossierOperations(store),
    ...factOperations(store),
    ...purgeOperations(store),
  };
}

export type StudioHub = ReturnType<typeof createStudioHub>;
