import { describe, expect, it } from "vitest";
import mangleCache from "../mangle-cache.json";

describe("mangle-cache.json", () => {
  it("has unique non-false values", () => {
    const seen = new Map<string, string>();
    const duplicates: Array<{ value: string; keys: [string, string] }> = [];

    for (const [key, value] of Object.entries(mangleCache as Record<string, string | false>)) {
      if (value === false) {
        continue;
      }
      const existing = seen.get(value);
      if (existing !== undefined) {
        duplicates.push({ value, keys: [existing, key] });
      } else {
        seen.set(value, key);
      }
    }

    expect(duplicates).toEqual([]);
  });
});
