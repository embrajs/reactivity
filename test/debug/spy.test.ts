import { afterEach, describe, expect, it, vi } from "vitest";
import { batch, computed, flush, reactiveList, reactiveMap, watch, writable } from "../../src";
import { type SpyEvent, type SpyLogger, spy } from "../../src/debug";
import { runtime } from "../../src/runtime";
import { setDevMode } from "../setup";

afterEach(() => {
  vi.restoreAllMocks();
});

function createMockLogger(): SpyLogger & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    log: (...args) => calls.push(`log:${args.map(String).join(" ")}`),
    group: (...args) => calls.push(`group:${args.map(String).join(" ")}`),
    groupCollapsed: (...args) => calls.push(`groupCollapsed:${args.map(String).join(" ")}`),
    groupEnd: () => calls.push("groupEnd"),
    trace: () => calls.push("trace"),
    error: (...args) => calls.push(`error:${args.map(String).join(" ")}`),
  };
}

describe("spy", () => {
  it("mounts and unmounts runtime.__dev_spy automatically", () => {
    expect(runtime.__dev_spy).toBeUndefined();
    const stop1 = spy(() => {});
    const stop2 = spy(() => {});
    expect(runtime.__dev_spy).toBeTypeOf("function");

    stop1();
    expect(runtime.__dev_spy).toBeTypeOf("function");
    stop1(); // idempotent cleanup
    expect(runtime.__dev_spy).toBeTypeOf("function");
    stop2();
    expect(runtime.__dev_spy).toBeUndefined();
  });

  it("emits set, compute, effect, subscribe, batch, flush, and dispose events", async () => {
    const events: SpyEvent[] = [];
    const stopSpy = spy((e) => events.push(e));

    const count$ = writable(0, { name: "count" });
    const doubled$ = computed(() => count$.get() * 2, { name: "doubled" });
    const isPositive$ = computed(() => count$.get() > 0, { name: "isPositive" });

    // Computed remains lazy until read
    count$.set(1);
    expect(events.some((e) => e.type === "compute-start")).toBe(false);

    const stopWatch = watch(
      function render() {
        doubled$.get();
        isPositive$.get();
      },
      { sync: true },
    );

    const stopSub = doubled$.subscribe(() => {}, { sync: true, immediate: false });
    const stopAsyncSub = count$.subscribe(() => {}, { immediate: false });

    events.length = 0;
    batch(() => {
      count$.set(2);
      count$.set(2); // unchanged
    });

    expect(events.map((e) => e.type)).toEqual([
      "batch-start",
      "set",
      "set",
      "compute-start",
      "compute-end",
      "compute-start",
      "compute-end",
      "effect-start",
      "effect-end",
      "subscribe",
      "batch-end",
    ]);

    const computeEvents = events.filter((e) => e.type === "compute-end");
    expect(computeEvents[0]).toMatchObject({
      prevValue: 2,
      nextValue: 4,
      changed: true,
      cause: { source: count$, prevValue: 1, nextValue: 2 },
    });
    expect(computeEvents[1]).toMatchObject({
      prevValue: true,
      nextValue: true,
      changed: false,
      cause: { source: count$, prevValue: 1, nextValue: 2 },
    });
    expect(events.find((e) => e.type === "subscribe")).toMatchObject({
      cause: { source: count$, prevValue: 1, nextValue: 2 },
    });
    expect(events.find((e) => e.type === "effect-end")).toMatchObject({
      cause: { source: count$, prevValue: 1, nextValue: 2 },
    });

    // Async flush
    events.length = 0;
    await Promise.resolve();
    expect(events.map((e) => e.type)).toEqual(["flush-start", "subscribe", "flush-end"]);

    // Collection mutation even without observers
    events.length = 0;
    const list = reactiveList([1]);
    list.push(2);
    list.dispose();
    expect(events.map((e) => e.type)).toEqual(["set", "dispose"]);

    stopSub();
    stopAsyncSub();
    stopWatch();
    doubled$.dispose();
    isPositive$.dispose();
    count$.dispose();
    stopSpy();
  });

  it("emits error details when batch, computed, watch, or async flush throws", async () => {
    const events: SpyEvent[] = [];
    const stopSpy = spy((e) => events.push(e));

    const a$ = writable(0);
    const badComputed$ = computed(() => {
      if (a$.get() > 0) {
        throw new Error("boom-compute");
      }
      return 0;
    });
    expect(badComputed$.get()).toBe(0);
    a$.set(1);
    expect(() => badComputed$.get()).toThrow("boom-compute");
    expect(events.some((e) => e.type === "compute-end" && e.error instanceof Error)).toBe(true);

    expect(() =>
      batch(() => {
        throw new Error("boom-batch");
      }),
    ).toThrow("boom-batch");
    expect(events.some((e) => e.type === "batch-end" && e.error instanceof Error)).toBe(true);

    const b$ = writable(0);
    const stopWatch = watch(() => {
      if (b$.get() > 0) {
        throw new Error("boom-watch");
      }
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on("uncaughtException", onUnhandled);
    b$.set(1);
    await new Promise((r) => setTimeout(r, 10));
    process.off("uncaughtException", onUnhandled);
    expect(unhandled.length).toBe(1);
    expect(events.some((e) => e.type === "effect-end" && e.error instanceof Error)).toBe(true);
    expect(events.some((e) => e.type === "flush-end" && e.error instanceof Error)).toBe(true);

    stopWatch();
    stopSpy();
  });

  it("supports string, RegExp, and predicate filters", () => {
    const a$ = writable(0, { name: "cart.count" });
    const b$ = writable(0, { name: "user.age" });

    const strEvents: SpyEvent[] = [];
    const regEvents: SpyEvent[] = [];
    const fnEvents: SpyEvent[] = [];

    const s1 = spy((e) => strEvents.push(e), { filter: "cart" });
    const s2 = spy((e) => regEvents.push(e), { filter: /^user\./ });
    const s3 = spy((e) => fnEvents.push(e), { filter: (t) => t === a$ });

    a$.set(1);
    b$.set(2);

    expect(strEvents.filter((e) => e.type === "set")).toHaveLength(1);
    expect(regEvents.filter((e) => e.type === "set")).toHaveLength(1);
    expect(fnEvents.filter((e) => e.type === "set")).toHaveLength(1);

    s1();
    s2();
    s3();
  });

  it("supports built-in console mode with cascade and flat modes", async () => {
    const cascadeLogger = createMockLogger();
    const stopCascade = spy({
      cascade: true,
      defaultExpand: false,
      printStack: true,
      logger: cascadeLogger,
    });

    const a$ = writable(0, { name: "a" });
    const b$ = computed(() => (a$.get() > 0 ? 1 : 0), { name: "b" });
    const stopWatch = watch(
      function eff() {
        b$.get();
      },
      { sync: true },
    );
    const stopSub = b$.subscribe(() => {}, { sync: true, immediate: false });
    const stopAsyncSub = a$.subscribe(() => {}, { immediate: false });

    batch(() => {
      a$.set(1);
      a$.set(1);
    });
    // Trigger unchanged compute & async flush
    a$.set(2);
    await Promise.resolve();
    // Direct compute outside batch
    const lazy$ = computed(() => a$.get() + 1);
    expect(lazy$.get()).toBe(3);

    // Default console options (cascade: true, defaultExpand: true, printStack: false)
    const defaultStop = spy({ logger: cascadeLogger });
    a$.set(3);
    defaultStop();

    expect(cascadeLogger.calls.some((c) => c.startsWith("groupCollapsed:[embra] batch"))).toBe(true);
    expect(cascadeLogger.calls.some((c) => c.startsWith("groupCollapsed:[embra] async flush"))).toBe(true);
    expect(cascadeLogger.calls.some((c) => c.includes("triggered by writable(a):"))).toBe(true);
    expect(cascadeLogger.calls.some((c) => c.includes("(unchanged,"))).toBe(true);
    expect(cascadeLogger.calls.some((c) => c.startsWith("trace"))).toBe(true);

    // Error inside cascade (batch-end direct throw, compute-end throw, effect-end throw)
    expect(() =>
      batch(() => {
        throw new Error("direct-batch-err");
      }),
    ).toThrow("direct-batch-err");
    const errNode$ = computed(() => {
      throw new Error("cascade-err");
    });
    expect(() =>
      batch(() => {
        errNode$.get();
      }),
    ).toThrow("cascade-err");
    expect(() =>
      watch(() => {
        throw new Error("cascade-eff-err");
      }),
    ).toThrow("cascade-eff-err");
    expect(cascadeLogger.calls.some((c) => c.startsWith("error:"))).toBe(true);

    stopAsyncSub();
    stopSub();
    stopWatch();
    b$.dispose();
    a$.dispose();
    stopCascade();

    // Flat mode
    const flatLogger = createMockLogger();
    const stopFlat = spy({ cascade: false, printStack: true, logger: flatLogger });
    const x$ = writable(0);
    const y$ = computed(() =>
      x$.get() < 0
        ? (() => {
            throw new Error("flat-err");
          })()
        : x$.get() > 0,
    );
    const stopY = y$.subscribe(() => {}, { sync: true, immediate: false });
    const stopAsyncY = x$.subscribe(() => {}, { immediate: false });
    const stopEff = watch(
      () => {
        if (x$.get() === -2) {
          throw new Error("flat-eff-err");
        }
      },
      { sync: true },
    );
    x$.set(1);
    x$.set(1);
    x$.set(2);
    await Promise.resolve();
    expect(() => {
      x$.set(-1);
      y$.get();
    }).toThrow("flat-err");
    expect(() =>
      watch(() => {
        throw new Error("flat-watch-err");
      }),
    ).toThrow("flat-watch-err");
    stopEff();
    stopAsyncY();
    stopY();
    x$.dispose();
    stopFlat();

    expect(flatLogger.calls.some((c) => c.startsWith("group:"))).toBe(false);
    expect(flatLogger.calls.some((c) => /set writable#\d+:/.test(c))).toBe(true);
    expect(flatLogger.calls.some((c) => c.includes("dispose"))).toBe(true);
    expect(flatLogger.calls.some((c) => c.startsWith("error:"))).toBe(true);

    // Default console logger fallback, flat mode with printStack: false, and nested computeds in cascade mode
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "group").mockImplementation(() => {});
    vi.spyOn(console, "groupEnd").mockImplementation(() => {});
    const stopDefault = spy();
    const def$ = writable(0, { name: "def" });
    def$.set(1);
    stopDefault();
    expect(consoleLog).toHaveBeenCalled();

    const flatDefaultLogger = createMockLogger();
    const stopFlatDefault = spy({ cascade: false, logger: flatDefaultLogger });
    const f$ = writable(0, { name: "f" });
    const stopFWatch = watch(
      () => {
        f$.get();
      },
      { sync: true },
    );
    f$.set(1);
    stopFWatch();
    stopFlatDefault();
    expect(flatDefaultLogger.calls.some((c) => c === "trace")).toBe(false);

    const nestedLogger = createMockLogger();
    const stopNested = spy({ logger: nestedLogger });
    const base$ = writable(1, { name: "base" });
    const inner$ = computed(() => base$.get() * 2, { name: "inner" });
    const outer$ = computed(() => inner$.get() + 1, { name: "outer" });
    const stopNestedWatch = watch(
      () => {
        outer$.get();
      },
      { sync: true },
    );
    base$.set(2);
    stopNestedWatch();
    stopNested();
    expect(nestedLogger.calls.some((c) => c.startsWith("group:[embra] computed(outer)"))).toBe(true);
    expect(nestedLogger.calls.some((c) => c === "trace")).toBe(false);
  });

  it("warns once globally and returns a no-op in production", () => {
    setDevMode(false);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const listener = vi.fn();

    const stop1 = spy(listener);
    const stop2 = spy();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(runtime.__dev_spy).toBeUndefined();

    const a$ = writable(0);
    a$.set(1);
    expect(listener).not.toHaveBeenCalled();

    stop1();
    stop2();
  });

  it("handles mid-flight attach, multi-cause batches, throwing listeners, immediate subscribe, and sync flush", () => {
    const errLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const events: SpyEvent[] = [];

    // Attach mid-compute (empty startStack must not crash on compute-end / effect-end)
    const a$ = writable(1, { name: "a" });
    const b$ = writable(10, { name: "b" });
    let stopMid: (() => void) | undefined;
    const midComputed$ = computed(() => {
      stopMid = spy((e) => events.push(e));
      return a$.get() + b$.get();
    });
    expect(midComputed$.get()).toBe(11);
    stopMid?.();
    expect(events.some((e) => e.type === "compute-end" && e.duration === 0 && e.prevValue === undefined)).toBe(true);

    events.length = 0;
    const stopEff = watch(() => {
      stopMid = spy((e) => events.push(e));
    });
    stopMid?.();
    stopEff();
    expect(events.some((e) => e.type === "effect-end" && e.duration === 0)).toBe(true);

    // Multi-cause tracking inside batch, deduplication on repeated write, and clear on batch abort
    events.length = 0;
    const stopSpy = spy((e) => events.push(e));
    const sum$ = computed(() => a$.get() + b$.get(), { name: "sum" });
    const stopSumWatch = watch(
      () => {
        sum$.get();
      },
      { sync: true },
    );
    events.length = 0;
    batch(() => {
      a$.set(2);
      a$.set(3); // updates existing cause entry for a$ while keeping initial prevValue
      b$.set(20);
    });
    const sumEnd = events.find((e) => e.type === "compute-end" && e.node === sum$);
    expect(sumEnd && sumEnd.type === "compute-end" && sumEnd.causes?.length).toBe(2);
    expect(sumEnd && sumEnd.type === "compute-end" && sumEnd.causes?.[0]).toEqual({
      source: a$,
      prevValue: 1,
      nextValue: 3,
    });
    expect(sumEnd && sumEnd.type === "compute-end" && sumEnd.cause).toMatchObject({
      source: b$,
      prevValue: 10,
      nextValue: 20,
    });

    // Next separate turn must not retain stale causes from previous turn
    events.length = 0;
    b$.set(21);
    const sumEnd2 = events.find((e) => e.type === "compute-end" && e.node === sum$);
    expect(sumEnd2 && sumEnd2.type === "compute-end" && sumEnd2.causes).toEqual([
      { source: b$, prevValue: 20, nextValue: 21 },
    ]);

    // Throwing batch abort invalidates pending causes via causeEpoch; mixed sync/async keeps async causes until microtask
    const prevEpoch = runtime.__dev_causeEpoch ?? 0;
    const throwOnBad$ = writable(false, { name: "throwOnBad" });
    const guarded$ = computed(
      () => {
        if (throwOnBad$.get()) {
          throw new Error("boom-compute");
        }
        return a$.get() + b$.get();
      },
      { name: "guarded" },
    );
    expect(guarded$.get()).toBe(24);
    events.length = 0;
    expect(() =>
      batch(() => {
        a$.set(4);
        throwOnBad$.set(true);
        throw new Error("abort-batch");
      }),
    ).toThrow("abort-batch");
    expect((runtime.__dev_causeEpoch ?? 0) > prevEpoch).toBe(true);
    // Reading sum$ after abort observes no stale cause from the aborted batch
    events.length = 0;
    expect(sum$.get()).toBe(25);
    const sumAfterAbort = events.find((e) => e.type === "compute-end" && e.node === sum$);
    expect(sumAfterAbort && sumAfterAbort.type === "compute-end" && sumAfterAbort.causes).toBeUndefined();
    // Direct computed.get() error deletes that node's cause
    events.length = 0;
    expect(() => guarded$.get()).toThrow("boom-compute");
    const guardedErr = events.find((e) => e.type === "compute-end" && e.node === guarded$);
    expect(guardedErr && guardedErr.type === "compute-end" && guardedErr.error).toBeInstanceOf(Error);
    throwOnBad$.dispose();
    guarded$.dispose();

    // Console mode mid-flight attach must not throw on empty groupStack
    const midLogger = createMockLogger();
    let stopMidConsole: (() => void) | undefined;
    errLog.mockClear();
    batch(() => {
      stopMidConsole = spy({ logger: midLogger });
    });
    stopMidConsole?.();
    expect(() =>
      batch(() => {
        stopMidConsole = spy({ logger: midLogger });
        throw new Error("mid-batch-err");
      }),
    ).toThrow("mid-batch-err");
    stopMidConsole?.();
    const midConsoleComputed$ = computed(() => {
      stopMidConsole = spy({ logger: midLogger });
      return 123;
    });
    expect(midConsoleComputed$.get()).toBe(123);
    stopMidConsole?.();
    midConsoleComputed$.dispose();
    const stopMidConsoleEff = watch(() => {
      stopMidConsole = spy({ logger: midLogger });
    });
    stopMidConsole?.();
    stopMidConsoleEff();
    expect(errLog).not.toHaveBeenCalled();

    // Immediate subscribe emits with real subscriber count; sync flush emits async: false
    const stopSub1 = a$.subscribe(() => {}, { immediate: false });
    events.length = 0;
    const stopSub2 = a$.subscribe(() => {}, { immediate: true });
    expect(events.find((e) => e.type === "subscribe")).toMatchObject({ node: a$, count: 2, sync: false });
    events.length = 0;
    a$.set(5);
    flush();
    expect(events.some((e) => e.type === "flush-start" && e.async === false)).toBe(true);
    stopSub1();
    stopSub2();
    expect(events.filter((e) => e.type === "dispose")).toHaveLength(2);

    // Clear epoch also invalidates causes on read when bumped externally before evaluation
    const syncWatcherStop = watch(() => {
      sum$.get();
    });
    events.length = 0;
    batch(() => {
      a$.set(6);
      runtime.__dev_causeEpoch = (runtime.__dev_causeEpoch ?? 0) + 1;
    });
    const afterEpoch = events.find((e) => e.type === "compute-end" && e.node === sum$);
    expect(afterEpoch && afterEpoch.type === "compute-end" && afterEpoch.cause).toBeUndefined();
    syncWatcherStop();
    flush();

    // Console sync flush label
    const logger = createMockLogger();
    const stopConsole = spy({ logger });
    const c$ = writable(0, { name: "c" });
    const stopCSub = c$.subscribe(() => {}, { immediate: false });
    c$.set(1);
    flush();
    stopCSub();
    stopConsole();
    expect(logger.calls.some((c) => c.includes("sync flush"))).toBe(true);

    // Throwing spy listener inside dispatchSpyEvent must not break sibling listeners
    const seen: string[] = [];
    const badStop = spy(() => {
      throw new Error("listener-boom");
    });
    const goodStop = spy((e) => {
      if (e.type === "set") seen.push("ok");
    });
    c$.set(2);
    expect(seen).toEqual(["ok"]);
    expect(errLog).toHaveBeenCalled();
    badStop();
    goodStop();

    // Throwing raw handler directly on runtime.__dev_spies (single & multi-handler wrappers)
    stopSumWatch();
    stopSpy();
    const rawBad = () => {
      throw new Error("raw-boom");
    };
    const rawGood = vi.fn();
    (runtime.__dev_spies ??= new Set()).add(rawBad);
    // Single handler wrapper via spy() re-sync
    const tmpStop = spy(() => {});
    tmpStop();
    c$.set(3);
    expect(errLog).toHaveBeenCalled();
    runtime.__dev_spies!.add(rawGood);
    const tmpStop2 = spy(() => {});
    tmpStop2();
    c$.set(4);
    expect(rawGood).toHaveBeenCalled();
    runtime.__dev_spies!.delete(rawBad);
    runtime.__dev_spies!.delete(rawGood);
    // Clean up through spy() so syncRuntimeSpy clears runtime fields
    const finalStop = spy(() => {});
    finalStop();
    expect(runtime.__dev_spy).toBeUndefined();

    // Internal collection nodes/channels/key signals emit no spy events; user collection.$ subscriptions report the collection
    events.length = 0;
    const stopColSpy = spy((e) => events.push(e));
    const colList = reactiveList([1]);
    const colMap = reactiveMap([
      ["k", 1],
      ["m", 10],
    ]);
    let dispCount = 0;
    let chgCount = 0;
    const stopListDisp = colList.onDisposeValue(() => {
      dispCount++;
    });
    const stopMapChg = colMap.onChanged(() => {
      chgCount++;
    });
    const stopListSub = colList.$.subscribe(() => {}, { sync: true, immediate: true });
    const keyComp$ = computed(() => colMap.get("k"), { name: "keyVal" });
    const otherTrigger$ = writable(0, { name: "otherTrigger" });
    const otherKeyComp$ = computed(() => (colMap.get("m") ?? 0) + otherTrigger$.get(), { name: "otherKeyVal" });
    expect(keyComp$.get()).toBe(1);
    expect(otherKeyComp$.get()).toBe(10);
    const stopKeyWatch = watch(
      () => {
        keyComp$.get();
        otherKeyComp$.get();
      },
      { sync: true },
    );

    colList.push(2);
    colList.pop();
    events.length = 0;
    batch(() => {
      colMap.set("k", 2);
      otherTrigger$.set(1);
    });
    const keyCompEnd = events.find((e) => e.type === "compute-end" && e.node === keyComp$);
    const otherKeyCompEnd = events.find((e) => e.type === "compute-end" && e.node === otherKeyComp$);
    expect(keyCompEnd && keyCompEnd.type === "compute-end" && keyCompEnd.cause).toEqual({
      source: colMap,
      prevValue: colMap,
      nextValue: colMap,
    });
    // Unchanged key "m" must not attribute colMap as a cause of otherKeyComp$
    expect(otherKeyCompEnd && otherKeyCompEnd.type === "compute-end" && otherKeyCompEnd.causes).toEqual([
      { source: otherTrigger$, prevValue: 0, nextValue: 1 },
    ]);

    events.length = 0;
    const stopColSpy2 = spy((e) => events.push(e));
    stopColSpy();
    // Keep full event-hygiene assertions across a second mutation + teardown wave
    colList.push(3);
    colList.pop();
    colMap.set("k", 3);
    colMap.set("k", 3); // unchanged key write
    expect(dispCount).toBe(2);
    expect(chgCount).toBe(2);
    stopListSub();
    stopListDisp();
    stopMapChg();
    stopKeyWatch();
    keyComp$.dispose();
    otherKeyComp$.dispose();
    otherTrigger$.dispose();
    colList.dispose();
    colMap.dispose();
    stopColSpy2();

    // Every emitted event node must be a public user node (no BatchChannel, source_, KindEphemeral, or internal WatchNode)
    const nodeEvents = events.filter((e): e is Extract<SpyEvent, { node: any }> => "node" in e);
    const effectNodes = new Set(
      nodeEvents.filter((e) => e.type === "effect-start" || e.type === "effect-end").map((e) => e.node),
    );
    expect(effectNodes.size).toBe(1);
    const [keyWatchNode] = effectNodes;
    expect(
      nodeEvents.every(
        (e) =>
          e.node === colList ||
          e.node === colMap ||
          e.node === keyComp$ ||
          e.node === otherKeyComp$ ||
          e.node === otherTrigger$ ||
          e.node === keyWatchNode ||
          e.type === "dispose",
      ),
    ).toBe(true);
    const extraDisposes = nodeEvents.filter(
      (e) =>
        e.type === "dispose" &&
        e.node !== colList &&
        e.node !== colMap &&
        e.node !== keyComp$ &&
        e.node !== otherKeyComp$ &&
        e.node !== otherTrigger$,
    );
    expect(extraDisposes).toHaveLength(2); // stopListSub + stopKeyWatch only
    expect(extraDisposes.some((e) => e.node === keyWatchNode)).toBe(true);

    // Also verify immediate canonicalized subscribe event for collection.$
    events.length = 0;
    const colList2 = reactiveList([1]);
    const stopSubSpy = spy((e) => events.push(e));
    const stopList2Sub = colList2.$.subscribe(() => {}, { sync: true, immediate: true });
    expect(events.some((e) => e.type === "subscribe" && e.node === colList2)).toBe(true);
    stopList2Sub();
    colList2.dispose();
    stopSubSpy();

    // Stale Dirty key from before spy attach / an earlier flushed wave must not be re-attributed by a later write to a different key;
    // clear() only attributes keys whose tracked value actually changes.
    const waveMap = reactiveMap([
      ["a", 1],
      ["b", 10],
    ]);
    const waveTrigger$ = writable(0, { name: "waveTrigger" });
    const lazyA$ = computed(() => (waveMap.get("a") ?? 0) + waveTrigger$.get(), { name: "lazyA" });
    const absentKey$ = computed(() => (waveMap.get("absent") ?? 0) + waveTrigger$.get(), { name: "absentKey" });
    expect(lazyA$.get()).toBe(1);
    expect(absentKey$.get()).toBe(0);
    // Wave 1 marks key "a" dirty while lazyA$ is unobserved and spy is not attached
    waveMap.set("a", 2);
    const stopWaveSpy = spy((e) => events.push(e));
    events.length = 0;
    // Wave 2 mutates unrelated key "b" + waveTrigger$
    batch(() => {
      waveMap.set("b", 20);
      waveTrigger$.set(1);
    });
    expect(lazyA$.get()).toBe(3);
    expect(absentKey$.get()).toBe(1);
    const lazyAEnd = events.find((e) => e.type === "compute-end" && e.node === lazyA$);
    expect(lazyAEnd && lazyAEnd.type === "compute-end" && lazyAEnd.causes).toEqual([
      { source: waveTrigger$, prevValue: 0, nextValue: 1 },
    ]);
    // clear() attributes "a" (changed to NOOP_) but not "absent" (already NOOP_)
    events.length = 0;
    batch(() => {
      waveMap.clear();
      waveTrigger$.set(2);
    });
    expect(lazyA$.get()).toBe(2);
    expect(absentKey$.get()).toBe(2);
    const lazyAClearEnd = events.find((e) => e.type === "compute-end" && e.node === lazyA$);
    const absentClearEnd = events.find((e) => e.type === "compute-end" && e.node === absentKey$);
    expect(lazyAClearEnd && lazyAClearEnd.type === "compute-end" && lazyAClearEnd.causes).toEqual([
      { source: waveMap, prevValue: waveMap, nextValue: waveMap },
      { source: waveTrigger$, prevValue: 1, nextValue: 2 },
    ]);
    expect(absentClearEnd && absentClearEnd.type === "compute-end" && absentClearEnd.causes).toEqual([
      { source: waveTrigger$, prevValue: 1, nextValue: 2 },
    ]);
    // Also cover NaN key signal handling inside setKeyNode (including NaN -> NaN staying unchanged)
    const nanMap = reactiveMap<string, number>([["n", Number.NaN]]);
    const nanTrigger$ = writable(0, { name: "nanTrigger" });
    const nanComp$ = computed(() => (Number.isNaN(nanMap.get("n")!) ? nanTrigger$.get() : -1), { name: "nanComp" });
    expect(nanComp$.get()).toBe(0);
    events.length = 0;
    batch(() => {
      nanMap.set("n", Number.NaN);
      nanTrigger$.set(1);
    });
    expect(nanComp$.get()).toBe(1);
    const nanUnchangedEnd = events.find((e) => e.type === "compute-end" && e.node === nanComp$);
    expect(nanUnchangedEnd && nanUnchangedEnd.type === "compute-end" && nanUnchangedEnd.causes).toEqual([
      { source: nanTrigger$, prevValue: 0, nextValue: 1 },
    ]);
    nanMap.set("n", 1);
    expect(nanComp$.get()).toBe(-1);
    nanMap.set("n", Number.NaN);
    expect(nanComp$.get()).toBe(1);
    nanComp$.dispose();
    nanTrigger$.dispose();
    nanMap.dispose();
    stopWaveSpy();
    lazyA$.dispose();
    absentKey$.dispose();
    waveTrigger$.dispose();
    waveMap.dispose();

    // Production branch for internal collection creation, trackKey, subscribeInternal, and dispose
    setDevMode(false);
    const pList = reactiveList([1]);
    const pMap = reactiveMap([["k", 1]]);
    const pDisp = pList.onDisposeValue(() => {});
    const pKey = computed(() => pMap.get("k"));
    pKey.get();
    pMap.set("k", 2);
    pList.pop();
    pDisp();
    pKey.dispose();
    pList.dispose();
    pMap.dispose();

    // Production branch for subscribe immediate: true and disposing an unregistered node under dev mode
    setDevMode(false);
    const stopProd = a$.subscribe(() => {}, { immediate: true });
    const unregistered$ = writable(0);
    stopProd();
    setDevMode(true);
    unregistered$.dispose();

    a$.dispose();
    b$.dispose();
    c$.dispose();
    sum$.dispose();
    midComputed$.dispose();
  });
});
