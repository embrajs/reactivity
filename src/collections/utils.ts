import { LinkFlags, NodeFlags } from "../constants";
import { type Link, type Source, subscribeInternal, ValueNode, type WatchNode } from "../node";
import { batch } from "../reactivity";
import { NOOP_, QueueFlags, runtime, syncQueue_, unregisterDevNode } from "../runtime";
import type { Cleanup, EffectContext, Owned, Readable, Writable } from "../types";

export enum CollectionFlags {
  None = 0,
  Disposed = 1 << 0,
}

export enum CollectionSubFlags {
  None = 0,
  Batch = 1 << 0,
}

export type BatchChannel<T = any> = Owned<Writable<T[]>> & ValueNode<T[]>;

export interface ReactiveCollection {
  flags_: CollectionFlags;
  source_: Owned<Writable> | null;
  $: Readable;
  cleanup_: BatchChannel | null;
  changed_?: BatchChannel | null;
  keys_?: Map<any, ValueNode> | null;
  __dev_disposed_at?: Error | null;
}

const SYNC_SUB = { sync: true, immediate: false } as const;

function createInternalValueNode<T>(value: T): ValueNode<T> {
  const node = new ValueNode(value, { equal: false });
  if (__DEV__) {
    node.flags_ |= NodeFlags.Internal;
  }
  return node;
}

export function subscribeCollection(
  collection: ReactiveCollection,
  flags: CollectionSubFlags,
  fn: (value: any) => void,
): Cleanup {
  if (collection.flags_ & CollectionFlags.Disposed) {
    return NOOP_;
  }
  const channel =
    flags & CollectionSubFlags.Batch
      ? (collection.cleanup_ ??= createInternalValueNode<any[]>([]) as BatchChannel)
      : (collection.changed_ ??= createInternalValueNode<any[]>([]) as BatchChannel);
  const items = channel.value_;
  if (channel.subHead_ === null) {
    items.length = 0;
  }
  return subscribeInternal(
    channel,
    function (this: EffectContext) {
      const watchNode = this as unknown as WatchNode;
      if (flags & CollectionSubFlags.Batch) {
        for (let i = 0; i < items.length && !(watchNode.flags_ & NodeFlags.Disposed); i++) {
          fn.call(this, items[i]);
        }
      } else {
        fn.call(this, items);
      }
      const next = watchNode.depHead_!.subNext_;
      if (next === null || !(next.flags_ & LinkFlags.Published)) {
        items.length = 0;
      }
    },
    SYNC_SUB,
  );
}

export function hasChannelListeners(channel: BatchChannel | null | undefined): channel is BatchChannel {
  return channel != null && channel.subHead_ !== null;
}

export function queueChannel<T>(channel: BatchChannel<T> | null, value: T): void {
  if (hasChannelListeners(channel)) {
    const items = channel.value_;
    const last = items[items.length - 1];

    if (items.length === 0 || (last !== value && (last === last || value === value))) {
      items.push(value);
    }
  }
}

export function queueAllChannel<T>(channel: BatchChannel<T> | null, values: Iterable<T>): void {
  if (hasChannelListeners(channel)) {
    const items = channel.value_;
    for (const value of values) {
      items.push(value);
    }
  }
}

function removeItem<T>(items: T[], value: T): boolean {
  const index = Number.isNaN(value) ? items.findIndex(Number.isNaN) : items.indexOf(value);
  if (index >= 0) {
    items.copyWithin(index, index + 1);
    items.pop();
    return true;
  }
  return false;
}

export function cancelDisposal<T>(channel: BatchChannel<T> | null, value: T): void {
  if (channel !== null && channel.value_.length > 0) {
    removeItem(channel.value_, value);
  }
}

export function cancelDisposals<T>(channel: BatchChannel<T> | null, values: Iterable<T>): void {
  const items = channel !== null ? channel.value_ : null;
  if (items !== null && items.length > 0) {
    for (const value of values) {
      if (removeItem(items, value) && items.length === 0) {
        break;
      }
    }
  }
}

function disposeCollectionNode(collection: ReactiveCollection, node: ValueNode): void {
  if (__DEV__ && collection.__dev_disposed_at) {
    node.__dev_disposed_at = collection.__dev_disposed_at;
  }
  node.dispose();
}

export function createCollectionSource<T extends ReactiveCollection>(collection: T): Owned<Writable<T>> {
  const source = createInternalValueNode(collection);
  if (__DEV__) {
    (runtime.__dev_collectionBySource ??= new WeakMap()).set(source, collection);
  }
  if (collection.flags_ & CollectionFlags.Disposed) {
    disposeCollectionNode(collection, source as ValueNode<T>);
  }
  return source;
}

export function trackCollection(collection: ReactiveCollection): void {
  if (runtime.currentObserver_ !== null && !(collection.flags_ & CollectionFlags.Disposed)) {
    collection.$.get();
  }
}

export function trackKey<K>(collection: ReactiveCollection, key: K, value: any): void {
  if (!(collection.flags_ & CollectionFlags.Disposed)) {
    const observer = runtime.currentObserver_!;
    const last = (collection.source_ as ValueNode | null)?.subHead_?.subPrev_ as Link | undefined;
    if (
      last &&
      last.observer_ === observer &&
      (last.flags_ & LinkFlags.TrackPhase) === (observer.flags_ & NodeFlags.TrackPhase)
    ) {
      return;
    }
    const map = (collection.keys_ ??= new Map());
    let node = map.get(key);
    if (!node) {
      node = new ValueNode(value);
      node.flags_ = NodeFlags.KindEphemeral;
      if (__DEV__) {
        node.flags_ |= NodeFlags.Internal;
      }
      (node as unknown as WatchNode).callback_ = () => {
        map.delete(key);
        if (!map.size) {
          collection.keys_ = null;
        }
      };
      map.set(key, node);
    }
    node.get();
  }
}

function setKeyNode(node: ValueNode, value: any, dirty: Source[] | undefined): void {
  if (__DEV__ && dirty !== undefined) {
    const prev = node.value_;
    node.set(value);
    if (prev !== value && (prev === prev || value === value)) {
      dirty.push(node);
    }
  } else {
    node.set(value);
  }
}

export function notifyCollectionKey(collection: ReactiveCollection, key: any, value?: any): void {
  const keys = collection.keys_;
  const target = key === NOOP_ ? keys : keys?.get(key);
  if (target) {
    batch(() => {
      const dirty: Source[] | undefined = __DEV__ && runtime.__dev_spy ? [] : undefined;
      if (target === keys) {
        for (const node of keys.values()) {
          setKeyNode(node, NOOP_, dirty);
        }
      } else {
        setKeyNode(target as ValueNode, value, dirty);
      }
      notifyCollection(collection, dirty);
    });
  } else {
    notifyCollection(collection);
  }
}

function pendingChannel(channel: BatchChannel | null | undefined): BatchChannel | null {
  return hasChannelListeners(channel) && channel.value_.length > 0 && !(channel.flags_ & NodeFlags.Dirty)
    ? channel
    : null;
}

export function notifyCollection(collection: ReactiveCollection, dirtyKeys?: Source[]): void {
  if (__DEV__) {
    const prevDirty = runtime.__dev_dirtyKeys;
    runtime.__dev_dirtyKeys = dirtyKeys;
    try {
      runtime.__dev_spy?.({
        type: "set",
        node: collection,
        prevValue: collection,
        nextValue: collection,
        changed: true,
      });
    } finally {
      runtime.__dev_dirtyKeys = prevDirty;
    }
  }
  const cleanup = pendingChannel(collection.cleanup_);
  const changed = pendingChannel(collection.changed_);
  const rawSource = !(collection.flags_ & CollectionFlags.Disposed) ? (collection.source_ as ValueNode | null) : null;
  const source =
    rawSource !== null &&
    rawSource.subHead_ !== null &&
    (!(syncQueue_.flags_ & QueueFlags.Running) || !(rawSource.flags_ & NodeFlags.Dirty))
      ? rawSource
      : null;
  if (cleanup === null && changed === null) {
    source?.set(collection);
  } else {
    const last = (source ?? changed ?? cleanup)!;
    const prev = syncQueue_.flags_;
    syncQueue_.flags_ = prev | QueueFlags.Running;
    if (cleanup !== null && cleanup !== last) {
      cleanup.set(cleanup.value_);
    }
    if (changed !== null && changed !== last) {
      changed.set(changed.value_);
    }
    syncQueue_.flags_ = prev;
    last.set(last === source ? collection : last.value_);
  }
}

export function checkCollectionWrite(collection: ReactiveCollection): void {
  if (collection.flags_ & CollectionFlags.Disposed) {
    if (collection.__dev_disposed_at) {
      console.error(`${collection.constructor.name.replace(/Impl$/, "")} disposed at:`, collection.__dev_disposed_at);
    }
    throw new Error("disposed");
  }
  if (runtime.__dev_currentComputation) {
    throw new Error("write during computation");
  }
}

export function disposeCollection<V>(collection: ReactiveCollection, values: Iterable<V>): void {
  if (!(collection.flags_ & CollectionFlags.Disposed)) {
    collection.flags_ |= CollectionFlags.Disposed;
    if (__DEV__) {
      collection.__dev_disposed_at = new Error();
      unregisterDevNode(collection);
      runtime.__dev_spy?.({ type: "dispose", node: collection });
    }
    if (collection.source_ !== null) {
      disposeCollectionNode(collection, collection.source_ as ValueNode);
    }
    const keys = collection.keys_;
    if (keys) {
      collection.keys_ = null;
      for (const node of keys.values()) {
        disposeCollectionNode(collection, node);
      }
    }
    const changed = collection.changed_;
    if (changed != null) {
      collection.changed_ = null;
      disposeCollectionNode(collection, changed);
    }
    const cleanup = collection.cleanup_;
    if (cleanup !== null) {
      collection.cleanup_ = null;
      queueAllChannel(cleanup, values);
      if (cleanup.value_.length > 0) {
        subscribeInternal(cleanup, () => disposeCollectionNode(collection, cleanup), SYNC_SUB);
        cleanup.set(cleanup.value_);
      } else {
        disposeCollectionNode(collection, cleanup);
      }
    }
  }
}
