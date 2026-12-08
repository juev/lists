package store

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"io/fs"
	"os"
	"strings"
)

type Attachment struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	MIME    string `json:"mime"`
	Size    uint64 `json:"size"`
	Present bool   `json:"present"`
	Preview string `json:"preview"`
	digest  string
}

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
			if file.Present && attachmentMIME(file.Name) == unknownAttachmentMIME {
				file.Name, file.MIME = sniffAttachment(root, path, file.Name, file.MIME)
			}
		}
		switch file.MIME {
		case "image/png", "image/jpeg", "image/gif", "image/webp":
			file.Preview = "image"
		case "application/pdf":
			file.Preview = "pdf"
		}
		out = append(out, file)
	}
	return out, rows.Err()
}

func OpenAttachment(ctx context.Context, db *sql.DB, root *os.Root, task, id string) (Attachment, *os.File, error) {
	a := Attachment{ID: id}
	if err := db.QueryRowContext(ctx, `SELECT name,mime,size,sha256 FROM attachments WHERE task_id=? AND id=? AND deleted=0`, task, id).Scan(&a.Name, &a.MIME, &a.Size, &a.digest); err != nil {
		return a, nil, err
	}
	path, err := blobPath(a.digest)
	if err != nil {
		return a, nil, fs.ErrInvalid
	}
	f, err := openBlob(root, path)
	if err == nil && attachmentMIME(a.Name) == unknownAttachmentMIME {
		a.Name, a.MIME = sniffAttachment(root, path, a.Name, a.MIME)
	}
	return a, f, err
}

func blobPath(digest string) (string, error) {
	if len(digest) != 64 || strings.Trim(digest, "0123456789abcdef") != "" {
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

func attachmentMIME(name string) string {
	dot := strings.LastIndexByte(name, '.')
	if dot < 0 {
		return unknownAttachmentMIME
	}
	ext := strings.ToLower(name[dot+1:])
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

func sniffAttachment(root *os.Root, path, name, mime string) (string, string) {
	file, err := openBlob(root, path)
	if err != nil {
		return name, mime
	}
	defer file.Close()
	var header [16]byte
	n, _ := io.ReadFull(file, header[:])
	head := string(header[:n])
	brand := func(s string) bool { return len(head) >= 12 && head[4:12] == "ftyp"+s }
	var ext, kind string
	switch {
	case strings.HasPrefix(head, "\xff\xd8\xff"):
		ext, kind = "jpg", "image/jpeg"
	case strings.HasPrefix(head, "\x89PNG\r\n\x1a\n"):
		ext, kind = "png", "image/png"
	case strings.HasPrefix(head, "GIF87a"), strings.HasPrefix(head, "GIF89a"):
		ext, kind = "gif", "image/gif"
	case strings.HasPrefix(head, "%PDF-"):
		ext, kind = "pdf", "application/pdf"
	case len(head) >= 12 && head[:4] == "RIFF" && head[8:12] == "WEBP":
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
