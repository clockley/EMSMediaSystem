package host

import (
	"os/exec"
	"syscall"
)

func hideSlideWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
}
