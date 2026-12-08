package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"sync"
	"time"

	"github.com/juev/lists/core/internal/hlc"
)

// History is kept in memory and belongs to one open store.
type History struct {
	db        *sql.DB
	mu        sync.Mutex
	stacks    map[string][][]*undoStep
	groups    map[string][]*undoStep
	revisions map[string]uint64
}

type historyScopeKey struct{}
type historyScope struct {
	history *History
	actor   string
}

type undoObject struct{ kind, id string }
type undoRegister struct {
	undoObject
	field string
}
type undoValue struct {
	before            json.RawMessage
	previous, written string
}
type undoStep struct {
	objects map[undoObject]bool
	values  map[undoRegister]undoValue
	order   []undoRegister
}

func NewHistory(db *sql.DB) *History {
	return &History{db: db, stacks: map[string][][]*undoStep{}, groups: map[string][]*undoStep{}, revisions: map[string]uint64{}}
}

func (h *History) ForActor(ctx context.Context, actor string) context.Context {
	return context.WithValue(ctx, historyScopeKey{}, historyScope{h, actor})
}

func (h *History) BeginGroup(actor string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.groups[actor] = nil
}

func (h *History) EndGroup(actor string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	group := h.groups[actor]
	delete(h.groups, actor)
	if len(group) != 0 {
		h.push(actor, group)
	}
}

func (h *History) Status(actor string) (canUndo bool, revision uint64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.stacks[actor]) != 0, h.revisions[actor]
}

func writeUndoTransaction(ctx context.Context, db *sql.DB, write func(*sql.Tx, *undoStep) error) error {
	scope, ok := ctx.Value(historyScopeKey{}).(historyScope)
	if !ok {
		return writeTransaction(ctx, db, func(tx *sql.Tx) error { return write(tx, nil) })
	}
	h := scope.history
	if h.db != db {
		return errors.New("undo history belongs to another store")
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	step := &undoStep{objects: map[undoObject]bool{}, values: map[undoRegister]undoValue{}}
	if err := writeTransaction(ctx, db, func(tx *sql.Tx) error { return write(tx, step) }); err != nil {
		return err
	}
	if len(step.order) != 0 {
		if group, open := h.groups[scope.actor]; open {
			h.groups[scope.actor] = append(group, step)
		} else {
			h.push(scope.actor, []*undoStep{step})
		}
	}
	return nil
}

func (h *History) push(actor string, action []*undoStep) {
	stack := h.stacks[actor]
	if len(stack) != 0 && len(action) == 1 && len(stack[len(stack)-1]) == 1 {
		step, last := action[0], stack[len(stack)-1][0]
		if len(step.order) == 1 && len(last.order) == 1 {
			key := step.order[0]
			if key == last.order[0] && key.kind == "task" && (key.field == "title" || key.field == "notes") {
				value := last.values[key]
				value.written = step.values[key].written
				last.values[key] = value
				return
			}
		}
	}
	if len(stack) >= 100 {
		stack = slices.Delete(stack, 0, 1)
	}
	h.stacks[actor] = append(stack, action)
	h.revisions[actor]++
}

func (s *undoStep) note(ctx context.Context, tx *sql.Tx, key undoRegister, stamp string) error {
	if _, known := s.objects[key.undoObject]; !known {
		var existed bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM fields WHERE kind=? AND id=?)`, key.kind, key.id).Scan(&existed); err != nil {
			return err
		}
		s.objects[key.undoObject] = existed
	}
	value, known := s.values[key]
	if !known {
		var before string
		err := tx.QueryRowContext(ctx, `SELECT value,stamp FROM fields WHERE kind=? AND id=? AND field=?`, key.kind, key.id, key.field).Scan(&before, &value.previous)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err == nil && json.Valid([]byte(before)) {
			value.before = json.RawMessage(before)
		}
		s.order = append(s.order, key)
	}
	value.written = stamp
	s.values[key] = value
	return nil
}

func (h *History) Undo(ctx context.Context, actor string, now time.Time) (int, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	stack := h.stacks[actor]
	if len(stack) == 0 {
		return 0, nil
	}
	action := stack[len(stack)-1]
	count := 0
	restamps := map[string]string{}
	err := writeTransaction(ctx, h.db, func(tx *sql.Tx) error {
		clock, err := loadWriteClock(ctx, tx)
		if err != nil {
			return err
		}
		for _, step := range slices.Backward(action) {
			reverted, err := step.revert(ctx, tx, clock, now, restamps)
			if err != nil {
				return err
			}
			if reverted {
				count++
			}
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	h.stacks[actor] = slices.Delete(stack, len(stack)-1, len(stack))
	if len(restamps) != 0 {
		for _, stack := range h.stacks {
			for _, action := range stack {
				for _, older := range action {
					for key, value := range older.values {
						if stamp := restamps[value.written]; stamp != "" {
							value.written = stamp
							older.values[key] = value
						}
					}
				}
			}
		}
	}
	return count, nil
}

func (s *undoStep) revert(ctx context.Context, tx *sql.Tx, clock *hlc.Clock, now time.Time, restamps map[string]string) (bool, error) {
	for key, value := range s.values {
		var stamp string
		err := tx.QueryRowContext(ctx, `SELECT stamp FROM fields WHERE kind=? AND id=? AND field=?`, key.kind, key.id, key.field).Scan(&stamp)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return false, err
		}
		if stamp != value.written {
			return false, nil
		}
	}
	for object, existed := range s.objects {
		if existed {
			continue
		}
		fields := []taskField{{"deleted", true}}
		if _, occurrence := s.values[undoRegister{object, "log_of"}]; object.kind == "task" && occurrence {
			fields = nil
			for _, field := range []string{"done", "wont"} {
				if _, touched := s.values[undoRegister{object, field}]; touched {
					fields = append(fields, taskField{field, nil})
				}
			}
		}
		if err := writeFields(ctx, tx, clock, now, object.kind, object.id, fields); err != nil {
			return false, err
		}
	}
	for _, key := range slices.Backward(s.order) {
		if !s.objects[key.undoObject] {
			continue
		}
		value := s.values[key]
		stamp, err := writeField(ctx, tx, clock, now, key.kind, key.id, taskField{key.field, value.before}, nil)
		if err != nil {
			return false, err
		}
		if value.previous != "" {
			restamps[value.previous] = stamp
		}
	}
	for object := range s.objects {
		if err := materializeEntity(ctx, tx, object.kind, object.id); err != nil {
			return false, err
		}
	}
	return true, rebuildTree(ctx, tx)
}
