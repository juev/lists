package main

import (
	"cmp"

	"encoding/json"
	"fmt"
	"maps"
	"slices"
)

type projectedTaskNode struct {
	parent, stamp, list            string
	gone                           bool
	effectiveParent, effectiveList string
	effectiveGone                  bool
}

// Resolve the S5 tree as a batch: a parent can arrive after its child and the
// newest parent register loses a cycle. Only affected projections are updated.
// Expand tasks to include its existing descendants for R10 normalization.
func (w registerProjector) tree(tasks map[string]bool, lists map[string]string) error {
	rows, err := w.tx.QueryContext(w.ctx, `SELECT t.id,coalesce(t.parent_id,''),t.parent_stamp,t.list_id,
		t.deleted OR t.purged,coalesce(t.eff_parent,''),t.eff_list,t.eff_deleted,l.id IS NOT NULL
		FROM tasks t LEFT JOIN lists l ON l.id=t.list_id AND l.deleted=0 ORDER BY t.id`)
	if err != nil {
		return err
	}
	defer rows.Close()
	nodes := map[string]projectedTaskNode{}
	children := map[string][]string{}
	var ordered, affected []string
	changedLists := map[string]bool{}
	for _, id := range lists {
		changedLists[id] = true
	}
	for rows.Next() {
		var id string
		var n projectedTaskNode
		var listLive bool
		if err := rows.Scan(&id, &n.parent, &n.stamp, &n.list, &n.gone, &n.effectiveParent, &n.effectiveList, &n.effectiveGone, &listLive); err != nil {
			return err
		}
		if tasks[id] || changedLists[n.list] {
			affected = append(affected, id)
		}
		if !listLive {
			n.list = "inbox"
		}
		nodes[id] = n
		ordered = append(ordered, id)
		if n.parent != "" {
			children[n.parent] = append(children[n.parent], id)
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	descendants := slices.Collect(maps.Keys(tasks))
	for i := 0; i < len(descendants); i++ {
		for _, child := range children[descendants[i]] {
			if !tasks[child] {
				tasks[child] = true
				descendants = append(descendants, child)
			}
		}
	}
	touched := map[string]bool{}
	for i := 0; i < len(affected); i++ {
		id := affected[i]
		if !touched[id] {
			touched[id] = true
			affected = append(affected, children[id]...)
		}
	}

	parent := map[string]string{}
	for _, id := range ordered {
		p := nodes[id].parent
		if _, exists := nodes[p]; p != "" && p != id && exists {
			parent[id] = p
		}
	}
	settled := map[string]bool{}
	for _, id := range ordered {
		if settled[id] {
			continue
		}
		var chain []string
		seen := map[string]int{}
		for cur := id; cur != "" && !settled[cur]; cur = parent[cur] {
			if offset, cycle := seen[cur]; cycle {
				cut := slices.MaxFunc(chain[offset:], func(a, b string) int {
					if byStamp := cmp.Compare(nodes[a].stamp, nodes[b].stamp); byStamp != 0 {
						return byStamp
					}
					return cmp.Compare(a, b)
				})
				delete(parent, cut)
				break
			}
			seen[cur] = len(chain)
			chain = append(chain, cur)
		}
		for _, id := range chain {
			settled[id] = true
		}
	}

	type location struct {
		list string
		gone bool
	}
	resolved := map[string]location{}
	for _, id := range ordered {
		if !touched[id] {
			continue
		}
		var chain []string
		var loc location
		for cur := id; ; cur = parent[cur] {
			if known, ok := resolved[cur]; ok {
				loc = known
				break
			}
			chain = append(chain, cur)
			if parent[cur] == "" {
				loc.list = nodes[cur].list
				break
			}
		}
		for _, cur := range slices.Backward(chain) {
			loc.gone = loc.gone || nodes[cur].gone
			resolved[cur] = loc
		}
		n := nodes[id]
		if n.effectiveParent != parent[id] || n.effectiveList != loc.list || n.effectiveGone != loc.gone {
			if err := w.exec(`UPDATE tasks SET eff_parent=nullif(?,''),eff_list=?,eff_deleted=? WHERE id=?`, parent[id], loc.list, loc.gone, id); err != nil {
				return err
			}
		}
	}
	return nil
}

func (w *importWriter) tidy(tasks map[string]bool) error {
	var hold bool
	if err := w.scan(`SELECT EXISTS(SELECT 1 FROM meta WHERE key='tidy_hold')`, &hold); err != nil || hold {
		// S42: during an unfinished sync the rest of the hierarchy may not be here yet.
		return err
	}
	seed, err := json.Marshal(slices.Collect(maps.Keys(tasks)))
	if err != nil {
		return err
	}
	// A skipped blank-title row can still resolve to an existing ancestor.
	// Include the paths up from the changed subtree, not the ancestors' other branches.
	linked, err := w.strings(`WITH RECURSIVE linked(id) AS (
		SELECT value FROM json_each(?) UNION SELECT t.eff_parent FROM tasks t JOIN linked l ON l.id=t.id
		WHERE t.eff_parent IS NOT NULL
	) SELECT id FROM linked`, string(seed))
	if err != nil {
		return err
	}
	for _, id := range linked {
		tasks[id] = true
	}
	for {
		scope, err := json.Marshal(slices.Collect(maps.Keys(tasks)))
		if err != nil {
			return err
		}
		raised, err := w.raise(string(scope), tasks)
		if err != nil {
			return err
		}
		if !raised {
			return w.clearSubtasks(string(scope))
		}
	}
}

func (w *importWriter) raise(scope string, tasks map[string]bool) (bool, error) {
	rows, err := w.tx.QueryContext(w.ctx, `SELECT t.id,p.id,g.id FROM tasks t
		JOIN tasks p ON p.id=t.eff_parent JOIN tasks g ON g.id=p.eff_parent
		WHERE t.id IN (SELECT value FROM json_each(?)) AND t.log_of IS NULL AND p.project=0 AND g.project=0
		AND (g.eff_parent IS NULL OR EXISTS(SELECT 1 FROM tasks x WHERE x.id=g.eff_parent AND x.project=1))
		ORDER BY g.id,p.pos,p.id,t.pos,t.id`, scope)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	var nested [][3]string
	for rows.Next() {
		var row [3]string
		if err := rows.Scan(&row[0], &row[1], &row[2]); err != nil {
			return false, err
		}
		nested = append(nested, row)
	}
	if err := rows.Err(); err != nil || len(nested) == 0 {
		return false, err
	}
	// Make the cuts permanent before adding newer parent stamps to this tree.
	cuts, err := w.strings(`SELECT id FROM tasks WHERE id IN (SELECT value FROM json_each(?))
		AND parent_id IS NOT NULL AND eff_parent IS NULL AND (parent_id=id OR parent_id IN (SELECT id FROM tasks)) ORDER BY id`, scope)
	if err != nil {
		return false, err
	}
	moved := make(map[string]bool, len(cuts)+len(nested))
	for _, id := range cuts {
		if err := w.set("task", id, newTaskField{"parent", nil}); err != nil {
			return false, err
		}
		if err := w.projectTask(id); err != nil {
			return false, err
		}
		moved[id] = true
	}
	for start := 0; start < len(nested); {
		top := nested[start][2]
		groups := map[string][]string{}
		end := start
		for end < len(nested) && nested[end][2] == top {
			id, former := nested[end][0], nested[end][1]
			groups[former] = append(groups[former], id)
			end++
		}
		siblings, err := w.importSiblings(top)
		if err != nil {
			return false, err
		}
		if err := w.placeLifts(top, importLiftOrder(siblings, groups), moved); err != nil {
			return false, err
		}
		start = end
	}
	// tree expands moved with descendants of the lifts and permanent cuts,
	// not with other branches of their stationary ancestors.
	if err := w.tree(moved, nil); err != nil {
		return false, err
	}
	maps.Copy(tasks, moved)
	return true, nil
}

type importSibling struct{ id, pos string }

type importPlacement struct {
	importSibling
	lift, keep bool
}

func importLiftOrder(siblings []importSibling, groups map[string][]string) []importPlacement {
	out := make([]importPlacement, 0, len(siblings))
	for _, sibling := range siblings {
		out = append(out, importPlacement{importSibling: sibling})
		for _, id := range groups[sibling.id] {
			out = append(out, importPlacement{importSibling: importSibling{id, sibling.pos}, lift: true})
		}
	}
	return out
}

// Keep the largest reachable block that still sorts by ID at its original key.
func keepImportLiftBlock(order []importPlacement, idRunEnd *[]int, start, pending int, lo importSibling) int {
	key := order[start].pos
	end := start + 1
	for end < len(order) && order[end].pos == key {
		end++
	}
	var gap, checkedGap bool
	block, count, best, bestStart, bestEnd := start, 0, 0, start, start
	for i := start; i < end; {
		count++
		next, last, fits := i+1, order[i].id, true
		for next < end && order[next].lift {
			fits = fits && last < order[next].id
			last = order[next].id
			next++
		}
		if next == end || !fits || last >= order[next].id {
			if count > best {
				if best != 0 && !checkedGap {
					var lower string
					if start > 0 {
						lower = order[start-1].pos
					}
					between := taskPosition(lower, key)
					gap, checkedGap = lower < between && between < key, true
				}
				canShiftLeft := best == 0 || gap
				if !canShiftLeft && pending > 0 {
					// Include any earlier pending lifts; their original key is not a bound.
					_, canShiftLeft = importSharedPosition(order, idRunEnd, pending, block, lo)
				}
				if canShiftLeft {
					best, bestStart, bestEnd = count, block, i+1
				}
			}
			block, count = next, 0
		}
		i = next
	}
	for i := bestStart; i < bestEnd; i++ {
		order[i].keep = true
	}
	return end
}

// Try fitting the whole pending run at the two bound keys. Use the longest
// ascending prefix at the lower key so the upper key has the shortest suffix.
func importSharedPosition(order []importPlacement, idRunEnd *[]int, start, end int, lo importSibling) (string, bool) {
	runs := *idRunEnd
	if runs == nil {
		// Calls advance in placement order. Index the remaining ID runs once.
		runs = make([]int, len(order))
		for i := len(order) - 1; i >= start; i-- {
			runs[i] = i + 1
			if i+1 < len(order) && order[i].id < order[i+1].id {
				runs[i] = runs[i+1]
			}
		}
		*idRunEnd = runs
	}
	hi := order[end]
	split := start
	if start == 0 || lo.id < order[start].id {
		split = min(end, runs[start])
	}
	last := order[end-1].id
	if split == end && (lo.pos < hi.pos || lo.pos == hi.pos && last < hi.id) {
		return lo.pos, true
	}
	if lo.pos < hi.pos && split < end && runs[split] >= end && last < hi.id {
		if split == start {
			return hi.pos, true
		}
		return lo.pos, true
	}
	return "", false
}

func (w *importWriter) placeLifts(top string, order []importPlacement, moved map[string]bool) error {
	var lo importSibling
	var idRunEnd []int
	// Choose each tied block once, when its first pending row and actual lower bound are known.
	planned := 0
	for i, end := 0, 0; i < len(order); i++ {
		if i == planned {
			planned = keepImportLiftBlock(order, &idRunEnd, i, i, lo)
		}
		row := order[i]
		pos := row.pos
		if !row.keep {
			end = max(end, i+1)
			for {
				for end < len(order) {
					if end == planned {
						planned = keepImportLiftBlock(order, &idRunEnd, end, i, lo)
					}
					if order[end].keep {
						break
					}
					end++
				}
				var hi string
				if end < len(order) {
					hi = order[end].pos
				}
				pos = taskPosition(lo.pos, hi)
				if pos > lo.pos && (end == len(order) || pos < hi) {
					break
				}
				if end < len(order) {
					if shared, ok := importSharedPosition(order, &idRunEnd, i, end, lo); ok {
						pos = shared
						break
					}
				}
				if pos <= lo.pos {
					return fmt.Errorf("cannot place lifted task after position %q", lo.pos)
				}
				// Noncanonical legacy keys (e.g. a suffix of zeroes) may leave no gap.
				// Move only the blocking keys rather than accept an out-of-order lift.
				for end < len(order) && order[end].pos == hi {
					order[end].keep = false
					end++
				}
			}
		}
		lo = importSibling{row.id, pos}
		if row.lift {
			if err := w.set("task", row.id, newTaskField{"parent", top}, newTaskField{"pos", pos}); err != nil {
				return err
			}
			if err := w.projectTask(row.id); err != nil {
				return err
			}
			moved[row.id] = true
		} else if pos != row.pos {
			if err := w.set("task", row.id, newTaskField{"pos", pos}); err != nil {
				return err
			}
			if err := w.exec(`UPDATE tasks SET pos=? WHERE id=?`, pos, row.id); err != nil {
				return err
			}
		}
	}
	return nil
}

func (w *importWriter) importSiblings(parent string) ([]importSibling, error) {
	rows, err := w.tx.QueryContext(w.ctx, `SELECT id,pos FROM tasks WHERE eff_parent=? ORDER BY pos,id`, parent)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []importSibling
	for rows.Next() {
		var s importSibling
		if err := rows.Scan(&s.id, &s.pos); err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

func (w *importWriter) strings(query string, args ...any) ([]string, error) {
	rows, err := w.tx.QueryContext(w.ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

func (w *importWriter) clearSubtasks(scope string) error {
	rows, err := w.tx.QueryContext(w.ctx, `SELECT t.id,t.notes<>'',t.start IS NOT NULL,t.due IS NOT NULL,t.priority<>0,t.repeat IS NOT NULL,t.remind IS NOT NULL
		FROM tasks t JOIN tasks p ON p.id=t.eff_parent WHERE t.id IN (SELECT value FROM json_each(?)) AND t.log_of IS NULL AND p.project=0 ORDER BY t.id`, scope)
	if err != nil {
		return err
	}
	defer rows.Close()
	fields := [...]string{"notes", "start", "due", "priority", "repeat", "remind"}
	type subtask struct {
		id        string
		populated [len(fields)]bool
	}
	var subtasks []subtask
	for rows.Next() {
		var s subtask
		if err := rows.Scan(&s.id, &s.populated[0], &s.populated[1], &s.populated[2], &s.populated[3], &s.populated[4], &s.populated[5]); err != nil {
			return err
		}
		subtasks = append(subtasks, s)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, s := range subtasks {
		var clear []newTaskField
		for i, populated := range s.populated {
			if populated {
				clear = append(clear, newTaskField{fields[i], nil})
			}
		}
		tags, err := w.strings(`SELECT tag FROM task_tags WHERE task_id=? ORDER BY tag`, s.id)
		if err != nil {
			return err
		}
		for _, tag := range tags {
			clear = append(clear, newTaskField{"tag:" + tag, false})
		}
		if len(clear) != 0 {
			if err := w.set("task", s.id, clear...); err != nil {
				return err
			}
			if err := w.projectTask(s.id); err != nil {
				return err
			}
		}
		// A re-import can turn a previously full task into a subtask. Tombstone
		// previously attached records, but never create records or blob data from JSON.
		files, err := w.strings(`SELECT id FROM attachments WHERE task_id=? AND deleted=0 ORDER BY id`, s.id)
		if err != nil {
			return err
		}
		for _, id := range files {
			if err := w.set("attachment", id, newTaskField{"deleted", true}); err != nil {
				return err
			}
			if err := w.exec(`UPDATE attachments SET deleted=1 WHERE id=?`, id); err != nil {
				return err
			}
		}
	}
	return nil
}
