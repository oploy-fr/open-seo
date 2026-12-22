/** Splits rows into groups that fit D1's bound-parameter limit. */
export function chunks<T>(rows: T[], size = 6) {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}
