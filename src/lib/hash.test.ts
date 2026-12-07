import { describe, expect, it } from "vite-plus/test";
import { computeBytesHash } from "./hash";

describe("computeBytesHash", () => {
  it("produces identical SHA-256 hashes for identical binary content regardless of slice offset", async () => {
    const raw = new Uint8Array([0, 1, 65, 78, 73, 77, 20, 0, 99, 100]);
    const sliceA = raw.subarray(2, 8);
    const copyB = new Uint8Array([65, 78, 73, 77, 20, 0]);

    const hashA = await computeBytesHash(sliceA);
    const hashB = await computeBytesHash(copyB);

    expect(hashA).toBe(hashB);
    expect(hashA.length).toBeGreaterThanOrEqual(32);
  });

  it("produces distinct hashes when even a single byte differs", async () => {
    const a = new Uint8Array([65, 78, 73, 77, 1, 2, 3, 4]);
    const b = new Uint8Array([65, 78, 73, 77, 1, 2, 3, 5]);

    const hashA = await computeBytesHash(a);
    const hashB = await computeBytesHash(b);

    expect(hashA).not.toBe(hashB);
  });
});
