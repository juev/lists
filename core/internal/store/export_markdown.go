package store

import (
	"context"
	"database/sql"
	"fmt"
	"io"
	"strings"
	"time"
)

func ExportMarkdown(ctx context.Context, db *sql.DB, out io.Writer, list string, now time.Time) error {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return err
	}
	defer tx.Rollback()
	lists, err := exportLists(ctx, tx, list)
	if err != nil {
		return err
	}
	tasks, err := exportTasks(ctx, tx, list)
	if err != nil {
		return err
	}
	top := map[string][]OpenTask{}
	children := map[string][]OpenTask{}
	for _, task := range tasks {
		if task.ParentID == nil {
			top[task.ListID] = append(top[task.ListID], task)
		} else {
			children[*task.ParentID] = append(children[*task.ParentID], task)
		}
	}
	var text strings.Builder
	fmt.Fprintf(&text, "# Lists, %s\n", now.Format("2006-01-02"))
	for _, l := range lists {
		name := l.Name
		if l.ID == "inbox" {
			name = "Inbox"
		}
		fmt.Fprintf(&text, "\n## %s\n\n", strings.Join(strings.Fields(name), " "))
		if len(top[l.ID]) == 0 {
			text.WriteString("No tasks.\n")
		}
		for _, task := range top[l.ID] {
			markdownTask(&text, task, children, "")
		}
	}
	_, err = io.WriteString(out, text.String())
	return err
}

func markdownTask(out *strings.Builder, t OpenTask, children map[string][]OpenTask, indent string) {
	mark := ' '
	if t.Done != nil {
		mark = 'x'
	}
	title := strings.Join(strings.Fields(t.Title), " ")
	var facts []string
	if t.Project {
		facts = append(facts, "project")
	}
	if t.Wont {
		title = "~~" + title + "~~"
		facts = append(facts, "won't do")
	}
	for _, date := range []struct {
		label string
		value *string
	}{{"start", t.Start}, {"due", t.Due}, {"reminder", t.Remind}} {
		if date.value != nil {
			facts = append(facts, date.label+" "+strings.ReplaceAll(*date.value, "T", " "))
		}
	}
	if r := t.Repeat; r != nil {
		unit := map[string]string{"daily": "day", "weekly": "week", "monthly": "month", "yearly": "year"}[r.Freq]
		if *r.Interval <= 1 {
			facts = append(facts, "every "+unit)
		} else {
			facts = append(facts, fmt.Sprintf("every %d %ss", *r.Interval, unit))
		}
	}
	if t.Priority != 0 {
		facts = append(facts, priorityName(t.Priority)+" priority")
	}
	if len(t.Tags) != 0 {
		facts = append(facts, "#"+strings.Join(t.Tags, " #"))
	}
	if t.Attachments != 0 {
		suffix := ""
		if t.Attachments != 1 {
			suffix = "s"
		}
		facts = append(facts, fmt.Sprintf("%d attachment%s", t.Attachments, suffix))
	}
	fmt.Fprintf(out, "%s- [%c] %s", indent, mark, title)
	if len(facts) != 0 {
		out.WriteString(" — " + strings.Join(facts, " · "))
	}
	out.WriteByte('\n')
	if t.Notes != "" {
		notes := strings.TrimSuffix(strings.ReplaceAll(t.Notes, "\r\n", "\n"), "\n")
		for note := range strings.SplitSeq(notes, "\n") {
			if strings.TrimSpace(note) != "" {
				out.WriteString(indent + "  " + note)
			}
			out.WriteByte('\n')
		}
	}
	for _, task := range children[t.ID] {
		markdownTask(out, task, children, indent+"  ")
	}
}
