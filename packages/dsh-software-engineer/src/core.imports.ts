/** Static import subset only: no evaluation, alias resolution or workspace config. */
export type Language = "js" | "go" | "rs" | "py";

export function importLanguage(file: string): Language | null {
  if (/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(file)) {
    return "js";
  }
  if (file.endsWith(".go")) {
    return "go";
  }
  if (file.endsWith(".rs")) {
    return "rs";
  }
  if (file.endsWith(".py")) {
    return "py";
  }
  return null;
}

// Keep quoted tokens intact. In particular, never search across a completed
// statement for a later `from`, or interpret quoted example code as imports.
function skipRustBlockComment(source: string, start: number): number {
  let depth = 1;
  let k = start + 2;
  while (k < source.length && depth > 0) {
    if (source.startsWith("/*", k)) {
      depth += 1;
      k += 2;
    } else if (source.startsWith("*/", k)) {
      depth -= 1;
      k += 2;
    } else {
      k += 1;
    }
  }
  return k;
}

function skipPyTripleQuote(source: string, start: number, delim: string): number {
  let k = start + 3;
  while (k < source.length) {
    if (source[k] === "\\") {
      k += 2;
      continue;
    }
    if (source.startsWith(delim, k)) {
      return k + 3;
    }
    k += 1;
  }
  return k;
}

function tokens(source: string, language: Language): string[] {
  const out: string[] = [];
  const word = /[\w$]+|::|\S/g;
  const quote = /"(?:[^"\\\r\n]|\\[\s\S])*"|'(?:[^'\\\r\n]|\\[\s\S])*'/y;
  const regexLiteral = /\/(?:\\.|\[(?:\\.|[^\]\\\r\n])*\]|[^/\\[\r\n])+\/[a-z]*/y;
  const template = /(?:[^`$\\]|\$(?!\{)|\\[\s\S])*(?:`|\$\{)/y;
  const expressions: number[] = [];
  let braces = 0;
  for (let i = 0; i < source.length; ) {
    word.lastIndex = i;
    const match = word.exec(source);
    if (!match) {
      break;
    }
    const ch = match[0];
    i = match.index;
    if (language === "rs" && (ch === "r" || ch === "br" || ch === "b")) {
      const rawStart = /^(?:b?r)(#*)"/y;
      rawStart.lastIndex = i;
      const rawMatch = rawStart.exec(source);
      if (rawMatch) {
        const closer = `"${rawMatch[1]!}`;
        const end = source.indexOf(closer, rawStart.lastIndex);
        if (end < 0) {
          break;
        }
        i = end + closer.length;
        continue;
      }
    }
    if (ch.length > 1) {
      out.push(ch);
      i = word.lastIndex;
      continue;
    }
    if (language === "py" ? ch === "#" : source.startsWith("//", i)) {
      const end = source.indexOf("\n", i);
      if (end < 0) {
        break;
      }
      i = end + 1;
      continue;
    }
    if (language !== "py" && source.startsWith("/*", i)) {
      if (language === "rs") {
        i = skipRustBlockComment(source, i);
        continue;
      }
      const end = source.indexOf("*/", i + 2);
      if (end < 0) {
        break;
      }
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (language === "py" && source.startsWith(ch.repeat(3), i)) {
        i = skipPyTripleQuote(source, i, ch.repeat(3));
        continue;
      }
      quote.lastIndex = i;
      const quoted = quote.exec(source);
      if (quoted) {
        out.push(quoted[0]);
        i = quote.lastIndex;
        continue;
      }
    }
    if (language === "go" && ch === "`") {
      const end = source.indexOf("`", i + 1);
      if (end < 0) {
        break;
      }
      out.push(source.slice(i, end + 1));
      i = end + 1;
      continue;
    }
    if (language === "js") {
      if (ch === "/" && /^(?:[=(:,;!?{\[]|return|case|)$/.test(out.at(-1) ?? "")) {
        regexLiteral.lastIndex = i;
        if (regexLiteral.test(source)) {
          out.push("/regex/");
          i = regexLiteral.lastIndex;
          continue;
        }
      }
      if (ch === "{") {
        braces++;
      }
      if (ch === "}") {
        braces--;
      }
      if (ch === "`" || (ch === "}" && expressions.at(-1) === braces)) {
        if (ch === "}") {
          expressions.pop();
        }
        template.lastIndex = i + 1;
        const part = template.exec(source);
        if (!part) {
          break;
        }
        const interpolation = part[0].endsWith("${");
        if (interpolation) {
          expressions.push(braces);
          braces++;
        }
        out.push(ch === "`" && !interpolation ? source.slice(i, template.lastIndex) : "`");
        i = template.lastIndex;
        continue;
      }
    }
    out.push(ch);
    i = word.lastIndex;
  }
  return out;
}

function literal(token: string | undefined): string | null {
  if (!token || token.length < 2 || !/^["'`]/.test(token)) {
    return null;
  }
  return token
    .slice(1, -1)
    .replace(
      /\\(?:x([\da-f]{2})|u([\da-f]{4})|u\{([\da-f]{1,6})\}|(.))/gi,
      (_, x, u, point, char) =>
        char ?? String.fromCodePoint(Math.min(0x10ffff, parseInt(x ?? u ?? point, 16))),
    );
}

function jsImport(t: readonly string[], i: number): string | null {
  const keyword = t[i];
  if (keyword !== "export" && keyword !== "import" && keyword !== "require") {
    return null;
  }
  if (t[i - 1] === ".") {
    return null;
  }
  let j = i + 1;
  if (t[j] === "(" && keyword !== "export") {
    return literal(t[j + 1]);
  }
  if (keyword === "require") {
    return null;
  }
  if (keyword === "import" && literal(t[j]) !== null) {
    return literal(t[j]);
  }
  if (t[j] === "type" && t[j + 1] !== "from") {
    j++;
  }
  if (keyword === "import" && /^[\w$]/.test(t[j] ?? "")) {
    j++;
    if (t[j] === ",") {
      j++;
    }
  }
  if (t[j] === "{") {
    j = t.indexOf("}", j + 1) + 1;
    if (!j) {
      return null;
    }
  } else if (t[j] === "*") {
    j += t[j + 1] === "as" ? 3 : 1;
  }
  return t[j] === "from" ? literal(t[j + 1]) : null;
}

export interface SpecifierExtractor<TInput> {
  readonly extract: (input: TInput) => Generator<string>;
}

export function* extractSpecifiers<TInput>(
  input: TInput,
  extractor: SpecifierExtractor<TInput>,
): Generator<string> {
  yield* extractor.extract(input);
}

const languageImportTraits: Readonly<Record<Language, SpecifierExtractor<readonly string[]>>> = {
  js: {
    *extract(t) {
      for (let i = 0; i < t.length; i++) {
        const spec = jsImport(t, i);
        if (spec) {
          yield spec;
        }
      }
    },
  },
  go: {
    *extract(t) {
      for (let i = 0; i < t.length; i++) {
        if (t[i] !== "import") {
          continue;
        }
        const group = t[i + 1] === "(";
        if (group) {
          i++;
        }
        i++;
        while (i < t.length && t[i] !== ")") {
          const spec = literal(t[i]);
          if (spec) {
            yield spec;
            if (!group) {
              break;
            }
          }
          i++;
        }
      }
    },
  },
  py: {
    *extract(t) {
      for (let i = 0; i < t.length; i++) {
        if (t[i] !== "from" && t[i] !== "import") {
          continue;
        }
        const from = t[i] === "from";
        do {
          let name = "";
          while (t[i + 1] === ".") {
            i++;
            name += ".";
          }
          if (t[i + 1] !== "import") {
            i++;
            name += t[i] ?? "";
          }
          while (t[i + 1] === ".") {
            i += 2;
            name += `.${t[i]}`;
          }
          if (name) {
            yield name;
          }
          if (from) {
            if (t[i + 1] === "import") {
              i++;
            }
            break;
          }
          if (t[i + 1] === "as") {
            i += 2;
          }
          if (t[i + 1] !== ",") {
            break;
          }
          i++;
        } while (i < t.length);
      }
    },
  },
  rs: {
    *extract(t) {
      for (let i = 0; i < t.length; i++) {
        if (t[i] !== "use") {
          continue;
        }
        const prefix: string[] = [];
        let name = "";
        i++;
        while (i < t.length) {
          const token = t[i]!;
          switch (token) {
            case "{":
              prefix.push(name);
              name = "";
              break;
            case ",":
            case "}":
            case ";":
              if (name) {
                yield prefix.join("") + name;
              }
              if (token === "}") {
                prefix.pop();
              }
              if (token === ";") {
                i = t.length;
                continue;
              }
              name = "";
              break;
            case "as":
              i++;
              break;
            default:
              name += token;
              break;
          }
          i++;
        }
      }
    },
  },
};

export function* importSpecifiers(language: Language, source: string): Generator<string> {
  yield* extractSpecifiers(tokens(source, language), languageImportTraits[language]);
}
