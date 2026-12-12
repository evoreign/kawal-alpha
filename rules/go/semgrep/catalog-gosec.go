// Tests for catalog-gosec.yaml (`opengrep scan --test`). Not built or run.
package main

import (
	"crypto/aes"
	"crypto/des"
	"crypto/rand"
	"crypto/rc4"
	"crypto/rsa"
	"crypto/tls"
	"io/ioutil"
	"os"
)

// ruleid: go.pprof.exposed-on-default-mux
import _ "net/http/pprof"

// ok: go.pprof.exposed-on-default-mux
import _ "net/http/httputil"

func files(path string, data []byte) {
	// ruleid: go.file.mode-open-to-others
	os.WriteFile(path, data, 0666)
	// ruleid: go.file.mode-open-to-others
	os.MkdirAll(path, 0777)
	// ok: go.file.mode-open-to-others
	ioutil.WriteFile(path, data, 0644)
	// ok: go.file.mode-open-to-others
	os.MkdirAll(path, 0755)
	// ok: go.file.mode-open-to-others
	os.WriteFile(path, data, 0600)
	// ok: go.file.mode-open-to-others
	os.MkdirAll(path, 0700)
}

func secrets(keyFile string, data []byte) {
	// ruleid: go.file.secret-readable-by-others
	os.WriteFile("server.pem", data, 0644)
	// ruleid: go.file.secret-readable-by-others
	os.WriteFile(privateKeyPath, data, 0644)
	// ruleid: go.file.secret-readable-by-others
	ioutil.WriteFile(".env", data, 0604)
	// ok: go.file.secret-readable-by-others
	os.WriteFile("server.pem", data, 0600)
	// ok: go.file.secret-readable-by-others
	os.WriteFile("report.html", data, 0644)
}

func ciphers(key []byte) {
	// ruleid: go.crypto.broken-cipher
	des.NewCipher(key)
	// ruleid: go.crypto.broken-cipher
	rc4.NewCipher(key)
	// ok: go.crypto.broken-cipher
	aes.NewCipher(key)
}

func keys() {
	// ruleid: go.crypto.rsa-key-too-small
	rsa.GenerateKey(rand.Reader, 1024)
	// ok: go.crypto.rsa-key-too-small
	rsa.GenerateKey(rand.Reader, 3072)
}

func configs() {
	// ruleid: go.tls.old-minimum-version
	_ = &tls.Config{MinVersion: tls.VersionTLS10}
	// ok: go.tls.old-minimum-version
	_ = &tls.Config{MinVersion: tls.VersionTLS12}
}
