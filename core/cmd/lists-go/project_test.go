package main

import (
	"io"
	"testing"
)

func TestCLIAddProjectDoesNotInheritTaskDefaults(t *testing.T) {
	dir, call := listFixture(t)
	list := call("list-add", "Work")
	call("list-set", list, "default_priority", "3")
	call("list-set", list, "default_due", "true")
	p := call("add-project", list, " Project ")
	row := taskExport(t, dir, call("export-json"), p)
	if row["title"] != "Project" || row["project"] != true || row["list"] != list || row["parent"] != nil || row["due"] != nil || row["start"] != nil || row["priority"] != "none" {
		t.Fatalf("unexpected project: %v", row)
	}
	for _, args := range [][]string{{"add-project", list, " "}, {"add-project", "missing", "Ghost"}} {
		if err := run(t.Context(), io.Discard, append([]string{dir}, args...)); err == nil {
			t.Fatalf("accepted %v", args)
		}
	}
}

func TestCLIAddChildStopsAtSubtasks(t *testing.T) {
	dir, call := listFixture(t)
	list := call("list-add", "Work")
	call("list-set", list, "default_priority", "3")
	p := call("add-project", list, "Project")
	child := call("add-child", p, "Child")
	sub := call("add-child", child, " Subtask ! tomorrow #literal ")
	for _, tc := range []struct{ id, parent, title string }{{child, p, "Child"}, {sub, child, "Subtask ! tomorrow #literal"}} {
		row := taskExport(t, dir, call("export-json"), tc.id)
		if row["parent"] != tc.parent || row["list"] != list || row["title"] != tc.title || row["due"] != nil || row["priority"] != "none" {
			t.Fatalf("unexpected child: %v", row)
		}
	}
	if err := run(t.Context(), io.Discard, []string{dir, "add-child", sub, "Too deep"}); err == nil {
		t.Fatal("allowed a child beneath a subtask")
	}
}

func TestCLIProjectConversionKeepsChildFields(t *testing.T) {
	dir, call := listFixture(t)
	p := call("add", "inbox", "Parent")
	call("project", p, "true")
	if row := taskExport(t, dir, call("export-json"), p); row["project"] != true {
		t.Fatalf("top-level task was not promoted: %v", row)
	}
	child := call("add-child", p, "Child")
	call("due", child, "2099-01-31")
	if err := run(t.Context(), io.Discard, []string{dir, "project", child, "true"}); err == nil {
		t.Fatal("allowed a nested project")
	}
	call("delete", child)
	if err := run(t.Context(), io.Discard, []string{dir, "project", p, "false"}); err == nil {
		t.Fatal("allowed conversion while the project has a trashed child")
	}
	call("restore", child)
	if row := taskExport(t, dir, call("export-json"), child); row["parent"] != p || row["due"] != "2099-01-31" {
		t.Fatalf("child changed after rejected conversion: %v", row)
	}
	call("move-task", child, "list:inbox")
	call("project", p, "false")
	if row := taskExport(t, dir, call("export-json"), p); row["project"] != false {
		t.Fatalf("empty project was not converted: %v", row)
	}
}
