package store

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"
)

func trelloImport(board importRow, now time.Time) (importDocument, []string, error) {
	var doc importDocument
	var lists, cards, labels, checklists []importRow
	for _, field := range []struct {
		name string
		rows *[]importRow
	}{{"lists", &lists}, {"cards", &cards}, {"labels", &labels}, {"checklists", &checklists}} {
		if raw := board[field.name]; raw != nil && json.Unmarshal(raw, field.rows) != nil {
			return doc, nil, fmt.Errorf("invalid Trello %s", field.name)
		}
	}
	if lists == nil || cards == nil {
		return doc, nil, errors.New("Trello lists and cards must be arrays")
	}
	flag := func(r importRow, name string) bool {
		v := r.flag(name)
		return v != nil && *v
	}
	quote := func(s string) json.RawMessage {
		b, _ := json.Marshal(s)
		return b
	}
	moment := func(s, layout string) json.RawMessage {
		if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
			return quote(t.In(now.Location()).Format(layout))
		}
		return nil
	}
	const dateTime = "2006-01-02T15:04"
	completed := quote(now.Format(dateTime))
	active := map[string]bool{}
	for _, list := range lists {
		id := list.string("id")
		if id == "" {
			return doc, nil, errors.New("Trello list has no ID")
		}
		if flag(list, "closed") {
			continue
		}
		name := list.string("name")
		if boardName := board.string("name"); boardName != "" {
			name = boardName + ": " + name
		}
		active[id] = true
		doc.Lists = append(doc.Lists, importRow{"id": list["id"], "name": quote(name)})
	}
	labelNames := map[string]string{}
	for _, label := range labels {
		name := label.string("name")
		if name == "" {
			name = label.string("color")
		}
		labelNames[label.string("id")] = name
	}
	itemsByCard := map[string][][]importRow{}
	for _, checklist := range checklists {
		var items []importRow
		if raw := checklist["checkItems"]; raw != nil && json.Unmarshal(raw, &items) != nil {
			return doc, nil, errors.New("invalid Trello checklist items")
		}
		id := checklist.string("idCard")
		itemsByCard[id] = append(itemsByCard[id], items)
	}
	pos := func(r importRow) (float64, bool) {
		var value *float64
		if json.Unmarshal(r["pos"], &value) != nil || value == nil {
			return 0, false
		}
		return *value, true
	}
	var archived int
	for _, card := range cards {
		list, id := card.string("idList"), card.string("id")
		if flag(card, "closed") || !active[list] {
			archived++
			continue
		}
		if id == "" {
			return doc, nil, errors.New("Trello card has no ID")
		}
		task := importRow{"id": card["id"], "list": card["idList"], "title": card["name"], "notes": card["desc"],
			"start": moment(card.string("start"), dateLayout), "due": moment(card.string("due"), dateTime)}
		if flag(card, "dueComplete") {
			task["done"] = completed
		}
		var tags []string
		for _, raw := range card.array("idLabels") {
			var label string
			if json.Unmarshal(raw, &label) == nil && labelNames[label] != "" {
				tags = append(tags, labelNames[label])
			}
		}
		task["tags"], _ = json.Marshal(tags)
		doc.Tasks = append(doc.Tasks, task)
		for _, items := range itemsByCard[id] {
			slices.SortStableFunc(items, func(a, b importRow) int {
				ap, aok := pos(a)
				bp, bok := pos(b)
				if aok != bok {
					if aok {
						return 1
					}
					return -1
				}
				return cmp.Compare(ap, bp)
			})
			for _, item := range items {
				if item.string("id") == "" {
					return doc, nil, errors.New("Trello checklist item has no ID")
				}
				subtask := importRow{"id": item["id"], "parent": card["id"], "title": item["name"], "due": moment(item.string("due"), dateTime)}
				if item.string("state") == "complete" {
					subtask["done"] = completed
				}
				doc.Tasks = append(doc.Tasks, subtask)
			}
		}
		delete(itemsByCard, id)
	}
	var notes []string
	if archived > 0 {
		notes = append(notes, fmt.Sprintf("%d archived cards (or cards of archived lists) were skipped.", archived))
	}
	return doc, append(notes, "Comments, members, attachments and custom fields are not imported."), nil
}
