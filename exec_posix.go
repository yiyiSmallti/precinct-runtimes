//go:build darwin || linux

package main

import (
	"os"
	"syscall"
)

func execNode(nodeExe string, args []string) error {
	argv := append([]string{nodeExe}, args...)
	return syscall.Exec(nodeExe, argv, os.Environ())
}
