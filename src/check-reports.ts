import { redact } from "./projects.js";

function decodeXml(text: string) {
  return text.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (whole, entity: string) => {
    const simple: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
    if (simple[entity]) return simple[entity];
    if (!entity.startsWith("#")) return whole;
    const value = entity.startsWith("#x") ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : whole;
  });
}

function attribute(text: string, key: string) {
  const found = new RegExp("(?:^|\\s)" + key + '="([^"]*)"').exec(text);
  return found ? decodeXml(found[1]) : null;
}

export function junitReport(xml: string) {
  if (xml.length > 8 * 1024 * 1024 || /<!DOCTYPE|<!ENTITY/i.test(xml)) return null;
  const root = /<testsuites?\b([^>]{0,12000})>/.exec(xml);
  if (!root) return null;
  const integer = (name: string) => {
    const value = attribute(root[1], name);
    return value !== null && /^\d{1,8}$/.test(value) ? Number(value) : 0;
  };
  const tests = integer("tests"), fail = integer("failures"), errors = integer("errors"), skipped = integer("skipped");
  const failedTests = [];
  const cases = /<testcase\b([^>]{0,12000})>/g;
  for (let test = cases.exec(xml); test; test = cases.exec(xml)) {
    if (test[1].endsWith("/")) continue;
    const end = xml.indexOf("</testcase>", cases.lastIndex);
    if (end < 0) break;
    const body = xml.slice(cases.lastIndex, end);
    cases.lastIndex = end + "</testcase>".length;
    const failure = /<(failure|error)\b([^>]{0,12000})>/.exec(body);
    if (!failure) continue;
    const file = attribute(test[1], "file") ?? attribute(test[1], "classname");
    const details = failure[2].endsWith("/") ? "" : decodeXml(body.slice(failure.index + failure[0].length)
      .split("</" + failure[1] + ">", 1)[0].trim().replace(/^<!\[CDATA\[|\]\]>$/g, ""));
    const location = [...details.matchAll(/(?:^|[\s(/\\])([^\s(/\\:]+\.(?:[cm]?[jt]sx?|kt|java)):(\d+)(?::\d+)?/gm)]
      .find(found => !file || file.endsWith(found[1]));
    const line = Number(attribute(test[1], "line") ?? location?.[2]) || null;
    const reason = attribute(failure[2], "message") ?? details.trim().split("\n")[0] ?? failure[1];
    failedTests.push({ name: redact(attribute(test[1], "name") ?? "").slice(0, 400),
      file: file ? redact(file).slice(0, 240) : null, line, kind: failure[1], reason: redact(reason).slice(0, 600) });
    if (failedTests.length >= 100) break;
  }
  return { testCounts: { tests, fail, errors, skipped, pass: Math.max(0, tests - fail - errors - skipped) },
    failedTests, failedTestsTruncated: fail + errors > failedTests.length };
}
