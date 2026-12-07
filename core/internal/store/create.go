package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/juev/lists/core/internal/ordering"
)

// CreateTask appends a top-level task to the specified list.
func CreateTask(ctx context.Context, db *sql.DB, list, title string, now time.Time) (string, error) {
	title = strings.TrimSpace(title)
	if title == "" || !utf8.ValidString(title) {
		return "", errors.New("invalid title")
	}
	id := newTaskID(now)
	err := writeTask(ctx, db, id, now, func(tx *sql.Tx) ([]taskField, error) {
		var priority int64
		var dueToday bool
		var last, setting sql.NullString
		if err := tx.QueryRowContext(ctx, `SELECT default_priority,default_due,
			(SELECT max(pos) FROM tasks WHERE eff_list=?1 AND eff_parent IS NULL),
			(SELECT value FROM fields WHERE kind='settings' AND id='app' AND field='new_task_start')
			FROM lists WHERE id=?1 AND deleted=0`, list).Scan(&priority, &dueToday, &last, &setting); err != nil {
			return nil, fmt.Errorf("task list: %w", err)
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO tasks (id) VALUES (?)`, id); err != nil {
			return nil, err
		}
		fields := []taskField{{"list", list}, {"pos", ordering.Between(last.String, "")}, {"title", title}}
		y, m, d := now.Date()
		day := time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
		var days *uint32
		if json.Unmarshal([]byte(setting.String), &days) == nil && days != nil && *days <= 365 {
			start := day
			if !dueToday {
				start = day.AddDate(0, 0, int(*days))
			}
			fields = append(fields, taskField{"start", start.Format("2006-01-02")})
		}
		if dueToday {
			fields = append(fields, taskField{"due", day.Format("2006-01-02")})
		}
		if priority >= 1 && priority <= 3 {
			fields = append(fields, taskField{"priority", priority})
		}
		return fields, nil
	})
	if err != nil {
		return "", err
	}
	return id, nil
}

func newTaskID(now time.Time) string {
	var id [16]byte
	rand.Read(id[:])
	ms := uint64(now.UnixMilli())
	binary.BigEndian.PutUint32(id[:4], uint32(ms>>16))
	binary.BigEndian.PutUint16(id[4:6], uint16(ms))
	id[6] = id[6]&0x0f | 0x70
	id[8] = id[8]&0x3f | 0x80
	return formatUUID(id)
}

func formatUUID(id [16]byte) string {
	return fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:])
}
