import {asciiAlphanumeric, markdownLineEnding, markdownLineEndingOrSpace} from 'micromark-util-character';
import {codes} from 'micromark-util-symbol';
import type {Code, State, Tokenizer} from 'micromark-util-types';
import type {Plugin} from 'unified';

declare module 'micromark-util-types' {
  interface Token { pendingMath?: boolean }
  interface TokenTypeMap {
    conversationMath: 'conversationMath'
    mathLine: 'mathLine'
  }
}

// Recognize TeX before CommonMark consumes backslash escapes or parses subscripts
// as emphasis. Failed attempts leave the original Markdown offsets intact.
// Display delimiters at the start of a line must take precedence over block
// constructs (headings, lists, tables). Embedded formulas use the text grammar.
function mathTokenizer(flow: boolean, streaming = false): Tokenizer {
  return function (effects, ok, nok) {
    const interrupt = this.interrupt;
    let close: Code = codes.dollarSign;
    let display = false;
    let length = 0;
    let whitespace = true;
    return start;

    function start(code: Code) {
      effects.enter('conversationMath');
      effects.enter('mathLine');
      effects.consume(code);
      return code === codes.backslash ? bracket : dollars;
    }
    function bracket(code: Code) {
      if (code !== codes.leftParenthesis && code !== codes.leftSquareBracket) return nok(code);
      display = code === codes.leftSquareBracket;
      if (flow && !display) return nok(code);
      close = display ? codes.rightSquareBracket : codes.rightParenthesis;
      effects.consume(code);
      return interrupt ? ok : body;
    }
    function dollars(code: Code) {
      if (markdownLineEndingOrSpace(code)) return nok(code);
      display = code === codes.dollarSign;
      if (!display) return flow ? nok(code) : body(code);
      effects.consume(code);
      return interrupt ? ok : body;
    }
    function body(code: Code): ReturnType<State> {
      if (length > 8192 || (!display && markdownLineEnding(code))) return nok(code);
      if (code === null) return pending(code);
      // Micromark needs a separate token for every physical line break.
      if (markdownLineEnding(code)) {
        effects.consume(code);
        effects.exit('mathLine');
        effects.enter('mathLine');
        length++;
        return body;
      }
      if (code === codes.backslash) {
        effects.consume(code);
        return escaped;
      }
      if (close === codes.dollarSign && code === codes.dollarSign) {
        if (!length || (!display && whitespace)) return nok(code);
        effects.consume(code);
        return display ? secondDollar : finish;
      }
      whitespace = markdownLineEndingOrSpace(code);
      length++;
      effects.consume(code);
      return body;
    }
    function escaped(code: Code): ReturnType<State> {
      if (code === null || markdownLineEnding(code)) return body(code);
      effects.consume(code);
      if (close !== codes.dollarSign && code === close) return finish;
      length += 2;
      whitespace = false;
      return body;
    }
    // Keep the unfinished tail out of the stream's frozen Markdown blocks.
    // At settlement unmatched delimiters fall back to normal Markdown.
    function pending(code: Code) {
      if (!streaming) return nok(code);
      effects.exit('mathLine');
      effects.exit('conversationMath').pendingMath = true;
      return ok(code);
    }
    function secondDollar(code: Code) {
      if (code === null) return pending(code);
      if (code !== codes.dollarSign) return nok(code);
      effects.consume(code);
      return finish;
    }
    function finish(code: Code) {
      if (!length) return nok(code);
      // A dollar starting another price or shell expansion is not a closing delimiter.
      // Backtrack so Markdown can still parse the text between the two dollars.
      if (close === codes.dollarSign && !display && (asciiAlphanumeric(code)
        || code === codes.underscore || code === codes.leftCurlyBrace || code === codes.leftParenthesis)) {
        return nok(code);
      }
      if (flow && code !== null && !markdownLineEnding(code)) {
        if (!markdownLineEndingOrSpace(code)) return nok(code);
        effects.consume(code);
        return finish;
      }
      effects.exit('mathLine');
      effects.exit('conversationMath');
      return ok(code);
    }
  };
}

const text = {tokenize: mathTokenizer(false)};

export const conversationMath: Plugin<[{streaming?: boolean}?]> = function ({streaming = false} = {}) {
  const flow = {tokenize: mathTokenizer(true, streaming), concrete: true};
  const data = this.data();
  (data.micromarkExtensions ??= []).push({
    flow: {[codes.dollarSign]: flow, [codes.backslash]: flow},
    text: {[codes.dollarSign]: text, [codes.backslash]: text},
  });
  (data.fromMarkdownExtensions ??= []).push({
    enter: {
      conversationMath(token) {
        const value = this.sliceSerialize(token).trimEnd();
        this.enter({
          type: 'inlineCode', value,
          data: {
            hName: 'span', hProperties: {className: [token.pendingMath ? 'conversation-math-pending' : 'conversation-math']},
            hChildren: [{type: 'text', value}],
          },
        }, token);
      },
    },
    exit: {conversationMath(token) { this.exit(token); }},
  });
};
