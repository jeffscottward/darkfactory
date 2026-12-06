// What: Pure arithmetic POSIX permission-bit predicates and mode helpers (zero bitwise operators).
// Used by: packages/jobs/src/server/omp/* and packages/jobs/src/server/wayfinder/wayfinder-tracker-store.ts.

const PERMISSION_MODULUS = 0o1000;

/** Low 9 permission bits (0o000..0o777), equivalent to `mode & 0o777`. */
export const permissionBits = (mode: number): number =>
  mode % PERMISSION_MODULUS;

/** True when any group or other permission bit is set (`(mode & 0o077) !== 0`). */
export const isGroupOrOtherAccessible = (mode: number): boolean =>
  mode % 0o100 !== 0;

/** True when group-write or other-write bit is set (`(mode & 0o022) !== 0`). */
export const isGroupOrOtherWritable = (mode: number): boolean =>
  Math.floor(mode / 0o20) % 2 === 1 || Math.floor(mode / 0o2) % 2 === 1;

/** True when owner-execute bit is set (`(mode & 0o100) !== 0`). */
export const hasOwnerExecuteBit = (mode: number): boolean =>
  Math.floor(mode / 0o100) % 2 === 1;

/** True when any execute bit is set (`(mode & 0o111) !== 0`). */
export const hasAnyExecuteBit = (mode: number): boolean =>
  hasOwnerExecuteBit(mode) ||
  Math.floor(mode / 0o10) % 2 === 1 ||
  mode % 2 === 1;

/** True when any group/other write or execute bit is set (`(mode & 0o133) !== 0`). */
export const isGroupOrOtherWritableOrAnyExec = (mode: number): boolean =>
  isGroupOrOtherWritable(mode) || hasAnyExecuteBit(mode);

const ensureOctalDigitBits = (digit: number, addExecute: boolean): number => {
  let result = digit;
  if (result < 4) result += 4;
  if (addExecute && result % 2 === 0) result += 1;
  return result;
};

/** Equivalent to `(mode & 0o777) | (addExecute ? 0o555 : 0o444)`. */
export const withWorldReadMode = (
  mode: number,
  addExecute: boolean
): number => {
  const perms = permissionBits(mode);
  const owner = ensureOctalDigitBits(Math.floor(perms / 0o100), addExecute);
  const group = ensureOctalDigitBits(Math.floor(perms / 0o10) % 8, addExecute);
  const other = ensureOctalDigitBits(perms % 8, addExecute);
  return owner * 0o100 + group * 0o10 + other;
};
