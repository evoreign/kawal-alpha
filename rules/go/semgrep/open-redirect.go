// Tests for open-redirect.yaml (`opengrep scan --test`). Not compiled or run.
package main

import "net/http"

func goTo(w http.ResponseWriter, r *http.Request) {
	// ruleid: go.open-redirect.redirect-to-request-input
	http.Redirect(w, r, r.URL.Query().Get("next"), http.StatusFound)
}

func goForm(w http.ResponseWriter, r *http.Request) {
	next := r.FormValue("next")
	// ruleid: go.open-redirect.redirect-to-request-input
	http.Redirect(w, r, next, http.StatusSeeOther)
}

func home(w http.ResponseWriter, r *http.Request) {
	// ok: go.open-redirect.redirect-to-request-input
	http.Redirect(w, r, "/dashboard", http.StatusFound)
}
