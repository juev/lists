"""Compare the Swift candidate with actual Rust list reads; no app code is loaded."""

import argparse
import itertools
import json
from pathlib import Path
import subprocess
import sys

# First 25 titles are the corpus from ../check.py, in its original order.
TITLES = (
    'Жук', 'бета', 'Alpha', 'Бета', 'Ёж', 'apple', 'é', 'e\u0301', 'K', 'K',
    '𞤀', '𞤢', '𑼀', '😀', '🫩', '«a»', 'æ', 'Æ', 'ß', 'ss', '㌀', '𰻞', '𠮷', 'あ', 'ア',
    'e', 'ALPHA', 'Alpha', 'AЖ中😀', 'aж中😀', 'I', 'i', 'İ', 'ı', 'σ', 'ς',
)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def ids(rows):
    return [row[0] for row in rows]


def checked_order(label, rows, expected):
    require(isinstance(rows, list) and all(
        isinstance(row, list) and len(row) == 2 and all(isinstance(s, str) for s in row)
        for row in rows
    ), f'{label}: expected JSON [id, title] rows')
    require(sorted(rows) == sorted(expected), f'{label}: changed title code points, IDs or membership')
    return ids(rows)


def relations(first, orders):
    """Classify pairs for input layouts `first` and `reversed(first)`."""
    initial, reverse = ({key: rank for rank, key in enumerate(order)} for order in orders)
    labels = {(True, True): '<', (False, False): '>', (True, False): '='}
    return {
        (a, b): labels.get((initial[a] < initial[b], reverse[a] < reverse[b]), 'invalid tie order')
        for a, b in itertools.combinations(first, 2)
    }


def compare(rows, rust, swift):
    oracle, candidate = (relations(ids(rows), orders) for orders in (rust, swift))
    require('invalid tie order' not in oracle.values(), 'Rust produced an invalid tie order')
    diffs = [(pair, expected, candidate[pair]) for pair, expected in oracle.items()
             if candidate[pair] != expected]
    equal = rust == swift
    print(f'{len(rows)} titles, {len(oracle)} pairs; exact ID orders match: {equal}; '
          f'pair differences: {len(diffs)}')
    if equal and not diffs:
        print('CORPUS MATCH ONLY — not proof of R165 parity')
        return 0
    by_id = dict(rows)
    print('MISMATCH — candidate cannot replace R165')
    for label, orders in [('Rust', rust), ('Swift', swift)]:
        print(f'{label} forward/reverse IDs: {orders}')
    for (a, b), expected, actual in diffs:
        print(f'{a} {ascii(by_id[a])} vs {b} {ascii(by_id[b])}: Rust {expected}, Swift {actual}')
    return 1


def run(binary, rows):
    output = subprocess.check_output([binary], input=json.dumps(rows), encoding='utf-8', timeout=30)
    return json.loads(output)


def native(rust, swift):
    require(sys.platform == 'darwin', 'Apple Foundation comparison requires macOS')
    rows = [[f't{i:02}', title] for i, title in enumerate(TITLES)]
    expected_orders, actual_orders = [], []
    for layout in [rows, rows[::-1]]:
        reply = run(rust, layout)
        require(isinstance(reply, list) and len(reply) == 2, 'Rust reply: expected JSON [manual, title]')
        manual, title = reply
        require(manual == layout, 'Rust manual read did not reproduce the fixture layout and raw titles')
        expected_orders.append(checked_order('Rust title', title, layout))
        actual_orders.append(checked_order('Swift title', run(swift, layout), layout))

    # Source-backed canaries: known case tie, canonical tie, and preserved accents.
    oracle = relations(ids(rows), expected_orders)
    key = {title: row_id for row_id, title in reversed(rows)}
    for a, b, sign in [('бета', 'Бета', '='), ('é', 'e\u0301', '='), ('é', 'e', '>')]:
        require(oracle[key[a], key[b]] == sign, f'Rust canary failed: {ascii(a)} {sign} {ascii(b)}')
    return compare(rows, expected_orders, actual_orders)


def self_test():
    rows = [['a', 'é'], ['b', 'e\u0301']]
    ascending = [['a', 'b'], ['a', 'b']]
    descending = [['b', 'a'], ['b', 'a']]
    tie = [['a', 'b'], ['b', 'a']]
    require(compare(rows, tie, tie) == 0, 'matching order and tie must pass')
    require(compare(rows, ascending, descending) == 1, 'reversed strict order must fail')
    require(compare(rows, tie, ascending) == 1, 'false distinction must fail even when forward IDs match')
    require(compare(rows, ascending, tie) == 1, 'false tie must fail even when forward IDs match')
    try:
        checked_order('synthetic normalized reply', [['a', 'é'], ['b', 'é']], rows)
    except ValueError as error:
        require('changed title code points' in str(error), 'wrong rejection for normalization')
    else:
        raise ValueError('normalization must not pass fixture validation')

    # Enter the real CLI in a child; only its platform and binary output are stubbed.
    child = '''
import runpy
import sys
from unittest.mock import patch

reply = sys.argv.pop()
sys.argv = sys.argv[1:]
with patch.object(sys, 'platform', 'darwin'), patch('subprocess.check_output', side_effect=[reply]):
    runpy.run_path(sys.argv[0], run_name='__main__')
'''
    for reply in ('null', '42', '[]', '[[], [], []]', '"ab"', '{"manual": [], "title": []}'):
        result = subprocess.run(
            [sys.executable, '-c', child, __file__, sys.executable, sys.executable, reply],
            capture_output=True, encoding='utf-8', timeout=30,
        )
        require(result.returncode == 2 and not result.stdout and result.stderr ==
                'CHECK ERROR (no parity result): Rust reply: expected JSON [manual, title]\n',
                f'malformed Rust reply {reply}: got exit {result.returncode}, stderr={result.stderr!r}')
    print('SYNTHETIC CHECKER CONTROLS OK — no native code executed')
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--self-test', action='store_true')
    parser.add_argument('binaries', metavar='BINARY', nargs='*', type=Path)
    args = parser.parse_args()
    if args.self_test and not args.binaries:
        return self_test()
    if not args.self_test and len(args.binaries) == 2:
        return native(*(path.resolve(strict=True) for path in args.binaries))
    parser.error('supply RUST_ORACLE SWIFT_CANDIDATE or --self-test')


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        print(f'CHECK ERROR (no parity result): {error}', file=sys.stderr)
        sys.exit(2)
