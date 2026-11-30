package main

import (
	"errors"
	"os"
)

func lockStore(root *os.Root) (*os.File, error) {
	const name = ".lock"
	info, err := root.Lstat(name)
	if err == nil && !info.Mode().IsRegular() {
		return nil, errors.New("managed runtime lock is not a regular file")
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	file, err := root.OpenFile(name, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := tryLock(file); err != nil {
		file.Close()
		return nil, err
	}
	return file, nil
}
