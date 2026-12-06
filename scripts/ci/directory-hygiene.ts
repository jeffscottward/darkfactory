export type NearDuplicateSiblingGroup = Readonly<{
  parent: string;
  canonical: string;
  siblings: readonly string[];
}>;

export type DirectoryHygieneOptions = Readonly<{
  allowlist?: ReadonlySet<string>;
}>;

export const normalizeDirectorySegment = (segment: string): string => {
  const hasLeadingDot = segment.startsWith(".");
  const body = hasLeadingDot ? segment.slice(1) : segment;
  const normalized = body.toLowerCase().replace(/[-_\s]+/gu, "");
  return hasLeadingDot ? `.${normalized}` : normalized;
};
const isPluralVariant = (shorter: string, longer: string): boolean => {
  const stem = shorter.startsWith(".") ? shorter.slice(1) : shorter;
  if (stem.length < 2) return false;
  if (longer === `${shorter}s`) return true;
  if (/(?:ch|sh|x|z|s)$/u.test(shorter) && longer === `${shorter}es`) {
    return true;
  }
  return /[^aeiou]y$/u.test(shorter) && longer === `${shorter.slice(0, -1)}ies`;
};

const collectChildDirectories = (
  trackedFiles: readonly string[]
): Map<string, Set<string>> => {
  const childrenByParent = new Map<string, Set<string>>();
  for (const file of trackedFiles) {
    const segments = file.split("/").filter((segment) => segment.length > 0);
    for (const [depth, child] of segments.slice(0, -1).entries()) {
      const parent = depth === 0 ? "." : segments.slice(0, depth).join("/");
      let children = childrenByParent.get(parent);
      if (children === undefined) {
        children = new Set<string>();
        childrenByParent.set(parent, children);
      }
      children.add(child);
    }
  }
  return childrenByParent;
};

const groupEquivalentKeys = (
  keys: readonly string[]
): Map<string, string[]> => {
  const parentOf = new Map<string, string>(keys.map((key) => [key, key]));
  const rankOf = new Map<string, number>(
    keys.map((key, index) => [key, index])
  );
  const findRoot = (key: string): string => {
    let current = key;
    let next = parentOf.get(current) as string;
    while (next !== current) {
      current = next;
      next = parentOf.get(current) as string;
    }
    return current;
  };

  for (const [leftIndex, shorter] of keys.entries()) {
    for (const longer of keys.slice(leftIndex + 1)) {
      if (!isPluralVariant(shorter, longer)) continue;
      const leftRoot = findRoot(shorter);
      const rightRoot = findRoot(longer);
      const leftRank = rankOf.get(leftRoot) as number;
      const rightRank = rankOf.get(rightRoot) as number;
      if (leftRank <= rightRank) {
        parentOf.set(rightRoot, leftRoot);
      } else {
        parentOf.set(leftRoot, rightRoot);
      }
    }
  }

  const components = new Map<string, string[]>();
  for (const key of keys) {
    const root = findRoot(key);
    let members = components.get(root);
    if (members === undefined) {
      members = [];
      components.set(root, members);
    }
    members.push(key);
  }
  return components;
};

export const findNearDuplicateSiblingDirectories = (
  trackedFiles: readonly string[],
  options?: DirectoryHygieneOptions
): readonly NearDuplicateSiblingGroup[] => {
  const allowlist = options?.allowlist;
  const childrenByParent = collectChildDirectories(trackedFiles);
  const findings: NearDuplicateSiblingGroup[] = [];

  for (const [parent, children] of [...childrenByParent.entries()].sort(
    ([left], [right]) => left.localeCompare(right)
  )) {
    const buckets = new Map<string, string[]>();
    for (const child of [...children].sort()) {
      const key = normalizeDirectorySegment(child);
      let siblings = buckets.get(key);
      if (siblings === undefined) {
        siblings = [];
        buckets.set(key, siblings);
      }
      siblings.push(child);
    }

    const sortedKeys = [...buckets.keys()].sort(
      (left, right) => left.length - right.length || left.localeCompare(right)
    );
    const components = groupEquivalentKeys(sortedKeys);

    for (const [canonical, componentKeys] of [...components.entries()].sort(
      ([left], [right]) => left.localeCompare(right)
    )) {
      const siblings = componentKeys
        .flatMap((key) => buckets.get(key) as string[])
        .sort();
      if (siblings.length < 2) continue;
      if (allowlist?.has(`${parent}:${canonical}`)) continue;
      findings.push(
        Object.freeze({
          parent,
          canonical,
          siblings: Object.freeze(siblings),
        })
      );
    }
  }

  return Object.freeze(findings);
};

export const formatNearDuplicateSiblingReport = (
  groups: readonly NearDuplicateSiblingGroup[]
): string => {
  if (groups.length === 0) {
    return "No near-duplicate sibling directories found.";
  }
  return [
    "Near-duplicate sibling directories detected:",
    ...groups.map((group) => {
      const location = group.parent === "." ? "<repo root>" : group.parent;
      return `- ${location}: ${group.siblings.join(", ")} (canonical: ${group.canonical})`;
    }),
  ].join("\n");
};
