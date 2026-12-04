// database_health: what PostgreSQL's own statistics and catalogs say about this database.
//
// Only the fixed SQL below runs; the tool takes no input, so nothing from the caller reaches
// it. Each part runs through the same read-only transaction as query (lib/db.js runReadOnly:
// READ ONLY, the statement and lock time limits, ROLLBACK, DISCARD ALL), and:
//
//   - lists only tables this login can read (has_any_column_privilege), as list_tables does;
//   - returns at most HEALTH_TOP rows per list, and never more than --max-rows;
//   - lists from pg_stat_statements only the statements whose values PostgreSQL replaces with
//     placeholders (statementsSql), and shows their text without comments, with any value
//     still in it as $?, cut to QUERY_TEXT_CHARS (lib/sql.js statementForDisplay); the text
//     is cut to QUERY_FETCH_CHARS in the database first, so a huge text never leaves it;
//   - shares one time limit across the whole tool: each part gets what is left of it, and a
//     part that would start after it is not run;
//   - keeps each part on its own: a part this login may not read, or one that is stopped,
//     says so in its place and the others still answer. A lost connection fails the call,
//     as it does for query.
//
// No pg here, so the unit tests import it anywhere.

import { isConnectionError } from './format.js';
import { statementForDisplay } from './sql.js';

export const HEALTH_TOP = 10;
export const QUERY_TEXT_CHARS = 500;
export const QUERY_FETCH_CHARS = 2000;

// The schemas lib/db.js leaves out too (n is pg_namespace).
const NOT_SYSTEM = "n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp\\_%'";

// $1 is the row limit in every list.
export const HEALTH_SQL = {
  cache: `
    SELECT stats_reset AS statistics_since,
           CASE WHEN blks_hit + blks_read > 0 THEN round(blks_hit * 100.0 / (blks_hit + blks_read), 2)::float8 END AS cache_hit_percent
      FROM pg_stat_database WHERE datname = current_database()`,

  // Sizes are measured in the inner query for every readable table, and the extra sizes only
  // for the rows kept. A table dropped meanwhile measures NULL and sorts last.
  largestTables: `
    SELECT t.schema, t.name, pg_size_pretty(t.bytes) AS total_size,
           pg_size_pretty(pg_relation_size(t.oid)) AS table_size, pg_size_pretty(pg_indexes_size(t.oid)) AS indexes_size,
           t.estimated_rows
      FROM (SELECT c.oid, n.nspname AS schema, c.relname AS name, pg_total_relation_size(c.oid) AS bytes,
                   CASE WHEN c.reltuples >= 0 THEN c.reltuples::bigint END AS estimated_rows
              FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relkind IN ('r', 'm') AND ${NOT_SYSTEM} AND has_any_column_privilege(c.oid, 'SELECT')
             ORDER BY 4 DESC NULLS LAST, 2, 3
             LIMIT $1) t
     ORDER BY t.bytes DESC NULLS LAST, t.schema, t.name`,

  largestIndexes: `
    SELECT z.schema, z."table", z.name, pg_size_pretty(z.bytes) AS size
      FROM (SELECT n.nspname AS schema, t.relname AS "table", i.relname AS name, pg_relation_size(i.oid) AS bytes
              FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid
              JOIN pg_class t ON t.oid = x.indrelid JOIN pg_namespace n ON n.oid = t.relnamespace
             WHERE i.relkind = 'i' AND ${NOT_SYSTEM} AND has_any_column_privilege(t.oid, 'SELECT')
             ORDER BY 4 DESC NULLS LAST, 1, 2, 3
             LIMIT $1) z
     ORDER BY z.bytes DESC NULLS LAST, z.schema, z."table", z.name`,

  // No scans since the statistics were reset. An index behind a primary key, a unique or an
  // exclusion constraint is left out: it enforces a rule even if no query reads it.
  unusedIndexes: `
    SELECT z.schema, z."table", z.name, pg_size_pretty(z.bytes) AS size
      FROM (SELECT s.schemaname AS schema, s.relname AS "table", s.indexrelname AS name, pg_relation_size(s.indexrelid) AS bytes
              FROM pg_stat_user_indexes s JOIN pg_index x ON x.indexrelid = s.indexrelid
             WHERE s.idx_scan = 0 AND NOT x.indisprimary AND NOT x.indisunique AND NOT x.indisexclusion
               AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = s.indexrelid)
               AND s.schemaname NOT LIKE 'pg\\_temp\\_%' AND has_any_column_privilege(s.relid, 'SELECT')
             ORDER BY 4 DESC NULLS LAST, 1, 2, 3
             LIMIT $1) z
     ORDER BY z.bytes DESC NULLS LAST, z.schema, z."table", z.name`,

  deadRows: `
    SELECT s.schemaname AS schema, s.relname AS name, s.n_dead_tup AS dead_rows, s.n_live_tup AS live_rows,
           greatest(s.last_vacuum, s.last_autovacuum) AS last_vacuum
      FROM pg_stat_user_tables s
     WHERE s.n_dead_tup > 0 AND s.schemaname NOT LIKE 'pg\\_temp\\_%' AND has_any_column_privilege(s.relid, 'SELECT')
     ORDER BY s.n_dead_tup DESC, s.schemaname, s.relname
     LIMIT $1`,

  statementsInstalled: `
    SELECT n.nspname AS schema, e.extversion AS version
      FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
     WHERE e.extname = 'pg_stat_statements'`,
};

const quoteIdent = (s) => `"${String(s).replace(/"/g, '""')}"`;

// Which recorded statements may be listed. PostgreSQL replaces the values of a planned
// statement with $1, $2 ... and records every other kind (ALTER ROLE ... PASSWORD, COPY,
// CREATE ..., EXPLAIN, DECLARE) as typed, values included. So a statement is listed only when
// its first word, after white space and comments, is one that starts a planned statement,
// and it is not a SELECT ... INTO (which creates a table and is recorded as typed, checked on
// PostgreSQL 14). Read in the database, on the first $2 characters:
//   - the pattern skips white space, -- comments ended by a newline and /* */ comments with no
//     /* inside; a nested comment, a comment longer than the text read, a text starting with
//     ( and PostgreSQL's <insufficient privilege> all give no word, so they are left out;
//   - a SELECT or WITH that contains the word INTO anywhere is left out, so WITH ... INSERT
//     INTO is left out with SELECT ... INTO: the safe side of a check that cannot tell them
//     apart by text.
// These rules have read statements the same way since PostgreSQL 9.2 (MERGE from 15).
export const STATEMENT_KIND = String.raw`^(?:\s|--[^\n\r]*[\n\r]|/\*(?:[^*/]|\*(?!/)|/(?!\*))*\*/)*([A-Za-z]+)`;
export const LISTED_KINDS = ['select', 'with', 'insert', 'update', 'delete', 'merge', 'values', 'table'];
export function listedStatement(text) {
  const kind = `lower(substring(left(${text}, $2) from '${STATEMENT_KIND}'))`;
  return `${kind} IN (${LISTED_KINDS.map((k) => `'${k}'`).join(', ')})
       AND NOT (${kind} IN ('select', 'with') AND ${text} ~* '\\minto\\M')`;
}

// The slowest such statements in this database, by total time. The extension's schema comes
// from the catalog and is quoted as a name; the column names are one of two fixed pairs
// (before version 1.8, PostgreSQL 12 and earlier, they were total_time and mean_time). $2
// cuts the text in the database.
export function statementsSql(schema, version) {
  const [major, minor] = String(version || '').split('.').map(Number);
  const old = major === 1 && minor < 8;
  const total = old ? 'total_time' : 'total_exec_time';
  const mean = old ? 'mean_time' : 'mean_exec_time';
  return `
    SELECT s.calls, round(s.${total}::numeric, 1)::float8 AS total_ms, round(s.${mean}::numeric, 2)::float8 AS mean_ms,
           s.rows, left(s.query, $2) AS query_text, length(s.query) AS query_chars
      FROM ${quoteIdent(schema)}.pg_stat_statements s
     WHERE s.dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
       AND ${listedStatement('s.query')}
     ORDER BY s.${total} DESC NULLS LAST
     LIMIT $1`;
}

export const NOT_INSTALLED = 'Not available: pg_stat_statements is not installed in this database. To enable it, add pg_stat_statements to shared_preload_libraries, restart PostgreSQL, then run CREATE EXTENSION pg_stat_statements as an administrator.';

// What a part that failed says in its place. The database's own words, cut short.
function unavailable(e, secs) {
  const code = typeof e.code === 'string' ? e.code : '';
  if (code === '57014') return `Not available: stopped at the ${secs}-second time limit.`;
  if (code === '55P03') return 'Not available: another session holds a lock it needs. Try again shortly.';
  const said = `ERROR ${code}: ${String(e.message || 'refused').slice(0, 300)}`;
  return code === '42501' ? `Not available to this login (${said}).` : `Not available (${said}).`;
}

// run(ms, work): runs work(query) in one read-only transaction with a time limit of ms, where
// query(text, values) returns rows as objects (lib/service.js wires it to runReadOnly).
export async function databaseHealth({ run, timeoutMs, maxRows, now = Date.now }) {
  const top = Math.min(HEALTH_TOP, maxRows);
  const secs = Math.round(timeoutMs / 1000);
  const deadline = now() + timeoutMs;

  async function part(work) {
    const left = deadline - now();
    if (left < 1) return { note: `Not run: the ${secs}-second time limit was used up by the parts before it.` };
    try {
      return { value: await run(left, work) };
    } catch (e) {
      if (isConnectionError(e)) throw e;
      return { note: unavailable(e, secs) };
    }
  }

  // The cheap parts first, so a slow catalog spends only what is left.
  const cache = await part((q) => q(HEALTH_SQL.cache));
  const statements = await part(async (q) => {
    const [ext] = await q(HEALTH_SQL.statementsInstalled);
    if (!ext) return null;
    const rows = await q(statementsSql(ext.schema, ext.version), [top, QUERY_FETCH_CHARS]);
    return rows.map((r) => ({ ...r, query_text: statementForDisplay(r.query_text).slice(0, QUERY_TEXT_CHARS) }));
  });
  const unused = await part((q) => q(HEALTH_SQL.unusedIndexes, [top]));
  const dead = await part((q) => q(HEALTH_SQL.deadRows, [top]));
  const tables = await part((q) => q(HEALTH_SQL.largestTables, [top]));
  const indexes = await part((q) => q(HEALTH_SQL.largestIndexes, [top]));

  const shown = (p) => (p.note !== undefined ? p.note : p.value);
  const out = {};
  if (cache.note !== undefined) {
    out.cache_hit_percent = cache.note;
  } else {
    const row = cache.value[0] || {};
    out.statistics_since = row.statistics_since || 'never reset';
    out.cache_hit_percent = row.cache_hit_percent ?? null;
  }
  out.largest_tables = shown(tables);
  out.largest_indexes = shown(indexes);
  out.unused_indexes = shown(unused);
  out.most_dead_rows = shown(dead);
  out.slowest_queries = statements.value === null ? NOT_INSTALLED : shown(statements);

  const notes = [];
  if (Array.isArray(out.unused_indexes) && out.unused_indexes.length) {
    notes.push('unused_indexes counts scans on this server since its statistics were last reset: check replicas and rare jobs before dropping one.');
  }
  if (Array.isArray(out.slowest_queries)) {
    notes.push(`slowest_queries lists only statements whose values PostgreSQL replaces with placeholders ($1, $2): SELECT, WITH, INSERT, UPDATE, DELETE, MERGE, VALUES and TABLE, except a SELECT or WITH that contains INTO. Other kinds of statements are not listed. Comments are removed, any value left in the text is shown as $?, and each text is cut to ${QUERY_TEXT_CHARS} characters.`);
    notes.push('Other logins\' statements are listed only when this login may read their text (a superuser, or a member of pg_read_all_stats).');
  }
  if (notes.length) out.notes = notes;
  return out;
}
