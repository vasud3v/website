/**
 * Escape PostgREST/Postgres LIKE metacharacters so a user-supplied string is
 * matched literally by `.ilike()`.
 *
 * Postgres uses backslash as the default LIKE escape character, and PostgREST
 * additionally treats `*` as an alias for `%`. Without escaping, a username
 * like `ab%cd` or `a_b` becomes a wildcard pattern and can match an unrelated
 * performer in the archive / DVR-fleet lookups.
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_*]/g, (ch) => `\\${ch}`);
}
