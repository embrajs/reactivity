import { NodeFlags } from "../constants";
import type { Source } from "../node";
import { type DevSpyEvent, NOOP_, runtime } from "../runtime";
import type { Cleanup } from "../types";
import { formatNodeLabel, getNodeName, isReactiveCollection, type ReactiveCollectionInternal } from "./inspect";

let devOnlyWarned = false;

/** @internal */
export function warnDevOnly(): void {
  if (!devOnlyWarned) {
    devOnlyWarned = true;
    console.warn(
      "[@embra/reactivity/debug] spy() and trace(node) require the development build and are no-ops in production.",
    );
  }
}

/**
 * Causal trigger recorded when an upstream source write marks downstream nodes.
 *
 * @category Debug
 */
export interface SpyCause {
  source: any;
  prevValue: any;
  nextValue: any;
}

/**
 * Event emitted by {@link spy}.
 *
 * @category Debug
 */
export type SpyEvent =
  | { type: "batch-start" }
  | { type: "batch-end"; error?: unknown }
  | { type: "flush-start"; async: boolean }
  | { type: "flush-end"; async: boolean; error?: unknown }
  | { type: "set"; node: any; prevValue: any; nextValue: any; changed: boolean }
  | { type: "compute-start"; node: any }
  | {
      type: "compute-end";
      node: any;
      prevValue: any;
      nextValue: any;
      changed: boolean;
      duration: number;
      cause?: SpyCause;
      causes?: SpyCause[];
      error?: unknown;
    }
  | { type: "effect-start"; node: any }
  | { type: "effect-end"; node: any; duration: number; cause?: SpyCause; causes?: SpyCause[]; error?: unknown }
  | { type: "subscribe"; node: any; value: any; sync: boolean; count: number; cause?: SpyCause; causes?: SpyCause[] }
  | { type: "dispose"; node: any };

/**
 * Filter predicate or node name pattern for {@link spy}.
 *
 * @category Debug
 */
export type SpyFilter = string | RegExp | ((target: any) => boolean);

/**
 * Options for {@link spy} with a custom listener.
 *
 * @category Debug
 */
export interface SpyOptions {
  filter?: SpyFilter;
}

/**
 * Logger interface used by built-in console mode in {@link spy}.
 *
 * @category Debug
 */
export interface SpyLogger {
  log: (...args: any[]) => void;
  group: (...args: any[]) => void;
  groupCollapsed: (...args: any[]) => void;
  groupEnd: () => void;
  trace: (...args: any[]) => void;
  error: (...args: any[]) => void;
}

/**
 * Options for built-in console logging mode of {@link spy}.
 *
 * @category Debug
 */
export interface SpyConsoleOptions extends SpyOptions {
  /** Nest cascading events inside console groups. Defaults to `true`. */
  cascade?: boolean;
  /** Expand console groups by default instead of collapsing them. Defaults to `true`. */
  defaultExpand?: boolean;
  /** Print stack traces for `set` and `effect-end` events. Defaults to `false`. */
  printStack?: boolean;
  /** Custom logger implementation. Defaults to `console`. */
  logger?: SpyLogger;
}

/**
 * Callback invoked for each matching {@link SpyEvent}.
 *
 * @category Debug
 */
export type SpyListener = (event: SpyEvent) => void;

interface ActiveListener {
  fn: SpyListener;
  filter?: SpyFilter;
}

interface StartFrame {
  startTime: number;
  prevValue: unknown;
}

const listeners = new Set<ActiveListener>();
const startStack: StartFrame[] = [];
let causes = new WeakMap<object, SpyCause[]>();
let causeEpoch = runtime.__dev_causeEpoch ?? 0;

function syncCauses(): WeakMap<object, SpyCause[]> {
  const current = runtime.__dev_causeEpoch ?? 0;
  if (current !== causeEpoch) {
    causeEpoch = current;
    causes = new WeakMap();
  }
  return causes;
}

function getNodeCauses(node: unknown): SpyCause[] | undefined {
  return typeof node === "object" && node !== null ? syncCauses().get(node) : undefined;
}

/** @internal */
export function getSpyCause(node: unknown): SpyCause | undefined {
  const list = getNodeCauses(node);
  return list !== undefined && list.length > 0 ? list[list.length - 1] : undefined;
}

function hasSubscribers(source: Source): boolean {
  for (let link = source.subHead_; link !== null; link = link.subNext_) {
    if (
      (link.observer_.flags_ & (NodeFlags.KindSubscriberNode | NodeFlags.DepsStatic)) ===
      (NodeFlags.KindSubscriberNode | NodeFlags.DepsStatic)
    ) {
      return true;
    }
  }
  return false;
}

function appendCause(targetMap: WeakMap<object, SpyCause[]>, target: object, cause: SpyCause): void {
  const existing = targetMap.get(target);
  if (existing === undefined) {
    targetMap.set(target, [cause]);
    return;
  }
  for (let i = 0; i < existing.length; i++) {
    if (existing[i].source === cause.source) {
      existing[i] = { source: cause.source, prevValue: existing[i].prevValue, nextValue: cause.nextValue };
      return;
    }
  }
  existing.push(cause);
}

function recordCauses(sourceNode: unknown, prevValue: unknown, nextValue: unknown): void {
  const queue: Source[] = [];
  if (isReactiveCollection(sourceNode)) {
    const collection = sourceNode as ReactiveCollectionInternal;
    if (collection.source_ !== null && collection.source_.subHead_ !== null) {
      queue.push(collection.source_);
    }
    const dirtyKeys = runtime.__dev_dirtyKeys;
    if (dirtyKeys !== undefined) {
      for (let i = 0; i < dirtyKeys.length; i++) {
        queue.push(dirtyKeys[i]);
      }
    }
  } else if ((sourceNode as Source).subHead_ !== null) {
    queue.push(sourceNode as Source);
  }
  if (queue.length === 0) {
    return;
  }
  const causeMap = syncCauses();
  const cause: SpyCause = { source: sourceNode, prevValue, nextValue };
  const visited = new Set<object>();
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (let link = current.subHead_; link !== null; link = link.subNext_) {
      const observer = link.observer_;
      if (!visited.has(observer)) {
        visited.add(observer);
        appendCause(causeMap, observer, cause);
        if ("subHead_" in observer && observer.subHead_ !== null) {
          queue.push(observer as Source);
        }
      }
    }
  }
}

function matchesFilter(target: unknown, filter: SpyFilter): boolean {
  if (typeof filter === "function") {
    return filter(target);
  }
  const name = getNodeName(target);
  if (typeof filter === "string") {
    return name === filter || name.includes(filter);
  }
  return filter.test(name);
}

function dispatchSpyEvent(raw: DevSpyEvent): void {
  let event: SpyEvent;
  if (raw.type === "compute-start") {
    startStack.push({ startTime: performance.now(), prevValue: (raw.node as Source).value_ });
    event = raw;
  } else if (raw.type === "compute-end") {
    const frame = startStack.pop();
    const list = getNodeCauses(raw.node);
    const cause = list !== undefined && list.length > 0 ? list[list.length - 1] : undefined;
    const resultCauses = cause !== undefined ? list!.slice() : undefined;
    // Keep causes when changed on a subscribed source so downstream subscribe events in this wave still read them.
    if (raw.error !== undefined || !raw.changed || !hasSubscribers(raw.node as Source)) {
      syncCauses().delete(raw.node as object);
    }
    event = {
      type: "compute-end",
      node: raw.node,
      prevValue: frame?.prevValue,
      nextValue: raw.nextValue,
      changed: raw.changed,
      duration: frame ? performance.now() - frame.startTime : 0,
      ...(cause !== undefined ? { cause, causes: resultCauses } : {}),
      ...(raw.error !== undefined ? { error: raw.error } : {}),
    };
  } else if (raw.type === "effect-start") {
    startStack.push({ startTime: performance.now(), prevValue: undefined });
    event = raw;
  } else if (raw.type === "effect-end") {
    const frame = startStack.pop();
    const list = getNodeCauses(raw.node);
    const cause = list !== undefined && list.length > 0 ? list[list.length - 1] : undefined;
    const resultCauses = cause !== undefined ? list!.slice() : undefined;
    syncCauses().delete(raw.node as object);
    event = {
      type: "effect-end",
      node: raw.node,
      duration: frame ? performance.now() - frame.startTime : 0,
      ...(cause !== undefined ? { cause, causes: resultCauses } : {}),
      ...(raw.error !== undefined ? { error: raw.error } : {}),
    };
  } else if (raw.type === "subscribe") {
    const list = getNodeCauses(raw.node);
    const cause = list !== undefined && list.length > 0 ? list[list.length - 1] : undefined;
    event = {
      ...raw,
      ...(cause !== undefined ? { cause, causes: list!.slice() } : {}),
    };
  } else {
    if (raw.type === "set" && raw.changed) {
      recordCauses(raw.node, raw.prevValue, raw.nextValue);
    } else if (raw.type === "dispose" && typeof raw.node === "object" && raw.node !== null) {
      syncCauses().delete(raw.node);
    }
    event = raw;
  }

  for (const entry of listeners) {
    if (entry.filter !== undefined && "node" in event && !matchesFilter(event.node, entry.filter)) {
      continue;
    }
    try {
      entry.fn(event);
    } catch (error) {
      console.error("[@embra/reactivity/debug] spy listener threw:", error);
    }
  }
}

function createConsoleListener(options?: SpyConsoleOptions): SpyListener {
  const cascade = options?.cascade ?? true;
  const defaultExpand = options?.defaultExpand ?? true;
  const printStack = options?.printStack ?? false;
  const logger: SpyLogger = options?.logger ?? console;
  const openGroup = defaultExpand ? logger.group.bind(logger) : logger.groupCollapsed.bind(logger);
  const groupStack: { label: string; opened: boolean }[] = [];

  const flushPendingGroups = (): void => {
    for (const frame of groupStack) {
      if (!frame.opened) {
        frame.opened = true;
        openGroup(frame.label);
      }
    }
  };

  return (event: SpyEvent) => {
    if (!cascade) {
      switch (event.type) {
        case "set":
          logger.log(
            `[embra] set ${formatNodeLabel(event.node)}:`,
            event.prevValue,
            "->",
            event.nextValue,
            event.changed ? "" : "(unchanged)",
          );
          if (printStack) {
            logger.trace();
          }
          break;
        case "compute-end": {
          const time = `${event.duration.toFixed(2)}ms`;
          if (event.error !== undefined) {
            logger.error(`[embra] ${formatNodeLabel(event.node)} threw (${time}):`, event.error);
          } else if (event.changed) {
            logger.log(`[embra] ${formatNodeLabel(event.node)}:`, event.prevValue, "->", event.nextValue, `(${time})`);
          } else {
            logger.log(`[embra] ${formatNodeLabel(event.node)}:`, event.nextValue, `(unchanged, ${time})`);
          }
          break;
        }
        case "effect-end": {
          const time = `${event.duration.toFixed(2)}ms`;
          if (event.error !== undefined) {
            logger.error(`[embra] ${formatNodeLabel(event.node)} threw (${time}):`, event.error);
          } else {
            logger.log(`[embra] ${formatNodeLabel(event.node)} (${time})`);
          }
          if (printStack) {
            logger.trace();
          }
          break;
        }
        case "subscribe":
          logger.log(
            `[embra] subscribe(${event.sync ? "sync" : "async"}) ${formatNodeLabel(event.node)} ->`,
            event.value,
            `(${event.count} listeners)`,
          );
          break;
        case "dispose":
          logger.log(`[embra] dispose ${formatNodeLabel(event.node)}`);
          break;
      }
      return;
    }

    switch (event.type) {
      case "batch-start":
        groupStack.push({ label: "[embra] batch", opened: false });
        break;
      case "flush-start":
        groupStack.push({ label: event.async ? "[embra] async flush" : "[embra] sync flush", opened: false });
        break;
      case "compute-start":
        groupStack.push({ label: `[embra] ${formatNodeLabel(event.node)}`, opened: false });
        break;
      case "effect-start":
        groupStack.push({ label: `[embra] ${formatNodeLabel(event.node)}`, opened: false });
        break;
      case "batch-end":
      case "flush-end": {
        const frame = groupStack.pop();
        if (event.error !== undefined) {
          flushPendingGroups();
          if (frame && !frame.opened) {
            openGroup(frame.label);
            frame.opened = true;
          }
          logger.error("error:", event.error);
        }
        if (frame?.opened) {
          logger.groupEnd();
        }
        break;
      }
      case "compute-end": {
        const frame = groupStack.pop();
        flushPendingGroups();
        if (frame && !frame.opened) {
          openGroup(frame.label);
        }
        const time = `${event.duration.toFixed(2)}ms`;
        if (event.error !== undefined) {
          logger.error(`threw (${time}):`, event.error);
        } else if (event.changed) {
          logger.log(event.prevValue, "->", event.nextValue, `(${time})`);
        } else {
          logger.log(event.nextValue, `(unchanged, ${time})`);
        }
        if (frame) {
          logger.groupEnd();
        }
        break;
      }
      case "effect-end": {
        const frame = groupStack.pop();
        flushPendingGroups();
        if (frame && !frame.opened) {
          openGroup(frame.label);
        }
        const time = `${event.duration.toFixed(2)}ms`;
        if (event.cause !== undefined) {
          logger.log(
            `triggered by ${formatNodeLabel(event.cause.source)}:`,
            event.cause.prevValue,
            "->",
            event.cause.nextValue,
          );
        }
        if (event.error !== undefined) {
          logger.error(`threw (${time}):`, event.error);
        } else {
          logger.log(`executed in ${time}`);
        }
        if (printStack) {
          logger.trace();
        }
        if (frame) {
          logger.groupEnd();
        }
        break;
      }
      case "set":
        flushPendingGroups();
        logger.log(
          `[embra] set ${formatNodeLabel(event.node)}:`,
          event.prevValue,
          "->",
          event.nextValue,
          event.changed ? "" : "(unchanged)",
        );
        if (printStack) {
          logger.trace();
        }
        break;
      case "subscribe":
        flushPendingGroups();
        logger.log(
          `[embra] subscribe(${event.sync ? "sync" : "async"}) ${formatNodeLabel(event.node)} ->`,
          event.value,
          `(${event.count} listeners)`,
        );
        break;
      case "dispose":
        flushPendingGroups();
        logger.log(`[embra] dispose ${formatNodeLabel(event.node)}`);
        break;
    }
  };
}

function syncRuntimeSpy(): void {
  const spies = runtime.__dev_spies!;
  if (spies.size === 0) {
    runtime.__dev_spy = undefined;
    runtime.__dev_spies = undefined;
  } else if (spies.size === 1) {
    const single = spies.values().next().value!;
    runtime.__dev_spy = (event: DevSpyEvent) => {
      try {
        single(event);
      } catch (error) {
        console.error("[@embra/reactivity/debug] spy listener threw:", error);
      }
    };
  } else {
    runtime.__dev_spy = (event: DevSpyEvent) => {
      for (const handler of spies) {
        try {
          handler(event);
        } catch (error) {
          console.error("[@embra/reactivity/debug] spy listener threw:", error);
        }
      }
    };
  }
}

/**
 * Subscribes to reactivity lifecycle events in development builds.
 * Call without a listener to log events to the console (cascading groups by default).
 * In production builds, logs a one-time warning and returns a no-op cleanup.
 *
 * @category Debug
 */
export function spy(options?: SpyConsoleOptions): Cleanup;
export function spy(listener: SpyListener, options?: SpyOptions): Cleanup;
export function spy(listenerOrOptions?: SpyListener | SpyConsoleOptions, maybeOptions?: SpyOptions): Cleanup {
  if (__DEV__) {
    const entry: ActiveListener =
      typeof listenerOrOptions === "function"
        ? { fn: listenerOrOptions, filter: maybeOptions?.filter }
        : { fn: createConsoleListener(listenerOrOptions), filter: listenerOrOptions?.filter };

    if (listeners.size === 0) {
      (runtime.__dev_spies ??= new Set()).add(dispatchSpyEvent);
      syncRuntimeSpy();
    }
    listeners.add(entry);

    return () => {
      if (listeners.delete(entry) && listeners.size === 0) {
        startStack.length = 0;
        causes = new WeakMap();
        runtime.__dev_spies!.delete(dispatchSpyEvent);
        syncRuntimeSpy();
      }
    };
  } else {
    warnDevOnly();
    return NOOP_;
  }
}
