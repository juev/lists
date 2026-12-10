"""Compare a static ICU4C Swift CLI to the pinned Rust lists_title oracle."""

import argparse
from pathlib import Path
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'swift'))
import check as prior

HAN = ('中', '㐀')  # Basic Han vs Extension A; different radical/stroke order.
EXTRA = (
    *HAN, '一', '乙', '﨑', '崎', '𠀀',
    'a\u0315\u0300', 'a\u0300\u0315', 'à\u0315', 'a\u0301\u0300', 'a\u0300\u0301',
    '가', '\u1100\u1161', '각', '\u1100\u1161\u11a8', 'ㄱ', '\u1100',
    'ﬃ', 'ffi', 'ﬁ', 'fi', 'œ', 'oe',
    'ab', 'a b', 'a-b', 'a_b', 'a.b', '2', '10', '02', '２', '٢', 'a2', 'a10',
    '❤', '❤️', '👍', '👍🏽', '👩', '👩‍💻', '👩💻', '🇺🇸',
)
TITLES = prior.TITLES + EXTRA


def check_package_item(payload, extracted):
    # icupkg rounds the stored item length up to 16 and extracts the entire span.
    size = len(payload)
    padding = b'\xaa' * (-size % 16)
    prior.require(len(extracted) == size + len(padding), 'wrong package item length')
    prior.require(extracted[:size] == payload, 'wrong package item payload')
    prior.require(extracted[size:] == padding, 'wrong package item padding')


def package_self_test():
    payload = b'0123456789a\xaa'  # A payload byte may itself equal the pad byte.
    valid = payload + b'\xaa' * 4
    aligned = b'0123456789abcde\xaa'
    check_package_item(payload, valid)
    check_package_item(aligned, aligned)
    for source, extracted, failure in (
        (payload, b'X' + valid[1:], 'payload'),
        (payload, valid[:-1] + b'\x00', 'padding'),
        (payload, valid[:-2], 'length'),
        (payload, valid + b'\xaa' * 16, 'length'),
        (aligned, aligned + b'\xaa' * 16, 'length'),
    ):
        try:
            check_package_item(source, extracted)
        except ValueError as error:
            prior.require(str(error) == f'wrong package item {failure}', str(error))
        else:
            raise ValueError(f'package self-test accepted malformed {failure}')
    print('PACKAGE SELF-TEST OK: payload, padding and length')


def sorted_rows(binary, rows):
    return prior.checked_order('Swift title', prior.run(binary, rows), rows)


def relations_for(binary, rows):
    return prior.relations(prior.ids(rows), [sorted_rows(binary, p) for p in (rows, rows[::-1])])


def control(candidate, stock):
    rows = [['a', HAN[0]], ['b', HAN[1]]]
    implicit, unihan = (relations_for(binary, rows)['a', 'b'] for binary in (candidate, stock))
    prior.require((implicit, unihan) == ('<', '>'),
                  f'Han data control (中 vs 㐀): expected implicithan < and stock >, got {implicit} and {unihan}')
    print('DATA CONTROL OK: 中 < 㐀 for implicithan; 中 > 㐀 for stock Unihan')

    # Keep NUL out of the Rust storage fixture; test Swift/C byte lengths directly.
    rows = [['a', 'a\0b'], ['b', 'a\0a'], ['empty', '']]
    signs = relations_for(candidate, rows)
    prior.require(signs == {('a', 'b'): '>', ('a', 'empty'): '>', ('b', 'empty'): '>'},
                  f'UTF-8 length/empty control failed: {signs}')
    print('UTF-8 LENGTH CONTROL OK: compared beyond embedded NUL; sorted empty title')
    malformed = subprocess.run([candidate], input='[["incomplete"]]', encoding='utf-8',
                               capture_output=True, timeout=30)
    prior.require(malformed.returncode == 2 and not malformed.stdout and
                  'Swift ICU4C probe error:' in malformed.stderr,
                  'malformed candidate input did not give a protocol error with empty stdout')
    print('PROTOCOL CONTROL OK: malformed row refused')


def compare(rust, candidate):
    rows = [[f't{i:02}', title] for i, title in enumerate(TITLES)]
    expected, actual = [], []
    for layout in (rows, rows[::-1]):
        reply = prior.run(rust, layout)
        prior.require(isinstance(reply, list) and len(reply) == 2, 'Rust reply: expected JSON [manual, title]')
        manual, ordered = reply
        prior.require(manual == layout, 'Rust manual read did not reproduce the layout and raw titles')
        expected.append(prior.checked_order('Rust title', ordered, layout))
        actual.append(sorted_rows(candidate, layout))

    oracle = prior.relations(prior.ids(rows), expected)
    key = {title: row_id for row_id, title in reversed(rows)}
    for a, b, sign in [('бета', 'Бета', '='), ('é', 'e\u0301', '='), ('é', 'e', '>')]:
        prior.require(oracle[key[a], key[b]] == sign, f'Rust canary failed: {ascii(a)} {sign} {ascii(b)}')
    if expected == actual:
        print(f'Rust and Swift forward/reverse sorted IDs (equal): {expected}')
    return prior.compare(rows, expected, actual)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--self-test', action='store_true')
    modes.add_argument('--check-package-item', nargs=2, metavar=('SOURCE', 'EXTRACTED'), type=Path)
    parser.add_argument('binaries', metavar='BINARY', nargs='*', type=Path)
    args = parser.parse_args()
    if args.self_test and not args.binaries:
        package_self_test()
        return prior.self_test()
    if args.check_package_item and not args.binaries:
        payload, extracted = args.check_package_item
        check_package_item(payload.read_bytes(), extracted.read_bytes())
        return 0
    if not (args.self_test or args.check_package_item) and len(args.binaries) == 3:
        prior.require(sys.platform == 'darwin', 'Swift ICU4C native comparison requires macOS')
        rust, candidate, stock = (p.resolve(strict=True) for p in args.binaries)
        control(candidate, stock)
        return compare(rust, candidate)
    parser.error('supply RUST_ORACLE SWIFT_ICU4C STOCK_CONTROL, --self-test, or --check-package-item SOURCE EXTRACTED')


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        print(f'CHECK ERROR (no parity result): {error}', file=sys.stderr)
        sys.exit(2)
