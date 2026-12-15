import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const REGEX_PRECEDING_KEYWORDS = new Set([
  'await',
  'case',
  'default',
  'delete',
  'do',
  'else',
  'export',
  'in',
  'instanceof',
  'new',
  'of',
  'return',
  'throw',
  'typeof',
  'void',
  'yield',
]);

const REGEX_PRECEDING_PUNCT = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '?',
  '!',
  '&',
  '|',
  '^',
  '~',
  '+',
  '-',
  '*',
  '/',
  '%',
  '=',
  '<',
  '>',
]);

function isIdentStart(c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c === '$';
}

function isIdentPart(c) {
  return isIdentStart(c) || (c >= '0' && c <= '9');
}

function isDigit(c) {
  return c >= '0' && c <= '9';
}

function lineNumberAt(source, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (source[i] === '\n') line += 1;
  return line;
}

export function findJsComments(source) {
  const comments = [];
  const templates = [];
  let i = 0;
  let canStartRegex = true;

  if (source.startsWith('#!')) {
    const nl = source.indexOf('\n');
    i = nl === -1 ? source.length : nl + 1;
  }

  while (i < source.length) {
    const c = source[i];
    const inTemplateText = templates.length > 0 && templates[templates.length - 1] === -1;

    if (inTemplateText) {
      if (c === '\\') {
        i += 2;
      } else if (c === '`') {
        templates.pop();
        canStartRegex = false;
        i += 1;
      } else if (c === '$' && source[i + 1] === '{') {
        templates[templates.length - 1] = 0;
        canStartRegex = true;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '\f' || c === '\v') {
      i += 1;
      continue;
    }

    if (c === '/' && source[i + 1] === '/') {
      const stop = source.indexOf('\n', i);
      const end = stop === -1 ? source.length : stop;
      comments.push({ start: i, end, line: lineNumberAt(source, i), text: source.slice(i, end) });
      i = end;
      continue;
    }

    if (c === '/' && source[i + 1] === '*') {
      const stop = source.indexOf('*/', i + 2);
      const end = stop === -1 ? source.length : stop + 2;
      comments.push({ start: i, end, line: lineNumberAt(source, i), text: source.slice(i, end) });
      i = end;
      continue;
    }

    if (c === '/' && canStartRegex) {
      let k = i + 1;
      let inClass = false;
      while (k < source.length && source[k] !== '\n') {
        if (source[k] === '\\') {
          k += 2;
          continue;
        }
        if (source[k] === '[') inClass = true;
        else if (source[k] === ']') inClass = false;
        else if (source[k] === '/' && !inClass) {
          k += 1;
          while (k < source.length && /[a-z]/i.test(source[k])) k += 1;
          break;
        }
        k += 1;
      }
      canStartRegex = false;
      i = k;
      continue;
    }

    if (c === "'" || c === '"') {
      let k = i + 1;
      while (k < source.length && source[k] !== c && source[k] !== '\n') {
        k += source[k] === '\\' ? 2 : 1;
      }
      canStartRegex = false;
      i = k + 1;
      continue;
    }

    if (c === '`') {
      templates.push(-1);
      i += 1;
      continue;
    }

    if (isIdentStart(c)) {
      let k = i + 1;
      while (k < source.length && isIdentPart(source[k])) k += 1;
      const word = source.slice(i, k);
      canStartRegex = REGEX_PRECEDING_KEYWORDS.has(word);
      i = k;
      continue;
    }

    if (isDigit(c)) {
      let k = i + 1;
      while (k < source.length && (isIdentPart(source[k]) || source[k] === '.')) k += 1;
      canStartRegex = false;
      i = k;
      continue;
    }

    if (templates.length > 0) {
      const top = templates.length - 1;
      if (c === '{') templates[top] += 1;
      else if (c === '}') {
        if (templates[top] === 0) {
          templates[top] = -1;
          i += 1;
          continue;
        }
        templates[top] -= 1;
      }
    }

    if ((c === '+' && source[i + 1] === '+') || (c === '-' && source[i + 1] === '-')) {
      i += 2;
      continue;
    }

    if (c === '=' && source[i + 1] === '>') {
      canStartRegex = true;
      i += 2;
      continue;
    }

    canStartRegex = REGEX_PRECEDING_PUNCT.has(c);
    i += 1;
  }

  return comments;
}

export function findCssComments(source) {
  const comments = [];
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    if (c === "'" || c === '"') {
      let k = i + 1;
      while (k < source.length && source[k] !== c) k += source[k] === '\\' ? 2 : 1;
      i = k + 1;
      continue;
    }
    if (c === '/' && source[i + 1] === '*') {
      const stop = source.indexOf('*/', i + 2);
      const end = stop === -1 ? source.length : stop + 2;
      comments.push({ start: i, end, line: lineNumberAt(source, i), text: source.slice(i, end) });
      i = end;
      continue;
    }
    i += 1;
  }
  return comments;
}

export function findHtmlComments(source) {
  const comments = [];
  let i = 0;
  while (i < source.length) {
    const start = source.indexOf('<!--', i);
    if (start === -1) break;
    const stop = source.indexOf('-->', start + 4);
    const end = stop === -1 ? source.length : stop + 3;
    comments.push({ start, end, line: lineNumberAt(source, start), text: source.slice(start, end) });
    i = end;
  }
  return comments;
}

export function blankComments(source) {
  const out = source.split('');
  const blank = (from, to) => {
    for (let k = from; k < to; k += 1) if (out[k] !== '\n') out[k] = ' ';
  };
  const templates = [];
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    const inText = templates.length > 0 && templates[templates.length - 1] === -1;
    if (inText) {
      if (c === '\\') {
        blank(i, i + 2);
        i += 2;
      } else if (c === '`') {
        templates.pop();
        i += 1;
      } else if (c === '$' && source[i + 1] === '{') {
        templates[templates.length - 1] = 0;
        i += 2;
      } else {
        blank(i, i + 1);
        i += 1;
      }
      continue;
    }
    if (c === '/' && source[i + 1] === '/') {
      const stop = source.indexOf('\n', i);
      const to = stop === -1 ? source.length : stop;
      blank(i, to);
      i = to;
    } else if (c === '/' && source[i + 1] === '*') {
      const stop = source.indexOf('*/', i + 2);
      const to = stop === -1 ? source.length : stop + 2;
      blank(i, to);
      i = to;
    } else if (c === "'" || c === '"') {
      let k = i + 1;
      while (k < source.length && source[k] !== c && source[k] !== '\n') k += source[k] === '\\' ? 2 : 1;
      i = k + 1;
    } else if (c === '`') {
      templates.push(-1);
      i += 1;
    } else {
      if (templates.length > 0) {
        const top = templates.length - 1;
        if (c === '{') templates[top] += 1;
        else if (c === '}') templates[top] = templates[top] === 0 ? -1 : templates[top] - 1;
      }
      i += 1;
    }
  }
  return out.join('');
}

export function walkTs(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walkTs(full));
    else if (full.endsWith('.ts')) out.push(full);
  }
  return out;
}
