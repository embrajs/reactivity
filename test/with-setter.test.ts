import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  computed,
  derived,
  isReadable,
  isWritable,
  type Readable,
  type Writable,
  watch,
  withSetter,
  writable,
} from "../src";
import { formatTree, inspect, trace, untrace } from "../src/debug";

describe("withSetter", () => {
  it("returns a lightweight writable view without mutating the source setter", () => {
    const raw = writable(1);
    const clamped = withSetter(raw, (value: number | string) => {
      raw.set(Math.max(0, Number(value)));
    });

    expect(clamped).not.toBe(raw);
    expect(isReadable(clamped)).toBe(true);
    expect(isWritable(clamped)).toBe(true);

    clamped.set("42");
    expect(clamped.value).toBe(42);
    expect(raw.value).toBe(42);

    clamped.value = "-3";
    expect(clamped.value).toBe(0);
    expect(raw.value).toBe(0);

    clamped.update((n) => String(n + 5));
    expect(clamped.value).toBe(5);

    // Original source setter remains intact and is not affected by the view's setter.
    raw.set(-10);
    expect(raw.value).toBe(-10);
    expect(clamped.value).toBe(-10);
  });

  it("flattens nested withSetter views and works with derived, computed, watch, and subscribe", () => {
    const base = writable(2);
    const v1 = withSetter(base, (n: number) => base.set(n + 1));
    const v2 = withSetter(v1, (n: number) => base.set(n * 10));

    v2.set(3);
    expect(base.value).toBe(30);

    // Single-, two-, and multi-source derived unwrap SourceView transparently.
    const d1 = derived(v2, (n) => n + 1);
    const d2 = derived([v2, base], (a, b) => a + b);
    const d3 = derived([v1, v2, base], (a, b, c) => a + b + c);
    expect(d1.value).toBe(31);
    expect(d2.value).toBe(60);
    expect(d3.value).toBe(90);

    // Subscriptions delegate directly to the underlying source.
    const seen: number[] = [];
    const stop = v2.subscribe((val) => seen.push(val), { sync: true });
    base.set(5);
    expect(seen).toEqual([30, 5]);
    expect(d1.value).toBe(6);
    expect(d2.value).toBe(10);
    expect(d3.value).toBe(15);
    stop();
  });

  it("supports computed and derived targets and evaluates before update without self-tracking", () => {
    const base = writable(2);
    const doubled = computed(() => base.value * 2);
    const writableDoubled = withSetter(doubled, (next: number) => {
      base.set(next / 2);
    });

    expect(isWritable(doubled)).toBe(false);
    expect(isWritable(writableDoubled)).toBe(true);

    // Cold computed
    writableDoubled.update((current) => current + 6);
    expect(base.value).toBe(5);
    expect(writableDoubled.value).toBe(10);

    // Dirty computed
    base.set(4);
    writableDoubled.update((current) => current + 2);
    expect(base.value).toBe(5);
    expect(writableDoubled.value).toBe(10);

    // Does not self-track inside watch
    const trigger = writable(0);
    const run = vi.fn((): undefined => {
      const step = trigger.value;
      if (step > 0) {
        writableDoubled.update((current) => current + step * 2);
      }
    });
    const stop = watch(run, { sync: true });
    expect(run).toHaveBeenCalledTimes(1);

    trigger.set(1);
    expect(base.value).toBe(6);
    expect(run).toHaveBeenCalledTimes(2);

    base.set(10);
    expect(run).toHaveBeenCalledTimes(2);
    stop();
  });

  it("supports toJSON, toString, valueOf, and debug inspect/trace", () => {
    const date$ = writable(new Date("2026-01-01T00:00:00.000Z"), { name: "date" });
    const dateView$ = withSetter(date$, (iso: string) => date$.set(new Date(iso)));
    expect(JSON.stringify(dateView$)).toBe('"2026-01-01T00:00:00.000Z"');

    const num$ = writable(42, { name: "num" });
    const numView$ = withSetter(num$, (n: number) => num$.set(n));
    expect(JSON.stringify(numView$)).toBe("42");
    expect(`${numView$}`).toBe("42");
    expect(numView$.valueOf()).toBe(42);

    expect(inspect(numView$)).toMatchObject({
      kind: "lens",
      name: "num",
      value: 42,
      initialized: true,
    });
    expect(formatTree(numView$)).toBe("lens(num) = 42");

    const derived$ = derived(num$, (n) => n * 2, { name: "doubled" });
    const derivedView$ = withSetter(derived$, (n: number) => num$.set(n / 2));
    expect(inspect(derivedView$)).toMatchObject({
      kind: "lens",
      name: "doubled",
      initialized: false,
      dirty: true,
    });

    const values: number[] = [];
    const traced = trace(numView$, {
      onEvent: (event) => values.push(event.value),
    });
    expect(traced).toBe(numView$);
    numView$.set(43);
    expect(values).toEqual([43]);
    untrace(numView$);
  });

  it("supports distinct read/write types and accepts both Owned and borrowed Readables", () => {
    const owned = writable(1);
    const fromOwned = withSetter(owned, (value: string) => {
      owned.set(Number(value));
    });
    expectTypeOf(fromOwned).toEqualTypeOf<Writable<number, string>>();
    expectTypeOf(fromOwned.get()).toEqualTypeOf<number>();
    expectTypeOf(fromOwned.value).toEqualTypeOf<number>();
    expectTypeOf(fromOwned.set).toEqualTypeOf<(value: string) => void>();

    const borrowed: Readable<number> = owned;
    const fromBorrowed = withSetter(borrowed, (value: string) => {
      owned.set(Number(value));
    });
    expectTypeOf(fromBorrowed).toEqualTypeOf<Writable<number, string>>();

    const sameType = withSetter(borrowed, (value) => {
      owned.set(value);
    });
    expectTypeOf(sameType).toEqualTypeOf<Writable<number, number>>();
    expectTypeOf(sameType).toEqualTypeOf<Writable<number>>();

    const maybeWritable: Readable<number> | null = fromBorrowed;
    if (isWritable<number, string>(maybeWritable)) {
      expectTypeOf(maybeWritable).toEqualTypeOf<Writable<number, string>>();
    }
  });
});
