import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  attachSetter,
  computed,
  derived,
  isWritable,
  type Owned,
  type Readable,
  type Writable,
  watch,
  writable,
} from "../src";

describe("attachSetter", () => {
  it("replaces the setter on an existing writable with a different input type", () => {
    const source = writable(1);
    const originalSet = source.set;
    const normalized = attachSetter(source, (value: number | string) => {
      originalSet(Math.max(0, Number(value)));
    });

    expect(normalized).toBe(source);
    expect(isWritable(normalized)).toBe(true);

    normalized.set("42");
    expect(normalized.value).toBe(42);

    normalized.value = "-3";
    expect(normalized.value).toBe(0);

    normalized.update((n) => String(n + 5));
    expect(normalized.value).toBe(5);
  });

  it("attaches a setter to computed and derived nodes and evaluates before update", () => {
    const base = writable(2);
    const doubled = computed(() => base.value * 2);
    const writableDoubled = attachSetter(doubled, (next: number) => {
      base.set(next / 2);
    });

    expect(isWritable(writableDoubled)).toBe(true);

    // Cold computed: update must evaluate current value instead of reading undefined.
    writableDoubled.update((current) => current + 6);
    expect(base.value).toBe(5);
    expect(writableDoubled.value).toBe(10);

    // Dirty computed: update must recompute before passing value to updater.
    base.set(4);
    writableDoubled.update((current) => current + 2);
    expect(base.value).toBe(5);
    expect(writableDoubled.value).toBe(10);

    const tripled = derived(base, (n) => n * 3);
    const writableTripled = attachSetter(tripled, (next: number) => {
      base.set(next / 3);
    });

    // Cold derived
    writableTripled.update((current) => current + 3);
    expect(base.value).toBe(6);
    expect(writableTripled.value).toBe(18);
  });

  it("does not track the target node during update inside watch", () => {
    const base = writable(1);
    const trigger = writable(0);
    const doubled = attachSetter(
      computed(() => base.value * 2),
      (next: number) => base.set(next / 2),
    );

    const run = vi.fn((): undefined => {
      const step = trigger.value;
      if (step > 0) {
        doubled.update((current) => current + step * 2);
      }
    });

    const stop = watch(run, { sync: true });
    expect(run).toHaveBeenCalledTimes(1);

    trigger.set(1);
    expect(base.value).toBe(2);
    expect(run).toHaveBeenCalledTimes(2);

    // Updating base directly should not re-trigger watch because doubled was not tracked.
    base.set(10);
    expect(run).toHaveBeenCalledTimes(2);

    stop();
  });

  it("supports distinct read and write types on Writable and requires Owned", () => {
    const owned = writable(1);
    const ownedAttached = attachSetter(owned, (value: string) => {
      owned.set(Number(value));
    });
    expectTypeOf(ownedAttached).toEqualTypeOf<Owned<Writable<number, string>>>();
    expectTypeOf(ownedAttached.get()).toEqualTypeOf<number>();
    expectTypeOf(ownedAttached.value).toEqualTypeOf<number>();
    expectTypeOf(ownedAttached.set).toEqualTypeOf<(value: string) => void>();

    const borrowed: Readable<number> = owned;
    // @ts-expect-error borrowed Readable cannot have its setter mutated in place
    const _rejected = () => attachSetter(borrowed, (value: string) => owned.set(Number(value)));
    void _rejected;

    const sameType = attachSetter(owned, (value) => {
      owned.set(value);
    });
    expectTypeOf(sameType).toEqualTypeOf<Owned<Writable<number, number>>>();
    expectTypeOf(sameType).toEqualTypeOf<Owned<Writable<number>>>();

    const maybeWritable: Readable<number> | null = ownedAttached;
    if (isWritable<number, string>(maybeWritable)) {
      expectTypeOf(maybeWritable).toEqualTypeOf<Writable<number, string>>();
    }
  });
});
