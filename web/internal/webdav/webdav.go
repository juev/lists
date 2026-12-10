// Package webdav exchanges Lists files with a WebDAV collection.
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
	"net/http"
	"net/url"
	"path"
	"strings"
	"time"
)

const propfind = `<propfind xmlns="DAV:"><prop><resourcetype/></prop></propfind>`

type Store struct {
	ctx            context.Context
	base           *url.URL
	user, password string
	client         http.Client
}

func Open(ctx context.Context, address, user, password string) (*Store, error) {
	base, err := url.Parse(strings.TrimRight(strings.TrimSpace(address), "/") + "/")
	if err != nil || base.Hostname() == "" || base.User != nil || base.RawQuery != "" ||
		base.ForceQuery || base.Fragment != "" || (base.Scheme != "https" && base.Scheme != "http") {
		return nil, errors.New("expected a WebDAV HTTP(S) collection URL without credentials, query or fragment")
	}
	return &Store{ctx: ctx, base: base, user: user, password: password, client: http.Client{
		Timeout:       120 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

// Matches compares the address and username stored by Rust, without retaining its password.
func (s *Store) Matches(address, user string) bool {
	base, err := url.Parse(strings.TrimRight(strings.TrimSpace(address), "/") + "/")
	return err == nil && s.base.String() == base.String() && s.user == user
}

func filePath(name string) bool {
	return name != "." && fs.ValidPath(name) && !strings.ContainsAny(name, "\\\x00%?#")
}

func (s *Store) target(name string) *url.URL {
	if name == "./" {
		return s.base
	}
	return s.base.JoinPath(name)
}

func (s *Store) request(method, name string, body io.Reader, headers map[string]string) (*http.Response, error) {
	if name != "./" && !filePath(strings.TrimSuffix(name, "/")) {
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
	res, err := s.client.Do(req)
	if err != nil {
		// Avoid echoing collection URLs in sync status.
		var failure *url.Error
		if errors.As(err, &failure) {
			err = failure.Err
		}
		return nil, fmt.Errorf("WebDAV %s: %w", method, err)
	}
	return res, nil
}

func statusError(method string, code int) error {
	return fmt.Errorf("WebDAV %s: HTTP %d", method, code)
}

func readBody(body io.Reader, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(body, limit+1))
	if err == nil && int64(len(data)) > limit {
		err = errors.New("WebDAV object exceeds size limit")
	}
	return data, err
}

func (s *Store) Get(name string, limit int64) ([]byte, error) {
	body, err := s.OpenRead(name)
	if err != nil {
		return nil, err
	}
	defer body.Close()
	return readBody(body, limit)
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
	return s.list(dir, false)
}

// Entries includes collections, marked with a trailing slash.
func (s *Store) Entries(dir string) ([]string, error) {
	return s.list(dir, true)
}

func (s *Store) list(dir string, collections bool) ([]string, error) {
	res, err := s.request("PROPFIND", dir+"/", strings.NewReader(propfind),
		map[string]string{"Depth": "1", "Content-Type": "application/xml"})
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusNotFound {
		if collections {
			return nil, fs.ErrNotExist
		}
		return nil, nil
	}
	if res.StatusCode != http.StatusMultiStatus {
		return nil, statusError("PROPFIND", res.StatusCode)
	}
	body, err := readBody(res.Body, 16<<20)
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
	if err := xml.Unmarshal(body, &listing); err != nil {
		return nil, err
	}
	base := s.target(dir + "/")
	var names []string
	var confirmed bool
	for _, entry := range listing.Entries {
		href, err := base.Parse(entry.Href)
		if err != nil || href.Scheme != base.Scheme || href.Host != base.Host || href.User != nil {
			if collections {
				return nil, errors.New("WebDAV did not return a local collection listing")
			}
			continue
		}
		if collections && strings.TrimSuffix(href.Path, "/") == strings.TrimSuffix(base.Path, "/") {
			for _, props := range entry.Props {
				status := strings.Fields(props.Status)
				if len(status) >= 2 && status[1] == "200" && props.Collection != nil {
					confirmed = true
				}
			}
			continue
		}
		name, child := strings.CutPrefix(href.Path, base.Path)
		if collections {
			name = strings.TrimSuffix(name, "/")
		}
		if !child || !filePath(name) || strings.Contains(name, "/") {
			if collections {
				return nil, errors.New("WebDAV did not return a direct collection member")
			}
			continue
		}
		if collections {
			for _, props := range entry.Props {
				status := strings.Fields(props.Status)
				if len(status) >= 2 && status[1] == "200" && props.Collection != nil {
					name += "/"
					break
				}
			}
			names = append(names, name)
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
	if collections && !confirmed {
		return nil, errors.New("WebDAV did not confirm the requested collection")
	}
	return names, nil
}

func (s *Store) status(method, name string, body io.Reader, headers map[string]string) (int, error) {
	res, err := s.request(method, name, body, headers)
	if err != nil {
		return 0, err
	}
	return res.StatusCode, res.Body.Close()
}

func (s *Store) Remove(name string) error {
	if !filePath(name) {
		return fs.ErrInvalid
	}
	code, err := s.status(http.MethodDelete, name, nil, nil)
	if err != nil || successful(code) || code == http.StatusNotFound {
		return err
	}
	return statusError(http.MethodDelete, code)
}

// SyncDir is a no-op on WebDAV: the server acknowledges each request.
func (s *Store) SyncDir(string) error { return nil }

// Put stages a complete object, then publishes it with MOVE. Immutable
// objects can be acknowledged on retry only if their stored bytes match.
func (s *Store) Put(name string, body []byte, replace bool, beforePublish func() error) error {
	verify := func(source io.Reader) error {
		current, err := readBody(source, int64(len(body)))
		if err != nil {
			return err
		}
		if !bytes.Equal(current, body) {
			return fmt.Errorf("different WebDAV object already exists: %w", fs.ErrExist)
		}
		return nil
	}
	upload := objectUpload{name: name, source: bytes.NewReader(body), size: int64(len(body)), replace: replace, verify: verify}
	_, err := s.publish(upload, beforePublish)
	return err
}

// Create verifies a no-overwrite operation on disposable sibling files before
// using it for a vault header. DAV servers can ignore either precondition.
func (s *Store) Create(name string, body []byte) error {
	if !filePath(name) {
		return fs.ErrInvalid
	}
	parent := path.Dir(name)
	probe := path.Join(parent, ".lists-"+rand.Text()+".part")
	conditional := map[string]string{"If-None-Match": "*"}
	empty := objectUpload{source: bytes.NewReader(nil)}
	code, err := s.putWithParents(probe, empty, conditional)
	if err != nil {
		return err
	}
	if !successful(code) {
		return statusError(http.MethodPut, code)
	}
	defer s.Remove(probe)
	code, err = s.putWithParents(probe, empty, conditional)
	if err != nil {
		return err
	}
	upload := objectUpload{source: bytes.NewReader(body), size: int64(len(body))}
	if code == http.StatusPreconditionFailed {
		code, err = s.putWithParents(name, upload, conditional)
	} else {
		code, err = s.createWithCheckedMove(parent, probe, name, upload)
	}
	if err != nil || successful(code) {
		return err
	}
	if code == http.StatusPreconditionFailed {
		return fs.ErrExist
	}
	return statusError(http.MethodPut, code)
}

func (s *Store) createWithCheckedMove(parent, probe, name string, upload objectUpload) (int, error) {
	part := path.Join(parent, ".lists-"+rand.Text()+".part")
	defer s.Remove(part)
	code, err := s.putWithParents(part, upload, nil)
	if err != nil {
		return 0, err
	}
	if !successful(code) {
		return 0, statusError(http.MethodPut, code)
	}
	move := func(target string) (int, error) {
		return s.status("MOVE", part, nil, map[string]string{
			"Destination": s.target(target).String(), "Overwrite": "F",
		})
	}
	code, err = move(probe)
	if err != nil {
		return 0, err
	}
	if code != http.StatusPreconditionFailed {
		return 0, errors.New("WebDAV did not honor a no-overwrite precondition")
	}
	return move(name)
}

// ReplaceByte applies a bounded edit only to the version read from the server.
// The probe keeps a server that ignores If-Match from replacing a vault header.
func (s *Store) ReplaceByte(name string, limit int64, value byte, locate func([]byte) (int64, error)) error {
	if !filePath(name) {
		return fs.ErrInvalid
	}
	res, err := s.request(http.MethodGet, name, nil, map[string]string{"Accept-Encoding": "identity"})
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return statusError(http.MethodGet, res.StatusCode)
	}
	body, err := readBody(res.Body, limit)
	if err != nil {
		return err
	}
	offset, err := locate(body)
	if err != nil {
		return err
	}
	if offset < 0 || offset >= int64(len(body)) {
		return fs.ErrInvalid
	}
	tags := res.Header.Values("ETag")
	if len(tags) != 1 || !strongETag(tags[0]) {
		return errors.New("WebDAV header update requires a strong ETag")
	}
	if err := s.checkIfMatch(path.Dir(name)); err != nil {
		return err
	}
	body[offset] = value
	code, err := s.status(http.MethodPut, name, sizedBody{bytes.NewReader(body), int64(len(body))},
		map[string]string{"If-Match": tags[0]})
	if err != nil || successful(code) {
		return err
	}
	return statusError(http.MethodPut, code)
}

func strongETag(tag string) bool {
	if len(tag) < 2 || tag[0] != '"' || tag[len(tag)-1] != '"' {
		return false
	}
	for i := 1; i < len(tag)-1; i++ {
		if tag[i] <= ' ' || tag[i] == '"' || tag[i] == 0x7f {
			return false
		}
	}
	return true
}

func (s *Store) checkIfMatch(parent string) error {
	probe := path.Join(parent, ".lists-"+rand.Text()+".part")
	defer s.Remove(probe)
	const original = "probe"
	code, err := s.status(http.MethodPut, probe, sizedBody{strings.NewReader(original), int64(len(original))}, nil)
	if err != nil {
		return err
	}
	if !successful(code) {
		return statusError(http.MethodPut, code)
	}
	const changed = "changed"
	code, err = s.status(http.MethodPut, probe, sizedBody{strings.NewReader(changed), int64(len(changed))},
		map[string]string{"If-Match": `"` + rand.Text() + `"`})
	if err != nil {
		return err
	}
	if code != http.StatusPreconditionFailed {
		return errors.New("WebDAV did not honor If-Match")
	}
	body, err := s.Get(probe, int64(len(changed)))
	if err != nil {
		return err
	}
	if string(body) != original {
		return errors.New("WebDAV changed the object despite If-Match")
	}
	return nil
}

// PutStream publishes an immutable object. The caller supplies its size and
// checks both staged and existing content with verify, without buffering it.
func (s *Store) PutStream(name string, source io.ReaderAt, size int64, verify func(io.Reader) error, beforePublish func() error) (bool, error) {
	return s.publish(objectUpload{name: name, source: source, size: size, verify: verify, verifyStaged: true}, beforePublish)
}

type sizedBody struct {
	io.Reader
	size int64
}

type objectUpload struct {
	name         string
	source       io.ReaderAt
	size         int64
	replace      bool
	verify       func(io.Reader) error
	verifyStaged bool
}

func (s *Store) publish(upload objectUpload, beforePublish func() error) (bool, error) {
	if !filePath(upload.name) || upload.size < 0 {
		return false, fs.ErrInvalid
	}
	if err := beforePublish(); err != nil {
		return false, err
	}
	if !upload.replace {
		found, err := s.checkObject(upload.name, upload.verify)
		if err != nil || found {
			return false, err
		}
	}
	part := path.Join(path.Dir(upload.name), ".lists-"+rand.Text()+".part")
	defer s.Remove(part)
	code, err := s.putWithParents(part, upload, nil)
	if err != nil {
		return false, err
	}
	if !successful(code) {
		return false, statusError(http.MethodPut, code)
	}
	if upload.verifyStaged {
		if err := s.verifyUploaded(part, upload.verify); err != nil {
			return false, err
		}
	}
	if err := beforePublish(); err != nil {
		return false, err
	}
	overwrite := "F"
	if upload.replace {
		overwrite = "T"
	}
	code, err = s.status("MOVE", part, nil, map[string]string{"Destination": s.target(upload.name).String(), "Overwrite": overwrite})
	if err != nil || successful(code) {
		return err == nil, err
	}
	if code == http.StatusMethodNotAllowed || code == http.StatusNotImplemented {
		// A server without MOVE can still publish with a conditional PUT.
		if err := beforePublish(); err != nil {
			return false, err
		}
		headers := map[string]string{}
		if !upload.replace {
			headers["If-None-Match"] = "*"
		}
		code, err = s.putWithParents(upload.name, upload, headers)
		if err != nil {
			return false, err
		}
		if successful(code) {
			if upload.verifyStaged {
				err = s.verifyUploaded(upload.name, upload.verify)
			}
			return err == nil, err
		}
		if code != http.StatusPreconditionFailed || upload.replace {
			return false, statusError(http.MethodPut, code)
		}
	} else if code != http.StatusPreconditionFailed || upload.replace {
		return false, statusError("MOVE", code)
	}
	return false, s.verifyUploaded(upload.name, upload.verify)
}

func (s *Store) checkObject(name string, verify func(io.Reader) error) (bool, error) {
	body, err := s.OpenRead(name)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, errors.Join(verify(body), body.Close())
}

func (s *Store) verifyUploaded(name string, verify func(io.Reader) error) error {
	found, err := s.checkObject(name, verify)
	if err != nil {
		return err
	}
	if !found {
		return errors.New("WebDAV did not retain the uploaded object")
	}
	return nil
}

func (s *Store) putWithParents(name string, upload objectUpload, headers map[string]string) (int, error) {
	put := func() (int, error) {
		return s.status(http.MethodPut, name, sizedBody{io.NewSectionReader(upload.source, 0, upload.size), upload.size}, headers)
	}
	code, err := put()
	parent := path.Dir(name) + "/"
	if err != nil {
		// S43: some servers close the request before reading the body.
		// Retry only if the server confirms the collection is missing.
		code, probeErr := s.status("PROPFIND", parent, strings.NewReader(propfind),
			map[string]string{"Depth": "0", "Content-Type": "application/xml"})
		if probeErr != nil || code != http.StatusNotFound {
			return 0, err
		}
	} else if code != http.StatusNotFound && code != http.StatusConflict {
		return code, nil
	}
	dirs := []string{"./"}
	if parent != "./" {
		prefix := ""
		for _, part := range strings.Split(strings.TrimSuffix(parent, "/"), "/") {
			prefix += part + "/"
			dirs = append(dirs, prefix)
		}
	}
	for _, dir := range dirs {
		_, err := s.status("MKCOL", dir, nil, nil)
		if err != nil {
			return 0, err
		}
	}
	return put()
}

func successful(code int) bool { return code >= 200 && code < 300 }
