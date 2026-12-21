import { COLLECTION_SYMBOL } from "../constants";
import type { ValueNode } from "../node";
import { batch } from "../reactivity";
import { NOOP_, registerDevNode, runtime } from "../runtime";
import type { Cleanup, Owned, Readable, Writable } from "../types";
import {
  type BatchChannel,
  CollectionFlags,
  CollectionSubFlags,
  cancelDisposal,
  cancelDisposals,
  checkCollectionWrite,
  createCollectionSource,
  disposeCollection,
  hasChannelListeners,
  notifyCollectionKey,
  queueAllChannel,
  queueChannel,
  type ReactiveCollection,
  subscribeCollection,
  trackCollection,
  trackKey,
} from "./utils";

/**
 * ReadonlyReactiveMap is a readonly interface for {@link ReactiveMap}.
 *
 * @category ReactiveMap
 */
export interface ReadonlyReactiveMap<K, V> extends ReadonlyMap<K, V> {
  /**
   * A {@link Readable} that emits the Map itself whenever it changes.
   *
   * @group Readable
   */
  readonly $: Readable<ReadonlyReactiveMap<K, V>>;
  /**
   * Subscribe synchronously to dirty keys modified in the current batch.
   * May contain duplicate keys; deduplicate with a Set if needed.
   * Callbacks must not mutate the source map itself.
   *
   * @group Events
   */
  onChanged(fn: (keys: readonly K[]) => void): Cleanup;
  /**
   * Subscribe synchronously to values removed, overwritten, cleared, or disposed.
   * Callbacks must not mutate the source map itself.
   *
   * @group Events
   */
  onDisposeValue(fn: (value: V) => void): Cleanup;
}

/**
 * Extends the standard Map interface with reactive tracking and value ownership.
 * Reads inside `computed` or `watch` automatically track `$`.
 *
 * @category ReactiveMap
 */
export interface ReactiveMap<K, V> extends Map<K, V> {
  /**
   * A {@link Readable} that emits the Map itself whenever it changes.
   *
   * @group Readable
   */
  readonly $: Readable<ReadonlyReactiveMap<K, V>>;
  /**
   * Subscribe synchronously to dirty keys modified in the current batch.
   * May contain duplicate keys; deduplicate with a Set if needed.
   * Callbacks must not mutate the source map itself.
   *
   * @group Events
   */
  onChanged(fn: (keys: readonly K[]) => void): Cleanup;
  /**
   * Subscribe synchronously to values removed, overwritten, cleared, or disposed.
   * Callbacks must not mutate the source map itself.
   *
   * @group Events
   */
  onDisposeValue(fn: (value: V) => void): Cleanup;
  /** Moves an entry from `key` to `newKey` without disposing its value. */
  rename(key: K, newKey: K): void;
  /** Replaces all entries. Values kept in the new contents are not disposed. */
  replace(entries: Iterable<readonly [K, V]>): this;
}

class ReactiveMapImpl<K, V> extends Map<K, V> implements ReactiveMap<K, V>, ReactiveCollection {
  public flags_: CollectionFlags;
  public source_: Owned<Writable<any>> | null;
  public cleanup_: BatchChannel<V> | null;
  public changed_: BatchChannel<K> | null;
  public keys_: Map<K, ValueNode> | null;
  public __dev_disposed_at?: Error;

  public constructor(entries?: Iterable<readonly [K, V]> | null) {
    super();
    this.flags_ = CollectionFlags.None;
    this.source_ = null;
    this.cleanup_ = null;
    this.changed_ = null;
    this.keys_ = null;
    if (entries) {
      for (const [key, value] of entries) {
        super.set(key, value);
      }
    }
    if (__DEV__) {
      registerDevNode(this);
    }
  }

  public get [COLLECTION_SYMBOL](): "map" {
    return "map";
  }

  public get $(): Readable<ReadonlyReactiveMap<K, V>> {
    return (this.source_ ??= createCollectionSource(this));
  }

  public onChanged(fn: (keys: readonly K[]) => void): Cleanup {
    return subscribeCollection(this, CollectionSubFlags.None, fn);
  }

  public onDisposeValue(fn: (value: V) => void): Cleanup {
    return subscribeCollection(this, CollectionSubFlags.Batch, fn);
  }

  public dispose(): void {
    disposeCollection(this, super.values());
  }

  public override get size(): number {
    trackCollection(this);
    return super.size;
  }

  public override get(key: K): V | undefined {
    const value = super.get(key);
    if (runtime.currentObserver_ !== null) {
      trackKey(this, key, value !== undefined || super.has(key) ? value : NOOP_);
    }
    return value;
  }

  public override has(key: K): boolean {
    const exists = super.has(key);
    if (runtime.currentObserver_ !== null) {
      trackKey(this, key, exists ? super.get(key) : NOOP_);
    }
    return exists;
  }

  public override keys(): MapIterator<K> {
    trackCollection(this);
    return super.keys();
  }

  public override values(): MapIterator<V> {
    trackCollection(this);
    return super.values();
  }

  public override entries(): MapIterator<[K, V]> {
    trackCollection(this);
    return super.entries();
  }

  public override [Symbol.iterator](): MapIterator<[K, V]> {
    trackCollection(this);
    return super[Symbol.iterator]();
  }

  public override forEach(callbackfn: (value: V, key: K, map: Map<K, V>) => void, thisArg?: any): void {
    trackCollection(this);
    super.forEach(callbackfn, thisArg);
  }

  public override set(key: K, value: V): this {
    if (__DEV__) {
      checkCollectionWrite(this);
    }
    const oldValue = super.get(key);
    if (oldValue !== undefined || super.has(key)) {
      if (oldValue === value) {
        return this;
      }
      queueChannel(this.cleanup_, oldValue!);
    }
    super.set(key, value);
    cancelDisposal(this.cleanup_, value);
    queueChannel(this.changed_, key);
    notifyCollectionKey(this, key, value);
    return this;
  }

  public override delete(key: K): boolean {
    if (__DEV__) {
      checkCollectionWrite(this);
    }
    const oldValue = hasChannelListeners(this.cleanup_) ? super.get(key) : undefined;
    if (super.delete(key)) {
      queueChannel(this.cleanup_, oldValue!);
      queueChannel(this.changed_, key);
      notifyCollectionKey(this, key, NOOP_);
      return true;
    }
    return false;
  }

  public override clear(): void {
    if (__DEV__) {
      checkCollectionWrite(this);
    }
    if (super.size > 0) {
      queueAllChannel(this.cleanup_, super.values());
      queueAllChannel(this.changed_, super.keys());
      super.clear();
      notifyCollectionKey(this, NOOP_);
    }
  }

  public rename(key: K, newKey: K): void {
    if (__DEV__) {
      checkCollectionWrite(this);
    }
    if (key !== newKey && super.has(key)) {
      batch(() => {
        const value = super.get(key)!;
        this.delete(key);
        this.set(newKey, value);
        cancelDisposal(this.cleanup_, value);
      });
    }
  }

  public replace(entries: Iterable<readonly [K, V]>): this {
    if (__DEV__) {
      checkCollectionWrite(this);
    }
    batch(() => {
      const keys = super.size > 0 ? ([] as K[]) : null;
      for (const [key, value] of entries) {
        keys?.push(key);
        this.set(key, value);
      }
      if (keys !== null) {
        let index = 0;
        for (const key of super.keys()) {
          if (keys[index] === key) {
            index++;
          } else if (!keys.includes(key)) {
            this.delete(key);
          }
        }
      }
      cancelDisposals(this.cleanup_, super.values());
    });
    return this;
  }
}

/**
 * Creates a new {@link Owned} {@link ReactiveMap}.
 *
 * @category ReactiveMap
 */
export function reactiveMap<K, V>(entries?: Iterable<readonly [K, V]> | null): Owned<ReactiveMap<K, V>> {
  return new ReactiveMapImpl(entries);
}
