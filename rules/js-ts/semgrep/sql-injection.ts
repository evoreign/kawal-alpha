// Tests for sql-injection.yaml (`opengrep scan --test`). Not compiled or run.

async function interpolated(db, name) {
  // ruleid: js-ts.sql-injection.string-built-query
  return db.query(`SELECT id FROM users WHERE name LIKE '%${name}%'`);
}

async function concatenated(pool, id) {
  // ruleid: js-ts.sql-injection.string-built-query
  await pool.execute('DELETE FROM users WHERE id = ' + id);
  // ruleid: js-ts.sql-injection.string-built-query
  await pool.query("SELECT * FROM t WHERE a = '" + id + "'");
}

class UsersService {
  searchByName(name: string) {
    // ruleid: js-ts.sql-injection.string-built-query
    return this.dataSource.query(`SELECT id, name FROM users WHERE name = '${name}'`);
  }

  findById(id: string) {
    // ok: js-ts.sql-injection.string-built-query
    return this.dataSource.query('SELECT id, name FROM users WHERE id = $1', [id]);
  }
}

async function builtFirst(db, status) {
  const sql = `SELECT * FROM orders WHERE status = '${status}'`;
  // ruleid: js-ts.sql-injection.string-built-query
  return db.query(sql);
}

async function rawAndPrisma(knex, prisma, column) {
  // ruleid: js-ts.sql-injection.string-built-query
  await knex.raw(`SELECT ${column} FROM t`);
  // ruleid: js-ts.sql-injection.string-built-query
  await prisma.$queryRawUnsafe(`SELECT * FROM t WHERE c = ${column}`);
}

const COLUMNS = 'id, name';

async function constants(db, name) {
  // ok: js-ts.sql-injection.string-built-query
  await db.query(`SELECT ${COLUMNS} FROM users`);
  // ruleid: js-ts.sql-injection.string-built-query
  await db.query(`SELECT ${COLUMNS} FROM users WHERE name = '${name}'`);
}

async function safe(db, sql, id) {
  // ok: js-ts.sql-injection.string-built-query
  await db.query('SELECT * FROM t WHERE id = $1', [id]);
  // ok: js-ts.sql-injection.string-built-query
  await db.query('SELECT * FROM t WHERE id = ?', [id]);
  // Tagged templates turn values into bound parameters.
  // ok: js-ts.sql-injection.string-built-query
  await db.query(sql`SELECT * FROM t WHERE id = ${id}`);
  // ok: js-ts.sql-injection.string-built-query
  await db.query('SELECT 1');
  // Not a SQL call.
  // ok: js-ts.sql-injection.string-built-query
  const found = new URLSearchParams(`a=${id}`).get('a');
  return found;
}

// FR-TAINT-01: SQL assembled from pieces.
async function quotedValues(db, code, statuses, ids, name) {
  // ruleid: js-ts.sql-injection.quoted-value-pasted
  const row = await db.get(`SELECT * FROM coupons WHERE code = '${code.trim()}' AND active = 1`);
  // ruleid: js-ts.sql-injection.quoted-value-pasted
  const typed = await db.get<Row>(`SELECT * FROM coupons WHERE code = '${code}'`);
  const where = [];
  // ruleid: js-ts.sql-injection.quoted-value-pasted
  where.push(`status IN (${statuses.map((s) => `'${s}'`).join(', ')})`);
  // ok: js-ts.sql-injection.quoted-value-pasted
  const bound = await db.get('SELECT * FROM coupons WHERE code = ?', [code]);
  // ok: js-ts.sql-injection.quoted-value-pasted
  const marks = `id IN (${ids.map(() => '?').join(', ')})`;
  // ok: js-ts.sql-injection.quoted-value-pasted
  const html = `<a class='${name}'>link</a>`;
  return [row, typed, where, bound, marks, html];
}

function orderByOf(column: string | undefined, direction?: string, fallback = 'created_at') {
  const dir = direction === 'asc' ? 'ASC' : 'DESC';
  // ruleid: js-ts.sql-injection.parameter-in-order-by
  return `ORDER BY ${column || fallback} ${dir}`;
}

function orderByMapped(sort: string | undefined, direction?: string) {
  const allowed = { newest: 'created_at', price: 'price_cents' };
  const column = allowed[sort ?? 'newest'] ?? 'created_at';
  const dir = direction === 'asc' ? 'ASC' : 'DESC';
  // ok: js-ts.sql-injection.parameter-in-order-by
  return `ORDER BY ${column} ${dir}`;
}

function groupedBy(field: string) {
  // ruleid: js-ts.sql-injection.parameter-in-order-by
  return `SELECT count(*) FROM t GROUP BY ${field}`;
}

async function sortThroughHelper(db, opts, orderBy, SORTS) {
  // ruleid: js-ts.sql-injection.sort-option-in-order-by-helper
  await db.all(`SELECT * FROM t WHERE a = ? ${orderBy(opts.sort, opts.dir)}`, [1]);
  const column = SORTS[opts.sort];
  // ok: js-ts.sql-injection.sort-option-in-order-by-helper
  await db.all(`SELECT * FROM t WHERE a = ? ${orderBy(column, opts.dir)}`, [1]);
}
