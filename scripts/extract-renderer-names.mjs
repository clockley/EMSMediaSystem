#!/usr/bin/env node
/**
 * List or extract top-level declarations from a JS module using a
 * brace/string-aware scan. Not a full parser; good enough for this file.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const KIND_RE =
  /^(?:export\s+)?(?:async\s+function|function|let|const|var|class)\s+/;

export function skipString(src, i, quote) {
  i += 1;
  while (i < src.length) {
    const c = src[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === quote) return i + 1;
    if (quote === "`" && c === "$" && src[i + 1] === "{") {
      i = skipBalanced(src, i + 2, "{", "}");
      continue;
    }
    i += 1;
  }
  return i;
}

function previousNonSpace(src, i) {
  let j = i - 1;
  while (j >= 0 && /\s/.test(src[j])) j -= 1;
  return j >= 0 ? src[j] : "";
}

function skipRegex(src, i) {
  i += 1;
  while (i < src.length) {
    const c = src[i];
    if (c === "\n") return i;
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "[") {
      i += 1;
      while (i < src.length && src[i] !== "]") {
        if (src[i] === "\\") i += 1;
        i += 1;
      }
      i += 1;
      continue;
    }
    if (c === "/") {
      i += 1;
      while (i < src.length && /[a-z]/i.test(src[i])) i += 1;
      return i;
    }
    i += 1;
  }
  return i;
}

export function skipBalanced(src, i, open, close) {
  let depth = 1;
  while (i < src.length && depth > 0) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") {
      i = src.indexOf("\n", i);
      if (i < 0) return src.length;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      i = src.indexOf("*/", i + 2);
      if (i < 0) return src.length;
      i += 2;
      continue;
    }
    if (c === "/" ) {
      const prev = previousNonSpace(src, i);
      if (!/[\w$)\]]/.test(prev)) {
        i = skipRegex(src, i);
        continue;
      }
    }
    if (c === "'" || c === '"' || c === "`") {
      i = skipString(src, i, c);
      continue;
    }
    if (c === open) depth += 1;
    else if (c === close) depth -= 1;
    i += 1;
  }
  return i;
}

function skipRegexOrDiv(src, i) {
  // Heuristic: treat / as regex when previous non-space is not a name/literal.
  const prev = src.slice(0, i).trimEnd();
  const last = prev[prev.length - 1] || "";
  if (/[\w$)\]]/.test(last)) return i + 1;
  i += 1;
  while (i < src.length) {
    const c = src[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "/") return i + 1;
    if (c === "[") {
      i += 1;
      while (i < src.length && src[i] !== "]") {
        if (src[i] === "\\") i += 1;
        i += 1;
      }
    }
    i += 1;
  }
  return i;
}

export function skipValue(src, start) {
  let i = start;
  while (i < src.length) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i);
      i = nl < 0 ? src.length : nl;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      i = src.indexOf("*/", i + 2);
      if (i < 0) return src.length;
      i += 2;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      i = skipString(src, i, c);
      continue;
    }
    if (c === "/") {
      i = skipRegexOrDiv(src, i);
      continue;
    }
    if (c === "{") {
      i = skipBalanced(src, i + 1, "{", "}");
      continue;
    }
    if (c === "(") {
      i = skipBalanced(src, i + 1, "(", ")");
      continue;
    }
    if (c === "[") {
      i = skipBalanced(src, i + 1, "[", "]");
      continue;
    }
    if (c === ";") return i + 1;
    if (c === "\n") {
      const rest = src.slice(i + 1);
      if (/^\s*(?:\/\/|\/\*|$|(?:export\s+)?(?:async\s+function|function|let|const|var|class)\s+)/.test(rest)) {
        return i + 1;
      }
    }
    i += 1;
  }
  return i;
}

export function listDeclarations(src) {
  const decls = [];
  let i = 0;
  while (i < src.length) {
    if (src[i] === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i);
      i = nl < 0 ? src.length : nl + 1;
      continue;
    }
    if (src[i] === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
      continue;
    }
    if (src[i] === "'" || src[i] === '"' || src[i] === "`") {
      i = skipString(src, i, src[i]);
      continue;
    }
    if (src[i] !== "\n" && i !== 0) {
      i += 1;
      continue;
    }
    if (src[i] === "\n") i += 1;
    while (src[i] === " " || src[i] === "\t") i += 1;
    const slice = src.slice(i);
    const kindMatch = slice.match(KIND_RE);
    if (!kindMatch) continue;
    const kindRaw = kindMatch[0].trim();
    const afterKind = slice.slice(kindMatch[0].length);
    const nameMatch = afterKind.match(/^([A-Za-z_$][\w$]*)/);
    if (!nameMatch) {
      i += kindMatch[0].length;
      continue;
    }
    const name = nameMatch[1];
    const declStart = i;
    const nameStart = i + kindMatch[0].length;
    let kind = "unknown";
    if (kindRaw.includes("async function") || kindRaw.endsWith("function")) kind = "function";
    else if (kindRaw.endsWith("class")) kind = "class";
    else if (kindRaw.endsWith("const")) kind = "const";
    else if (kindRaw.endsWith("let") || kindRaw.endsWith("var")) kind = "let";

    let end;
    if (kind === "function" || kind === "class") {
      let scan = nameStart + name.length;
      while (scan < src.length && /\s/.test(src[scan])) scan += 1;
      if (src[scan] === "(") {
        scan = skipBalanced(src, scan + 1, "(", ")");
      }
      const bodyStart = src.indexOf("{", scan);
      if (bodyStart < 0) {
        i += 1;
        continue;
      }
      end = skipBalanced(src, bodyStart + 1, "{", "}");
    } else {
      const eq = src.indexOf("=", nameStart);
      end = skipValue(src, eq < 0 ? nameStart + name.length : eq + 1);
    }
    const line = src.slice(0, declStart).split("\n").length;
    const endLine = src.slice(0, end).split("\n").length;
    decls.push({
      name,
      kind,
      start: declStart,
      end,
      line,
      endLine,
      text: src.slice(declStart, end),
    });
    i = end;
  }
  return decls;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain && process.argv[2]) {
  const src = readFileSync(process.argv[2], "utf8");
  const decls = listDeclarations(src);
  for (const d of decls) {
    console.log(`${String(d.line).padStart(5)}-${String(d.endLine).padStart(5)} ${d.kind.padEnd(8)} ${d.name} (${d.endLine - d.line + 1})`);
  }
  console.error(`# ${decls.length} declarations`);
}
