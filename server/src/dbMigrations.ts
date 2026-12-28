import type Database from 'better-sqlite3';

// Every value `games.source` may hold. The CHECK constraint in db.ts lists the
// same set; adding a source means adding it in both places.
export const GAME_SOURCES = ['chesscom', 'lichess', 'played', 'imported', 'pvp'] as const;

const SOURCE_CHECK_RE = /CHECK\s*\(\s*source\s+IN\s*\(([^)]*)\)\s*\)/i;

/**
 * Widen the CHECK constraint on `games.source` to GAME_SOURCES.
 *
 * SQLite cannot alter a CHECK constraint in place, so this is the rebuild from
 * https://sqlite.org/lang_altertable.html#otheralter: create games_new from the
 * table's *current* CREATE statement (which already carries every column added
 * by ensureColumn over the years) with only the CHECK widened, copy every row,
 * swap the tables and recreate the indexes.
 *
 * Foreign keys are switched off for the swap: analyses, rating_history,
 * puzzle_attempts and challenges all reference games(id), and with them on, dropping
 * the old table would cascade-delete every analysis. The copy keeps the ids,
 * so the references still point at the same games afterwards, which
 * foreign_key_check verifies before the transaction commits (compared with a
 * check taken before the swap, so an old install that already has an
 * unrelated dangling row isn't blocked by it). Any failure rolls
 * the whole thing back and leaves the original table untouched.
 *
 * Idempotent: a no-op once every source is allowed (and on fresh installs,
 * whose schema already lists them).
 */
export function widenGamesSourceCheck(db: Database.Database): boolean {
  const row = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'games'`).get() as { sql: string } | undefined;
  if (!row) return false;
  const match = SOURCE_CHECK_RE.exec(row.sql);
  if (!match) return false;
  const allowed = new Set(match[1]!.split(',').map((s) => s.trim().replace(/^'|'$/g, '')));
  if (GAME_SOURCES.every((s) => allowed.has(s))) return false;

  const widened = `CHECK(source IN (${GAME_SOURCES.map((s) => `'${s}'`).join(',')}))`;
  const createNew = row.sql
    .replace(SOURCE_CHECK_RE, widened)
    .replace(/^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?games["`]?/i, 'CREATE TABLE games_new');
  const indexes = (db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'games' AND sql IS NOT NULL`).all() as { sql: string }[])
    .map((r) => r.sql);

  const fkWasOn = db.pragma('foreign_keys', { simple: true }) === 1;
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      const before = (db.prepare('SELECT COUNT(*) AS n FROM games').get() as { n: number }).n;
      const brokenBefore = (db.pragma('foreign_key_check') as unknown[]).length;
      db.exec(createNew);
      db.exec('INSERT INTO games_new SELECT * FROM games');
      const copied = (db.prepare('SELECT COUNT(*) AS n FROM games_new').get() as { n: number }).n;
      if (copied !== before) throw new Error(`games migration copied ${copied} of ${before} rows`);
      db.exec('DROP TABLE games');
      db.exec('ALTER TABLE games_new RENAME TO games');
      for (const sql of indexes) db.exec(sql);
      const brokenAfter = (db.pragma('foreign_key_check') as unknown[]).length;
      if (brokenAfter > brokenBefore) throw new Error(`games migration left ${brokenAfter - brokenBefore} dangling references`);
    })();
  } finally {
    if (fkWasOn) db.pragma('foreign_keys = ON');
  }
  return true;
}

/**
 * The table of puzzle attempts (chess/tactics.ts and chess/rush.ts).
 *
 * `mode` is 'puzzle' for a rated try on the Puzzles tab or at the puzzle of the
 * day, and 'rush' for a puzzle of a puzzle rush, with `run_id` saying which
 * run. No CHECK on it on purpose: a new mode would need another rebuild.
 */
const tacticsAttemptsTable = (name: string) => `CREATE TABLE ${name} (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  puzzle_id TEXT NOT NULL,
  solved INTEGER NOT NULL CHECK(solved IN (0, 1)),
  rating_before REAL NOT NULL,
  rating_after REAL NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  daily_on TEXT,
  mode TEXT NOT NULL DEFAULT 'puzzle',
  run_id INTEGER REFERENCES rush_runs(id) ON DELETE CASCADE
)`;

/**
 * Create `tactics_attempts`, or give an existing one its `mode`.
 *
 * Before puzzle rush the table had PRIMARY KEY (user_id, puzzle_id): one try
 * per puzzle, ever. That still holds for the 'puzzle' mode, but a rush may
 * bring a puzzle you have tried, and two runs may bring the same one. SQLite
 * can't drop a primary key, so an old table is rebuilt: every row is copied as
 * mode 'puzzle' and keeps its rowid, which orders tries of the same second.
 *
 * Nothing references this table, so foreign keys can stay on. One transaction:
 * a failure leaves the old table as it was. Idempotent. Returns whether an old
 * table was rebuilt.
 */
export function ensureTacticsAttempts(db: Database.Database): boolean {
  return db.transaction(() => {
    const cols = (db.prepare('PRAGMA table_info(tactics_attempts)').all() as { name: string }[]).map((c) => c.name);
    const rebuild = cols.length > 0 && !cols.includes('mode');
    if (cols.length === 0) db.exec(tacticsAttemptsTable('tactics_attempts'));
    if (rebuild) {
      // Installs from before the puzzle of the day have no daily_on yet.
      const kept = ['user_id', 'puzzle_id', 'solved', 'rating_before', 'rating_after', 'created_at', ...(cols.includes('daily_on') ? ['daily_on'] : [])].join(', ');
      db.exec(tacticsAttemptsTable('tactics_attempts_new'));
      db.exec(`INSERT INTO tactics_attempts_new (id, ${kept}) SELECT rowid, ${kept} FROM tactics_attempts`);
      const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
      const [before, copied] = [count('tactics_attempts'), count('tactics_attempts_new')];
      if (copied !== before) throw new Error(`tactics_attempts migration copied ${copied} of ${before} rows`);
      db.exec('DROP TABLE tactics_attempts');
      db.exec('ALTER TABLE tactics_attempts_new RENAME TO tactics_attempts');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_tactics_attempts_user ON tactics_attempts(user_id, created_at DESC)');
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_tactics_attempts_once ON tactics_attempts(user_id, puzzle_id) WHERE mode = 'puzzle'`);
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_tactics_attempts_run ON tactics_attempts(run_id, puzzle_id) WHERE run_id IS NOT NULL');
    return rebuild;
  }).immediate();
}
