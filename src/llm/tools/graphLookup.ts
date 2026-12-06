/**
 * Cheap, process-wide read of the *stored* workspace graph for tools that are
 * not graph tools themselves (grep, listFiles). Unlike the graph tools this
 * never triggers a build: it only reads what the startup build or the last
 * graph call already persisted, and re-indexes when `graph.json` changes.
 * A missing graph simply yields `undefined` — callers then answer without
 * augmentation, so a workspace without a graph behaves exactly as before.
 */
import fs from 'node:fs/promises';
import {buildGraphIndex, type GraphIndex} from '../../core/graph/model.js';
import {graphStoreFor, readGraph} from '../../core/graph/store.js';
import {workspaceRoot} from '../../utils/path.js';

let cached: {graphPath: string; mtimeMs: number; index: GraphIndex} | undefined;

/** The stored graph index for the current workspace, or undefined when none exists. */
export async function storedGraphIndex(): Promise<GraphIndex | undefined> {
  try {
    const store = graphStoreFor(workspaceRoot());
    const stat = await fs.stat(store.graphPath);
    if (cached && cached.graphPath === store.graphPath && cached.mtimeMs === stat.mtimeMs) return cached.index;
    const graph = await readGraph(store);
    if (!graph) return undefined;
    const index = buildGraphIndex(graph);
    cached = {graphPath: store.graphPath, mtimeMs: stat.mtimeMs, index};
    return index;
  } catch {
    return undefined; // Unreadable or corrupt graph: augmentation is best-effort by design.
  }
}

/** Test seam: drop the process-wide cache. */
export function resetStoredGraphCache(): void {
  cached = undefined;
}
