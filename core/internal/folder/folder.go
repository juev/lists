// Package folder provides the native filesystem transport for Lists objects.
package folder

import (
	"bytes"
	"crypto/rand"
	"errors"
	"io/fs"
	"os"
	"path"
	"strings"
)

type Store struct{ Root *os.Root }

func valid(name string) bool {
	return name != "." && fs.ValidPath(name) && !strings.ContainsAny(name, "\\\x00")
}

func (s Store) List(dir string) ([]string, error) {
	if !valid(dir) {
		return nil, fs.ErrInvalid
	}
	entries, err := fs.ReadDir(s.Root.FS(), dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var names []string
	for _, entry := range entries {
		if entry.Type().IsRegular() {
			names = append(names, entry.Name())
		}
	}
	return names, nil
}

func (s Store) Get(name string) ([]byte, error) {
	if !valid(name) {
		return nil, fs.ErrInvalid
	}
	data, err := s.Root.ReadFile(name)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	return data, err
}

func (s Store) Publish(name string, data []byte) error {
	return s.put(name, data, true)
}

func (s Store) Put(name string, data []byte) error {
	return s.put(name, data, false)
}

func (s Store) put(name string, data []byte, immutable bool) error {
	if !valid(name) {
		return fs.ErrInvalid
	}
	dir := path.Dir(name)
	if err := s.Root.MkdirAll(dir, 0700); err != nil {
		return err
	}
	tmp := path.Join(dir, ".lists-"+rand.Text()+".part")
	f, err := s.Root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer s.Root.Remove(tmp)
	_, writeErr := f.Write(data)
	if writeErr == nil {
		writeErr = f.Sync()
	}
	if err := errors.Join(writeErr, f.Close()); err != nil {
		return err
	}
	if immutable {
		// shortcut: atomic no-replace publication needs hard links; test other filesystems before generalizing.
		err := s.Root.Link(tmp, name)
		if err != nil {
			if !errors.Is(err, fs.ErrExist) {
				return err
			}
			existing, readErr := s.Get(name)
			if readErr != nil || existing == nil || !bytes.Equal(existing, data) {
				return errors.Join(err, readErr)
			}
		}
	} else if err := s.Root.Rename(tmp, name); err != nil {
		return err
	}
	parent, err := s.Root.Open(dir)
	if err != nil {
		return err
	}
	return errors.Join(parent.Sync(), parent.Close())
}
