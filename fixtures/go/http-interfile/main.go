package main

import (
	"net/http"
	"path/filepath"

	"example.com/shop/internal/files"
)

func download(w http.ResponseWriter, r *http.Request) {
	data, _ := files.Read(r.URL.Query().Get("name"))
	w.Write(data)
}

func downloadSafe(w http.ResponseWriter, r *http.Request) {
	data, _ := files.Read(filepath.Base(r.URL.Query().Get("name")))
	w.Write(data)
}

func main() {
	http.HandleFunc("/download", download)
	http.HandleFunc("/download/safe", downloadSafe)
	http.ListenAndServe(":8080", nil)
}
