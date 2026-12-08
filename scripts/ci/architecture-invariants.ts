import { matchesGlob, posix } from "node:path";
import ts from "typescript-api";

export type SourceEntry = Readonly<{
  path: string;
  source: string;
}>;

export type PackageExportsEntry = Readonly<{
  path: string;
  exports?: Readonly<Record<string, unknown>>;
  sideEffects?: unknown;
  existingFiles: ReadonlySet<string>;
}>;

export type TsconfigEntry = Readonly<{
  path: string;
  extends?: unknown;
  compilerOptions?: Readonly<Record<string, unknown>>;
}>;

const UNSUPPORTED_STUB = /unsupported\.(?:[cm]?[jt]s)$/u;
const WORKSPACE_SRC_PACKAGE = /^((?:apps|packages)\/[^/]+)\/src\//u;
const DEEP_WORKSPACE_IMPORT = /^@darkfactory\/[^/]+\/src(?:\/|$)/u;

// Every TypeScript `strict`-family sub-flag must remain enabled in child tsconfigs.
const STRICT_SUBFLAGS = [
  "alwaysStrict",
  "noImplicitAny",
  "noImplicitThis",
  "strictBindCallApply",
  "strictBuiltinIteratorReturn",
  "strictFunctionTypes",
  "strictNullChecks",
  "strictPropertyInitialization",
  "useUnknownInCatchVariables",
] as const;

const scriptKindFor = (filePath: string): ts.ScriptKind => {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (filePath.endsWith(".jsx")) return ts.ScriptKind.JSX;
  return ts.ScriptKind.TS;
};

const parseSource = (filePath: string, source: string): ts.SourceFile =>
  ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    false,
    scriptKindFor(filePath)
  );

const collectNodeSpecifier = (node: ts.Node): string | undefined => {
  if (
    (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
    node.moduleSpecifier !== undefined &&
    ts.isStringLiteralLike(node.moduleSpecifier)
  ) {
    return node.moduleSpecifier.text;
  }
  if (
    ts.isImportTypeNode(node) &&
    ts.isLiteralTypeNode(node.argument) &&
    ts.isStringLiteralLike(node.argument.literal)
  ) {
    return node.argument.literal.text;
  }
  if (
    ts.isImportEqualsDeclaration(node) &&
    ts.isExternalModuleReference(node.moduleReference) &&
    ts.isStringLiteralLike(node.moduleReference.expression)
  ) {
    return node.moduleReference.expression.text;
  }
  if (ts.isCallExpression(node)) {
    const first = node.arguments[0];
    if (first === undefined || !ts.isStringLiteralLike(first)) {
      return undefined;
    }
    const isDynamicImport =
      node.expression.kind === ts.SyntaxKind.ImportKeyword;
    const isRequire =
      ts.isIdentifier(node.expression) && node.expression.text === "require";
    return isDynamicImport || isRequire ? first.text : undefined;
  }
  return undefined;
};

export const extractModuleSpecifiers = (
  filePath: string,
  source: string
): readonly string[] => {
  const file = parseSource(filePath, source);
  const specifiers: string[] = [];

  const visit = (node: ts.Node): void => {
    const specifier = collectNodeSpecifier(node);
    if (specifier !== undefined) {
      specifiers.push(specifier);
    }
    ts.forEachChild(node, visit);
  };

  visit(file);
  return specifiers;
};

const hasSideEffectEntry = (sideEffects: unknown, stub: string): boolean => {
  if (sideEffects === true) return true;
  if (Array.isArray(sideEffects)) return sideEffects.includes(stub);
  return false;
};

const browserPrecedesFallbacks = (
  target: Readonly<Record<string, unknown>>
) => {
  const keys = Object.keys(target);
  const browserIndex = keys.indexOf("browser");
  const importIndex = keys.indexOf("import");
  const defaultIndex = keys.indexOf("default");
  const afterImport = importIndex !== -1 && browserIndex > importIndex;
  const afterDefault = defaultIndex !== -1 && browserIndex > defaultIndex;
  return !(afterImport || afterDefault);
};

const checkServerExport = (
  manifest: PackageExportsEntry,
  packageDir: string,
  subpath: string,
  target: unknown
): readonly string[] => {
  if (typeof target !== "object" || target === null || Array.isArray(target)) {
    return [
      `${manifest.path}: export "${subpath}" must declare a browser unsupported stub`,
    ];
  }
  const record = target as Readonly<Record<string, unknown>>;
  const browser = record["browser"];
  if (typeof browser !== "string" || !UNSUPPORTED_STUB.test(browser)) {
    return [
      `${manifest.path}: export "${subpath}" must declare a browser unsupported stub`,
    ];
  }
  const violations: string[] = [];
  if (!browserPrecedesFallbacks(record)) {
    violations.push(
      `${manifest.path}: export "${subpath}" must list "browser" before "import" and "default"`
    );
  }
  if (!hasSideEffectEntry(manifest.sideEffects, browser)) {
    violations.push(
      `${manifest.path}: export "${subpath}" browser stub "${browser}" must be listed in sideEffects`
    );
  }
  const resolved = posix.normalize(posix.join(packageDir, browser));
  if (!manifest.existingFiles.has(resolved)) {
    violations.push(
      `${manifest.path}: export "${subpath}" browser stub "${resolved}" does not exist`
    );
  }
  return violations;
};

export const findUnpoisonedServerExports = (
  manifests: readonly PackageExportsEntry[]
): readonly string[] => {
  const violations: string[] = [];
  for (const manifest of manifests) {
    const packageDir = posix.dirname(manifest.path);
    for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
      if (subpath !== "./server" && !subpath.startsWith("./server/")) continue;
      violations.push(
        ...checkServerExport(manifest, packageDir, subpath, target)
      );
    }
  }
  return violations.sort();
};

const hasUseServerPrologue = (statements: readonly ts.Statement[]): boolean => {
  for (const statement of statements) {
    if (
      ts.isExpressionStatement(statement) &&
      ts.isStringLiteralLike(statement.expression)
    ) {
      if (statement.expression.text === "use server") return true;
      continue;
    }
    return false;
  }
  return false;
};

export const findServerActionDirectives = (
  files: readonly SourceEntry[]
): readonly string[] => {
  const violations: string[] = [];
  for (const entry of files) {
    if (!entry.source.includes("use server")) continue;
    const file = parseSource(entry.path, entry.source);
    let found = hasUseServerPrologue(file.statements);
    const visit = (node: ts.Node): void => {
      if (found) return;
      if (ts.isBlock(node) && hasUseServerPrologue(node.statements)) {
        found = true;
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    if (found) {
      violations.push(
        `${entry.path}: "use server" directives are forbidden (use oRPC contracts)`
      );
    }
  }
  return violations.sort();
};

export const findDisallowedAppDatabaseImports = (
  files: readonly SourceEntry[],
  allowedPathPatterns: readonly string[]
): readonly string[] => {
  const violations: string[] = [];
  for (const entry of files) {
    if (!entry.path.startsWith("apps/")) continue;
    if (allowedPathPatterns.some((pattern) => matchesGlob(entry.path, pattern)))
      continue;
    if (!entry.source.includes("@darkfactory/db")) continue;
    for (const specifier of extractModuleSpecifiers(entry.path, entry.source)) {
      if (
        specifier === "@darkfactory/db" ||
        specifier.startsWith("@darkfactory/db/")
      ) {
        violations.push(
          `${entry.path}: disallowed direct database import "${specifier}" (call oRPC instead)`
        );
      }
    }
  }
  return violations.sort();
};

export const findCrossPackageDeepImports = (
  files: readonly SourceEntry[]
): readonly string[] => {
  const violations: string[] = [];
  for (const entry of files) {
    const ownerMatch = WORKSPACE_SRC_PACKAGE.exec(entry.path);
    const ownerRoot = ownerMatch?.[1];
    if (ownerRoot === undefined) continue;
    if (!(entry.source.includes("/src") || entry.source.includes("..")))
      continue;
    const fileDir = posix.dirname(entry.path);

    for (const specifier of extractModuleSpecifiers(entry.path, entry.source)) {
      if (DEEP_WORKSPACE_IMPORT.test(specifier)) {
        violations.push(
          `${entry.path}: deep workspace import "${specifier}" bypasses package exports`
        );
        continue;
      }
      if (!specifier.startsWith(".")) continue;
      const resolved = posix.normalize(posix.join(fileDir, specifier));
      if (!resolved.startsWith(`${ownerRoot}/`)) {
        violations.push(
          `${entry.path}: relative import "${specifier}" escapes ${ownerRoot}`
        );
      }
    }
  }
  return violations.sort();
};

export const findRelaxedStrictTsconfigs = (
  baseStrictOptions: Readonly<Record<string, boolean>>,
  tsconfigs: readonly TsconfigEntry[]
): readonly string[] => {
  const violations: string[] = [];
  for (const config of tsconfigs) {
    const ext = config.extends;
    const resolvedExt =
      typeof ext === "string"
        ? posix.normalize(posix.join(posix.dirname(config.path), ext))
        : "";
    if (resolvedExt !== "tsconfig.base.json") {
      violations.push(`${config.path}: must extend root tsconfig.base.json`);
    }
    const options = config.compilerOptions ?? {};
    for (const [flag, requiredValue] of Object.entries(baseStrictOptions)) {
      if (flag in options && options[flag] !== requiredValue) {
        violations.push(
          `${config.path}: relaxes compilerOptions.${flag} from ${String(requiredValue)} to ${String(options[flag])}`
        );
      }
    }
    for (const subflag of STRICT_SUBFLAGS) {
      if (options[subflag] === false) {
        violations.push(
          `${config.path}: disables strict sub-flag compilerOptions.${subflag}`
        );
      }
    }
  }
  return violations.sort();
};
