// Tests for command-injection.yaml (`opengrep scan --test`). Not compiled or run.
package main

import (
	"context"
	"fmt"
	"os/exec"
)

func run(file string, ctx context.Context) {
	// ruleid: go.command-injection.shell-with-built-command
	exec.Command("sh", "-c", "convert /images/"+file+" out.png").Output()
	// ruleid: go.command-injection.shell-with-built-command
	exec.CommandContext(ctx, "/bin/bash", "-c", fmt.Sprintf("tar -czf %s.tgz .", file)).Run()
	// No shell: arguments are passed separately.
	// ok: go.command-injection.shell-with-built-command
	exec.Command("convert", "/images/"+file, "out.png").Output()
	// ok: go.command-injection.shell-with-built-command
	exec.Command("sh", "-c", "git rev-parse HEAD").Output()
}
