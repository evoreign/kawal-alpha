package main

import (
	"net/http"
	"os/exec"
	"regexp"

	"golang.org/x/text/language"
)

var safeName = regexp.MustCompile(`^[a-z0-9_-]{1,64}\.png$`)

func thumbnail(w http.ResponseWriter, r *http.Request) {
	file := r.URL.Query().Get("file")
	out, err := exec.Command("sh", "-c", "convert /images/"+file+" -resize 128x128 png:-").Output()
	if err != nil {
		http.Error(w, "failed", http.StatusInternalServerError)
		return
	}
	w.Write(out)
}

func thumbnailSafe(w http.ResponseWriter, r *http.Request) {
	file := r.URL.Query().Get("file")
	if !safeName.MatchString(file) {
		http.Error(w, "bad name", http.StatusBadRequest)
		return
	}
	out, err := exec.Command("convert", "/images/"+file, "-resize", "128x128", "png:-").Output()
	if err != nil {
		http.Error(w, "failed", http.StatusInternalServerError)
		return
	}
	w.Write(out)
}

func locale(w http.ResponseWriter, r *http.Request) {
	tag, _ := language.Parse(r.Header.Get("Accept-Language"))
	w.Write([]byte(tag.String()))
}

func main() {
	http.HandleFunc("/thumbnail", thumbnail)
	http.HandleFunc("/thumbnail-safe", thumbnailSafe)
	http.HandleFunc("/locale", locale)
	http.ListenAndServe(":9000", nil)
}
