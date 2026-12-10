package store

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"io/fs"
	"os"
	"strconv"
	"strings"
)

// Limits are the per-file and per-task attachment limits of this device.
type Limits struct {
	MaxFile uint64
	MaxTask uint64
}

// Defaults of a device that has chosen no limits of its own (R140).
const (
	DefaultMaxFile uint64 = 512 * 1024 * 1024
	DefaultMaxTask uint64 = 2 * 1024 * 1024 * 1024
)

// errUnsupportedSchema refuses a store of another schema; the limits are then
// left as they were.
var errUnsupportedSchema = errors.New("unsupported data schema")

// SetAttachmentLimits writes the limits to the store, replacing what the device
// held before, exactly as the Rust `set_attachment_limits` does. Zero means no
// limit and is stored as such. Both keys are written in one immediate
// transaction, but only for a store of the schema this server writes, the same
// contract task writes check; anything else is refused before a row is touched
// and both keys keep their values.
func SetAttachmentLimits(ctx context.Context, db *sql.DB, limits Limits) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var schema, derived string
	if err := tx.QueryRowContext(ctx, `SELECT
		coalesce((SELECT value FROM meta WHERE key='schema_version'), ''),
		coalesce((SELECT value FROM meta WHERE key='derived_version'), '')`).Scan(&schema, &derived); err != nil {
		return err
	}
	if schema != "2" || derived != "5" {
		return errUnsupportedSchema
	}
	for _, entry := range []struct {
		key   string
		value uint64
	}{
		{"max_file_bytes", limits.MaxFile},
		{"max_task_bytes", limits.MaxTask},
	} {
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
			entry.key, strconv.FormatUint(entry.value, 10)); err != nil {
			return err
		}
	}
	return tx.Commit()
}

type Attachment struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	MIME    string `json:"mime"`
	Size    uint64 `json:"size"`
	Present bool   `json:"present"`
	Preview string `json:"preview"`
	digest  string
}

// Digest is the content address stored for this attachment, outside its JSON representation.
func (a Attachment) Digest() string { return a.digest }

func attachments(ctx context.Context, db taskQuerier, root *os.Root, task string) ([]Attachment, error) {
	rows, err := db.QueryContext(ctx, `SELECT id,name,mime,size,sha256 FROM attachments WHERE task_id=? AND deleted=0 ORDER BY id`, task)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Attachment{}
	for rows.Next() {
		var file Attachment
		if err := rows.Scan(&file.ID, &file.Name, &file.MIME, &file.Size, &file.digest); err != nil {
			return nil, err
		}
		path, err := blobPath(file.digest)
		if err == nil {
			info, err := root.Lstat(path)
			file.Present = err == nil && info.Mode().IsRegular()
			if file.Present && AttachmentMIME(file.Name) == unknownAttachmentMIME {
				file.Name, file.MIME = sniffAttachment(root, path, file.Name, file.MIME)
			}
		}
		file.Preview = attachmentPreview(file.MIME)
		out = append(out, file)
	}
	return out, rows.Err()
}

func OpenAttachment(ctx context.Context, db *sql.DB, root *os.Root, task, id string) (Attachment, *os.File, error) {
	a := Attachment{ID: id}
	if err := db.QueryRowContext(ctx, `SELECT a.name,a.mime,a.size,a.sha256 FROM attachments a
		WHERE a.task_id=? AND a.id=? AND a.deleted=0
		AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id=a.task_id AND t.purged=1)`, task, id).Scan(&a.Name, &a.MIME, &a.Size, &a.digest); err != nil {
		return a, nil, err
	}
	path, err := blobPath(a.digest)
	if err != nil {
		return a, nil, fs.ErrInvalid
	}
	f, err := openBlob(root, path)
	if err == nil && AttachmentMIME(a.Name) == unknownAttachmentMIME {
		a.Name, a.MIME = sniffAttachment(root, path, a.Name, a.MIME)
	}
	return a, f, err
}

// CommittedAttachment is the reply for an upload whose attachment row and blob
// were just committed. It is built from the values the transaction wrote and
// the bounded header read while the bytes were copied, so it never reads the
// store back: a purge that lands after COMMIT cannot turn a successful upload
// into a missing record.
func CommittedAttachment(id, name string, size uint64, digest string, head []byte) Attachment {
	file := Attachment{
		ID:      id,
		Name:    name,
		MIME:    AttachmentMIME(name),
		Size:    size,
		Present: true,
		digest:  digest,
	}
	if file.MIME == unknownAttachmentMIME {
		file.Name, file.MIME = sniffName(file.Name, file.MIME, head)
	}
	file.Preview = attachmentPreview(file.MIME)
	return file
}

// attachmentPreview names how the UI shows a type, or nothing.
func attachmentPreview(mime string) string {
	switch mime {
	case "image/png", "image/jpeg", "image/gif", "image/webp":
		return "image"
	case "application/pdf":
		return "pdf"
	}
	return ""
}

func ValidBlobDigest(digest string) bool {
	return len(digest) == 64 && strings.Trim(digest, "0123456789abcdef") == ""
}

func blobPath(digest string) (string, error) {
	if !ValidBlobDigest(digest) {
		return "", errors.New("invalid attachment digest")
	}
	return "blobs/" + digest, nil
}

func openBlob(root *os.Root, path string) (*os.File, error) {
	info, err := root.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fs.ErrInvalid
	}
	file, err := root.Open(path)
	if err != nil {
		return nil, err
	}
	info, err = file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return nil, errors.Join(fs.ErrInvalid, err, file.Close())
	}
	return file, nil
}

const unknownAttachmentMIME = "application/octet-stream"

// AttachmentMIME guesses the content type from the file name as the Rust core does.
func AttachmentMIME(name string) string {
	dot := strings.LastIndexByte(name, '.')
	if dot < 0 {
		return unknownAttachmentMIME
	}
	ext := lowerASCII(name[dot+1:])
	switch ext {
	case "png", "gif", "webp", "heic":
		return "image/" + ext
	case "jpg", "jpeg":
		return "image/jpeg"
	case "svg":
		return "image/svg+xml"
	case "pdf", "json", "zip":
		return "application/" + ext
	case "txt", "md", "log":
		return "text/plain"
	case "html", "htm":
		return "text/html"
	case "mp3":
		return "audio/mpeg"
	case "m4a":
		return "audio/mp4"
	case "mp4":
		return "video/mp4"
	case "mov":
		return "video/quicktime"
	}
	return unknownAttachmentMIME
}

// lowerASCII folds only A-Z, as Rust's to_ascii_lowercase does. A Unicode fold
// (strings.ToLower) would turn "GİF" into "gif" and claim a MIME type the
// reference leaves to content sniffing.
func lowerASCII(text string) string {
	folded := []byte(text)
	for i, c := range folded {
		if 'A' <= c && c <= 'Z' {
			folded[i] = c + ('a' - 'A')
		}
	}
	return string(folded)
}

func sniffAttachment(root *os.Root, path, name, mime string) (string, string) {
	file, err := openBlob(root, path)
	if err != nil {
		return name, mime
	}
	defer file.Close()
	var header [16]byte
	n, _ := io.ReadFull(file, header[:])
	return sniffName(name, mime, header[:n])
}

// sniffName applies the Rust R85 content sniffing to a bounded header: a name
// that tells no type is helped by the bytes and keeps its extension when it has
// one, exactly as the Rust core does.
func sniffName(name, mime string, head []byte) (string, string) {
	headText := string(head)
	brand := func(s string) bool { return len(head) >= 12 && string(head[4:12]) == "ftyp"+s }
	var ext, kind string
	switch {
	case strings.HasPrefix(headText, "\xff\xd8\xff"):
		ext, kind = "jpg", "image/jpeg"
	case strings.HasPrefix(headText, "\x89PNG\r\n\x1a\n"):
		ext, kind = "png", "image/png"
	case strings.HasPrefix(headText, "GIF87a"), strings.HasPrefix(headText, "GIF89a"):
		ext, kind = "gif", "image/gif"
	case strings.HasPrefix(headText, "%PDF-"):
		ext, kind = "pdf", "application/pdf"
	case len(head) >= 12 && string(head[:4]) == "RIFF" && string(head[8:12]) == "WEBP":
		ext, kind = "webp", "image/webp"
	case brand("heic"), brand("heix"), brand("mif1"), brand("msf1"):
		ext, kind = "heic", "image/heic"
	case brand("qt  "):
		ext, kind = "mov", "video/quicktime"
	case brand("M4A "):
		ext, kind = "m4a", "audio/mp4"
	case brand("isom"), brand("mp41"), brand("mp42"):
		ext, kind = "mp4", "video/mp4"
	default:
		return name, mime
	}
	if !strings.Contains(name, ".") {
		name += "." + ext
	}
	return name, kind
}
