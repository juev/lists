package store

import (
	"context"
	"database/sql"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/juev/lists/core/internal/hlc"
	"github.com/juev/lists/core/internal/ordering"
)

var ErrListName = errors.New("list name is empty")
var ErrDeleteInbox = errors.New("the inbox cannot be deleted")
var ErrListSort = errors.New("invalid list sort")

func SetTodaySort(ctx context.Context, db *sql.DB, value string, now time.Time) error {
	if listSort(value, "") == "" {
		return ErrListSort
	}
	return updateList(ctx, db, "inbox", now, func(*sql.Tx, *hlc.Clock) (taskField, error) {
		return taskField{"today_sort", value}, nil
	})
}

func CreateList(ctx context.Context, db *sql.DB, name string, now time.Time) (string, map[string]any, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", nil, ErrListName
	}
	id := newTaskID(now)
	var result map[string]any
	err := writeTransaction(ctx, db, func(tx *sql.Tx) error {
		var last string
		if err := tx.QueryRowContext(ctx, `SELECT coalesce(max(pos),'') FROM lists WHERE id!='inbox'`).Scan(&last); err != nil {
			return err
		}
		clock, err := loadWriteClock(ctx, tx)
		if err != nil {
			return err
		}
		if err := writeFields(ctx, tx, clock, now, "list", id, []taskField{{"name", name}, {"pos", ordering.Between(last, "")}}); err != nil {
			return err
		}
		if err := materializeEntity(ctx, tx, "list", id); err != nil {
			return err
		}
		lists, err := overviewLists(ctx, tx, id)
		if err != nil {
			return err
		}
		if len(lists) != 1 {
			return errors.New("new list could not be read")
		}
		result = lists[0]
		return nil
	})
	return id, result, err
}

func SetListField(ctx context.Context, db *sql.DB, id, field, text string, now time.Time) error {
	var value any = text
	switch field {
	case "name":
		name := strings.TrimSpace(text)
		if name == "" {
			return ErrListName
		}
		value = name
	case "color", "icon":
	case "sort":
		switch text {
		case "manual", "due", "priority", "title", "start":
		default:
			return ErrListSort
		}
	case "archived", "show_done", "default_due":
		if text != "true" && text != "false" {
			return errors.New("expected true or false")
		}
		if field == "archived" && id == "inbox" {
			return errors.New("the inbox cannot be archived")
		}
		value = text == "true"
	case "default_priority":
		priority, err := strconv.Atoi(text)
		if err != nil || priority < 0 || priority > 3 {
			return errors.New("invalid list default priority")
		}
		value = priority
	default:
		return errors.New("invalid list field")
	}
	return updateList(ctx, db, id, now, func(*sql.Tx, *hlc.Clock) (taskField, error) {
		return taskField{field, value}, nil
	})
}

func MoveList(ctx context.Context, db *sql.DB, id, after string, now time.Time) error {
	if id == "inbox" {
		return errors.New("the inbox cannot be moved")
	}
	return updateList(ctx, db, id, now, func(tx *sql.Tx, _ *hlc.Clock) (taskField, error) {
		rows, err := tx.QueryContext(ctx, `SELECT id,pos FROM lists WHERE deleted=0 AND id!='inbox' AND id!=? ORDER BY pos,id`, id)
		if err != nil {
			return taskField{}, err
		}
		pos, err := siblingPosition(rows, after)
		return taskField{"pos", pos}, err
	})
}

func siblingPosition(rows *sql.Rows, after string) (string, error) {
	defer rows.Close()
	var first, lo, hi string
	var seen, anchor bool
	for rows.Next() {
		var sibling, pos string
		if err := rows.Scan(&sibling, &pos); err != nil {
			return "", err
		}
		if !seen {
			first, seen = pos, true
		}
		if anchor {
			hi = pos
			break
		}
		if sibling == after {
			lo, anchor = pos, true
		}
	}
	if !anchor {
		hi = first
	}
	return ordering.Between(lo, hi), rows.Err()
}

func DeleteList(ctx context.Context, db *sql.DB, id string, now time.Time) error {
	if id == "inbox" {
		return ErrDeleteInbox
	}
	return updateList(ctx, db, id, now, func(tx *sql.Tx, clock *hlc.Clock) (taskField, error) {
		roots, err := scanIDs(ctx, tx, `SELECT id FROM tasks WHERE eff_list=? AND eff_parent IS NULL AND deleted=0 ORDER BY id`, id)
		if err != nil {
			return taskField{}, err
		}
		deleted := taskField{"deleted", true}
		for _, task := range roots {
			if err := writeFields(ctx, tx, clock, now, "task", task, []taskField{deleted}); err != nil {
				return taskField{}, err
			}
			if err := materializeTask(ctx, tx, task); err != nil {
				return taskField{}, err
			}
		}
		return deleted, nil
	})
}

func updateList(ctx context.Context, db *sql.DB, id string, now time.Time, prepare func(*sql.Tx, *hlc.Clock) (taskField, error)) error {
	return writeTransaction(ctx, db, func(tx *sql.Tx) error {
		var found int
		if err := tx.QueryRowContext(ctx, `SELECT 1 FROM lists WHERE id=? AND deleted=0`, id).Scan(&found); err != nil {
			return err
		}
		clock, err := loadWriteClock(ctx, tx)
		if err != nil {
			return err
		}
		field, err := prepare(tx, clock)
		if err != nil {
			return err
		}
		if err := writeFields(ctx, tx, clock, now, "list", id, []taskField{field}); err != nil {
			return err
		}
		if err := materializeEntity(ctx, tx, "list", id); err != nil {
			return err
		}
		if field.name == "deleted" {
			return rebuildTree(ctx, tx)
		}
		return nil
	})
}
