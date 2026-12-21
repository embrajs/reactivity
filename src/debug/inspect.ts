import type { ReadonlyReactiveList } from "../collections/reactiveList";
import type { ReadonlyReactiveMap } from "../collections/reactiveMap";
import type { ReadonlyReactiveSet } from "../collections/reactiveSet";
import { CollectionFlags } from "../collections/utils";
import { COLLECTION_SYMBOL, NodeFlags } from "../constants";
import type { ComputedNode, Lens, Observer, Source, ValueNode, WatchNode } from "../node";
import { isReadable } from "../reactivity";
import { getDevNodeId, getDevNodes, NOOP_, runtime } from "../runtime";
import type { Readable } from "../types";

/**
 * Kind of reactive node or collection inspected by debug utilities.
 *
 * @category Debug
 */
export type NodeKind = "writable" | "computed" | "derived" | "lens" | "watch" | "list" | "map" | "set";

/**
 * Read-only snapshot of a reactive node or collection without triggering evaluation or tracking.
 *
 * @category Debug
 */
export interface NodeSnapshot<TValue = any> {
  kind: NodeKind;
  name: string;
  value: TValue;
  initialized: boolean;
  dirty: boolean;
  pending: boolean;
  running: boolean;
  connected: boolean;
  disposed: boolean;
  disposedAt: Error | null;
  deps: any[];
  /** Declared static inputs for `derived()` nodes (retained while undisposed even when unobserved). */
  staticDeps?: any[];
  subs: any[];
  syncSubscriberCount: number;
  asyncSubscriberCount: number;
}

/**
 * Tree node returned by {@link getDependencyTree} and {@link getObserverTree}.
 *
 * @category Debug
 */
export interface GraphTreeNode<TValue = any> {
  node: any;
  kind: NodeKind;
  name: string;
  value: TValue;
  dirty: boolean;
  pending: boolean;
  running: boolean;
  disposed: boolean;
  syncSubscriberCount: number;
  asyncSubscriberCount: number;
  children: GraphTreeNode[];
}

export interface ReactiveCollectionInternal {
  readonly [COLLECTION_SYMBOL]: "list" | "map" | "set";
  flags_: CollectionFlags;
  source_: ValueNode | null;
  cleanup_: unknown;
  items_?: unknown[];
  __dev_disposed_at?: Error | null;
}

/** @internal */
export function isReactiveCollection(target: unknown): target is ReactiveCollectionInternal {
  return typeof target === "object" && target !== null && COLLECTION_SYMBOL in target;
}

/** @internal */
export function isWatchNode(target: unknown): target is WatchNode {
  return (
    typeof target === "object" &&
    target !== null &&
    !isReadable(target) &&
    typeof (target as WatchNode).flags_ === "number" &&
    Boolean((target as WatchNode).flags_ & NodeFlags.KindSubscriberNode) &&
    "depHead_" in target &&
    "callback_" in target
  );
}

/** @internal */
export function unwrapSource(target: unknown): unknown {
  return isReadable(target) ? ((target as Lens).lens_ ?? target) : target;
}

/** @internal */
export function getNodeKind(target: unknown): NodeKind | null {
  if (isReadable(target)) {
    if ((target as Lens).lens_ !== undefined) {
      return "lens";
    }
    const node = target as Source;
    if (!(node.flags_ & NodeFlags.KindComputedNode)) {
      return "writable";
    }
    return node.flags_ & NodeFlags.DepsStatic ? "derived" : "computed";
  }
  if (isWatchNode(target)) {
    return "watch";
  }
  if (isReactiveCollection(target)) {
    return target[COLLECTION_SYMBOL];
  }
  return null;
}

/** @internal */
export function getNodeName(target: unknown): string {
  if (isReadable(target)) {
    const source = ((target as Lens).lens_ ?? target) as Source;
    if (source.name) {
      return source.name;
    }
    if ((source.flags_ & (NodeFlags.KindComputedNode | NodeFlags.DepsStatic)) === NodeFlags.KindComputedNode) {
      return (source as ComputedNode).compute_?.name || "";
    }
    return "";
  }
  if (isWatchNode(target)) {
    const cb = (target as WatchNode).callback_;
    return cb !== NOOP_ ? cb.name || "" : "";
  }
  return "";
}

function canonicalizeNode(target: unknown): object | null {
  if (typeof target !== "object" || target === null) {
    return null;
  }
  const unwrapped = unwrapSource(target) as object;
  return runtime.__dev_collectionBySource?.get(unwrapped) ?? unwrapped;
}

/**
 * Returns the stable monotonic integer ID for a reactive node or collection,
 * assigning one on first lookup. Canonicalizes `withSetter()` lenses (and collection `$` sources in development builds).
 * Returns `null` for non-reactive values.
 *
 * @category Debug
 */
export function getNodeId(target: unknown): number | null {
  if (getNodeKind(target) === null) {
    return null;
  }
  return getDevNodeId(canonicalizeNode(target)!);
}

/**
 * Returns all currently alive registered reactive nodes and collections in development builds.
 * Lazily prunes dead weak references and excludes internal collection backing nodes.
 * Always returns an empty array in production builds.
 *
 * @category Debug
 */
export function getNodes(): object[] {
  if (__DEV__) {
    return getDevNodes();
  }
  return [];
}

/** @internal */
export function formatNodeLabel(target: unknown): string {
  const kind = getNodeKind(target) ?? "node";
  const name = getNodeName(target);
  if (name) {
    return `${kind}(${name})`;
  }
  const canonical = canonicalizeNode(target);
  if (canonical !== null) {
    return `${kind}#${getDevNodeId(canonical)}`;
  }
  return kind;
}

/** @internal */
export function getCollectionSnapshot(collection: ReactiveCollectionInternal): unknown {
  const kind = collection[COLLECTION_SYMBOL];
  if (kind === "map") {
    return new Map(Map.prototype[Symbol.iterator].call(collection));
  }
  if (kind === "set") {
    return new Set(Set.prototype[Symbol.iterator].call(collection));
  }
  return collection.items_!.slice();
}

/** @internal */
export function collectObserverDeps(observer: Observer, upToTail = false): Source[] {
  const deps: Source[] = [];
  if (upToTail && observer.depTail_ === null) {
    return deps;
  }
  for (let link = observer.depHead_; link !== null; link = link.depNext_) {
    deps.push(link.source_);
    if (upToTail && link === observer.depTail_) {
      break;
    }
  }
  return deps;
}

/** @internal */
export function collectSourceSubs(source: Source): Observer[] {
  const subs: Observer[] = [];
  for (let link = source.subHead_; link !== null; link = link.subNext_) {
    const observer = link.observer_;
    if (
      (observer.flags_ & (NodeFlags.KindSubscriberNode | NodeFlags.DepsStatic)) !==
      (NodeFlags.KindSubscriberNode | NodeFlags.DepsStatic)
    ) {
      subs.push(observer);
    }
  }
  return subs;
}

function countSubscribers(source: Source, async: boolean): number {
  let count = 0;
  for (let link = source.subHead_; link !== null; link = link.subNext_) {
    const flags = link.observer_.flags_;
    if (
      (flags & (NodeFlags.KindSubscriberNode | NodeFlags.DepsStatic)) ===
        (NodeFlags.KindSubscriberNode | NodeFlags.DepsStatic) &&
      !!(flags & NodeFlags.QueueModeAsync) === async
    ) {
      count++;
    }
  }
  return count;
}

/**
 * Inspects a reactive node or collection without triggering lazy evaluation or dependency tracking.
 * When called with no arguments, inspects the currently executing `computed` or `watch` observer.
 *
 * @category Debug
 */
export function inspect<TValue = any>(): NodeSnapshot<TValue> | null;
export function inspect<TValue>(target: Readable<TValue>): NodeSnapshot<TValue> | null;
export function inspect<TValue>(target: ReadonlyReactiveList<TValue>): NodeSnapshot<TValue[]> | null;
export function inspect<K, V>(target: ReadonlyReactiveMap<K, V>): NodeSnapshot<Map<K, V>> | null;
export function inspect<TValue>(target: ReadonlyReactiveSet<TValue>): NodeSnapshot<Set<TValue>> | null;
export function inspect<TValue = any>(target: unknown): NodeSnapshot<TValue> | null;
export function inspect(...args: unknown[]): NodeSnapshot | null {
  const node = args.length === 0 ? runtime.currentObserver_ : args[0];
  const kind = getNodeKind(node);
  if (kind === null) {
    return null;
  }

  if (kind === "list" || kind === "map" || kind === "set") {
    const collection = node as ReactiveCollectionInternal;
    const source = collection.source_;
    return {
      kind,
      name: "",
      value: getCollectionSnapshot(collection),
      initialized: true,
      dirty: false,
      pending: false,
      running: false,
      connected: source !== null && source.subHead_ !== null,
      disposed: !!(collection.flags_ & CollectionFlags.Disposed),
      disposedAt: collection.__dev_disposed_at ?? null,
      deps: [],
      subs: source !== null ? collectSourceSubs(source) : [],
      syncSubscriberCount: source !== null ? countSubscribers(source, false) : 0,
      asyncSubscriberCount: source !== null ? countSubscribers(source, true) : 0,
    };
  }

  if (kind === "watch") {
    const watchNode = node as WatchNode;
    return {
      kind,
      name: getNodeName(watchNode),
      value: undefined,
      initialized: true,
      dirty: false,
      pending: false,
      running: !!(watchNode.flags_ & NodeFlags.Running),
      connected: !!(watchNode.flags_ & NodeFlags.Connected),
      disposed: !!(watchNode.flags_ & NodeFlags.Disposed),
      disposedAt: null,
      deps: collectObserverDeps(watchNode),
      subs: [],
      syncSubscriberCount: 0,
      asyncSubscriberCount: 0,
    };
  }

  const source = ((node as Lens).lens_ ?? node) as Source;
  const flags = source.flags_;
  const isComputed = !!(flags & NodeFlags.KindComputedNode);
  const staticDeps =
    __DEV__ && isComputed && (source as ComputedNode).__dev_staticDeps
      ? (source as ComputedNode).__dev_staticDeps!.slice()
      : undefined;
  return {
    kind,
    name: getNodeName(source),
    value: source.value_,
    initialized: isComputed ? !!(flags & NodeFlags.Initialized) : true,
    dirty: !!(flags & NodeFlags.Dirty),
    pending: !!(flags & NodeFlags.Pending),
    running: !!(flags & NodeFlags.Running),
    connected: isComputed ? !!(flags & NodeFlags.Connected) : source.subHead_ !== null,
    disposed: !!(flags & NodeFlags.Disposed),
    disposedAt: isComputed ? null : ((source as ValueNode).__dev_disposed_at ?? null),
    deps: isComputed ? collectObserverDeps(source as ComputedNode) : [],
    ...(staticDeps !== undefined ? { staticDeps } : {}),
    subs: collectSourceSubs(source),
    syncSubscriberCount: countSubscribers(source, false),
    asyncSubscriberCount: countSubscribers(source, true),
  };
}

function buildTree(target: unknown, direction: "deps" | "subs", ancestors: Set<object>): GraphTreeNode | null {
  const snap = inspect(target);
  if (snap === null) {
    return null;
  }
  const canonical = canonicalizeNode(target)!;
  const treeNode: GraphTreeNode = {
    node: target,
    kind: snap.kind,
    name: snap.name,
    value: snap.value,
    dirty: snap.dirty,
    pending: snap.pending,
    running: snap.running,
    disposed: snap.disposed,
    syncSubscriberCount: snap.syncSubscriberCount,
    asyncSubscriberCount: snap.asyncSubscriberCount,
    children: [],
  };
  if (ancestors.has(canonical)) {
    return treeNode;
  }
  ancestors.add(canonical);
  const related = direction === "deps" ? snap.deps : snap.subs;
  for (const child of related) {
    treeNode.children.push(buildTree(child, direction, ancestors)!);
  }
  ancestors.delete(canonical);
  return treeNode;
}

/**
 * Builds the upstream dependency tree of a reactive node without triggering evaluation.
 *
 * @category Debug
 */
export function getDependencyTree(target: unknown): GraphTreeNode | null {
  return buildTree(target, "deps", new Set());
}

/**
 * Builds the downstream observer tree of a reactive node or collection without triggering evaluation.
 *
 * @category Debug
 */
export function getObserverTree(target: unknown): GraphTreeNode | null {
  return buildTree(target, "subs", new Set());
}

function formatValueSummary(value: unknown): string {
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "function") {
    return `[Function${value.name ? `: ${value.name}` : ""}]`;
  }
  if (typeof value === "object" && value !== null) {
    if (Array.isArray(value)) {
      return `Array(${value.length})`;
    }
    if (value instanceof Map) {
      return `Map(${value.size})`;
    }
    if (value instanceof Set) {
      return `Set(${value.size})`;
    }
    return value.constructor?.name || "Object";
  }
  return String(value);
}

function formatTreeNode(node: GraphTreeNode, prefix: string, isLast: boolean, isRoot: boolean, lines: string[]): void {
  const tags: string[] = [];
  if (node.dirty) {
    tags.push("dirty");
  }
  if (node.pending) {
    tags.push("pending");
  }
  if (node.running) {
    tags.push("running");
  }
  if (node.disposed) {
    tags.push("disposed");
  }
  if (node.syncSubscriberCount > 0) {
    tags.push(`sync:${node.syncSubscriberCount}`);
  }
  if (node.asyncSubscriberCount > 0) {
    tags.push(`async:${node.asyncSubscriberCount}`);
  }
  const label = formatNodeLabel(node.node);
  const valuePart = node.kind === "watch" ? "" : ` = ${formatValueSummary(node.value)}`;
  const tagPart = tags.length > 0 ? ` [${tags.join(", ")}]` : "";
  const connector = isRoot ? "" : isLast ? "└─ " : "├─ ";
  lines.push(`${prefix}${connector}${label}${valuePart}${tagPart}`);

  const childPrefix = isRoot ? "" : `${prefix}${isLast ? "   " : "│  "}`;
  for (let i = 0; i < node.children.length; i++) {
    formatTreeNode(node.children[i], childPrefix, i === node.children.length - 1, false, lines);
  }
}

/**
 * Formats a {@link GraphTreeNode} or a reactive node/collection into a human-readable ASCII tree string.
 *
 * @category Debug
 */
export function formatTree(tree: GraphTreeNode): string;
export function formatTree(target: unknown, direction?: "deps" | "subs"): string;
export function formatTree(targetOrTree: unknown, direction: "deps" | "subs" = "deps"): string {
  const isTree =
    typeof targetOrTree === "object" &&
    targetOrTree !== null &&
    "children" in targetOrTree &&
    "node" in targetOrTree &&
    Array.isArray((targetOrTree as GraphTreeNode).children);
  const tree = isTree
    ? (targetOrTree as GraphTreeNode)
    : direction === "subs"
      ? getObserverTree(targetOrTree)
      : getDependencyTree(targetOrTree);
  if (tree === null) {
    return "";
  }
  const lines: string[] = [];
  formatTreeNode(tree, "", true, true, lines);
  return lines.join("\n");
}
