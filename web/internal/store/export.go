package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"strconv"
	"strings"
	"time"
)

// ErrListNotFound says a JSON export asked for a list that is not there. The
// reference answers that with 404 before it reads a task; the Markdown export
// writes only its heading for the same request.
var ErrListNotFound = errors.New("export list not found")

// Export is the whole of a JSON export (R155) or the data behind the Markdown
// one (R156). The field names and their order in a file are part of
// docs/json-format.md; the order of the slices is the order of the file.
type Export struct {
	Format   string         `json:"format"`
	Version  int            `json:"version"`
	Exported string         `json:"exported"`
	Lists    []ExportList   `json:"lists"`
	Tasks    []ExportTask   `json:"tasks"`
	Filters  []ExportFilter `json:"filters"`
}

type ExportList struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	Color           string `json:"color"`
	Icon            string `json:"icon"`
	Archived        bool   `json:"archived"`
	Sort            string `json:"sort"`
	ShowDone        bool   `json:"showDone"`
	DefaultPriority string `json:"defaultPriority"`
	DefaultDueToday bool   `json:"defaultDueToday"`
}

type ExportTask struct {
	ID          string             `json:"id"`
	List        string             `json:"list"`
	Parent      *string            `json:"parent"`
	Title       string             `json:"title"`
	Notes       string             `json:"notes"`
	Start       *string            `json:"start"`
	Due         *string            `json:"due"`
	Remind      *string            `json:"remind"`
	Priority    string             `json:"priority"`
	Tags        []string           `json:"tags"`
	Repeat      *RepeatRule        `json:"repeat"`
	Done        *string            `json:"done"`
	Wont        bool               `json:"wontDo"`
	Project     bool               `json:"project"`
	Attachments []ExportAttachment `json:"attachments"`
	// files is the store's attachment count: the Markdown line names it, and
	// only a JSON export goes on to read the metadata behind it.
	files uint32
}

type ExportAttachment struct {
	Name   string `json:"name"`
	MIME   string `json:"mime"`
	Size   uint64 `json:"size"`
	SHA256 string `json:"sha256"`
}

type ExportFilter struct {
	ID   string          `json:"id"`
	Name string          `json:"name"`
	Spec json.RawMessage `json:"spec"`
}

const (
	exportFormat  = "lists"
	exportVersion = 1
)

// BuildExportJSON reads the whole of R155 inside one read-only transaction:
// lists and their settings, tasks in the order of the file, the metadata of
// their attachments, and (for everything) saved filters. With listID set the
// export holds that list only and no filters; a live list that is not there is
// ErrListNotFound, raised before a task is read.
func BuildExportJSON(ctx context.Context, db *sql.DB, dir, listID string, now time.Time) (Export, error) {
	return buildExport(ctx, db, dir, listID, now, false)
}

// BuildExportMarkdown reads only what R156 renders: lists and tasks with their
// attachment count. Saved filters and attachment metadata are not read, and a
// missing list leaves the heading alone, as the reference does.
func BuildExportMarkdown(ctx context.Context, db *sql.DB, listID string, now time.Time) (Export, error) {
	return buildExport(ctx, db, "", listID, now, true)
}

// buildExport reads one export. The selected list is matched against the stored
// list_id, not the effective one, and the task order puts top-level rows before
// subtasks, then position and id. Both follow the Rust export exactly, including
// archived lists and completed or won't-do tasks; only rows the trash hides are
// left out.
func buildExport(ctx context.Context, db *sql.DB, dir, listID string, now time.Time, markdown bool) (Export, error) {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return Export{}, err
	}
	defer tx.Rollback()

	lists, err := exportLists(ctx, tx, listID)
	if err != nil {
		return Export{}, err
	}
	if !markdown && listID != "" && len(lists) == 0 {
		return Export{}, ErrListNotFound
	}
	// The blob root is what the R85 sniffing reads; the Markdown export never
	// needs attachment metadata.
	var root *os.Root
	if !markdown {
		if root, err = os.OpenRoot(dir); err != nil {
			return Export{}, err
		}
		defer root.Close()
	}
	tasks, err := exportTasks(ctx, tx, root, listID)
	if err != nil {
		return Export{}, err
	}
	filters := []ExportFilter{}
	if !markdown && listID == "" {
		if filters, err = exportFilters(ctx, tx); err != nil {
			return Export{}, err
		}
	}
	return Export{
		Format:   exportFormat,
		Version:  exportVersion,
		Exported: now.Format("2006-01-02T15:04"),
		Lists:    lists,
		Tasks:    tasks,
		Filters:  filters,
	}, nil
}

func exportLists(ctx context.Context, tx *sql.Tx, listID string) ([]ExportList, error) {
	rows, err := tx.QueryContext(ctx, `SELECT id, name, color, icon, archived, sort, show_done,
		default_priority, default_due FROM lists WHERE deleted=0 ORDER BY id != 'inbox', pos, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	lists := []ExportList{}
	for rows.Next() {
		var list ExportList
		var priority int64
		if err := rows.Scan(&list.ID, &list.Name, &list.Color, &list.Icon, &list.Archived,
			&list.Sort, &list.ShowDone, &priority, &list.DefaultDueToday); err != nil {
			return nil, err
		}
		if listID != "" && list.ID != listID {
			continue
		}
		list.Sort = exportSort(list.Sort)
		list.DefaultPriority = exportPriority(priority)
		lists = append(lists, list)
	}
	return lists, rows.Err()
}

// exportTasks reads the rows every export shares, and then the attachment
// metadata that only a JSON export spends a read on. A nil root is the Markdown
// export: the count column is enough for its line.
func exportTasks(ctx context.Context, tx *sql.Tx, root *os.Root, listID string) ([]ExportTask, error) {
	tail := `WHERE t.eff_deleted=0`
	args := []any{}
	if listID != "" {
		tail += ` AND t.list_id=?1`
		args = append(args, listID)
	}
	stored, err := queryTasks(ctx, tx, tail+` ORDER BY t.parent_id IS NOT NULL, t.pos, t.id`, args...)
	if err != nil {
		return nil, err
	}
	tasks := []ExportTask{}
	for _, row := range stored {
		task := ExportTask{
			ID: row.ID, List: row.ListID, Parent: row.ParentID, Title: row.Title, Notes: row.Notes,
			Start: row.Start, Due: row.Due, Remind: row.Remind, Priority: exportPriority(row.Priority),
			Tags: row.Tags, Repeat: row.Repeat, Done: row.Done, Wont: row.Wont, Project: row.Project,
			Attachments: []ExportAttachment{}, files: row.Attachments,
		}
		if task.Tags == nil {
			task.Tags = []string{}
		}
		if root != nil && task.files > 0 {
			files, err := attachments(ctx, tx, root, task.ID)
			if err != nil {
				return nil, err
			}
			for _, file := range files {
				task.Attachments = append(task.Attachments, ExportAttachment{
					Name: file.Name, MIME: file.MIME, Size: file.Size, SHA256: file.digest,
				})
			}
		}
		tasks = append(tasks, task)
	}
	return tasks, nil
}

func exportFilters(ctx context.Context, tx *sql.Tx) ([]ExportFilter, error) {
	rows, err := tx.QueryContext(ctx, `SELECT id, name, spec FROM filters WHERE deleted=0 ORDER BY pos, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	filters := []ExportFilter{}
	for rows.Next() {
		var filter ExportFilter
		var raw string
		if err := rows.Scan(&filter.ID, &filter.Name, &raw); err != nil {
			return nil, err
		}
		spec, err := json.Marshal(parseFilter(raw))
		if err != nil {
			return nil, err
		}
		filter.Spec = spec
		filters = append(filters, filter)
	}
	return filters, rows.Err()
}

func exportPriority(priority int64) string {
	switch priority {
	case 1:
		return "low"
	case 2:
		return "medium"
	case 3:
		return "high"
	default:
		return "none"
	}
}

// exportSort reads an unknown stored mode as manual, as SortMode::parse does.
func exportSort(sort string) string {
	switch sort {
	case "due", "priority", "title", "start", "manual":
		return sort
	default:
		return "manual"
	}
}

func exportUnit(freq string) string {
	switch freq {
	case "daily":
		return "day"
	case "weekly":
		return "week"
	case "monthly":
		return "month"
	case "yearly":
		return "year"
	default:
		return ""
	}
}

// Markdown renders the export for reading (R156). The date in the heading is
// the date of the export, and the body is otherwise exactly the reference's:
// lists in their order, tasks as to-do lines with their facts, notes under the
// task and subtasks indented.
func (e Export) Markdown() string {
	date := e.Exported
	if len(date) > len("2006-01-02") {
		date = date[:len("2006-01-02")]
	}
	var out strings.Builder
	out.WriteString("# Lists, ")
	out.WriteString(date)
	out.WriteByte('\n')
	for _, list := range e.Lists {
		name := list.Name
		if list.ID == "inbox" {
			name = "Inbox"
		}
		out.WriteString("\n## ")
		out.WriteString(oneLine(name))
		out.WriteString("\n\n")
		hasTask := false
		for i := range e.Tasks {
			task := &e.Tasks[i]
			if task.List != list.ID || task.Parent != nil {
				continue
			}
			hasTask = true
			e.writeMarkdownTask(&out, task, 0)
		}
		if !hasTask {
			out.WriteString("No tasks.\n")
		}
	}
	return out.String()
}

func (e Export) writeMarkdownTask(out *strings.Builder, task *ExportTask, depth int) {
	indent := strings.Repeat("  ", depth)
	mark := " "
	if task.Done != nil {
		mark = "x"
	}
	title := oneLine(task.Title)
	if task.Wont {
		title = "~~" + title + "~~"
	}
	out.WriteString(indent)
	out.WriteString("- [")
	out.WriteString(mark)
	out.WriteString("] ")
	out.WriteString(title)

	facts := []string{}
	if task.Project {
		facts = append(facts, "project")
	}
	if task.Wont {
		facts = append(facts, "won't do")
	}
	if task.Start != nil {
		facts = append(facts, "start "+strings.ReplaceAll(*task.Start, "T", " "))
	}
	if task.Due != nil {
		facts = append(facts, "due "+strings.ReplaceAll(*task.Due, "T", " "))
	}
	if task.Remind != nil {
		facts = append(facts, "reminder "+strings.ReplaceAll(*task.Remind, "T", " "))
	}
	if task.Repeat != nil {
		interval := uint32(1)
		if task.Repeat.Interval != nil {
			interval = *task.Repeat.Interval
		}
		unit := exportUnit(task.Repeat.Freq)
		if interval <= 1 {
			facts = append(facts, "every "+unit)
		} else {
			facts = append(facts, "every "+strconv.Itoa(int(interval))+" "+unit+"s")
		}
	}
	if task.Priority != "none" && task.Priority != "" {
		facts = append(facts, task.Priority+" priority")
	}
	if len(task.Tags) != 0 {
		tags := make([]string, len(task.Tags))
		for i, tag := range task.Tags {
			tags[i] = "#" + tag
		}
		facts = append(facts, strings.Join(tags, " "))
	}
	if task.files != 0 {
		noun := "attachments"
		if task.files == 1 {
			noun = "attachment"
		}
		facts = append(facts, strconv.FormatUint(uint64(task.files), 10)+" "+noun)
	}
	if len(facts) != 0 {
		out.WriteString(" — ")
		out.WriteString(strings.Join(facts, " · "))
	}
	out.WriteByte('\n')
	for _, note := range noteLines(task.Notes) {
		if strings.TrimSpace(note) == "" {
			out.WriteByte('\n')
		} else {
			out.WriteString(indent)
			out.WriteString("  ")
			out.WriteString(note)
			out.WriteByte('\n')
		}
	}
	for i := range e.Tasks {
		sub := &e.Tasks[i]
		if sub.Parent != nil && *sub.Parent == task.ID {
			e.writeMarkdownTask(out, sub, depth+1)
		}
	}
}

// oneLine folds every whitespace run into one space, as the reference does for
// list names and task titles.
func oneLine(text string) string {
	return strings.Join(strings.Fields(text), " ")
}

// noteLines is str::lines: a final newline does not add an empty line, and a
// carriage return is dropped only when it ends a line.
func noteLines(notes string) []string {
	if notes == "" {
		return nil
	}
	lines := strings.Split(notes, "\n")
	trailing := strings.HasSuffix(notes, "\n")
	if trailing {
		lines = lines[:len(lines)-1]
	}
	for i := range lines {
		if i < len(lines)-1 || trailing {
			// Every line but a final unterminated one ended with \n.
			lines[i] = strings.TrimSuffix(lines[i], "\r")
		}
	}
	return lines
}
