package main

import (
	"crypto/tls"
	"database/sql"
	"fmt"
	"html"
	"html/template"
	"io"
	"math/rand"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
)

const storage = "/srv/storage"

var db *sql.DB
var page = template.Must(template.New("page").Parse("{{.}}"))

func search(w http.ResponseWriter, r *http.Request) {
	rows, _ := db.Query("SELECT id FROM products WHERE category = '" + r.URL.Query().Get("category") + "'")
	defer rows.Close()
}

func searchSafe(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.Atoi(r.FormValue("id"))
	row := db.QueryRow(fmt.Sprintf("SELECT name FROM users WHERE id = %d", id))
	_ = row
}

func download(w http.ResponseWriter, r *http.Request) {
	data, _ := os.ReadFile(filepath.Join(storage, r.URL.Query().Get("name")))
	w.Write(data)
}

func downloadSafe(w http.ResponseWriter, r *http.Request) {
	data, _ := os.ReadFile(filepath.Join(storage, filepath.Base(r.URL.Query().Get("name"))))
	w.Write(data)
}

func proxy(w http.ResponseWriter, r *http.Request) {
	resp, _ := http.Get(r.URL.Query().Get("url"))
	io.Copy(w, resp.Body)
}

func zen(w http.ResponseWriter, r *http.Request) {
	resp, _ := http.Get("https://api.github.com/zen")
	io.Copy(w, resp.Body)
}

func goTo(w http.ResponseWriter, r *http.Request) {
	http.Redirect(w, r, r.URL.Query().Get("next"), http.StatusFound)
}

func home(w http.ResponseWriter, r *http.Request) {
	http.Redirect(w, r, "/dashboard", http.StatusFound)
}

func greet(w http.ResponseWriter, r *http.Request) {
	page.Execute(w, template.HTML("<h1>Hello "+r.URL.Query().Get("name")+"</h1>"))
}

func greetSafe(w http.ResponseWriter, r *http.Request) {
	page.Execute(w, template.HTML("<h1>Hello "+html.EscapeString(r.URL.Query().Get("name"))+"</h1>"))
}

func insecureClient() *http.Client {
	return &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}}
}

func strictClient() *http.Client {
	return &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12}}}
}

func newResetToken() string {
	resetToken := fmt.Sprint(rand.Int63())
	return resetToken
}

func retryJitter() int {
	jitter := rand.Intn(100)
	return jitter
}
