// Tests for xss.yaml (`opengrep scan --test`). Not compiled or run.
package main

import (
	"html"
	"html/template"
	"net/http"
)

func greet(w http.ResponseWriter, r *http.Request) {
	// ruleid: go.xss.html-from-request-input
	page := template.HTML("<h1>Hello " + r.URL.Query().Get("name") + "</h1>")
	tmpl.Execute(w, page)
}

func raw(w http.ResponseWriter, r *http.Request) {
	// ruleid: go.xss.html-from-request-input
	tmpl.Execute(w, template.HTML(r.FormValue("body")))
}

func escaped(w http.ResponseWriter, r *http.Request) {
	// ok: go.xss.html-from-request-input
	page := template.HTML("<h1>Hello " + html.EscapeString(r.URL.Query().Get("name")) + "</h1>")
	tmpl.Execute(w, page)
}

func plain(w http.ResponseWriter, r *http.Request) {
	// ok: go.xss.html-from-request-input
	tmpl.Execute(w, r.URL.Query().Get("name"))
}

func fixed(w http.ResponseWriter) {
	// ok: go.xss.html-from-request-input
	tmpl.Execute(w, template.HTML("<b>static</b>"))
}
