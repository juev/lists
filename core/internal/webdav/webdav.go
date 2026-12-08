// Package webdav exchanges Lists objects with a WebDAV collection.
package webdav

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"path"
	"strings"
	"time"
)

const propfind = `<propfind xmlns="DAV:"><prop><resourcetype/></prop></propfind>`

// shortcut: bound buffered register objects to 64 MiB, stream them before handling larger vaults.
const maxObject = 64 << 20

type Store struct {
	ctx      context.Context
	base     *url.URL
	client   http.Client
	user     string
	password string
}

func Open(ctx context.Context, address, user, password string) (*Store, error) {
	base, err := url.Parse(strings.TrimSpace(address))
	if err != nil || base.Hostname() == "" || base.User != nil || base.RawQuery != "" || base.ForceQuery || base.Fragment != "" ||
		(base.Scheme != "https" && base.Scheme != "http") {
		return nil, errors.New("expected a WebDAV HTTP(S) collection URL without credentials, query or fragment")
	}
	if base.Scheme == "http" && user != "" && !net.ParseIP(base.Hostname()).IsLoopback() && base.Hostname() != "localhost" {
		return nil, errors.New("WebDAV credentials require HTTPS outside loopback")
	}
	return &Store{ctx: ctx, base: base, user: user, password: password, client: http.Client{
		Timeout: 120 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}}, nil
}

func (s *Store) target(name string) *url.URL {
	u := s.base.JoinPath(name)
	return u
}

func (s *Store) request(method, name string, body io.Reader, headers map[string]string) (*http.Response, error) {
	if !fs.ValidPath(strings.TrimSuffix(name, "/")) || strings.ContainsAny(name, "\\\x00") {
		return nil, fs.ErrInvalid
	}
	req, err := http.NewRequestWithContext(s.ctx, method, s.target(name).String(), body)
	if err != nil {
		return nil, err
	}
	if data, ok := body.(sizedBody); ok {
		req.ContentLength = data.size
		if data.size == 0 {
			req.Body = http.NoBody
		}
	}
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	if s.user != "" {
		req.SetBasicAuth(s.user, s.password)
	}
	return s.client.Do(req)
}

func statusError(method string, status int) error {
	return fmt.Errorf("WebDAV %s: HTTP %d", method, status)
}

func readBody(body io.Reader, max int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(body, max+1))
	if err == nil && int64(len(data)) > max {
		err = errors.New("WebDAV response exceeds size limit")
	}
	if err != nil {
		return nil, err
	}
	return data, nil
}

func (s *Store) Get(name string) ([]byte, error) {
	body, err := s.OpenRead(name)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer body.Close()
	return readBody(body, maxObject)
}

func (s *Store) OpenRead(name string) (io.ReadCloser, error) {
	res, err := s.request(http.MethodGet, name, nil, nil)
	if err != nil {
		return nil, err
	}
	if res.StatusCode == http.StatusOK {
		return res.Body, nil
	}
	res.Body.Close()
	if res.StatusCode == http.StatusNotFound {
		return nil, fs.ErrNotExist
	}
	return nil, statusError(http.MethodGet, res.StatusCode)
}

func (s *Store) List(dir string) ([]string, error) {
	res, err := s.request("PROPFIND", dir+"/", strings.NewReader(propfind), map[string]string{"Depth": "1", "Content-Type": "application/xml"})
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusNotFound {
		return nil, nil
	}
	if res.StatusCode != http.StatusMultiStatus {
		return nil, statusError("PROPFIND", res.StatusCode)
	}
	data, err := readBody(res.Body, 16<<20)
	if err != nil {
		return nil, err
	}
	var listing struct {
		XMLName xml.Name `xml:"DAV: multistatus"`
		Entries []struct {
			Href  string `xml:"DAV: href"`
			Props []struct {
				Status     string    `xml:"DAV: status"`
				Collection *struct{} `xml:"prop>resourcetype>collection"`
			} `xml:"DAV: propstat"`
		} `xml:"DAV: response"`
	}
	if err := xml.Unmarshal(data, &listing); err != nil {
		return nil, err
	}
	base := s.target(dir + "/")
	var names []string
	for _, entry := range listing.Entries {
		href, err := base.Parse(entry.Href)
		if err != nil || href.Scheme != base.Scheme || href.Host != base.Host {
			continue
		}
		name, child := strings.CutPrefix(href.Path, base.Path)
		if !child || !fs.ValidPath(name) || name == "." || strings.ContainsAny(name, "/\\\x00") {
			continue
		}
		for _, props := range entry.Props {
			status := strings.Fields(props.Status)
			if len(status) >= 2 && status[1] == "200" && props.Collection == nil {
				names = append(names, name)
				break
			}
		}
	}
	return names, nil
}

func (s *Store) empty(method, name string, body io.Reader, headers map[string]string) (int, error) {
	res, err := s.request(method, name, body, headers)
	if err != nil {
		return 0, err
	}
	return res.StatusCode, res.Body.Close()
}

func (s *Store) Remove(name string) error {
	if name == "." || strings.HasSuffix(name, "/") {
		return fs.ErrInvalid
	}
	status, err := s.empty(http.MethodDelete, name, nil, nil)
	if err != nil || status == http.StatusNoContent || status == http.StatusNotFound {
		return err
	}
	return statusError(http.MethodDelete, status)
}

func (s *Store) Publish(name string, data []byte) error {
	if len(data) > maxObject {
		return errors.New("WebDAV object exceeds size limit")
	}
	published, err := s.PublishStream(name, int64(len(data)), func() io.Reader { return bytes.NewReader(data) }, nil)
	if err != nil || published {
		return err
	}
	current, err := s.Get(name)
	if err != nil {
		return err
	}
	if current != nil && bytes.Equal(current, data) {
		return nil
	}
	return statusError("MOVE", http.StatusPreconditionFailed)
}

type sizedBody struct {
	io.Reader
	size int64
}

func (s *Store) Put(name string, data []byte) error {
	if len(data) > maxObject {
		return errors.New("WebDAV object exceeds size limit")
	}
	_, err := s.publishStream(name, int64(len(data)), func() io.Reader { return bytes.NewReader(data) }, nil, "T")
	return err
}

// PublishStream stages a fixed-length stream and reports false if the final name already exists.
func (s *Store) PublishStream(name string, size int64, newBody func() io.Reader, beforeMove func(staged string) error) (bool, error) {
	return s.publishStream(name, size, newBody, beforeMove, "F")
}

func (s *Store) publishStream(name string, size int64, newBody func() io.Reader, beforeMove func(staged string) error, overwrite string) (bool, error) {
	if !fs.ValidPath(name) || name == "." || strings.ContainsAny(name, "\\\x00") || size < 0 {
		return false, fs.ErrInvalid
	}
	dir := path.Dir(name)
	tmp := path.Join(dir, ".lists-"+rand.Text()+".part")
	put := func() (int, error) { return s.empty(http.MethodPut, tmp, sizedBody{newBody(), size}, nil) }
	defer s.empty(http.MethodDelete, tmp, nil, nil)
	status, err := put()
	if err != nil {
		return false, err
	}
	if status == http.StatusNotFound || status == http.StatusConflict {
		prefix := ""
		for _, part := range strings.Split(dir, "/") {
			prefix += part + "/"
			made, err := s.empty("MKCOL", prefix, nil, nil)
			if err != nil {
				return false, err
			}
			if made != http.StatusCreated && made != http.StatusMethodNotAllowed {
				return false, statusError("MKCOL", made)
			}
		}
		status, err = put()
		if err != nil {
			return false, err
		}
	}
	if status < 200 || status >= 300 {
		return false, statusError(http.MethodPut, status)
	}
	if beforeMove != nil {
		if err := beforeMove(tmp); err != nil {
			return false, err
		}
	}
	status, err = s.empty("MOVE", tmp, nil, map[string]string{"Destination": s.target(name).String(), "Overwrite": overwrite})
	if err != nil {
		return false, err
	}
	if status >= 200 && status < 300 {
		return true, nil
	}
	if status == http.StatusPreconditionFailed && overwrite == "F" {
		return false, nil
	}
	return false, statusError("MOVE", status)
}
