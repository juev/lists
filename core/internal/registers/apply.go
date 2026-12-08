package registers

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"unicode/utf8"

	"github.com/juev/lists/core/internal/hlc"
)

const maxKeyBytes = 200

func ValidKey(key string) bool {
	return len(key) > 0 && len(key) <= maxKeyBytes && utf8.ValidString(key)
}

type Change struct {
	Kind  string          `json:"k"`
	ID    string          `json:"i"`
	Field string          `json:"f"`
	Value json.RawMessage `json:"v"`
	Stamp string          `json:"t"`
}

// Apply writes a strictly newer register. Its derived rows must be updated by
// the caller in the same transaction, before committing.
func Apply(ctx context.Context, tx *sql.Tx, c Change, local bool) (bool, error) {
	for _, key := range []string{c.Kind, c.ID, c.Field} {
		if !ValidKey(key) {
			return false, errors.New("invalid register key")
		}
	}
	if !hlc.Valid(c.Stamp) || !utf8.Valid(c.Value) || !json.Valid(c.Value) {
		return false, errors.New("invalid register stamp or value")
	}
	res, err := tx.ExecContext(ctx, `INSERT INTO fields (kind,id,field,value,stamp,dirty) VALUES (?,?,?,?,?,?)
		ON CONFLICT (kind,id,field) DO UPDATE SET value=excluded.value, stamp=excluded.stamp, dirty=excluded.dirty
		WHERE excluded.stamp > fields.stamp`, c.Kind, c.ID, c.Field, string(c.Value), c.Stamp, local)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n == 1, err
}
