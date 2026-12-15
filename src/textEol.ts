export type Eol = "\n" | "\r\n";

export function detectEol(text: string): Eol {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/\n/g) ?? []).length - crlf;
  return crlf > 0 && crlf >= lf ? "\r\n" : "\n";
}

export const hasMixedEol = (text: string): boolean => {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  return crlf > 0 && (text.match(/\n/g) ?? []).length > crlf;
};

export const toDisplay = (text: string): string => text.replace(/\r\n/g, "\n");

export const toDisk = (text: string, eol: Eol): string => (eol === "\r\n" ? text.replace(/\r?\n/g, "\r\n") : text);
