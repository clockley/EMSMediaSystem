//go:build !windows

package host

import "os/exec"

func hideSlideWindow(cmd *exec.Cmd) {}
