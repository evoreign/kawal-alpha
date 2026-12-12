// Tests for path-traversal.yaml (`opengrep scan --test`). Not compiled or run.
package main

import (
	"net/http"
	"os"
	"path/filepath"
)

const storage = "/srv/storage"

func read(w http.ResponseWriter, r *http.Request) {
	name := r.URL.Query().Get("name")
	// ruleid: go.path-traversal.file-from-request-input
	data, _ := os.ReadFile(filepath.Join(storage, name))
	w.Write(data)
}

func serve(w http.ResponseWriter, r *http.Request) {
	// ruleid: go.path-traversal.file-from-request-input
	http.ServeFile(w, r, storage+"/"+r.FormValue("file"))
}

func remove(w http.ResponseWriter, r *http.Request) {
	// ruleid: go.path-traversal.file-from-request-input
	os.Remove(filepath.Join(storage, r.URL.Query().Get("file")))
}

func readBase(w http.ResponseWriter, r *http.Request) {
	name := filepath.Base(r.URL.Query().Get("name"))
	// ok: go.path-traversal.file-from-request-input
	data, _ := os.ReadFile(filepath.Join(storage, name))
	w.Write(data)
}

func readFixed(w http.ResponseWriter) {
	// ok: go.path-traversal.file-from-request-input
	data, _ := os.ReadFile("/srv/storage/readme.txt")
	w.Write(data)
}
