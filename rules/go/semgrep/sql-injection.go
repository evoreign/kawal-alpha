// Tests for sql-injection.yaml (`opengrep scan --test`). Not compiled or run.
package main

import (
	"database/sql"
	"fmt"
	"net/http"
	"strconv"
)

func search(db *sql.DB, r *http.Request) {
	category := r.URL.Query().Get("category")
	// ruleid: go.sql-injection.query-from-request-input
	db.Query("SELECT id FROM products WHERE category = '" + category + "'")
}

func lookup(db *sql.DB, r *http.Request) {
	// ruleid: go.sql-injection.query-from-request-input
	db.QueryRow(fmt.Sprintf("SELECT name FROM users WHERE id = %s", r.FormValue("id")))
}

func remove(db *sql.DB, r *http.Request) {
	query := "DELETE FROM sessions WHERE token = '" + r.Header.Get("X-Token") + "'"
	// ruleid: go.sql-injection.query-from-request-input
	db.Exec(query)
}

func parameterized(db *sql.DB, r *http.Request) {
	// ok: go.sql-injection.query-from-request-input
	db.Query("SELECT id FROM products WHERE category = $1", r.URL.Query().Get("category"))
}

func numeric(db *sql.DB, r *http.Request) {
	id, _ := strconv.Atoi(r.FormValue("id"))
	// ok: go.sql-injection.query-from-request-input
	db.QueryRow(fmt.Sprintf("SELECT name FROM users WHERE id = %d", id))
}

func fixed(db *sql.DB) {
	// ok: go.sql-injection.query-from-request-input
	db.Query("SELECT id FROM products")
}
