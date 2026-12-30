//go:build unix

package songstore

import "syscall"

// Never wait on a pipe or follow a symlink substituted after the file check.
const legacyOpenFlags = syscall.O_NONBLOCK | syscall.O_NOFOLLOW
