// Pure path-prefix trie and handoff waveGroup dependency/writePath disjointness validator (Zero I/O, Zero Async).

import { err, ok, type ParseError, parseError, type Result } from "./core.types.js";

export interface PathTrieNode {
  readonly children: Map<string, PathTrieNode>;
  owner?: { readonly id: string; readonly path: string };
}

export function createPathPrefixTrie(): PathTrieNode {
  return { children: new Map() };
}

function splitPathSegments(p: string): readonly string[] {
  const trimmed = p.replace(/\/+$/, "");
  return trimmed === "" ? [] : trimmed.split("/");
}

export function findPathTrieOverlap(
  root: PathTrieNode,
  rawPath: string,
): { readonly id: string; readonly path: string } | undefined {
  let node: PathTrieNode | undefined = root;
  if (node.owner) {
    return node.owner;
  }
  for (const seg of splitPathSegments(rawPath)) {
    node = node.children.get(seg);
    if (!node) {
      return undefined;
    }
    if (node.owner) {
      return node.owner;
    }
  }
  const stack: PathTrieNode[] = [node];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.owner) {
      return cur.owner;
    }
    for (const child of cur.children.values()) {
      stack.push(child);
    }
  }
  return undefined;
}

export function insertPathTrie(root: PathTrieNode, rawPath: string, ownerId: string): void {
  let node = root;
  for (const seg of splitPathSegments(rawPath)) {
    let child = node.children.get(seg);
    if (!child) {
      child = { children: new Map() };
      node.children.set(seg, child);
    }
    node = child;
  }
  if (!node.owner) {
    node.owner = { id: ownerId, path: rawPath };
  }
}

export interface WaveGroupUnitLike {
  readonly id: string;
  readonly dependsOn: readonly string[];
  readonly waveGroup?: number;
  readonly roleInputs: {
    readonly code: { readonly writePaths: readonly string[] };
    readonly tests: { readonly writePaths: readonly string[] };
  };
}

export function validateWaveGroups(units: readonly WaveGroupUnitLike[]): Result<void, ParseError> {
  const byGroup = new Map<
    number,
    { readonly members: Set<string>; readonly deps: Set<string>; readonly trie: PathTrieNode }
  >();
  for (const unit of units) {
    if (unit.waveGroup === undefined) {
      continue;
    }
    let group = byGroup.get(unit.waveGroup);
    if (!group) {
      group = { members: new Set(), deps: new Set(), trie: createPathPrefixTrie() };
      byGroup.set(unit.waveGroup, group);
    }
    for (const dep of unit.dependsOn) {
      if (group.members.has(dep)) {
        return err(
          parseError(
            `waveGroup ${unit.waveGroup} cannot contain mutually dependent units (${dep}, ${unit.id})`,
            "INVALID_HANDOFF",
          ),
        );
      }
    }
    if (group.deps.has(unit.id)) {
      return err(
        parseError(
          `waveGroup ${unit.waveGroup} cannot contain mutually dependent units (${unit.id})`,
          "INVALID_HANDOFF",
        ),
      );
    }
    const unitPaths = [...unit.roleInputs.code.writePaths, ...unit.roleInputs.tests.writePaths];
    for (const a of unitPaths) {
      const conflict = findPathTrieOverlap(group.trie, a);
      if (conflict !== undefined) {
        return err(
          parseError(
            `waveGroup ${unit.waveGroup} units ${conflict.id} and ${unit.id} have overlapping writePaths ('${a}' vs '${conflict.path}')`,
            "INVALID_HANDOFF",
          ),
        );
      }
    }
    for (const a of unitPaths) {
      insertPathTrie(group.trie, a, unit.id);
    }
    group.members.add(unit.id);
    for (const dep of unit.dependsOn) {
      group.deps.add(dep);
    }
  }
  return ok(undefined);
}
