import type { Handle } from "mdast-util-from-markdown";
import type { Code, Construct, State, Token, Tokenizer } from "micromark-util-types";
import type {} from "remark-math"; // mdast math node declarations
import type { Processor } from "unified";

declare module "micromark-util-types" {
  interface TokenTypeMap {
    texMath: "texMath";
    texMathBlock: "texMathBlock";
    texMathChunk: "texMathChunk";
  }
}

const slash = 92, dollar = 36, backtick = 96;
const newline = (code: Code) => code !== null && code >= -5 && code <= -3;
const environment = /^(?:(?:align|alignat|equation|gather)\*?|aligned|alignedat|gathered|[bpBvV]?matrix|cases|CD)$/;

// Do not pair the first of two prices or shell variables with the start of
// the next one. Explicit \( ... \) remains available for ambiguous prose.
function singleDollarBody(value: string, next: Code) {
  if (!value.trim() || /^\s/.test(value) !== /\s$/.test(value)) return false;
  if (next === dollar || (next !== null && next >= 48 && next <= 57)) return false;
  if (/^\d[\d,.]*[，。；、：！？]|^\{[A-Za-z_]\w*\}[/:]|\]\(/.test(value)) return false;
  if (next !== null && /[A-Za-z_{]/.test(String.fromCharCode(next)) &&
      /^[A-Za-z_]\w*(?:[/:,].*)?$/.test(value)) return false;
  return true;
}

// Parse inside micromark, before escapes, emphasis and setext headings.
// Code, link destinations and container prefixes stay under Markdown's
// control. Only a matched pair creates a formula, including during streaming.
function tokenize(block: boolean): Tokenizer {
  return function (effects, ok, nok) {
    const type = block ? "texMathBlock" : "texMath";
    const context = this;
    let token: Token;
    let close = "";
    let multiline = false;
    let content = false;
    let name = "";
    let cursor = 0;
    let depth = 0;
    let match = "";
    return start;

    function start(code: Code) {
      token = effects.enter(type);
      effects.enter("texMathChunk");
      effects.consume(code);
      return code === dollar ? dollarOpen : slashOpen;
    }

    function dollarOpen(code: Code): State | undefined {
      if (code === dollar) {
        effects.consume(code);
        close = "$$";
        return body;
      }
      close = "$";
      return block ? nok(code) : body(code);
    }

    function slashOpen(code: Code) {
      if (code === 98) return begin(code);
      if (code !== 91 && (block || code !== 40)) return nok(code);
      close = code === 91 ? "\\]" : "\\)";
      effects.consume(code);
      return body;
    }

    function begin(code: Code): State | undefined {
      const prefix = "begin{";
      if (cursor < prefix.length) {
        if (code !== prefix.charCodeAt(cursor++)) return nok(code);
      } else if (code === 125 && environment.test(name)) {
        effects.consume(code);
        close = "\\end{" + name + "}";
        return body;
      } else if (code !== null && name.length < 12 && /[a-zA-Z*]/.test(String.fromCharCode(code))) {
        name += String.fromCharCode(code);
      } else return nok(code);
      effects.consume(code);
      return begin;
    }

    function body(code: Code): State | undefined {
      if (code === null || code === backtick) return nok(code);
      if (newline(code)) {
        // Micromark joins container chunks using one leaf per line break.
        multiline = true;
        effects.consume(code);
        effects.exit("texMathChunk");
        effects.enter("texMathChunk");
        return body;
      }
      effects.consume(code);
      if (code === close.charCodeAt(0)) {
        match = close;
        cursor = 1;
        return cursor === close.length ? finish : closing;
      }
      if (code === slash) return escape;
      if (code > 32) content = true;
      return body;
    }

    function escape(code: Code): State | undefined {
      if (code === null || code < 0) return body(code);
      effects.consume(code);
      content = true;
      return body;
    }

    function closing(code: Code): State | undefined {
      if (name && cursor === 1 && code === 98) match = "\\begin{" + name + "}";
      if (code !== match.charCodeAt(cursor)) {
        // A second opener starts a new expression. A doubled backslash
        // (including a matrix row followed by [2pt]) is a TeX escape.
        if (cursor === 1 && close[0] === "\\") {
          if (code === 40 || code === 91) return nok(code);
          return escape(code);
        }
        return body(code);
      }
      effects.consume(code);
      if (++cursor < match.length) return closing;
      if (match !== close) depth++;
      else if (depth) depth--;
      else return finish;
      content = true;
      return body;
    }

    function finish(code: Code): State | undefined {
      if (!content || (block && !multiline)) return nok(code);
      effects.exit("texMathChunk");
      effects.exit(type);
      if (close === "$" && !singleDollarBody(context.sliceSerialize(token).slice(1, -1), code)) return nok(code);
      if (close === "\\]" && !multiline && /^\\\[[A-Z]{2,}\\\]$/.test(context.sliceSerialize(token))) return nok(code);
      return block ? afterClose(code) : ok(code);
    }

    function afterClose(code: Code): State | undefined {
      if (code === null || newline(code)) return ok(code);
      if (code !== 32 && code >= 0 && !"。，；：！？、.,;:!?".includes(String.fromCharCode(code))) return nok(code);
      effects.enter("data");
      effects.consume(code);
      effects.exit("data");
      return afterClose;
    }
  };
}

const enter: Handle = function (token) {
  const raw = this.sliceSerialize(token);
  const size = raw.startsWith("\\begin{") ? 0 : raw.startsWith("$$") || raw.startsWith("\\") ? 2 : 1;
  const value = size ? raw.slice(size, -size).trim() : raw;
  const inline = size === 1 || raw.startsWith("\\(");
  this.enter({
    type: token.type === "texMathBlock" ? "math" : "inlineMath", value,
    data: {
      hName: "code",
      hProperties: { className: ["language-math", inline ? "math-inline" : "math-display"] },
      hChildren: [{ type: "text", value }],
    },
  }, token);
};

export function remarkAgentaMath(this: Processor) {
  const data = this.data();
  const flow: Construct = { name: "texMathBlock", concrete: true, tokenize: tokenize(true) };
  const text: Construct = {
    name: "texMath",
    tokenize: tokenize(false),
    // An incomplete $$x$ must not restart as $x$ on the second dollar.
    previous(code) {
      return code !== dollar || this.events.at(-1)?.[1].type === "characterEscape" ||
        this.events.at(-1)?.[1].type === "texMath";
    },
  };
  (data.micromarkExtensions ??= []).push({
    flow: { [slash]: flow, [dollar]: flow },
    text: { [slash]: { tokenize: text.tokenize }, [dollar]: text },
  });
  (data.fromMarkdownExtensions ??= []).push({
    enter: { texMath: enter, texMathBlock: enter },
    exit: { texMath(token) { this.exit(token); }, texMathBlock(token) { this.exit(token); } },
  });
}
