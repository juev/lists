package main

import (
	"context"

	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"

	"os"
	"path/filepath"

	"strconv"
	"strings"
	"time"

	"github.com/juev/lists/core"
	"github.com/juev/lists/core/internal/folder"
	"github.com/juev/lists/core/internal/store"
	"github.com/juev/lists/core/internal/webdav"
)

var openDatabase = core.OpenDatabase

func list(ctx context.Context, out io.Writer, dir, mode string) error {
	db, err := openDatabase(dir, "ro")
	if err != nil {
		return err
	}
	defer db.Close()
	scope := mode
	if mode == "list" || mode == "list-json" {
		scope = "all"
	}
	tasks, err := core.Tasks(ctx, db, scope, time.Now())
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
	if (len(args) == 3 || len(args) == 4) && (args[1] == "webdav-exchange" || args[1] == "sealed-webdav-exchange" || args[1] == "webdav-attachments" || args[1] == "sealed-webdav-attachments" || args[1] == "webdav-compact" || args[1] == "sealed-webdav-compact" || args[1] == "sealed-webdav-change-passphrase") {
		var user string
		if len(args) == 4 {
			user = args[3]
		}
		remote, err := webdav.Open(ctx, args[2], user, os.Getenv("LISTS_PASSWORD"))
		if err != nil {
			return err
		}
		db, err := openDatabase(args[0], "rw")
		if err != nil {
			return err
		}
		defer db.Close()
		if args[1] == "sealed-webdav-change-passphrase" {
			return store.ChangeSealedPassphrase(ctx, db, remote, os.Getenv("LISTS_SYNC_PASSPHRASE"), os.Getenv("LISTS_SYNC_NEW_PASSPHRASE"))
		}
		if args[1] == "sealed-webdav-compact" {
			return store.CompactSealedWebDAV(ctx, db, remote, os.Getenv("LISTS_SYNC_PASSPHRASE"))
		}
		if args[1] == "webdav-compact" {
			return store.CompactWebDAV(ctx, db, remote)
		}
		if args[1] == "webdav-attachments" || args[1] == "sealed-webdav-attachments" {
			local, err := os.OpenRoot(args[0])
			if err != nil {
				return err
			}
			defer local.Close()
			var report store.AttachmentReport
			if args[1] == "sealed-webdav-attachments" {
				report, err = store.ExchangeSealedWebDAVAttachments(ctx, db, local, remote, os.Getenv("LISTS_SYNC_PASSPHRASE"))
			} else {
				report, err = store.ExchangeWebDAVAttachments(ctx, db, local, remote)
			}
			_, outputErr := fmt.Fprintf(out, "uploaded: %d, downloaded: %d, waiting: %d\n", report.Uploaded, report.Downloaded, report.Waiting)
			return errors.Join(err, outputErr)
		}
		var report store.ExchangeReport
		if args[1] == "sealed-webdav-exchange" {
			report, err = store.ExchangeSealedRegisters(ctx, db, remote, os.Getenv("LISTS_SYNC_PASSPHRASE"), time.Now())
		} else {
			report, err = store.ExchangeRegisters(ctx, db, remote, time.Now())
		}
		if err != nil {
			return err
		}
		_, err = fmt.Fprintf(out, "pulled: %d, pushed: %d\n", report.Pulled, report.Pushed)
		return err
	}
	if len(args) == 2 && args[0] == "folder-init" {
		remote, err := os.OpenRoot(args[1])
		if err != nil {
			return err
		}
		defer remote.Close()
		return store.InitializeFolder(folder.Store{Root: remote}, time.Now())
	}
	if len(args) == 3 && (args[1] == "folder-exchange" || args[1] == "sealed-folder-exchange" || args[1] == "folder-attachments" || args[1] == "sealed-folder-attachments" || args[1] == "folder-compact" || args[1] == "sealed-folder-compact" || args[1] == "sealed-folder-change-passphrase") {
		remote, err := os.OpenRoot(args[2])
		if err != nil {
			return err
		}
		defer remote.Close()
		db, err := openDatabase(args[0], "rw")
		if err != nil {
			return err
		}
		defer db.Close()
		transport := folder.Store{Root: remote}
		if args[1] == "sealed-folder-change-passphrase" {
			return store.ChangeSealedPassphrase(ctx, db, transport, os.Getenv("LISTS_SYNC_PASSPHRASE"), os.Getenv("LISTS_SYNC_NEW_PASSPHRASE"))
		}
		if args[1] == "sealed-folder-compact" {
			return store.CompactSealedFolder(ctx, db, transport, os.Getenv("LISTS_SYNC_PASSPHRASE"))
		}
		if args[1] == "folder-compact" {
			return store.CompactFolder(ctx, db, transport)
		}
		if args[1] == "folder-attachments" || args[1] == "sealed-folder-attachments" {
			local, err := os.OpenRoot(args[0])
			if err != nil {
				return err
			}
			defer local.Close()
			var report store.AttachmentReport
			if args[1] == "sealed-folder-attachments" {
				report, err = store.ExchangeSealedFolderAttachments(ctx, db, local, transport, os.Getenv("LISTS_SYNC_PASSPHRASE"))
			} else {
				report, err = store.ExchangeFolderAttachments(ctx, db, local, transport)
			}
			_, outputErr := fmt.Fprintf(out, "uploaded: %d, downloaded: %d, waiting: %d\n", report.Uploaded, report.Downloaded, report.Waiting)
			return errors.Join(err, outputErr)
		}
		var report store.ExchangeReport
		if args[1] == "sealed-folder-exchange" {
			report, err = store.ExchangeSealedRegisters(ctx, db, transport, os.Getenv("LISTS_SYNC_PASSPHRASE"), time.Now())
		} else {
			report, err = store.ExchangeRegisters(ctx, db, transport, time.Now())
		}
		if err != nil {
			return err
		}
		_, err = fmt.Fprintf(out, "pulled: %d, pushed: %d\n", report.Pulled, report.Pushed)
		return err
	}
	if (len(args) == 3 && (args[1] == "list-add" || args[1] == "list-delete")) || (len(args) == 5 && args[1] == "list-set") ||
		((len(args) == 3 || len(args) == 4) && args[1] == "list-move") {
		db, err := openDatabase(args[0], "rw")
		if err != nil {
			return err
		}
		switch args[1] {
		case "list-delete":
			return errors.Join(store.DeleteList(ctx, db, args[2], time.Now()), db.Close())
		case "list-move":
			var after string
			if len(args) == 4 {
				after = args[3]
			}
			return errors.Join(store.MoveList(ctx, db, args[2], after, time.Now()), db.Close())
		case "list-set":
			return errors.Join(store.SetListField(ctx, db, args[2], args[3], args[4], time.Now()), db.Close())
		}
		id, _, err := store.CreateList(ctx, db, args[2], time.Now())
		if err := errors.Join(err, db.Close()); err != nil {
			return err
		}
		_, err = fmt.Fprintln(out, id)
		return err
	}
	if len(args) == 2 && args[1] == "init" {
		return store.Initialize(ctx, args[0], time.Now())
	}
	if len(args) == 2 && args[1] == "migrate" {
		root, err := os.OpenRoot(args[0])
		if err != nil {
			return err
		}
		defer root.Close()
		db, err := openDatabase(root.Name(), "rw")
		if err != nil {
			return err
		}
		defer db.Close()
		return store.Migrate(ctx, db, root, time.Now())
	}
	if (len(args) == 3 || len(args) == 4) && args[1] == "quick-add" {
		db, err := openDatabase(args[0], "rw")
		if err != nil {
			return err
		}
		defer db.Close()
		var list string
		if len(args) == 4 {
			list = args[3]
		}
		task, err := store.QuickAdd(ctx, db, list, args[2], false, time.Now())
		if err != nil {
			return err
		}
		_, err = fmt.Fprintln(out, task.ID)
		return err
	}
	if len(args) == 3 && (args[1] == "import-json" || args[1] == "import-csv" || args[1] == "import-things" || args[1] == "import-2do") {
		db, err := openDatabase(args[0], "rw")
		if err != nil {
			return err
		}
		defer db.Close()
		now := time.Now()
		var report store.ImportReport
		switch args[1] {
		case "import-things":
			report, err = store.ImportThings(ctx, db, args[2], now)
		case "import-2do":
			root, openErr := os.OpenRoot(args[0])
			if openErr != nil {
				return openErr
			}
			defer root.Close()
			report, err = store.Import2Do(ctx, db, root, args[2], now)
		default:
			data, readErr := os.ReadFile(args[2])
			if readErr != nil {
				return readErr
			}
			if args[1] == "import-csv" {
				name := strings.TrimSuffix(filepath.Base(args[2]), filepath.Ext(args[2]))
				report, err = store.ImportCSV(ctx, db, name, data, now)
			} else {
				report, err = store.ImportJSON(ctx, db, data, now)
			}
		}
		if err != nil {
			return err
		}
		if _, err := fmt.Fprintf(out, "%s: %d lists, %d tasks, %d attachments\n", report.Source, report.Lists, report.Tasks, report.Attachments); err != nil {
			return err
		}
		for _, note := range report.Notes {
			if _, err := fmt.Fprintln(out, "-", note); err != nil {
				return err
			}
		}
		return nil
	}
	if (len(args) == 4 && args[1] == "filter-add") || (len(args) == 5 && args[1] == "filter-edit" && args[2] != "") ||
		(len(args) == 3 && args[1] == "filter-delete") {
		db, err := openDatabase(args[0], "rw")
		if err != nil {
			return err
		}
		defer db.Close()
		now := time.Now()
		switch args[1] {
		case "filter-edit":
			_, err = store.SaveFilter(ctx, db, args[2], args[3], args[4], now)
			return err
		case "filter-delete":
			return store.DeleteFilter(ctx, db, args[2], now)
		default:
			id, err := store.SaveFilter(ctx, db, "", args[2], args[3], now)
			if err != nil {
				return err
			}
			_, err = fmt.Fprintln(out, id)
			return err
		}
	}
	if (len(args) == 2 || len(args) == 3) && (args[1] == "export-json" || args[1] == "export-markdown") {
		root, err := os.OpenRoot(args[0])
		if err != nil {
			return err
		}
		defer root.Close()
		db, err := openDatabase(root.Name(), "ro")
		if err != nil {
			return err
		}
		defer db.Close()
		var listID string
		if len(args) == 3 {
			listID = args[2]
		}
		if args[1] == "export-markdown" {
			return store.ExportMarkdown(ctx, db, out, listID, time.Now())
		}
		return store.ExportJSON(ctx, db, root, out, listID, time.Now())
	}
	if len(args) == 3 && (args[1] == "backup" || args[1] == "restore-backup") {
		root, err := os.OpenRoot(args[0])
		if err != nil {
			return err
		}
		defer root.Close()
		if args[1] == "backup" {
			return store.WriteBackup(ctx, root, args[2], time.Now())
		}
		db, err := openDatabase(root.Name(), "rw")
		if err != nil {
			return err
		}
		defer db.Close()
		return store.RestoreBackup(ctx, db, root, args[2], time.Now())
	}
	if (len(args) == 3 && args[1] == "files-json") || (len(args) == 4 && (args[1] == "file" || args[1] == "attach")) {
		return attachment(ctx, out, args)
	}
	if len(args) == 2 && (args[1] == "list" || args[1] == "list-json") {
		return list(ctx, out, args[0], args[1])
	}
	if len(args) == 3 && args[1] == "list-json" {
		switch args[2] {
		case "completed", "wontdo", "trash", "upcoming":
			return list(ctx, out, args[0], args[2])
		}
		if prefix, id, ok := strings.Cut(args[2], ":"); ok && id != "" && (prefix == "project" || prefix == "filter") {
			return list(ctx, out, args[0], args[2])
		}
	}
	if len(args) == 3 && (args[1] == "complete" || args[1] == "wont-do" || args[1] == "undo-close" || args[1] == "delete" || args[1] == "restore") {
		db, err := openDatabase(args[0], "rw")
		if err != nil {
			return err
		}
		switch args[1] {
		case "undo-close":
			return errors.Join(store.UndoCloseTask(ctx, db, args[2], time.Now()), db.Close())
		case "delete", "restore":
			return errors.Join(store.SetTaskDeleted(ctx, db, args[2], args[1] == "delete", time.Now()), db.Close())
		}
		_, err = store.CompleteTask(ctx, db, args[2], args[1] == "wont-do", time.Now())
		return errors.Join(err, db.Close())
	}
	if (len(args) == 4 || len(args) == 5) && args[1] == "move-task" {
		kind, container, ok := strings.Cut(args[3], ":")
		if !ok || (kind != "list" && (kind != "parent" || container == "")) {
			return errors.New("expected list:ID or parent:ID")
		}
		var list, parent, after string
		if kind == "list" {
			list = container
		} else {
			parent = container
		}
		if len(args) == 5 {
			after = args[4]
		}
		db, err := openDatabase(args[0], "rw")
		if err != nil {
			return err
		}
		return errors.Join(store.MoveTask(ctx, db, args[2], list, parent, after, time.Now()), db.Close())
	}
	if len(args) == 4 && (args[1] == "rename" || args[1] == "note" || args[1] == "add" || args[1] == "add-project" || args[1] == "add-child" ||
		args[1] == "start" || args[1] == "due" || args[1] == "remind" || args[1] == "priority" ||
		args[1] == "repeat" || args[1] == "tag-add" || args[1] == "tag-remove" || args[1] == "project") {
		db, err := openDatabase(args[0], "rw")
		if err != nil {
			return err
		}
		switch args[1] {
		case "start", "due", "remind":
			return errors.Join(store.SetTaskDate(ctx, db, args[2], args[1], args[3], time.Now()), db.Close())
		case "repeat":
			return errors.Join(store.SetTaskRepeat(ctx, db, args[2], args[3], time.Now()), db.Close())
		case "project":
			if args[3] != "true" && args[3] != "false" {
				return errors.Join(errors.New("expected true or false"), db.Close())
			}
			return errors.Join(store.SetProject(ctx, db, args[2], args[3] == "true", time.Now()), db.Close())
		case "tag-add", "tag-remove":
			return errors.Join(store.SetTaskTag(ctx, db, args[2], args[3], args[1] == "tag-add", time.Now()), db.Close())
		case "priority":
			priority, err := strconv.Atoi(args[3])
			if err != nil {
				return errors.Join(errors.New("invalid priority"), db.Close())
			}
			return errors.Join(store.SetTaskPriority(ctx, db, args[2], priority, time.Now()), db.Close())
		case "add", "add-project", "add-child":
			var id string
			now := time.Now()
			switch args[1] {
			case "add-project":
				id, err = store.CreateProject(ctx, db, args[2], args[3], now)
			case "add-child":
				var task store.OpenTask
				task, err = store.CreateChild(ctx, db, args[2], args[3], now)
				id = task.ID
			default:
				id, err = store.CreateTask(ctx, db, args[2], args[3], now)
			}
			if err := errors.Join(err, db.Close()); err != nil {
				return err
			}
			_, err = fmt.Fprintln(out, id)
			return err
		}
		write := store.RenameTask
		if args[1] == "note" {
			write = store.SetTaskNotes
		}
		return errors.Join(write(ctx, db, args[2], args[3], time.Now()), db.Close())
	}
	return errors.New("usage: lists-go folder-init PATH\n       lists-go DATA_DIR init | migrate | list-add NAME | list-set ID FIELD VALUE | list-move ID [AFTER_ID] | list-delete ID | list | list-json [completed|wontdo|trash|upcoming|project:ID|filter:ID] | move-task ID list:ID|parent:ID [AFTER_ID] | rename ID TITLE | note ID TEXT | add LIST_ID TITLE | add-project LIST_ID TITLE | add-child PARENT_ID TITLE | project ID true|false | quick-add TEXT [LIST_ID] | complete ID | wont-do ID | undo-close ID | delete ID | restore ID | start ID DATE | due ID DATE | remind ID DATE | repeat ID JSON | tag-add ID TAG | tag-remove ID TAG | priority ID N | files-json TASK_ID | file TASK_ID ATTACHMENT_ID | attach TASK_ID PATH | backup PATH | restore-backup PATH | export-json [LIST_ID] | export-markdown [LIST_ID] | filter-add NAME SPEC | filter-edit ID NAME SPEC | filter-delete ID | import-json PATH | import-csv PATH | import-things PATH | import-2do PATH | folder-exchange PATH | folder-attachments PATH | folder-compact PATH | webdav-exchange URL [USER] | webdav-attachments URL [USER] | webdav-compact URL [USER] | sealed-folder-exchange PATH | sealed-webdav-exchange URL [USER] | sealed-folder-attachments PATH | sealed-webdav-attachments URL [USER] | sealed-folder-compact PATH | sealed-webdav-compact URL [USER] | sealed-folder-change-passphrase PATH | sealed-webdav-change-passphrase URL [USER]")
}

func attachment(ctx context.Context, out io.Writer, args []string) error {
	root, err := os.OpenRoot(args[0])
	if err != nil {
		return err
	}
	defer root.Close()
	mode := "ro"
	if args[1] == "attach" {
		mode = "rw"
	}
	db, err := openDatabase(root.Name(), mode)
	if err != nil {
		return err
	}
	defer db.Close()
	if args[1] == "attach" {
		id, err := store.AddAttachment(ctx, db, root, args[2], args[3], "", time.Now())
		if err != nil {
			return err
		}
		_, err = fmt.Fprintln(out, id)
		return err
	}
	if args[1] == "files-json" {
		files, err := store.Attachments(ctx, db, root, args[2])
		if err != nil {
			return err
		}
		return json.NewEncoder(out).Encode(files)
	}
	_, file, err := core.OpenAttachment(ctx, db, root, args[2], args[3])
	if err != nil {
		return err
	}
	_, err = io.Copy(out, file)
	return errors.Join(err, file.Close())
}

func main() {
	if err := run(context.Background(), os.Stdout, os.Args[1:]); err != nil {
		log.Fatal(err)
	}
}
