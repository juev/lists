// Package folder provides the native filesystem transport for Lists objects.
package folder

import (
	"bytes"
	"crypto/rand"
	"errors"
	"io"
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
	published, err := s.PublishStream(name, int64(len(data)), func() io.Reader { return bytes.NewReader(data) }, nil)
	if err != nil || published {
		return err
	}
	existing, err := s.Get(name)
	if err == nil && existing != nil && bytes.Equal(existing, data) {
		return nil
	}
	return errors.Join(fs.ErrExist, err)
}

func (s Store) Put(name string, data []byte) error {
	_, err := s.put(name, int64(len(data)), bytes.NewReader(data), nil, false)
	return err
}

func (s Store) PublishStream(name string, size int64, body func() io.Reader, beforeLink func(string) error) (bool, error) {
	return s.put(name, size, body(), beforeLink, true)
}

func (s Store) put(name string, size int64, body io.Reader, beforeLink func(string) error, immutable bool) (bool, error) {
	if !valid(name) || size < 0 {
		return false, fs.ErrInvalid
	}
	dir := path.Dir(name)
	if err := s.Root.MkdirAll(dir, 0700); err != nil {
		return false, err
	}
	tmp := path.Join(dir, ".lists-"+rand.Text()+".part")
	f, err := s.Root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return false, err
	}
	defer s.Root.Remove(tmp)
	n, writeErr := io.Copy(f, body)
	if writeErr == nil && n != size {
		writeErr = errors.New("folder object size changed during publication")
	}
	if writeErr == nil {
		writeErr = f.Sync()
	}
	if err := errors.Join(writeErr, f.Close()); err != nil {
		return false, err
	}
	if beforeLink != nil {
		if err := beforeLink(tmp); err != nil {
			return false, err
		}
	}
	published := true
	if immutable {
		// shortcut: atomic no-replace publication needs hard links; test other filesystems before generalizing.
		if err := s.Root.Link(tmp, name); err != nil {
			if !errors.Is(err, fs.ErrExist) {
				return false, err
			}
			published = false
		}
	} else if err := s.Root.Rename(tmp, name); err != nil {
		return false, err
	}
	parent, err := s.Root.Open(dir)
	if err != nil {
		return false, err
	}
	return published, errors.Join(parent.Sync(), parent.Close())
}
