import { cmakePath, nativeCodeSuffix } from "./native-source.js";
import { createHash } from "node:crypto";
import ts from "typescript";

type Match = { start: number; end: number; rule: string; confidence: "confirmed" | "review" };
export type SecretDiagnostic = { code: "secret_detected" | "secret_review_required"; rule: string;
  confidence: Match["confidence"]; path?: string; line: number; column: number; findingId?: string };

const sourceKinds = /\.(?:[cm]?[jt]sx?|jsonc?)$/i;
const lexicalKinds = /\.(?:java|kt|kts|py|cs|go|rs|rb|php|swift|gradle|ps1|sh|bat|cmd)$/i;
const testPath = /(?:^|\/)(?:tests?|e2e|__tests__)(?:\/|$)|\.(?:test|spec)\./i;
const credential = /(?:^|[_-])(?:api[_-]?key|(?:access[_-]?|refresh[_-]?|auth[_-]?)?token|password|passwd|(?:client[_-]?)?secret|private[_-]?key|authorization)$/i;
const credentialName = (name: string) => credential.test(name.replace(/([a-z0-9])([A-Z])/g, "$1_$2"));
const placeholder = /^(?:\[REDACTED\]|<(?:your[-_ ]?)?(?:api[-_ ]?key|token|password|secret)>|\$\{[\w.:-]+\}|\{\{[\w. -]+\}\}|change[-_ ]?me|your[-_ ](?:api[-_ ]?key|token|password|secret)(?:[-_ ]here)?)$/i;
const workflowReference = /^\$\{\{\s*(?:secrets|github|vars|inputs|env|steps|needs)\.[\w.-]+\s*\}\}$/i;
const synthetic = /^(?:dummy|fake|synthetic|fixture|mock|example|test[-_ ]only|not[-_ ]a[-_ ]real)[-_ ](?:[a-z0-9]+[-_ ])*(?:password|secret|token|key)(?:[-_ ](?:here|placeholder))?$/i;
const special = [
  ["private_key_block", /-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/g, 0],
  ["provider_token", /\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w]{12,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[\w-]{12,})\b/g, 0],
  ["jwt", /\beyJ[\w-]{5,}\.eyJ[\w-]{5,}\.[\w-]{8,}\b/g, 0],
  ["credential_url", /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:([^\s/@]+)@/gi, 1],
] as const;

function known(text: string): Match[] {
  return special.flatMap(([rule, pattern, group]) => [...text.matchAll(pattern)].flatMap(hit => {
    const value = hit[group];
    if (group && placeholder.test(value)) return [];
    const start = hit.index + (group ? hit[0].lastIndexOf(value) : 0);
    return [{ start, end: start + value.length, rule, confidence: "confirmed" as const }];
  }));
}

function analyze(text: string, path?: string): Match[] {
  const matches = known(text);
  if (!path && /^[\s]*[{[]/.test(text)) {
    try { JSON.parse(text); path = "output.json"; } catch { /* Continue with log scanning. */ }
  }
  // A Google API key can be a public browser project identifier. Its use cannot be inferred from its prefix.
  for (const hit of text.matchAll(/\bAIza[\w-]{35}\b/g)) {
    matches.push({ start: hit.index, end: hit.index + hit[0].length, rule: "google_api_key", confidence: "review" });
  }
  const tests = !!path && testPath.test(path);
  const candidate = (key: string, value: string, start: number, end: number, inSource: boolean) => {
    if (!credentialName(key) || !value.trim() || placeholder.test(value)) return;
    if (inSource && (synthetic.test(value) || /^(?:Bearer|Basic)\s*$/i.test(value))) return;
    // Test fixtures often use role names and prose. Opaque mixed strings and credential formats still get screened.
    if (inSource && tests && /^(?:private|public|shared|token|secret|password|wrong|invalid|missing|test-token|test-secret|test-password)$/i.test(value)) return;
    if (inSource && tests && /^fixture[-_][a-z]+(?:[-_][a-z]+){0,2}$/i.test(value)) return;
    if (end > start) matches.push({ start, end, rule: "credential_literal", confidence: "review" });
  };
  if (path && sourceKinds.test(path) && /api.?key|token|password|passwd|secret|private.?key|authorization/i.test(text)) {
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false);
    const name = (node: ts.Node): string | undefined =>
      ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isPrivateIdentifier(node) ? node.text.replace(/^#/, "") :
        ts.isComputedPropertyName(node) && ts.isStringLiteral(node.expression) ? node.expression.text : undefined;
    function inspect(key: string | undefined, value: ts.Expression | undefined) {
      if (!key || !value || !credentialName(key)) return;
      while (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isSatisfiesExpression(value) ||
            ts.isTypeAssertionExpression(value) || ts.isNonNullExpression(value)) value = value.expression;
      if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value) || ts.isNumericLiteral(value)) {
        const start = value.getStart(file);
        const quoted = !ts.isNumericLiteral(value);
        candidate(key, value.text, start + Number(quoted), value.end - Number(quoted), !/\.jsonc?$/i.test(path!));
      } else if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        inspect(key, value.left);
        inspect(key, value.right);
      }
    }
    function visit(node: ts.Node) {
      if (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node)) {
        inspect(name(node.name), node.initializer);
      } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const left = node.left;
        inspect(ts.isPropertyAccessExpression(left) ? name(left.name) : ts.isElementAccessExpression(left) &&
          ts.isStringLiteral(left.argumentExpression) ? left.argumentExpression.text : name(left), node.right);
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  } else if (path && (lexicalKinds.test(path) || nativeCodeSuffix.test(path))) {
    // Shared lexer for quoted literals in native sources. Names, calls and other expressions alone are harmless.
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
    let key: string | undefined, assignment = false;
    for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
      if (key && !assignment && kind === ts.SyntaxKind.EqualsToken) { assignment = true; continue; }
      if (key && assignment && (kind === ts.SyntaxKind.StringLiteral || kind === ts.SyntaxKind.NumericLiteral ||
          kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral)) {
        const quoted = kind !== ts.SyntaxKind.NumericLiteral;
        candidate(key, scanner.getTokenValue() || scanner.getTokenText(), scanner.getTokenStart() + Number(quoted),
          scanner.getTokenEnd() - Number(quoted), true);
      }
      const word = scanner.getTokenText().replace(/^\$/, "");
      key = credentialName(word) ? word : undefined;
      assignment = false;
    }
  } else if (!path || !sourceKinds.test(path)) {
    let offset = 0;
    let permissionsIndent: number | undefined;
    const workflow = !!path && /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(path);
    const lines = text.split("\n");
    for (const [i, line] of lines.entries()) {
      const indent = line.match(/^[ \t]*/)?.[0].length ?? 0;
      if (workflow && line.trim() && !line.trimStart().startsWith("#")) {
        if (permissionsIndent !== undefined && indent <= permissionsIndent) permissionsIndent = undefined;
        if (/^\s*permissions:\s*(?:#.*)?$/.test(line)) permissionsIndent = indent;
      }
      const fields = path ? /^\s*(?:export[ \t]+)?["']?([\w-]+)["']?[ \t]*[:=][ \t]*/g
        : /(?:^|[\s{,])["']?([\w-]+)["']?[ \t]*[:=][ \t]*/g;
      for (const field of line.matchAll(fields)) {
        if (!credentialName(field[1])) continue;
        const raw = line.slice(field.index + field[0].length);
        const quoted = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/.exec(raw);
        if (/^[|>][+-]?\s*$/.test(raw)) {
          let end = offset + line.length + 1;
          for (let next = i + 1; next < lines.length; next++) {
            if (lines[next].trim() && (lines[next].match(/^\s*/)?.[0].length ?? 0) <= indent) break;
            end += lines[next].length + 1;
          }
          const start = offset + line.length + 1;
          candidate(field[1], text.slice(start, end).trim(), start, Math.min(end, text.length), false);
        } else {
          const scalar = quoted ? quoted[1] ?? quoted[2] : raw.split(/[ \t]+#/, 1)[0].trimEnd();
          const start = offset + field.index + field[0].length + Number(!!quoted);
          const permission = workflow && permissionsIndent !== undefined && field[1] === "id-token" && /^(?:read|write|none)$/.test(scalar);
          if (!permission && !(workflow && workflowReference.test(scalar)) && !/^\$(?:[a-z_]\w*|\{[^}]+\})$/i.test(scalar)) {
            candidate(field[1], scalar, start, start + scalar.length, false);
          }
        }
      }
      offset += line.length + 1;
    }
  }
  if (path && cmakePath.test(path)) {
    for (const hit of text.matchAll(/^[ \t]*set\s*\(\s*([\w-]+)\s+(?:"((?:[^"\\\r\n]|\\.)*)"|([^\s()#"]+))/gim)) {
      const value = hit[2] ?? hit[3];
      const start = hit.index + hit[0].length - value.length - Number(hit[2] !== undefined);
      if (!/^\$(?:ENV|CACHE)?\{[^}]+\}$/.test(value))
        candidate(hit[1], value, start, start + value.length, true);
    }
  }
  for (const hit of text.matchAll(/\b(?:Bearer|Basic)[ \t]+([\w.=-]{8,})(?![\w.=-])/gi)) {
    if (tests && /^(?:test|dummy|fake|mock|fixture|example)[-_](?:access[-_]|refresh[-_])?token$/i.test(hit[1])) continue;
    if (!/[\d._=-]/.test(hit[1]) && !/authorization/i.test(text.slice(Math.max(0, hit.index - 40), hit.index))) continue;
    const start = hit.index + hit[0].lastIndexOf(hit[1]);
    matches.push({ start, end: start + hit[1].length, rule: "authorization_header", confidence: "review" });
  }
  return matches.sort((a, b) => a.start - b.start || b.end - a.end);
}

function active(text: string, path?: string, reviews: readonly string[] = []) {
  const matches = analyze(text, path);
  if (!matches.some(match => match.confidence === "review")) return matches.map(match => ({ ...match, findingId: undefined }));
  const digest = createHash("sha256").update(text).digest("hex");
  return matches.flatMap(match => {
    const findingId = match.confidence === "review" ? createHash("sha256")
      .update(JSON.stringify([path ?? "", digest, match.rule, match.start, match.end])).digest("hex") : undefined;
    return findingId && reviews.includes(findingId) ? [] : [{ ...match, findingId }];
  });
}

export function secretDiagnostics(text: string, path?: string, reviews?: readonly string[]): SecretDiagnostic[] {
  return active(text, path, reviews).slice(0, 20).map(({ start, rule, confidence, findingId }) => {
    const preceding = text.slice(0, start);
    return { code: confidence === "confirmed" ? "secret_detected" : "secret_review_required",
      rule, confidence, path, line: preceding.split("\n").length, column: start - preceding.lastIndexOf("\n"), findingId };
  });
}

function mask(text: string, matches: Match[]) {
  let result = "", cursor = 0;
  let end = -1;
  for (const match of [...matches, { start: text.length, end: text.length }]) {
    if (end >= 0 && match.start < end) { end = Math.max(end, match.end); continue; }
    if (end >= 0) {
      result += "[REDACTED]" + (text.slice(cursor, end).match(/\r?\n/g) ?? []).join("");
      cursor = end;
    }
    result += text.slice(cursor, match.start);
    cursor = match.start;
    end = match.end;
  }
  return result;
}

export function redact(text: string, path?: string, reviews?: readonly string[]) {
  if (!path && /(?:^|\n)diff --git /.test(text)) return redactPatch(text);
  return mask(text, active(text, path, reviews));
}

function redactPatch(text: string) {
  const findings = known(text);
  let path: string | undefined;
  let oldCount = 0, nextCount = 0;
  let header = false;
  let offset = 0;
  let old: { text: string; offset: number }[] = [], next: typeof old = [];
  function flush() {
    for (const lines of [old, next]) {
      const fragment = lines.map(line => line.text).join("\n");
      for (const match of analyze(fragment, path)) {
        let index = 0;
        for (const line of lines) {
          const end = index + line.text.length;
          if (end > match.start && index < match.end) {
            findings.push({ ...match, start: line.offset + Math.max(match.start - index, 0),
              end: line.offset + Math.min(end, match.end) - index });
          }
          index = end + 1;
          if (index >= match.end) break;
        }
      }
    }
    old = []; next = [];
  }
  for (const line of text.split("\n")) {
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (line.startsWith("diff --git ")) { flush(); path = undefined; header = true; oldCount = nextCount = 0; }
    else if (hunk) {
      flush();
      header = false;
      oldCount = Number(hunk[1] ?? 1);
      nextCount = Number(hunk[2] ?? 1);
    } else if (header && /^(?:--- "?a\/|\+\+\+ "?b\/)/.test(line)) {
      path = line.slice(4).split("\t", 1)[0].trim().replace(/^"|"$/g, "").slice(2);
    } else if ((oldCount > 0 || nextCount > 0) && /^[ +\-]/.test(line)) {
      const entry = { text: line.slice(1), offset: offset + 1 };
      if (!line.startsWith("+")) { old.push(entry); oldCount--; }
      if (!line.startsWith("-")) { next.push(entry); nextCount--; }
      if (oldCount <= 0 && nextCount <= 0) flush();
    } else if (!header && !line.startsWith("\\ No newline")) {
      for (const match of analyze(line)) findings.push({ ...match, start: offset + match.start, end: offset + match.end });
    }
    offset += line.length + 1;
  }
  flush();
  return mask(text, findings.sort((a, b) => a.start - b.start || b.end - a.end));
}
