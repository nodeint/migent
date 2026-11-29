const MAX_TITLE_CHARACTERS = 80;
const QUOTE_PAIRS: readonly (readonly [string, string])[] = [
  ['"', '"'], ["'", "'"], ['`', '`'], ['\u201C', '\u201D'], ['\u2018', '\u2019'],
];

function stripQuotes(text: string): string {
  const pair = QUOTE_PAIRS.find(
    ([open, close]) => text.length > open.length && text.startsWith(open) && text.endsWith(close),
  );
  return pair === undefined ? text : text.slice(1, -1);
}

function cutAtWord(text: string): string {
  if (text.length <= MAX_TITLE_CHARACTERS) return text;
  const space = text.lastIndexOf(' ', MAX_TITLE_CHARACTERS);
  return text.slice(0, space > 0 ? space : MAX_TITLE_CHARACTERS);
}

/** Pure: reduces agent output to one title line of at most 80 characters. May return an empty string. */
export function cleanTitle(output: string): string {
  const firstLine = output.split(/\r\n|\r|\n/u).find((line) => line.trim() !== '') ?? '';
  const unprefixed = firstLine.trim().replace(/^title:\s*/iu, '').replace(/^#+/u, '').trim();
  const collapsed = stripQuotes(unprefixed).replace(/\s+/gu, ' ').trim();
  return cutAtWord(collapsed).trim();
}
