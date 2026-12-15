export const fold = (s: string): string => s.toLowerCase().replace(/ё/g, "е");

export function matchesQuery(fields: readonly string[], query: string): boolean {
  const tokens = fold(query).split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;
  const hay = fields.map(fold);
  return tokens.every((tok) => hay.some((h) => h.includes(tok)));
}
