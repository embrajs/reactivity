import { afterEach, describe, expect, it, vi } from "vitest";
import {
  batch,
  computed,
  derived,
  reactiveList,
  reactiveMap,
  reactiveSet,
  watch,
  withSetter,
  writable,
} from "../../src";
import { COLLECTION_SYMBOL } from "../../src/constants";
import {
  formatTree,
  getDependencyTree,
  getNodeId,
  getNodes,
  getObserverTree,
  inspect,
  type NodeSnapshot,
} from "../../src/debug";
import { registerDevNode, runtime } from "../../src/runtime";
import { setDevMode } from "../setup";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("inspect", () => {
  it("inspects current observer when called with no arguments, and returns null for inspect(undefined)", () => {
    expect(inspect()).toBeNull();
    expect(inspect(undefined)).toBeNull();
    expect(inspect(null)).toBeNull();
    expect(inspect(42)).toBeNull();
    expect(inspect({})).toBeNull();

    const a$ = writable(1, { name: "a" });
    let insideComputed: NodeSnapshot | null = null;
    let explicitUndefinedInsideComputed: NodeSnapshot | null = null;
    const b$ = computed(
      () => {
        explicitUndefinedInsideComputed = inspect(undefined);
        const val = a$.get() * 2;
        insideComputed = inspect();
        return val;
      },
      { name: "b" },
    );
    expect(b$.get()).toBe(2);
    expect(explicitUndefinedInsideComputed).toBeNull();
    expect(insideComputed).toMatchObject({
      kind: "computed",
      name: "b",
      running: true,
      deps: [a$],
    });

    let insideWatch: NodeSnapshot | null = null;
    const stop = watch(function myWatch() {
      b$.get();
      insideWatch = inspect();
    });
    expect(insideWatch).toMatchObject({
      kind: "watch",
      name: "myWatch",
      running: true,
      connected: true,
      deps: [b$],
    });
    stop();
  });

  it("inspects writable, computed, and derived without triggering lazy evaluation", () => {
    const computeSpy = vi.fn(() => 10);
    const w$ = writable(1, { name: "w" });
    const c$ = computed(computeSpy, { name: "c" });
    const d$ = derived(w$, (v) => v + 1, { name: "d" });

    expect(inspect(w$)).toMatchObject({
      kind: "writable",
      name: "w",
      value: 1,
      initialized: true,
      dirty: false,
      connected: false,
      disposed: false,
    });
    expect(inspect(c$)).toMatchObject({
      kind: "computed",
      name: "c",
      value: undefined,
      initialized: false,
      dirty: true,
      connected: false,
    });
    expect(inspect(d$)).toMatchObject({
      kind: "derived",
      name: "d",
      value: undefined,
      initialized: false,
      dirty: true,
      deps: [],
    });
    expect(computeSpy).not.toHaveBeenCalled();

    expect(c$.get()).toBe(10);
    expect(inspect(c$)).toMatchObject({
      initialized: true,
      dirty: false,
      value: 10,
    });
    expect(d$.get()).toBe(2);
    expect(inspect(d$)).toMatchObject({
      initialized: true,
      dirty: false,
      deps: [w$],
    });
  });

  it("inspects reactive collections without triggering tracking or allocating $", () => {
    const list = reactiveList([1, 2]);
    const map = reactiveMap([["a", 1]]);
    const set = reactiveSet(["x"]);

    expect(inspect(list)).toMatchObject({ kind: "list", value: [1, 2], connected: false, disposed: false });
    expect(inspect(map)).toMatchObject({ kind: "map", connected: false, disposed: false });
    expect(inspect(map)?.value.get("a")).toBe(1);
    expect(inspect(set)?.value.has("x")).toBe(true);

    // Inspecting inside a computed must not track the collection
    let runs = 0;
    const c$ = computed(() => {
      runs++;
      inspect(list);
      inspect(map);
      inspect(set);
      return 1;
    });
    expect(c$.get()).toBe(1);
    expect(runs).toBe(1);
    list.push(3);
    map.set("b", 2);
    set.add("y");
    expect(c$.get()).toBe(1);
    expect(runs).toBe(1);

    // With subscriber on .$
    const stop = list.$.subscribe(() => {});
    expect(inspect(list)).toMatchObject({ connected: true, asyncSubscriberCount: 1, syncSubscriberCount: 0 });
    stop();
  });

  it("reports disposed state and disposedAt in development, and omits disposedAt in production", () => {
    const w$ = writable(1);
    w$.dispose();
    expect(inspect(w$)?.disposed).toBe(true);
    expect(inspect(w$)?.disposedAt).toBeInstanceOf(Error);

    const c$ = computed(() => 1);
    c$.dispose();
    expect(inspect(c$)?.disposed).toBe(true);
    expect(inspect(c$)?.disposedAt).toBeNull();

    setDevMode(false);
    const wProd$ = writable(2);
    wProd$.dispose();
    expect(inspect(wProd$)?.disposed).toBe(true);
    expect(inspect(wProd$)?.disposedAt).toBeNull();
  });

  it("builds and formats dependency and observer trees", () => {
    expect(getDependencyTree(null)).toBeNull();
    expect(getObserverTree(undefined)).toBeNull();

    const a$ = writable(1, { name: "a" });
    const b$ = computed(() => a$.get() * 2, { name: "b" });
    const c$ = derived([a$, b$], (a, b) => a + b, { name: "c" });
    const stopSub = c$.subscribe(() => {}, { sync: true });
    const stopAsyncSub = c$.subscribe(() => {});

    const depTree = getDependencyTree(c$)!;
    expect(depTree.kind).toBe("derived");
    expect(depTree.children.map((x) => x.name)).toEqual(["a", "b"]);

    const obsTree = getObserverTree(a$)!;
    expect(obsTree.kind).toBe("writable");
    expect(obsTree.children.length).toBe(2);

    const formattedDep = formatTree(depTree);
    expect(formattedDep).toContain("derived(c) = 3 [sync:1, async:1]");
    expect(formattedDep).toContain("├─ writable(a) = 1");
    expect(formattedDep).toContain("└─ computed(b) = 2");

    // Direct target overload and invalid target
    expect(formatTree(c$)).toBe(formattedDep);
    expect(formatTree(a$, "subs")).toBe(formatTree(getObserverTree(a$)!));
    expect(formatTree(null)).toBe("");

    // compute_.name fallback and stable 4-hex handles for anonymous nodes
    const namedFnComputed$ = computed(function calcTotal() {
      return a$.get();
    });
    expect(inspect(namedFnComputed$)?.name).toBe("calcTotal");
    expect(formatTree(namedFnComputed$)).toContain("computed(calcTotal)");

    const anon1$ = writable(1);
    const anon2$ = writable(2);
    const tree1 = formatTree(anon1$);
    const tree2 = formatTree(anon1$);
    const tree3 = formatTree(anon2$);
    expect(tree1).toMatch(/^writable#\d+ = 1$/);
    expect(tree1).toBe(tree2);
    expect(tree3).toMatch(/^writable#\d+ = 2$/);

    // Mark dirty & pending to cover tree status tags and various value summaries
    a$.set(2);
    const fnVal$ = writable(function namedFn() {}, { name: "fn" });
    const anonFn$ = writable(() => {});
    const arr$ = writable([1, 2]);
    const map$ = writable(new Map([["k", 1]]));
    const set$ = writable(new Set([1]));
    const obj$ = writable({ x: 1 });
    const str$ = writable("abc");
    const nullProto$ = writable(Object.create(null));
    const root$ = derived([fnVal$, anonFn$, arr$, map$, set$, obj$, str$, nullProto$], () => 0);
    root$.get();
    const formattedValues = formatTree(getDependencyTree(root$)!);
    expect(formattedValues).toContain("[Function: namedFn]");
    expect(formattedValues).toContain("Array(2)");
    expect(formattedValues).toContain("Map(1)");
    expect(formattedValues).toContain("Set(1)");
    expect(formattedValues).toContain("Object");
    expect(formattedValues).toContain('"abc"');

    // Also cover watch node, pending, running, and collection name in observer tree
    const stopWatch = watch(() => {
      c$.get();
    });
    const watchNode = getObserverTree(c$)!.children.find((node) => node.kind === "watch")!.node;
    batch(() => {
      a$.set(3);
      expect(formatTree(getObserverTree(a$)!)).toContain("watch");
      expect(formatTree(getObserverTree(a$)!)).toContain("[dirty, pending]");
    });

    let runningFormatted = "";
    const running$ = computed(() => {
      runningFormatted = formatTree(getDependencyTree(running$)!);
      return 1;
    });
    expect(running$.get()).toBe(1);
    expect(runningFormatted).toContain("[dirty, running]");

    const list = reactiveList([1]);
    const stopListSub = list.$.subscribe(() => {});
    expect(formatTree(getObserverTree(list)!)).toMatch(/list#\d+ = Array\(1\)/);
    stopListSub();

    stopWatch();
    expect(inspect(watchNode)).toMatchObject({ kind: "watch", name: "", disposed: true });
    stopSub();
    stopAsyncSub();
    expect(formatTree(getDependencyTree(c$)!)).toContain("[dirty]");
    c$.dispose();
    expect(formatTree(getDependencyTree(c$)!)).toContain("[disposed]");
  });

  it("exposes staticDeps, preserves derived compute.name, canonicalizes IDs, and guards tree cycles", () => {
    const a$ = writable(1, { name: "a" });
    const b$ = writable(2, { name: "b" });
    const c$ = writable(3, { name: "c" });
    const lens$ = withSetter(a$, (v: number) => a$.set(v));

    const d1$ = derived(null, (v) => v);
    const d2$ = derived([lens$, null], function calcPair(x) {
      return x;
    });
    const d2b$ = derived([null, b$], (x, y) => [x, y]);
    const d3$ = derived([a$, b$, null, c$], (x, y, _n, z) => x + y + z);
    const dExplicitEmpty$ = derived(
      a$,
      function ignoredName(x) {
        return x;
      },
      { name: "" },
    );

    expect(inspect(d1$)?.staticDeps).toEqual([]);
    expect(inspect(d2$)?.name).toBe("calcPair");
    expect(inspect(d2$)?.staticDeps).toEqual([a$]);
    expect(inspect(d2b$)?.staticDeps).toEqual([b$]);
    expect(inspect(d3$)?.staticDeps).toEqual([a$, b$, c$]);
    expect(inspect(withSetter(d3$, () => {}))?.staticDeps).toEqual([a$, b$, c$]);
    expect(inspect(dExplicitEmpty$)?.name).toBe("");

    // Cleared on dispose alongside compute_
    d2$.dispose();
    expect(inspect(d2$)?.staticDeps).toBeUndefined();

    // Canonical stable monotonic IDs
    expect(getNodeId(null)).toBeNull();
    expect(getNodeId({})).toBeNull();
    const idA = getNodeId(a$)!;
    expect(typeof idA).toBe("number");
    expect(getNodeId(lens$)).toBe(idA);

    const list = reactiveList([1]);
    const map = reactiveMap([["k", 1]]);
    const set = reactiveSet(["x"]);
    expect(COLLECTION_SYMBOL in list).toBe(true);
    expect(Object.hasOwn(list, COLLECTION_SYMBOL)).toBe(false);
    expect(COLLECTION_SYMBOL in map).toBe(true);
    expect(Object.hasOwn(map, COLLECTION_SYMBOL)).toBe(false);
    expect(COLLECTION_SYMBOL in set).toBe(true);
    expect(Object.hasOwn(set, COLLECTION_SYMBOL)).toBe(false);
    expect(getNodeId(list.$)).toBe(getNodeId(list));
    expect(getNodeId(map)).toBeTypeOf("number");
    expect(getNodeId(set)).toBeTypeOf("number");

    // Registry lists live user nodes, skips internal collection sources & subscriptions, and prunes dead refs
    const prevNodes = runtime.__dev_nodes;
    const prevRefs = runtime.__dev_nodeRefs;
    const prevPrune = runtime.__dev_pruneAt;
    runtime.__dev_nodes = undefined;
    runtime.__dev_nodeRefs = undefined;
    expect(getNodes()).toEqual([]);

    const colList = reactiveList([1]);
    const colMap = reactiveMap([["k", 1]]);
    const stopListDispose = colList.onDisposeValue(() => {});
    const stopMapChange = colMap.onChanged(() => {});
    expect(getNodes()).toEqual([colList, colMap]);
    colList.dispose();
    expect(getNodes()).toEqual([colMap]);
    stopListDispose();
    stopMapChange();
    colMap.dispose();
    expect(getNodes()).toEqual([]);

    const live$ = writable(42, { name: "live" });
    registerDevNode(live$);
    registerDevNode(live$); // duplicate guard
    const deadRef = { deref: () => undefined } as unknown as WeakRef<object>;
    runtime.__dev_nodes!.add(deadRef);
    runtime.__dev_pruneAt = 0;
    const next$ = writable(99, { name: "next" }); // triggers lazy prune
    expect(runtime.__dev_nodes!.has(deadRef)).toBe(false);

    const deadRef2 = { deref: () => undefined } as unknown as WeakRef<object>;
    runtime.__dev_nodes!.add(deadRef2);
    const alive = getNodes();
    expect(alive).toContain(live$);
    expect(alive).toContain(next$);
    expect(runtime.__dev_nodes!.has(deadRef2)).toBe(false);

    live$.dispose();
    next$.dispose();
    expect(getNodes()).not.toContain(live$);
    runtime.__dev_nodes = prevNodes;
    runtime.__dev_nodeRefs = prevRefs;
    runtime.__dev_pruneAt = prevPrune;

    // Cycle guard in getDependencyTree (synthetic cyclic link)
    const cycA$ = computed(() => 1, { name: "cycA" });
    const cycB$ = computed(() => 2, { name: "cycB" });
    const fakeLink = {
      source_: cycA$,
      observer_: cycB$,
      depNext_: null,
      subNext_: null,
      subPrev_: null,
      flags_: 0,
      value_: null,
    };
    (cycB$ as any).depHead_ = fakeLink;
    const fakeBack = {
      source_: cycB$,
      observer_: cycA$,
      depNext_: null,
      subNext_: null,
      subPrev_: null,
      flags_: 0,
      value_: null,
    };
    (cycA$ as any).depHead_ = fakeBack;
    const cycTree = getDependencyTree(cycA$)!;
    expect(cycTree.children[0].children[0].children).toEqual([]);
    (cycA$ as any).depHead_ = null;
    (cycB$ as any).depHead_ = null;

    // Production mode returns empty array from getNodes() and skips dev hooks in derived/flushEffects
    setDevMode(false);
    expect(getNodes()).toEqual([]);
    const pA$ = writable(1);
    const pB$ = writable(2);
    const pD$ = derived([pA$, pB$], (x, y) => x + y);
    expect(pD$.get()).toBe(3);
    const pStop = watch(
      () => {
        if (pA$.get() > 1) throw new Error("prod-eff-err");
      },
      { sync: true },
    );
    expect(() => pA$.set(2)).toThrow("prod-eff-err");
    pStop();
    pD$.dispose();
    pA$.dispose();
    pB$.dispose();

    list.dispose();
    map.dispose();
    set.dispose();
    d1$.dispose();
    d2b$.dispose();
    d3$.dispose();
    dExplicitEmpty$.dispose();
    a$.dispose();
    b$.dispose();
    c$.dispose();
  });
});
