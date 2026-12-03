function isBase64Character(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) ||
    code === 43 || code === 47;
}

/**
 * True when `text` is standard base64 in whole four-character groups, with at most two `=` of padding at the
 * end. It reads each character once, so a camera-sized photo is checked as quickly as a small one; a regular
 * expression with a repeated group exhausts the call stack at a few megabytes in browsers.
 */
export function isPaddedBase64(text: string): boolean {
  if (text.length % 4 !== 0) return false;
  const end = text.endsWith('==') ? text.length - 2 : text.endsWith('=') ? text.length - 1 : text.length;
  for (let index = 0; index < end; index++) {
    if (!isBase64Character(text.charCodeAt(index))) return false;
  }
  return true;
}
