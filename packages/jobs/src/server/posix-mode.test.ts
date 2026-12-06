import { describe, expect, it } from "vitest";
import {
  hasAnyExecuteBit,
  hasOwnerExecuteBit,
  isGroupOrOtherAccessible,
  isGroupOrOtherWritable,
  isGroupOrOtherWritableOrAnyExec,
  permissionBits,
  withWorldReadMode,
} from "./posix-mode.ts";

// Independent rwx octal digit decode table (0..7 -> { r, w, x }) without arithmetic bit-masks.
const OCTAL_RWX: readonly Readonly<{ r: boolean; w: boolean; x: boolean }>[] = [
  { r: false, w: false, x: false }, // 0: ---
  { r: false, w: false, x: true }, // 1: --x
  { r: false, w: true, x: false }, // 2: -w-
  { r: false, w: true, x: true }, // 3: -wx
  { r: true, w: false, x: false }, // 4: r--
  { r: true, w: false, x: true }, // 5: r-x
  { r: true, w: true, x: false }, // 6: rw-
  { r: true, w: true, x: true }, // 7: rwx
];

const encodeOctalDigit = (r: boolean, w: boolean, x: boolean): number =>
  (r ? 4 : 0) + (w ? 2 : 0) + (x ? 1 : 0);

describe("posix-mode arithmetic permission helpers", () => {
  it("matches independent rwx octal table across all 512 permission modes and file types", () => {
    const prefixes = [0, 0o04_0000, 0o10_0000, 0o12_0000, 0o10_7000];
    for (const prefix of prefixes) {
      for (let perms = 0; perms <= 0o777; perms += 1) {
        const mode = prefix + perms;
        const octal = perms.toString(8).padStart(3, "0");
        const u = OCTAL_RWX[Number(octal[0])]!;
        const g = OCTAL_RWX[Number(octal[1])]!;
        const o = OCTAL_RWX[Number(octal[2])]!;

        expect(permissionBits(mode)).toBe(perms);
        expect(isGroupOrOtherAccessible(mode)).toBe(
          octal[1] !== "0" || octal[2] !== "0"
        );
        expect(isGroupOrOtherWritable(mode)).toBe(g.w || o.w);
        expect(hasOwnerExecuteBit(mode)).toBe(u.x);
        expect(hasAnyExecuteBit(mode)).toBe(u.x || g.x || o.x);
        expect(isGroupOrOtherWritableOrAnyExec(mode)).toBe(
          g.w || o.w || u.x || g.x || o.x
        );

        const expectedReadOnly =
          encodeOctalDigit(true, u.w, u.x) * 64 +
          encodeOctalDigit(true, g.w, g.x) * 8 +
          encodeOctalDigit(true, o.w, o.x);
        const expectedReadExec =
          encodeOctalDigit(true, u.w, true) * 64 +
          encodeOctalDigit(true, g.w, true) * 8 +
          encodeOctalDigit(true, o.w, true);
        expect(withWorldReadMode(mode, false)).toBe(expectedReadOnly);
        expect(withWorldReadMode(mode, true)).toBe(expectedReadExec);
      }
    }
  });
});
