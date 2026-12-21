import { CONTRACT_SYMBOL, CONTRACT_VERSION, NodeFlags } from "./constants";
import type { Observer, Source, WatchNode } from "./node";

export type QueueItem = Source | WatchNode;

interface EmbraReactivityGlobals {
  [CONTRACT_SYMBOL]?: EmbraReactivityRuntimes;
}

interface EmbraReactivityRuntimes {
  [CONTRACT_VERSION]?: Runtime;
}

export enum QueueFlags {
  None = 0,
  Running = 1 << 0,
}

interface RuntimeQueue {
  /** Running while a batch/flush is active, or an asynchronous flush is scheduled. */
  flags_: QueueFlags;
  items_: (QueueItem | undefined)[];
  head_: number;
  tail_: number;
}

export type DevSpyEvent =
  | { type: "batch-start" }
  | { type: "batch-end"; error?: unknown }
  | { type: "flush-start"; async: boolean }
  | { type: "flush-end"; async: boolean; error?: unknown }
  | { type: "set"; node: unknown; prevValue: unknown; nextValue: unknown; changed: boolean }
  | { type: "compute-start"; node: unknown }
  | { type: "compute-end"; node: unknown; nextValue: unknown; changed: boolean; error?: unknown }
  | { type: "effect-start"; node: unknown }
  | { type: "effect-end"; node: unknown; error?: unknown }
  | { type: "subscribe"; node: unknown; value: unknown; sync: boolean; count: number }
  | { type: "dispose"; node: unknown };

export interface Runtime {
  NOOP_: () => void;
  currentObserver_: Observer | null;
  syncQueue_: RuntimeQueue;
  asyncQueue_: RuntimeQueue;
  /** Development-only write guard; omitted from production evaluation. */
  __dev_currentComputation?: number;
  /** Development-only spy hook; omitted from production evaluation. */
  __dev_spy?: (event: DevSpyEvent) => void;
  /** Development-only spy handlers shared across module copies; omitted from production evaluation. */
  __dev_spies?: Set<(event: DevSpyEvent) => void>;
  /** Development-only active node registry (`WeakRef` set) for late-attach inspection. */
  __dev_nodes?: Set<WeakRef<object>>;
  /** Development-only reverse lookup for O(1) removal on `dispose()`. */
  __dev_nodeRefs?: WeakMap<object, WeakRef<object>>;
  /** Development-only threshold for lazy dead-WeakRef compaction. */
  __dev_pruneAt?: number;
  /** Development-only stable monotonic node IDs shared across module copies. */
  __dev_nodeIds?: WeakMap<object, number>;
  /** Development-only monotonic counter for node IDs. */
  __dev_nextNodeId?: number;
  /** Development-only mapping from internal collection `source_` to its collection instance. */
  __dev_collectionBySource?: WeakMap<object, object>;
  /** Development-only key signal nodes dirtied by the current collection mutation. */
  __dev_dirtyKeys?: Source[];
  /** Development-only monotonic epoch bumped when pending spy causes are invalidated. */
  __dev_causeEpoch?: number;
}

export const runtime = (((globalThis as EmbraReactivityGlobals)[CONTRACT_SYMBOL] ??= {})[CONTRACT_VERSION] ??= {
  NOOP_() {},
  currentObserver_: null,
  syncQueue_: { flags_: QueueFlags.None, items_: [], head_: 0, tail_: 0 },
  asyncQueue_: { flags_: QueueFlags.None, items_: [], head_: 0, tail_: 0 },
});

export const { NOOP_, syncQueue_, asyncQueue_ } = runtime;

export function clearQueue(queue: RuntimeQueue): void {
  for (let i = queue.head_; i < queue.tail_; i++) {
    const item = queue.items_[i]!;
    item.flags_ &= ~(NodeFlags.QueuedSyncSource | NodeFlags.QueuedAsyncSource);
    queue.items_[i] = undefined;
  }
  queue.head_ = queue.tail_ = 0;
}

function pruneDeadDevNodes(nodes: Set<WeakRef<object>>): void {
  for (const ref of nodes) {
    if (ref.deref() === undefined) {
      nodes.delete(ref);
    }
  }
  runtime.__dev_pruneAt = Math.max(256, nodes.size * 2);
}

/** @internal */
export function registerDevNode(node: object): void {
  const refs = (runtime.__dev_nodeRefs ??= new WeakMap());
  if (refs.has(node)) {
    return;
  }
  const nodes = (runtime.__dev_nodes ??= new Set());
  if (nodes.size >= (runtime.__dev_pruneAt ?? 256)) {
    pruneDeadDevNodes(nodes);
  }
  const ref = new WeakRef(node);
  refs.set(node, ref);
  nodes.add(ref);
}

/** @internal */
export function unregisterDevNode(node: object): void {
  const ref = runtime.__dev_nodeRefs?.get(node);
  if (ref !== undefined) {
    runtime.__dev_nodeRefs!.delete(node);
    runtime.__dev_nodes?.delete(ref);
  }
}

/** @internal */
export function getDevNodes(): object[] {
  const nodes = runtime.__dev_nodes;
  if (!nodes) {
    return [];
  }
  const alive: object[] = [];
  for (const ref of nodes) {
    const target = ref.deref();
    if (target === undefined) {
      nodes.delete(ref);
    } else {
      alive.push(target);
    }
  }
  runtime.__dev_pruneAt = Math.max(256, nodes.size * 2);
  return alive;
}

/** @internal */
export function getDevNodeId(node: object): number {
  const ids = (runtime.__dev_nodeIds ??= new WeakMap());
  let id = ids.get(node);
  if (id === undefined) {
    id = (runtime.__dev_nextNodeId ?? 0) + 1;
    runtime.__dev_nextNodeId = id;
    ids.set(node, id);
  }
  return id;
}

/** @internal */
export function clearDevCauses(): void {
  runtime.__dev_causeEpoch = (runtime.__dev_causeEpoch ?? 0) + 1;
}
