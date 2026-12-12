# Tests for sql-injection.yaml (`opengrep scan --test`). Not run.


def search(cursor, category, product_id):
    # ruleid: python.sql-injection.string-built-query
    cursor.execute(f"SELECT id FROM products WHERE category = '{category}'")
    # ruleid: python.sql-injection.string-built-query
    cursor.execute("SELECT id FROM products WHERE category = '%s'" % category)
    query = "SELECT id FROM products WHERE category = '{}'".format(category)
    # ruleid: python.sql-injection.string-built-query
    cursor.execute(query)
    # ok: python.sql-injection.string-built-query
    cursor.execute("SELECT id FROM products WHERE id = %s", (product_id,))
    # ok: python.sql-injection.string-built-query
    cursor.execute("SELECT 1")


def sqlalchemy_lookup(session, username):
    # ruleid: python.sql-injection.string-built-query
    session.execute(text(f"SELECT * FROM users WHERE username = '{username}'"))
    user_query = f"SELECT * FROM users WHERE username = '{username}'"
    # ruleid: python.sql-injection.string-built-query
    session.execute(text(user_query))
    # ok: python.sql-injection.string-built-query
    session.execute(text("SELECT * FROM users WHERE username = :name"), {"name": username})
    # ok: python.sql-injection.string-built-query
    session.execute(text("SELECT 1"))
