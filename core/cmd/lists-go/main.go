package main

import (
	"context"
	"database/sql"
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

func list(ctx context.Context, out io.Writer, dir string) error {
	path, err := filepath.Abs(filepath.Join(dir, "lists.sqlite"))
	if err != nil {
		return err
	}
	dsn := url.URL{Scheme: "file", Path: path, RawQuery: "mode=ro"}
	db, err := sql.Open("sqlite3", dsn.String())
	if err != nil {
		return err
	}
	defer db.Close()
	tasks, err := store.AllTasks(ctx, db, time.Now())
	if err != nil {
		return err
	}
	for _, task := range tasks {
		if _, err := fmt.Fprintf(out, "%s\t%s\t%s\n", task.ListID, task.Due.String, task.Title); err != nil {
			return err
		}
	}
	return nil
}

func main() {
	if len(os.Args) != 3 || os.Args[2] != "list" {
		log.Fatal("usage: lists-go DATA_DIR list")
	}
	if err := list(context.Background(), os.Stdout, os.Args[1]); err != nil {
		log.Fatal(err)
	}
}
