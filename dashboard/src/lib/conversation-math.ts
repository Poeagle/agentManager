import {asciiDigit, markdownLineEnding, markdownLineEndingOrSpace} from 'micromark-util-character';
import {codes} from 'micromark-util-symbol';
import type {Code, State, Tokenizer} from 'micromark-util-types';
import type {Plugin} from 'unified';

declare module 'micromark-util-types' {
  interface TokenTypeMap {
    conversationMath: 'conversationMath'
    mathLine: 'mathLine'
  }
}

// Recognize TeX before CommonMark consumes backslash escapes or parses subscripts
// as emphasis. Failed attempts leave the original Markdown offsets intact.
const tokenize: Tokenizer = function (effects, ok, nok) {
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
    close = display ? codes.rightSquareBracket : codes.rightParenthesis;
    effects.consume(code);
    return body;
  }
  function dollars(code: Code) {
    if (markdownLineEndingOrSpace(code)) return nok(code);
    display = code === codes.dollarSign;
    if (!display) return body(code);
    effects.consume(code);
    return body;
  }
  function body(code: Code): ReturnType<State> {
    if (code === null || length > 8192 || (!display && markdownLineEnding(code))) return nok(code);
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
  function secondDollar(code: Code) {
    if (code !== codes.dollarSign) return nok(code);
    effects.consume(code);
    return finish;
  }
  function finish(code: Code) {
    if (!length || (close === codes.dollarSign && !display && asciiDigit(code))) return nok(code);
    effects.exit('mathLine');
    effects.exit('conversationMath');
    return ok(code);
  }
};

export const conversationMath: Plugin = function () {
  const data = this.data();
  (data.micromarkExtensions ??= []).push({text: {[codes.dollarSign]: {tokenize}, [codes.backslash]: {tokenize}}});
  (data.fromMarkdownExtensions ??= []).push({
    enter: {
      conversationMath(token) {
        const value = this.sliceSerialize(token);
        this.enter({
          type: 'inlineCode', value,
          data: {
            hName: 'span', hProperties: {className: ['conversation-math']},
            hChildren: [{type: 'text', value}],
          },
        }, token);
      },
    },
    exit: {conversationMath(token) { this.exit(token); }},
  });
};
