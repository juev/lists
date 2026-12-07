package store

import (
	"context"
	"database/sql"
	"errors"
	"maps"
	"slices"
)

type treeNode struct {
	parent, oldParent              sql.NullString
	stamp, list, oldList           string
	gone, oldDeleted               bool
	effectiveParent, effectiveList string
	effectiveDeleted               bool
}

func loadTree(ctx context.Context, tx *sql.Tx) (map[string]*treeNode, error) {
	rows, err := tx.QueryContext(ctx, `SELECT t.id,t.parent_id,t.parent_stamp,
		CASE WHEN EXISTS (SELECT 1 FROM lists l WHERE l.id=t.list_id AND l.deleted=0) THEN t.list_id ELSE 'inbox' END,
		t.deleted OR t.purged,t.eff_parent,t.eff_list,t.eff_deleted FROM tasks t`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	nodes := map[string]*treeNode{}
	for rows.Next() {
		var id string
		node := new(treeNode)
		if err := rows.Scan(&id, &node.parent, &node.stamp, &node.list, &node.gone, &node.oldParent, &node.oldList, &node.oldDeleted); err != nil {
			return nil, err
		}
		nodes[id] = node
	}
	return nodes, rows.Err()
}

func rebuildTree(ctx context.Context, tx *sql.Tx) error {
	nodes, err := loadTree(ctx, tx)
	if err != nil {
		return err
	}
	ids := slices.Sorted(maps.Keys(nodes))
	for id, n := range nodes {
		if n.parent.Valid && n.parent.String != id && nodes[n.parent.String] != nil {
			n.effectiveParent = n.parent.String
		}
	}
	settled := map[string]bool{}
	for _, id := range ids {
		if settled[id] {
			continue
		}
		var path []string
		seen := map[string]int{}
		for cur := id; cur != "" && !settled[cur]; cur = nodes[cur].effectiveParent {
			if i, cyclic := seen[cur]; cyclic {
				// The newest parent register loses; task ID breaks a stamp tie.
				cut := cur
				for _, candidate := range path[i:] {
					a, b := nodes[candidate].stamp, nodes[cut].stamp
					if a > b || a == b && candidate > cut {
						cut = candidate
					}
				}
				nodes[cut].effectiveParent = ""
				break
			}
			seen[cur] = len(path)
			path = append(path, cur)
		}
		for _, visited := range path {
			settled[visited] = true
		}
	}
	resolved := map[string]bool{}
	for _, id := range ids {
		var chain []string
		for cur := id; cur != "" && !resolved[cur]; cur = nodes[cur].effectiveParent {
			chain = append(chain, cur)
		}
		for _, cur := range slices.Backward(chain) {
			n := nodes[cur]
			n.effectiveList, n.effectiveDeleted = n.list, n.gone
			if p := nodes[n.effectiveParent]; p != nil {
				n.effectiveList, n.effectiveDeleted = p.effectiveList, n.gone || p.effectiveDeleted
			}
			resolved[cur] = true
		}
	}
	for _, id := range ids {
		n := nodes[id]
		parent := sql.NullString{String: n.effectiveParent, Valid: n.effectiveParent != ""}
		if parent == n.oldParent && n.effectiveList == n.oldList && n.effectiveDeleted == n.oldDeleted {
			continue
		}
		res, err := tx.ExecContext(ctx, `UPDATE tasks SET eff_parent=?,eff_list=?,eff_deleted=? WHERE id=?`, parent, n.effectiveList, n.effectiveDeleted, id)
		if err != nil {
			return err
		}
		count, err := res.RowsAffected()
		if err != nil {
			return err
		}
		if count != 1 {
			return errors.New("effective task tree was not updated")
		}
	}
	return nil
}
