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

describe("posix-mode arithmetic permission helpers", () => {
  it("matches bitwise POSIX masks across every permission combination 0o000..0o777", () => {
    const fileTypePrefix = 0o10_0000;
    for (let perms = 0; perms <= 0o777; perms += 1) {
      const mode = fileTypePrefix + perms;
      expect(permissionBits(mode)).toBe(perms);
      expect(isGroupOrOtherAccessible(mode)).toBe(perms % 0o100 !== 0);
      expect(isGroupOrOtherWritable(mode)).toBe(
        Math.floor(perms / 0o20) % 2 === 1 || Math.floor(perms / 0o2) % 2 === 1
      );
      expect(hasOwnerExecuteBit(mode)).toBe(
        Math.floor(perms / 0o100) % 2 === 1
      );
      expect(hasAnyExecuteBit(mode)).toBe(
        Math.floor(perms / 0o100) % 2 === 1 ||
          Math.floor(perms / 0o10) % 2 === 1 ||
          perms % 2 === 1
      );
      expect(isGroupOrOtherWritableOrAnyExec(mode)).toBe(
        isGroupOrOtherWritable(mode) || hasAnyExecuteBit(mode)
      );
    }
  });

  it("adds world read and optional execute bits identically to octal OR", () => {
    expect(withWorldReadMode(0o10_0600, false)).toBe(0o644);
    expect(withWorldReadMode(0o10_0700, false)).toBe(0o744);
    expect(withWorldReadMode(0o10_0000, false)).toBe(0o444);
    expect(withWorldReadMode(0o04_0700, true)).toBe(0o755);
    expect(withWorldReadMode(0o04_0600, true)).toBe(0o755);
    expect(withWorldReadMode(0o04_0555, true)).toBe(0o555);
    expect(withWorldReadMode(0o04_0222, true)).toBe(0o777);
  });
});
