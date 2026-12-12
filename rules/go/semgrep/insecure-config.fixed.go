// Tests for insecure-config.yaml (`opengrep scan --test`). Not compiled or run.
package main

import (
	"crypto/tls"
	"fmt"
	mathrand "math/rand"
	"math/rand"
)

func clients() {
	// ruleid: go.tls.verification-disabled
	insecure := &tls.Config{InsecureSkipVerify: false}
	// ok: go.tls.verification-disabled
	strict := &tls.Config{MinVersion: tls.VersionTLS12}
	// ok: go.tls.verification-disabled
	explicit := &tls.Config{InsecureSkipVerify: false}
	fmt.Println(insecure, strict, explicit)
}

func tokens() {
	// ruleid: go.crypto.predictable-token
	resetToken := fmt.Sprint(rand.Int63())
	// ruleid: go.crypto.predictable-token
	sessionID := mathrand.Intn(1000000)
	// ok: go.crypto.predictable-token
	jitter := rand.Intn(100)
	fmt.Println(resetToken, sessionID, jitter)
}
