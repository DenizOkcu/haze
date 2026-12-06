/**
 * Exact lookup surfaces over the code graph. `query.ts` answers free-text
 * questions with a ranked neighbourhood; these answer the two lookups a model
 * otherwise performs with grep and listFiles:
 *
 *  - `searchSymbols` / `definitionSites`: "where is X defined?" by name;
 *  - `buildOutline`: "what lives under this directory?" as a file → symbol map.
 *
 * Pure functions over a {@link GraphIndex}; no filesystem access.
 */
import {nodeDegree, type GraphIndex, type GraphNode, type GraphNodeKind} from './model.js';
import {isTestPath} from './analyze.js';

export interface SymbolHit {
  label: string;
  kind: GraphNodeKind;
  /** Workspace-relative definition file. */
  file: string;
  /** 1-based definition line. */
  line: number;
  /** Total relation count; a hint for how load-bearing the symbol is. */
  degree: number;
}

const EMPTY_SYMBOLS: GraphNode[] = [];

function symbolsByLabel(index: GraphIndex, label: string): GraphNode[] {
  return (index.labels.get(label.toLowerCase()) ?? []).map(id => index.nodes.get(id)).filter((node): node is GraphNode => node != null);
}

function toHit(index: GraphIndex, node: GraphNode): SymbolHit {
  return {label: node.label, kind: node.kind, file: node.file, line: node.line, degree: nodeDegree(index, node.id)};
}

/** Non-file symbols that rank ahead of other kinds in outlines and lookups. */
const PRIMARY_SYMBOL_KINDS: ReadonlySet<GraphNodeKind> = new Set(['class', 'function', 'method', 'type']);
/**
 * Symbols whose label is exactly `name`, definitions in source files first,
 * then by degree. Empty when the graph has no such symbol.
 */
export function definitionSites(index: GraphIndex, name: string, limit = 8): SymbolHit[] {
  return symbolsByLabel(index, name)
    .sort((a, b) => Number(isTestPath(a.file)) - Number(isTestPath(b.file)) || nodeDegree(index, b.id) - nodeDegree(index, a.id) || a.file.localeCompare(b.file) || a.line - b.line)
    .slice(0, limit)
    .map(node => toHit(index, node));
}

/**
 * Name lookup: source files before test files, then exact labels, prefixes and
 * substrings (case-insensitive).
 */
export function searchSymbols(index: GraphIndex, query: string, options: {kind?: GraphNodeKind; limit?: number} = {}): SymbolHit[] {
  const needle = query.trim().toLowerCase();
  const limit = options.limit ?? 20;
  if (needle.length === 0) return [];
  const tier = (label: string): number => (label === needle ? 0 : label.startsWith(needle) ? 1 : label.includes(needle) ? 2 : -1);
  const matches: Array<{node: GraphNode; tier: number}> = [];
  for (const node of index.nodes.values()) {
    if (node.kind === 'file' || (options.kind && node.kind !== options.kind)) continue;
    const nodeTier = tier(node.label.toLowerCase());
    if (nodeTier >= 0) matches.push({node, tier: nodeTier});
  }
  return matches
    .sort((a, b) => Number(isTestPath(a.node.file)) - Number(isTestPath(b.node.file))
      || a.tier - b.tier
      || nodeDegree(index, b.node.id) - nodeDegree(index, a.node.id)
      || a.node.file.localeCompare(b.node.file) || a.node.line - b.node.line)
    .slice(0, limit)
    .map(match => toHit(index, match.node));
}

export interface OutlineEntry {
  file: string;
  /** Primary symbols defined in the file (classes, functions, methods, types). */
  symbols: string[];
}

export interface OutlineDirectory {
  /** Workspace-relative directory, `.` for the workspace root. */
  path: string;
  /** Indexed source files in the directory (not recursive). */
  files: number;
  entries: OutlineEntry[];
}

export interface Outline {
  directories: OutlineDirectory[];
  /** Indexed files under `path`, recursive. */
  totalFiles: number;
  /** True when any directory, file or symbol list was cut by a limit. */
  truncated: boolean;
}

/**
 * Directory-level map of the indexed source: for each directory under `path`
 * (non-recursive per entry), its files and the primary symbols each defines.
 * Replaces reading a directory tree file by file for orientation.
 */
export function buildOutline(index: GraphIndex, options: {path?: string; maxDirectories?: number; maxFilesPerDirectory?: number; maxSymbolsPerFile?: number} = {}): Outline {
  const prefix = (options.path ?? '.').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  const maxDirectories = options.maxDirectories ?? 40;
  const maxFilesPerDirectory = options.maxFilesPerDirectory ?? 12;
  const maxSymbolsPerFile = options.maxSymbolsPerFile ?? 6;
  let truncated = false;

  const fileNodes = [...index.nodes.values()].filter(node => node.kind === 'file' && (prefix === '' || prefix === '.' || node.file === prefix || node.file.startsWith(`${prefix}/`)));
  const inScope = new Set(fileNodes.map(node => node.file));
  const symbolsByFile = new Map<string, GraphNode[]>();
  for (const node of index.nodes.values()) {
    if (node.kind === 'file' || !inScope.has(node.file)) continue;
    const list = symbolsByFile.get(node.file);
    if (list) list.push(node);
    else symbolsByFile.set(node.file, [node]);
  }

  const byDirectory = new Map<string, GraphNode[]>();
  for (const file of fileNodes) {
    const slash = file.file.lastIndexOf('/');
    const directory = slash === -1 ? '' : file.file.slice(0, slash);
    const list = byDirectory.get(directory);
    if (list) list.push(file);
    else byDirectory.set(directory, [file]);
  }

  const directories = [...byDirectory.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, maxDirectories)
    .map(([directory, files]) => {
      const sorted = [...files].sort((a, b) => a.file.localeCompare(b.file));
      if (sorted.length > maxFilesPerDirectory) truncated = true;
      const entries = sorted.slice(0, maxFilesPerDirectory).map(file => {
        const symbols = (symbolsByFile.get(file.file) ?? EMPTY_SYMBOLS)
          .filter(symbol => PRIMARY_SYMBOL_KINDS.has(symbol.kind))
          .sort((a, b) => a.line - b.line)
          .map(symbol => symbol.label);
        const unique = [...new Set(symbols)];
        if (unique.length > maxSymbolsPerFile) truncated = true;
        return {file: file.file, symbols: unique.slice(0, maxSymbolsPerFile)};
      });
      return {path: directory === '' ? '.' : directory, files: files.length, entries};
    });
  if (byDirectory.size > maxDirectories) truncated = true;

  return {directories, totalFiles: fileNodes.length, truncated};
}

/**
 * The identifier a grep pattern is looking for the definition of, or undefined
 * when the pattern is not a definition search. Recognises declaration shapes
 * (`function foo`, `class Foo`, `const foo =`, `def foo`, `fn foo`, `interface Foo`,
 * `type Foo`) and a bare identifier (`usesPatientIdleWindow`, `Settings.error`).
 */
export function definitionNameFromPattern(pattern: string): string | undefined {
  const text = pattern.trim();
  const declared = text.match(/^\^?(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|struct|def|fn|const|let|var|module|trait)\s+([A-Za-z_$][\w$]*)/i);
  // `[$]` is a word character in the capture class, so drop a trailing anchor.
  if (declared) return declared[1].replace(/\$$/, '');
  if (/\(\?:?|\(\?[:=!<>]|\[[^\]]*\]|\\[wsdbSDB]|\.\*|\|/.test(text)) return undefined;
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?$/.test(text)) return text;
  if (/^\^?[A-Za-z_$][\w$]*\$?$/.test(text)) return text.replace(/^\^|\$$/g, '');
  return undefined;
}
