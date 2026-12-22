/** Splits rows into groups that fit D1's bound-parameter limit. */
export function chunks<T>(rows: T[], size = 6) {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

// Ids per `inArray` statement: D1 binds 100 parameters at most, and the
// statement's other filters and set values need a few of them.
export const IDS_PER_STATEMENT = 90;
