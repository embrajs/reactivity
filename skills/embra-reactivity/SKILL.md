---

name: embra-reactivity
description: Use when writing, refactoring, or debugging code that imports @embra/reactivity (core, /react, /debug). Covers writable, derived, computed, watch, withSetter, until, reactiveMap/Set/List, useValue, Reactive, inspect, getNodes, getNodeId, record.
---

# @embra/reactivity

For exact TypeScript signatures and JSDoc, read `node_modules/@embra/reactivity/dist/{index,react,debug}.d.mts`.

**Not provided** (do not invent or assume): no `Proxy`, no `scope`/`effectScope` (use `@embra/disposable`), no `computed({ get, set })` overload (use `withSetter()` to wrap any `Readable` with a custom setter), no general `shallowEqual` (only `arrayShallowEqual`).

## 1. State, Ownership & Equality

- Use `writable()` for mutable state and type public boundaries as `Readable<T>` / `Writable<T, S>` to hide writes and `Owned<T>.dispose()` at the type level.
- Use `withSetter(source, setter)` to return a lightweight, non-`Owned` `Writable<T, S>` view over any `Readable<T>` (`writable()`, `computed()`, `derived()`, or borrowed) without mutating `source` or adding a node to the dependency graph.
- For grouped lifecycle cleanup, `Owned<T>` (`dispose()`) and cleanup functions from `watch()` / `subscribe()` compose directly into `@embra/disposable` (`scope.use(...)`), and `scope.dispose` can be returned directly from `watch()`.
- Never mutate plain objects or arrays in place — replace the value or use a reactive collection.

```ts
import { arrayShallowEqual, derived, withSetter, writable, type Readable } from "@embra/reactivity";

// Default: writable() internally, expose Readable<T> at the boundary (hides set & dispose)
function createCounter(initial = 0): { count$: Readable<number>; inc: () => void; dispose: () => void } {
  const count$ = writable(initial);
  return { count$, inc: () => count$.update((n) => n + 1), dispose: () => count$.dispose() };
}

// Two-way derived view with a custom setter
const celsius$ = writable(0);
const fahrenheit$ = withSetter(
  derived(celsius$, (c) => (c * 9) / 5 + 32),
  (f: number) => celsius$.set(((f - 32) * 5) / 9),
);

// Wrapping an existing Writable with a wider write type (does not mutate `volume$.set`)
const volume$ = writable(50);
const safeVolume$ = withSetter(volume$, (v: number | string) => {
  volume$.set(Math.min(100, Math.max(0, Number(v))));
});

// Equality defaults to SameValueZero (NaN === NaN, +0 === -0); pass arrayShallowEqual or false (always notify)
const items$ = writable<string[]>([], { equal: arrayShallowEqual });

// ❌ Bad: in-place mutation does not notify dependents (no Proxy)
items$.value.push("a");

// ✅ Good: replace the reference (or use reactiveList)
items$.update((prev) => [...prev, "a"]);
```

## 2. Derivations (`derived` vs `computed`)

- **Default to `derived()`** whenever the input `Readable`s are fixed (single source, tuple of sources, nullable sources, or point-free transforms). It declares dependencies explicitly, avoids per-update tracking overhead, isolates the callback from accidental reads, and passes `null` / `undefined` sources through without subscribing.
- **Use `computed()`** when dependencies are conditional/dynamic (short-circuit branches, nested `Readable`s) or when reading per-key reactive collection queries (`map.get(k)`, `map.has(k)`, `set.has(v)`).
- Both are lazy and auto-disconnect when unobserved. `derived`, `computed`, and `equal` callbacks must be **read-only**.

```ts
import { computed, derived, reactiveMap, writable } from "@embra/reactivity";

const price$ = writable(10);
const qty$ = writable(2);
const discount$ = writable(0.1);
const cache = reactiveMap<string, number>();

// ✅ Fixed single source -> derived() (point-free pure functions also work directly)
const priceLabel$ = derived(price$, String);
const isEmpty$ = derived(qty$, (q) => q === 0);

// ✅ Fixed multiple sources -> derived([...], ...)
const subtotal$ = derived([price$, qty$], (price, qty) => price * qty);

// ❌ Avoid: using computed() for fixed Readable dependencies
const badLabel$ = computed(() => String(price$.value));
const badSubtotal$ = computed(() => price$.value * qty$.value);

// ✅ Conditional / dynamic dependencies or per-key collection queries -> computed()
const total$ = computed(() => (subtotal$.value > 0 ? subtotal$.value * (1 - discount$.value) : 0));
const cached$ = computed(() => cache.get("item-1"));

// ❌ Bad: writing reactive state inside derived/computed/equal
const badWrite$ = computed(() => {
  qty$.set(1);
  return price$.value;
});
```

## 3. Effects, Scheduling & Untracking

- `watch()` and `source.subscribe()` batch in a **microtask by default** (`sync: false`). Pass `{ sync: true }` for synchronous delivery, or call `flush()` to drain pending sync and async queues (e.g. in tests).
- `source.subscribe()` fires **immediately by default** (`immediate: true`).
- `source.get` and `source.set` are bound (safe to pass detached). `source.peek()` and `source.update()` are prototype methods — never detach them.

```ts
import { batch, flush, untrack, until, watch, writable } from "@embra/reactivity";

const count$ = writable(0);
const step$ = writable(1);

// watch() runs immediately, tracks dynamic reads, and accepts an optional cleanup
const stopWatch = watch(() => {
  // ✅ update() reads count$ untracked (no self-loop) while still tracking step$
  count$.update((n) => n + step$.value);
  return () => {
    /* cleanup before next run or dispose */
  };
});

// source.subscribe() for a single source; use `function` (not arrow) for `this.dispose()`
const stopSub = count$.subscribe(
  function (value) {
    if (value >= 10) {
      this.dispose();
    }
  },
  { sync: true, immediate: false },
);

// Coalesce writes; flush() drains pending sync + async notifications immediately
batch(() => {
  step$.set(2);
  step$.set(3);
});
flush();

// Bound methods can be passed detached; prototype methods cannot
const getCount = count$.get; // ✅ bound
const loaded = await until(count$.get, { signal: AbortSignal.timeout(5000) }); // ✅
const peekCount = count$.peek; // ❌ Bad: prototype method loses `this`
const raw = untrack(count$.get); // ✅ untracked read (or count$.peek())
```

## 4. Reactive Collections

- Pass `collection.$` (not `collection`) to `derived()` and `.subscribe()` for whole-collection updates; use `computed()` for per-key `map.get(k)` / `map.has(k)` / `set.has(v)` tracking or nested `Readable`s.
- `reactiveList` does **not** extend `Array` — use `.get(i)`, `.set(i, v)`, `.length`; never index `list[i]` or mutate `list.array`.
- `onDisposeValue` and `onChanged` fire **synchronously** and must not mutate the source collection (`onChanged` keys may contain duplicates).

```ts
import { derived, reactiveList, reactiveMap, writable } from "@embra/reactivity";

const todos = reactiveList([writable("task 1")]);
const stopCleanup = todos.onDisposeValue((item) => item.dispose());

const count$ = derived(todos.$, (list) => list.length); // ✅ pass `.$`
const first$ = computed(() => todos.get(0)?.value); // ✅ tracked read (not todos[0])

const map = reactiveMap<string, number>();
map.onChanged((keys) => {
  const unique = new Set(keys); // deduplicate if needed; do not mutate `map` here
});
```

## 5. React (`@embra/reactivity/react`)

- `useValue`, `useComputedValue`, `useDerivedValue`, and `<Reactive>` default to **`sync: true`** (keeps controlled inputs synchronous). `useWatch` defaults to **`sync: false`** and disposes on unmount.
- `useDerived` / `useComputed` return a stable `Readable<T>` **without** re-rendering the parent; `useDerivedValue` / `useComputedValue` subscribe and return `T`. Follow the same rule as core: default to `useDerived` / `useDerivedValue` for fixed `Readable` inputs, and `useComputed` / `useComputedValue` for conditional/dynamic dependencies.

```tsx
import { writable, type Readable } from "@embra/reactivity";
import { Reactive, useDerived, useValue, useWatch, useWritable } from "@embra/reactivity/react";

function Editor({ external$ }: { external$: Readable<string> | string }) {
  const text$ = useWritable("");
  // Stable Readable<number> — Parent does NOT re-render when text$ changes
  const length$ = useDerived(text$, (t) => t.length);

  // Non-Readable inputs pass through useValue() unchanged
  const external = useValue(external$);

  // Async by default; disposes automatically on unmount
  useWatch(() => {
    document.title = `${external}: ${length$.value}`;
  });

  return (
    <div>
      {/* Isolates re-renders to only this subtree */}
      <Reactive>{() => <input value={text$.value} onChange={(e) => text$.set(e.target.value)} />}</Reactive>
      <Reactive>{() => <span>{length$.value} chars</span>}</Reactive>
    </div>
  );
}
```

## 6. Debugging (`@embra/reactivity/debug`)

Pass `{ name }` on key nodes (named `derived()` / `computed()` callbacks also preserve `compute.name` in dev; anonymous nodes use stable `<kind>#<id>` labels). `getNodes`, `spy`, `trace`, and `record` are dev-only (no-ops / empty array in production).

```ts
import { derived, flush, writable } from "@embra/reactivity";
import { formatTree, getNodeId, getNodes, inspect, record, spy, trace } from "@embra/reactivity/debug";

const a$ = writable(1, { name: "a" });
const b$ = derived(a$, (n) => n * 2, { name: "b" });

// 1. Non-intrusive inspection & registry (does not trigger lazy evaluation or tracking)
console.log(getNodeId(b$)); // stable monotonic ID (canonicalizes withSetter() lenses, and collection `.$` sources in dev)
console.log(getNodes()); // live registered nodes in dev (excludes internal collection backing nodes & subscriptions)
console.log(inspect(b$)); // includes `staticDeps` on undisposed derived() (and withSetter() lenses over them); omit arg inside computed/watch
console.log(formatTree(b$)); // dependency tree ("deps" default, cycle-safe)
console.log(formatTree(a$, "subs")); // observer tree

// 2. Deterministic plain-text timeline for tests & repro scripts (timestamps off by default)
const rec = record(() => {
  a$.set(2);
  flush(); // emits `flush(sync)` (microtask flushes emit `flush(async)`)
});
console.log(rec.text, rec.stats);

// 3. Live attribution
// `spy` events carry multi-source `causes` alongside `cause` (console logs & `record()` text format the latest `cause`),
// emit immediate `subscribe()` and `dispose()` events, suppress internal collection backing node/channel events,
// and canonicalize `collection.$` subscribe events to `collection` in dev.
const untrace = trace(b$);
const unspy = spy({ filter: "b" });
```

## 7. Hard Runtime Contracts

- **Acyclic graph**: dependency cycles throw immediately.
- **Fail-fast errors**: errors in `computed`, `derived`, `equal`, effects, or `batch()` abort the current batch/flush and leave the failed graph un-repaired — dispose and recreate affected nodes.
- **No writes after `dispose()`**: disposed sources retain their last value as frozen readable inputs; writing after disposal throws with the original `dispose()` stack trace in dev.
