package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/url"
	"os"
	"path/filepath"
	"time"

	"github.com/juev/lists/core/internal/store"
	_ "github.com/ncruces/go-sqlite3/driver"
)

func openDatabase(dir, mode string) (*sql.DB, error) {
	path, err := filepath.Abs(filepath.Join(dir, "lists.sqlite"))
	if err != nil {
		return nil, err
	}
	dsn := url.URL{Scheme: "file", Path: path, RawQuery: "mode=" + mode}
	return sql.Open("sqlite3", dsn.String())
}

func list(ctx context.Context, out io.Writer, dir, mode string) error {
	db, err := openDatabase(dir, "ro")
	if err != nil {
		return err
	}
	defer db.Close()
	var tasks []store.OpenTask
	if mode == "completed" {
		tasks, err = store.CompletedTasks(ctx, db)
	} else {
		tasks, err = store.AllTasks(ctx, db, time.Now())
	}
	if err != nil {
		return err
	}
	if mode != "list" {
		return json.NewEncoder(out).Encode(tasks)
	}
	for _, task := range tasks {
		if _, err := fmt.Fprintf(out, "%s	%s	%s\n", task.ListID, task.DueText(), task.Title); err != nil {
			return err
		}
	}
	return nil
}

func run(ctx context.Context, out io.Writer, args []string) error {
	if len(args) == 2 && (args[1] == "list" || args[1] == "list-json") {
		return list(ctx, out, args[0], args[1])
	}
	if len(args) == 3 && args[1] == "list-json" && args[2] == "completed" {
		return list(ctx, out, args[0], args[2])
	}
	if len(args) == 4 && args[1] == "rename" {
		db, err := openDatabase(args[0], "rw")
		if err != nil {
			return err
		}
		return errors.Join(store.RenameTask(ctx, db, args[2], args[3], time.Now()), db.Close())
	}
	return errors.New("usage: lists-go DATA_DIR list | list-json [completed] | rename ID TITLE")
}

func main() {
	if err := run(context.Background(), os.Stdout, os.Args[1:]); err != nil {
		log.Fatal(err)
	}
}
