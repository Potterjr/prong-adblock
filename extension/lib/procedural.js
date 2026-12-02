// Procedural element hiding: selectors with operators CSS cannot express, e.g.
//   div.card:has-text(Sponsored)          (uBlock Origin)
//   div.post:-abp-has(span:-abp-contains(โฆษณา))   (Adblock Plus)
//   span.label:has-text(/^ad$/i):upward(2)
//   //*[@id="x"] via :xpath(...)
//
// A classic script on purpose: it is loaded as a content script (before content.js),
// by the options page through <script>, and imported by Node unit tests. It defines
// globalThis.ProngProcedural = { compile, select }.
(() => {
  const OPERATORS = new Set([
    'has-text', '-abp-contains', 'contains', '-abp-has', 'has', 'if', 'not', 'if-not', 'upward',
    'nth-ancestor', 'xpath', 'matches-css', 'matches-css-before', 'matches-css-after',
    'min-text-length', 'remove',
  ]);
  const PROCEDURAL = /:(has-text|-abp-contains|contains|-abp-has|upward|nth-ancestor|xpath|matches-css(?:-before|-after)?|min-text-length|remove|if|if-not)\(/;

  /** Index of the ")" closing the "(" at `open`, skipping quotes, brackets and escapes. */
  function closingParen(text, open) {
    let depth = 0;
    let quote = null;
    for (let i = open; i < text.length; i++) {
      const c = text[i];
      if (c === '\\') i++;
      else if (quote) {
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'") quote = c;
      else if (c === '(' || c === '[') depth++;
      else if (c === ')' || c === ']') {
        depth--;
        if (depth === 0) return c === ')' ? i : -1;
      }
    }
    return -1;
  }

  /** "/text/flags" → RegExp, anything else → case-sensitive substring test. */
  function textMatcher(arg) {
    const regex = /^\/(.+)\/([imsu]*)$/.exec(arg);
    if (regex) {
      const re = new RegExp(regex[1], regex[2]);
      return (text) => re.test(text);
    }
    const needle = arg.replace(/^(["'])(.*)\1$/, '$2');
    return (text) => text.includes(needle);
  }

  /**
   * Splits a selector into tasks: CSS segments and operators, left to right.
   * Throws on unknown operators or unbalanced parentheses.
   */
  function compile(selector) {
    const tasks = [];
    let action = 'hide';
    let css = '';
    let quote = null;
    let bracket = 0;
    for (let i = 0; i < selector.length; i++) {
      const c = selector[i];
      if (c === '\\') {
        css += c + (selector[i + 1] ?? '');
        i++;
        continue;
      }
      if (quote) {
        if (c === quote) quote = null;
        css += c;
        continue;
      }
      if (c === '"' || c === "'") quote = c;
      else if (c === '[') bracket++;
      else if (c === ']') bracket--;
      const op = c === ':' && bracket === 0 ? /^:([-\w]+)\(/.exec(selector.slice(i)) : null;
      // :has() / :not() stay native CSS unless their argument is procedural.
      if (op && OPERATORS.has(op[1])) {
        const open = i + op[0].length - 1;
        const close = closingParen(selector, open);
        if (close === -1) throw new SyntaxError(`unbalanced ${op[1]}()`);
        const arg = selector.slice(open + 1, close).trim();
        const native = (op[1] === 'has' || op[1] === 'not') && !PROCEDURAL.test(arg);
        if (!native) {
          if (css.trim()) tasks.push({ type: 'css', value: css });
          css = '';
          if (op[1] === 'remove') {
            if (close !== selector.length - 1) throw new SyntaxError(':remove() must come last');
            action = 'remove';
          } else {
            tasks.push(operator(op[1], arg));
          }
          i = close;
          continue;
        }
      }
      css += c;
    }
    if (quote || bracket) throw new SyntaxError('unbalanced selector');
    if (css.trim()) tasks.push({ type: 'css', value: css });
    if (!tasks.length) throw new SyntaxError('empty selector');
    return { tasks, action };
  }

  function operator(name, arg) {
    switch (name) {
      case 'has-text':
      case '-abp-contains':
      case 'contains':
        return { type: 'text', test: textMatcher(arg) };
      case '-abp-has':
      case 'has':
      case 'if':
        return { type: 'has', inner: compile(arg) };
      case 'not':
      case 'if-not':
        return { type: 'not', inner: compile(arg) };
      case 'upward':
      case 'nth-ancestor': {
        if (/^\d+$/.test(arg)) {
          const n = Number(arg);
          if (n >= 1 && n < 256) return { type: 'upward', steps: n };
          throw new SyntaxError(`bad ${name}(${arg})`);
        }
        if (name === 'nth-ancestor' || !arg) throw new SyntaxError(`bad ${name}(${arg})`);
        return { type: 'upward', selector: arg };
      }
      case 'xpath':
        return { type: 'xpath', expression: arg };
      case 'matches-css':
      case 'matches-css-before':
      case 'matches-css-after': {
        const colon = arg.indexOf(':');
        if (colon === -1) throw new SyntaxError(`bad ${name}(${arg})`);
        return {
          type: 'css-value',
          pseudo: name === 'matches-css' ? null : `::${name.slice(12)}`,
          property: arg.slice(0, colon).trim(),
          test: textMatcher(arg.slice(colon + 1).trim()),
        };
      }
      case 'min-text-length': {
        const n = Number(arg);
        if (!Number.isInteger(n) || n < 0) throw new SyntaxError(`bad min-text-length(${arg})`);
        return { type: 'min-text', length: n };
      }
      default:
        throw new SyntaxError(`unsupported :${name}()`);
    }
  }

  // ---------------------------------------------------------------------------
  // Evaluation

  const isElement = (node) => node && node.nodeType === 1;

  /** Applies a CSS segment that follows an operator ("> .x", " .x", "+ .x", ".x"). */
  function cssFrom(elements, segment) {
    const trimmed = segment.trim();
    const combinator = /^[>+~]/.test(trimmed) ? trimmed[0] : /^\s/.test(segment) ? ' ' : null;
    if (!combinator) return elements.filter((e) => e.matches(trimmed));
    const out = [];
    for (const element of elements) {
      if (combinator === '+' || combinator === '~') {
        const parent = element.parentElement;
        if (!parent) continue;
        const index = [...parent.children].indexOf(element) + 1;
        out.push(...parent.querySelectorAll(`:scope > :nth-child(${index}) ${trimmed}`));
      } else {
        out.push(...element.querySelectorAll(`:scope ${trimmed}`));
      }
    }
    return out;
  }

  /**
   * Runs compiled tasks. Without `start`, the first CSS segment selects from `root`
   * (document, or an element for :has()); with `start`, it filters those elements.
   */
  function xpathFrom(contexts, expression) {
    const out = [];
    for (const context of contexts) {
      const doc = context.ownerDocument ?? context;
      const result = doc.evaluate(expression, context, null, 7 /* ORDERED_NODE_SNAPSHOT_TYPE */, null);
      for (let i = 0; i < result.snapshotLength; i++) {
        if (isElement(result.snapshotItem(i))) out.push(result.snapshotItem(i));
      }
    }
    return out;
  }

  function run(compiled, root, start = null) {
    let elements = start;
    for (const task of compiled.tasks) {
      if (task.type === 'css') {
        elements =
          elements === null
            ? [...root.querySelectorAll(root.nodeType === 1 ? `:scope ${task.value.trim()}` : task.value)]
            : cssFrom(elements, task.value);
        continue;
      }
      if (task.type === 'xpath') {
        elements = xpathFrom(elements ?? [root], task.expression);
        continue;
      }
      if (elements === null) elements = [...root.querySelectorAll(root.nodeType === 1 ? ':scope *' : '*')];
      switch (task.type) {
        case 'text':
          elements = elements.filter((e) => task.test(e.textContent ?? ''));
          break;
        case 'has':
          elements = elements.filter((e) => run(task.inner, e).length > 0);
          break;
        case 'not':
          elements = elements.filter((e) => run(task.inner, e.ownerDocument, [e]).length === 0);
          break;
        case 'upward':
          elements = elements
            .map((e) => {
              if (task.selector) return e.parentElement?.closest(task.selector) ?? null;
              let node = e;
              for (let i = 0; i < task.steps && node; i++) node = node.parentElement;
              return node;
            })
            .filter(isElement);
          break;
        case 'css-value':
          elements = elements.filter((e) => task.test(getComputedStyle(e, task.pseudo).getPropertyValue(task.property)));
          break;
        case 'min-text':
          elements = elements.filter((e) => (e.textContent ?? '').length >= task.length);
          break;
      }
    }
    return [...new Set(elements ?? [])];
  }

  /** Elements in `root` (a document) matched by a compiled procedural selector. */
  function select(compiled, root) {
    return run(compiled, root);
  }

  globalThis.ProngProcedural = { compile, select };
})();
