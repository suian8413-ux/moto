/**
 * TypeScript/JavaScript structure extraction using the TypeScript compiler's own
 * parser. No type checking and no `createProgram`: a single-file `SourceFile` is
 * 10–50x cheaper and still gives exact 1-based line numbers, which is what the
 * citation contract requires.
 */
import ts from "typescript";

export type TsSymbolKind =
  "function" | "class" | "interface" | "type" | "const" | "enum" | "method" | "namespace";

export type TsSymbol = {
  kind: TsSymbolKind;
  name: string;
  exported: boolean;
  startLine: number;
  endLine: number;
  signature: string;
  docSummary: string | null;
  parent: string | null;
};

export type TsImportConfidence = "static_import" | "dynamic_import" | "require";
export type TsImportRef = { specifier: string; confidence: TsImportConfidence };

export type TsParseResult = { symbols: TsSymbol[]; imports: TsImportRef[] };

const SIGNATURE_MAX = 200;
const DOC_MAX = 200;

function scriptKindOf(relPath: string): ts.ScriptKind {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (lower.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function lineOf(source: ts.SourceFile, position: number): number {
  return source.getLineAndCharacterOfPosition(position).line + 1;
}

/**
 * `getEnd()` points just past the last character. When that lands on column 0 the
 * node actually ended on the previous line; without this correction a one-line
 * symbol would cite the following line.
 */
function endLineOf(source: ts.SourceFile, node: ts.Node, startLine: number): number {
  const end = node.getEnd();
  const position = source.getLineAndCharacterOfPosition(end);
  const line = position.character === 0 && end > node.getStart(source) ? position.line : position.line + 1;
  return Math.max(startLine, line);
}

function oneLine(text: string, limit: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  const cut = collapsed.indexOf("{");
  const head = cut > 0 ? collapsed.slice(0, cut).trimEnd() : collapsed;
  return (head.length > limit ? `${head.slice(0, limit - 1)}…` : head) || collapsed.slice(0, limit);
}

function docOf(node: ts.Node): string | null {
  const withDoc = node as ts.Node & { jsDoc?: Array<{ comment?: unknown }> };
  const docs = withDoc.jsDoc;
  if (!docs || docs.length === 0) return null;
  const comment = docs[0]?.comment;
  let text = "";
  if (typeof comment === "string") {
    text = comment.replace(/\s+/g, " ").trim();
  } else if (comment && typeof comment === "object" && "map" in comment) {
    // JSDoc comments with inline tags arrive as a NodeArray of parts.
    const parts = comment as unknown as Array<{ text?: string }>;
    text = parts
      .map((part) => part.text ?? "")
      .join("")
      .replace(/\s+/g, " ")
      .trim();
  }
  if (!text) return null;
  return text.length > DOC_MAX ? `${text.slice(0, DOC_MAX - 1)}…` : text;
}

function isExported(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const modifiers = ts.getModifiers(node);
  if (!modifiers) return false;
  return modifiers.some(
    (modifier) =>
      modifier.kind === ts.SyntaxKind.ExportKeyword || modifier.kind === ts.SyntaxKind.DefaultKeyword,
  );
}

function nameOfDeclaration(node: ts.DeclarationStatement): string | null {
  const name = node.name;
  if (!name) return null;
  return name.getText();
}

function pushSymbol(
  symbols: TsSymbol[],
  source: ts.SourceFile,
  node: ts.Node,
  kind: TsSymbolKind,
  name: string,
  exported: boolean,
  parent: string | null,
): void {
  const startLine = lineOf(source, node.getStart(source));
  symbols.push({
    kind,
    name,
    exported,
    startLine,
    endLine: endLineOf(source, node, startLine),
    signature: oneLine(node.getText(source), SIGNATURE_MAX),
    docSummary: docOf(node),
    parent,
  });
}

function collectClassMembers(
  symbols: TsSymbol[],
  source: ts.SourceFile,
  members: ts.NodeArray<ts.Node>,
  className: string,
  exported: boolean,
): void {
  for (const member of members) {
    if (ts.isMethodDeclaration(member) || ts.isPropertyDeclaration(member) || ts.isGetAccessor(member)) {
      const name = member.name && ts.isIdentifier(member.name) ? member.name.getText() : null;
      if (!name) continue;
      const kind: TsSymbolKind = ts.isPropertyDeclaration(member) ? "const" : "method";
      pushSymbol(symbols, source, member, kind, `${className}.${name}`, exported, className);
    }
  }
}

export function parseTypeScript(relPath: string, text: string): TsParseResult {
  const source = ts.createSourceFile(
    relPath,
    text,
    ts.ScriptTarget.ES2022,
    /* setParentNodes */ true,
    scriptKindOf(relPath),
  );
  const symbols: TsSymbol[] = [];
  const imports: TsImportRef[] = [];

  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      if (ts.isStringLiteral(statement.moduleSpecifier))
        imports.push({ specifier: statement.moduleSpecifier.text, confidence: "static_import" });
      continue;
    }
    if (ts.isExportDeclaration(statement)) {
      if (statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier))
        imports.push({ specifier: statement.moduleSpecifier.text, confidence: "static_import" });
      continue;
    }
    if (ts.isImportEqualsDeclaration(statement)) {
      const reference = statement.moduleReference;
      if (
        ts.isExternalModuleReference(reference) &&
        reference.expression &&
        ts.isStringLiteral(reference.expression)
      )
        imports.push({ specifier: reference.expression.text, confidence: "require" });
      continue;
    }
    const exported = isExported(statement);
    if (ts.isFunctionDeclaration(statement)) {
      const name = nameOfDeclaration(statement);
      if (name) pushSymbol(symbols, source, statement, "function", name, exported, null);
      continue;
    }
    if (ts.isClassDeclaration(statement)) {
      const name = nameOfDeclaration(statement);
      if (name) {
        pushSymbol(symbols, source, statement, "class", name, exported, null);
        collectClassMembers(symbols, source, statement.members, name, exported);
      }
      continue;
    }
    if (ts.isInterfaceDeclaration(statement)) {
      const name = nameOfDeclaration(statement);
      if (name) pushSymbol(symbols, source, statement, "interface", name, exported, null);
      continue;
    }
    if (ts.isTypeAliasDeclaration(statement)) {
      const name = nameOfDeclaration(statement);
      if (name) pushSymbol(symbols, source, statement, "type", name, exported, null);
      continue;
    }
    if (ts.isEnumDeclaration(statement)) {
      const name = nameOfDeclaration(statement);
      if (name) pushSymbol(symbols, source, statement, "enum", name, exported, null);
      continue;
    }
    if (ts.isModuleDeclaration(statement)) {
      const name = nameOfDeclaration(statement);
      if (name) pushSymbol(symbols, source, statement, "namespace", name, exported, null);
      continue;
    }
    if (ts.isVariableStatement(statement)) {
      const constDeclaration =
        (ts.getCombinedNodeFlags(statement.declarationList) & ts.NodeFlags.Const) !== 0;
      if (!constDeclaration) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) continue;
        pushSymbol(symbols, source, declaration, "const", declaration.name.getText(), exported, null);
      }
    }
  }

  // Dynamic `import("x")` and `require("x")` are real edges; they are recorded with a
  // distinct confidence so nothing pretends they are static declarations.
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length === 1) {
        const argument = node.arguments[0];
        if (argument && ts.isStringLiteral(argument))
          imports.push({ specifier: argument.text, confidence: "dynamic_import" });
      } else if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        node.arguments.length === 1
      ) {
        const argument = node.arguments[0];
        if (argument && ts.isStringLiteral(argument))
          imports.push({ specifier: argument.text, confidence: "require" });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  // Stable order keeps rebuilds byte-identical, which the rebuild test depends on.
  symbols.sort(
    (left, right) =>
      left.startLine - right.startLine ||
      left.kind.localeCompare(right.kind) ||
      left.name.localeCompare(right.name),
  );
  return { symbols, imports };
}
