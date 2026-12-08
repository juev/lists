package store

import (
	"archive/zip"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const max2DoEntry = 512 << 20

type import2DoFile struct {
	name  string
	entry *zip.File
}

// Import2Do reads only the database and referenced files from a .2dodb backup.
func Import2Do(ctx context.Context, db *sql.DB, root *os.Root, archive string, now time.Time) (ImportReport, error) {
	z, err := zip.OpenReader(archive)
	if err != nil && !errors.Is(err, zip.ErrInsecurePath) {
		return ImportReport{}, fmt.Errorf("not a 2Do backup: %w", err)
	}
	defer z.Close()
	entries := map[string]*zip.File{}
	for _, f := range z.File {
		if !f.Mode().IsRegular() || !fs.ValidPath(f.Name) || strings.Contains(f.Name, `\`) {
			continue
		}
		if f.Name != "2do.db" && !strings.HasPrefix(f.Name, "2DoBackupPayload/Attachments/") {
			continue
		}
		if entries[f.Name] != nil {
			return ImportReport{}, errors.New("duplicate entry in 2Do backup")
		}
		entries[f.Name] = f
	}
	entry := entries["2do.db"]
	if entry == nil {
		return ImportReport{}, errors.New("the backup has no 2do.db inside")
	}
	if entry.UncompressedSize64 > max2DoEntry {
		return ImportReport{}, errors.New("2Do database exceeds the archive entry limit")
	}
	dir, err := os.MkdirTemp("", "lists-2do-")
	if err != nil {
		return ImportReport{}, err
	}
	defer os.RemoveAll(dir)
	file := filepath.Join(dir, "2do.db")
	if err := copy2DoDatabase(entry, file); err != nil {
		return ImportReport{}, err
	}
	uri := url.URL{Scheme: "file", Path: file, RawQuery: "mode=ro&immutable=1&_pragma=trusted_schema(0)"}
	source, err := sql.Open("sqlite3", uri.String())
	if err != nil {
		return ImportReport{}, err
	}
	defer source.Close()
	doc, notes, err := read2Do(ctx, source, entries, now)
	if err != nil {
		return ImportReport{}, err
	}
	blobs, err := root.OpenRoot("blobs")
	if err != nil {
		return ImportReport{}, err
	}
	defer blobs.Close()
	doc.blobs = blobs
	return writeImport(ctx, db, "2Do", doc, notes, now)
}

func copy2DoDatabase(entry *zip.File, path string) error {
	in, err := entry.Open()
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	n, err := io.Copy(out, io.LimitReader(in, max2DoEntry+1))
	if n > max2DoEntry {
		err = errors.New("2Do database exceeds the archive entry limit")
	}
	return errors.Join(err, out.Close())
}

func import2DoBlob(blobs *os.Root, file import2DoFile, now time.Time) (int64, string, error) {
	if file.entry.UncompressedSize64 > max2DoEntry {
		return 0, "", ErrFileLimit
	}
	in, err := file.entry.Open()
	if err != nil {
		return 0, "", err
	}
	defer in.Close()
	part := ".upload-" + newTaskID(now) + ".part"
	size, digest, err := stageAttachmentBlob(blobs, part, in, max2DoEntry)
	if err != nil {
		return 0, "", err
	}
	defer blobs.Remove(part)
	return size, digest, publishAttachmentBlob(blobs, part, digest, size)
}

func read2Do(ctx context.Context, db *sql.DB, entries map[string]*zip.File, now time.Time) (doc importDocument, notes []string, err error) {
	var inbox string
	if err = importRows(ctx, db, `SELECT uid,coalesce(title,''),coalesce(colorhex,''),isinboxcal!=0 FROM calendars
		WHERE isdeleted=0 AND (listtype=0 OR isinboxcal=1) AND coalesce(smartsearch,'')='' ORDER BY displayorder`, func(r *sql.Rows) error {
		var id, title, color string
		var isInbox bool
		if err := r.Scan(&id, &title, &color, &isInbox); err != nil {
			return err
		}
		if isInbox {
			inbox = id
		} else {
			doc.Lists = append(doc.Lists, importRow{"id": importText(id), "name": importText(title), "color": importText(color)})
		}
		return nil
	}); err != nil {
		return
	}
	var hasFiles bool
	if err = db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='taskattachments')`).Scan(&hasFiles); err != nil {
		return
	}
	if hasFiles {
		doc.files = map[string][]import2DoFile{}
		if err = importRows(ctx, db, `SELECT taskuid,coalesce(displayname,''),coalesce(fileextension,''),relativepath FROM taskattachments
			WHERE isdeleted=0 AND relativepath IS NOT NULL ORDER BY orderindex`, func(r *sql.Rows) error {
			var id, name, ext, path string
			if err := r.Scan(&id, &name, &ext, &path); err != nil {
				return err
			}
			if entry := entries["2DoBackupPayload/Attachments/"+path]; entry != nil {
				if name == "" {
					name = "attachment." + ext
				} else if ext != "" && !strings.HasSuffix(strings.ToLower(name), "."+strings.ToLower(ext)) {
					name += "." + ext
				}
				doc.files[id] = append(doc.files[id], import2DoFile{name, entry})
			}
			return nil
		}); err != nil {
			return
		}
	}
	var converted, unknown, oddPriority int
	if err = importRows(ctx, db, `SELECT uid,calendaruid,title,coalesce(notes,''),duedate,coalesce(duetime,999999),startdate,priority,
		iscompleted!=0,coalesce(completeddate,0),coalesce(tags,''),coalesce(parent,''),tasktype,repeattype,coalesce(url,''),
		repeatvalue,recurrence,recurrenceendtype,recurrenceendrepeats,recurrenceenddate FROM tasks WHERE isdeleted=0 ORDER BY displayorder,primid`, func(r *sql.Rows) error {
		var id, list, title, body, tags, parent, link string
		var due, hour, start, done, endDate float64
		var priority, kind, repeatKind, interval, mode, end, endCount int64
		var completed bool
		if err := r.Scan(&id, &list, &title, &body, &due, &hour, &start, &priority, &completed, &done, &tags, &parent, &kind, &repeatKind, &link,
			&interval, &mode, &end, &endCount, &endDate); err != nil {
			return err
		}
		task := importRow{"id": importText(id), "title": importText(title)}
		if list != inbox {
			task["list"] = importText(list)
		}
		if parent != "" {
			task["parent"] = importText(parent)
		}
		if kind == 2 {
			task["project"] = json.RawMessage("true")
		}
		if link != "" && !strings.Contains(body, link) {
			body = strings.TrimSpace(body + "\n" + link)
		}
		task["notes"] = importText(body)
		dueDay := twoDoDate(due)
		startDay := twoDoDate(start)
		if !dueDay.IsZero() {
			text := dueDay.Format(dateLayout)
			if hour >= 0 && hour < 2400 && int(hour)%100 < 60 {
				text += fmt.Sprintf("T%02d:%02d", int(hour)/100, int(hour)%100)
			}
			task["due"] = importText(text)
		}
		if !startDay.IsZero() {
			layout := dateLayout
			if startDay.Hour() != 0 || startDay.Minute() != 0 || startDay.Second() != 0 {
				layout = "2006-01-02T15:04"
			}
			task["start"] = importText(startDay.Format(layout))
		}
		switch {
		case priority >= 1 && priority <= 4:
			task["priority"] = importText("high")
		case priority == 5:
			task["priority"] = importText("medium")
		case priority >= 6 && priority <= 9:
			task["priority"] = importText("low")
		case priority != 0 && priority != 10:
			oddPriority++
		}
		if completed {
			when := now
			if done > 0 && done < float64(time.Date(10000, 1, 1, 0, 0, 0, 0, time.UTC).Unix()) {
				when = time.Unix(int64(done), 0).In(now.Location())
			}
			task["done"] = importText(when.Format("2006-01-02T15:04"))
		}
		var labels []string
		for i, part := range strings.Split(tags, "_~|$$@$$|~_") {
			if i%8 == 0 && strings.TrimSpace(part) != "" {
				labels = append(labels, part)
			}
		}
		if repeatKind != 0 {
			if dueDay.IsZero() {
				dueDay = startDay
			}
			if rule := twoDoRepeat(repeatKind, interval, mode, end, endCount, endDate, dueDay); rule != nil {
				converted++
				task["repeat"], _ = json.Marshal(rule)
			} else {
				unknown++
				labels = append(labels, "2do-repeat")
			}
		}
		task["tags"], _ = json.Marshal(labels)
		doc.Tasks = append(doc.Tasks, task)
		return nil
	}); err != nil {
		return
	}
	if converted > 0 {
		notes = append(notes, fmt.Sprintf("%d repeat rules were converted.", converted))
	}
	if unknown > 0 {
		notes = append(notes, fmt.Sprintf("%d repeating tasks use a rule this importer does not know; they were tagged #2do-repeat: set the repeat again.", unknown))
	}
	if oddPriority > 0 {
		notes = append(notes, fmt.Sprintf("%d tasks had a priority value this importer does not know; it was left unset.", oddPriority))
	}
	notes = append(notes, "Alarms, locations, actions, smart lists and list groups are not imported.")
	return
}

func twoDoDate(seconds float64) time.Time {
	if seconds <= 0 || seconds >= 6000000000 || math.IsNaN(seconds) {
		return time.Time{}
	}
	return time.Unix(int64(seconds), 0).UTC()
}

func twoDoRepeat(kind, value, mode, end, count int64, endDate float64, anchor time.Time) *repeat {
	interval := uint32(1)
	rule := &repeat{Interval: &interval, FromDone: mode == 2}
	switch {
	case kind >= 1 && kind <= 127:
		rule.Freq, interval = "weekly", uint32(min(999, max(1, value)))
		for i := range 7 {
			if kind&(64>>i) != 0 {
				rule.Weekdays = append(rule.Weekdays, uint32(i+1))
			}
		}
		if !anchor.IsZero() && len(rule.Weekdays) == 1 && rule.Weekdays[0] == uint32((int(anchor.Weekday())+6)%7+1) {
			rule.Weekdays = nil
		}
	case kind >= 256 && kind <= 259 && value >= 1 && value <= 999:
		rule.Freq, interval = []string{"daily", "weekly", "monthly", "yearly"}[kind-256], uint32(value)
		if rule.Freq == "monthly" && !rule.FromDone && !anchor.IsZero() {
			d := uint32(anchor.Day())
			rule.Monthday = &d
		}
	case kind >= 260 && kind <= 266 && value >= 1 && value <= 6:
		rule.Freq = "monthly"
		n, d := int32(value), uint32(kind-259)
		if n == 6 {
			n = -1
		}
		rule.Nth, rule.NthWeekday = &n, &d
	default:
		return nil
	}
	if end == 1 {
		if d := twoDoDate(endDate); !d.IsZero() {
			date := d.Format(dateLayout)
			rule.Until = &date
		}
	} else if end == 2 && count > 0 {
		n := uint32(count)
		rule.Count = &n
	}
	return rule
}
