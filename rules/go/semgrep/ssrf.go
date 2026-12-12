// Tests for ssrf.yaml (`opengrep scan --test`). Not compiled or run.
package main

import (
	"io"
	"net/http"
)

func proxy(w http.ResponseWriter, r *http.Request) {
	// ruleid: go.ssrf.request-to-outbound-url
	resp, _ := http.Get(r.URL.Query().Get("url"))
	io.Copy(w, resp.Body)
}

func proxyRequest(w http.ResponseWriter, r *http.Request) {
	target := r.FormValue("target")
	// ruleid: go.ssrf.request-to-outbound-url
	req, _ := http.NewRequest("GET", target, nil)
	resp, _ := http.DefaultClient.Do(req)
	io.Copy(w, resp.Body)
}

func fixed(w http.ResponseWriter, r *http.Request) {
	// ok: go.ssrf.request-to-outbound-url
	resp, _ := http.Get("https://api.github.com/zen")
	io.Copy(w, resp.Body)
}

func fixedHost(w http.ResponseWriter, r *http.Request) {
	// ok: go.ssrf.request-to-outbound-url
	resp, _ := http.Get("https://api.github.com/users/octocat")
	io.Copy(w, resp.Body)
}

func viaClient(w http.ResponseWriter, r *http.Request, client *http.Client) {
	// ruleid: go.ssrf.request-to-outbound-url
	resp, _ := client.Get(r.FormValue("url"))
	io.Copy(w, resp.Body)
}

func readingARequestValueIsNotARequest(w http.ResponseWriter, r *http.Request) {
	// ok: go.ssrf.request-to-outbound-url
	name := r.URL.Query().Get("name")
	w.Write([]byte(name))
}
