import { err, ok, type Result } from "./core.ids.js";

export interface LiteralCommand {
  readonly words: readonly [string, ...string[]];
  readonly stderr: "inherit" | "stdout" | "discard";
}

export type LiteralCommandError = "empty" | "unsupported" | "unterminated-quote";

function isBlank(char: string): boolean {
  return char === " " || char === "\t";
}

/** One literal command, not a shell interpreter. Only probes may use the optional stderr suffix. */
export function parseLiteralCommand(source: string): Result<LiteralCommand, LiteralCommandError> {
  if (/[\r\n\0]/.test(source)) {
    return err("unsupported");
  }
  let end = source.length;
  while (end > 0 && isBlank(source[end - 1]!)) {
    end--;
  }
  let stderr: LiteralCommand["stderr"] = "inherit";
  let program: string | undefined;
  const args: string[] = [];
  for (let pos = 0; pos < end; ) {
    if (isBlank(source[pos]!)) {
      pos++;
      continue;
    }
    if (program !== undefined && source[pos] === "2" && source[pos + 1] === ">") {
      const suffix = source.slice(pos, end);
      if (suffix === "2>&1") {
        stderr = "stdout";
      } else if (suffix === "2>/dev/null") {
        stderr = "discard";
      } else {
        return err("unsupported");
      }
      break;
    }
    const quote = source[pos]!;
    let word: string;
    if (quote === "'" || quote === '"') {
      const close = source.indexOf(quote, pos + 1);
      if (close < 0) {
        return err("unterminated-quote");
      }
      word = source.slice(pos + 1, close);
      if (quote === '"' && /[\\`$!]/.test(word)) {
        return err("unsupported");
      }
      pos = close + 1;
    } else {
      const start = pos;
      while (pos < end && /[A-Za-z0-9_./:+,=@%-]/.test(source[pos]!)) {
        pos++;
      }
      word = source.slice(start, pos);
    }
    // A quoted or bare word must stand alone; never accept a partially parsed prefix.
    if (pos < end && !isBlank(source[pos]!)) {
      return err("unsupported");
    }
    if (program === undefined) {
      program = word;
    } else {
      args.push(word);
    }
  }
  if (!program) {
    return err("empty");
  }
  return ok<LiteralCommand>({ words: [program, ...args], stderr });
}
