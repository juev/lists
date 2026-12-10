# Swift S7b: окно R68 (#508)

**Паритет не проверен на macOS.** Это исследовательский CLI, не код `NativeStore`.
Эталон: Rust `6c0803c6c0ccc77a4d35298e9299bbc8d464cb41`, дерево
`8281c698a5eb93d64e9fb3b0e34b57d41064f1a3`.

`window.swift` читает один JSON из stdin: `nowUTCms` (явный UTC-инстант в целых
миллисекундах, от начала 1970 до начала 2100), ровно один из `offsetMinutes`
(минуты к востоку от UTC) или `namedZone` (идентификатор Foundation/IANA), и `keep`
(`"default"`, `"day"` или строка десятичных секунд с `s`, включая `"0s"`).
Выход — JSON `null` или `{"utcMs":[lo,hi],"civilMinutes":[first,last]}`. Обе пары
включительные. Минуты имеют формат `YYYY-MM-DDTHH:MM`; stamp и civil должны
попасть каждый в свою пару. Для секунд civil-арифметика идёт по локальным показаниям
часов, без перевода границ обратно через DST. Для `day` обе полуночи разрешаются
отдельно; при пропуске полуночи пробуется ровно `01:00`, при повторе — первое
вхождение. Минутная нижняя граница при этом остаётся `00:00`.

Корпус задаёт точные границы независимо от кода. Контроли меняют отдельно stamp
на ±1 мс от границы или civil на соседнюю минуту при допустимом stamp. В Santiago
`2024-09-08` первая допустимая отметка для дня — `04:00Z` (`01:00`); следующий
день начинается в `03:00Z`. В Havana `2024-11-03` первая `00:00` — `04:00Z`,
вторая — `05:00Z`: обе внутри нового дня, ни одна не внутри предыдущего.
Предыдущие дни Santiago и Havana отдельно проверяют переход на верхней границе.

## Что запускает Rust-эталон

`oracle.rs` подключается только как тестовый дочерний модуль `store` в распакованной
копии закреплённого дерева. Он вызывает оригинальные `local_time` и `kept_at`
(включая `keep_done`/`keep_done_from_value`, а для `day` — `local_millis` и его
ветку для фиксированного offset или `local_day_boundary`). Для именованного
пояса Python задаёт `TZ` **до** запуска каждого отдельного процесса; тест проверяет
что `system_time_zone()` получил этот идентификатор. Для offset тест задаёт то же
потоковое состояние `ZONE`, что и `Store::in_zone`. `fixed_clock` передаётся как
`false`: мы подаём явный инстант, но не включаем тестовую ветку, заменяющую системный
пояс на UTC. В SQLite in-memory есть только нужные столбцы `fields`: без записи
для `default`, с сырым JSON-значением для остальных. Адаптер извлекает четыре
литерала из фактического `Kept.window` и исполняет его предикат на синтетических
парах параметров. Нет чтения задач, копии Rust-алгоритма или проверки таймера.

## Воспроизведение на GitHub-hosted macOS

После ревью выполнить следующий Bash-шаг на GitHub-hosted `macos-latest`, из
checkout проверяемого дерева с полным объектом закреплённого коммита, Xcode и
установленным закреплённым Rust toolchain (`rust-toolchain.toml`). Это ручная
инструкция для проверяющего, не новый workflow.

```bash
set -euo pipefail
base=6c0803c6c0ccc77a4d35298e9299bbc8d464cb41
tree=8281c698a5eb93d64e9fb3b0e34b57d41064f1a3
probe="$PWD/docs/research/platform-native/r68/swift"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
sw_vers
uname -m
xcodebuild -version
xcrun swiftc --version
python3 --version
git rev-parse HEAD 'HEAD^{tree}'
test "$(git rev-parse "$base^{tree}")" = "$tree"
printf 'Rust base: %s %s\n' "$base" "$tree"
python3 "$probe/check.py" --self-test
mkdir "$out/oracle"
git archive "$base" core rust-toolchain.toml | tar -x -C "$out/oracle"
xcrun swiftc "$probe/window.swift" -o "$out/swift-window"
(
  cd "$out/oracle"
  rustc --version
  cp "$probe/oracle.rs" core/src/r68_window_oracle.rs
  printf '\n#[cfg(test)]\n#[path = "r68_window_oracle.rs"]\nmod r68_window_oracle;\n' >> core/src/store.rs
  opts=(--locked --manifest-path core/Cargo.toml --target-dir "$out/target")
  cargo test "${opts[@]}" --lib \
    store::tests::r68_day_boundaries_use_the_first_midnight_or_advance_past_a_skipped_hour \
    -- --exact | tee "$out/rust-boundary-test.log"
  grep -F '1 passed; 0 failed' "$out/rust-boundary-test.log"
  cargo test "${opts[@]}" --test store r68_
  cargo test "${opts[@]}" --lib --no-run --message-format=json > "$out/cargo.jsonl"
)
python3 "$probe/check.py" --cargo-messages "$out/cargo.jsonl" --swift "$out/swift-window"
```

Сохранить вывод с версиями, SHA/tree, результатами закреплённых тестов и каждой
строкой сравнения. Код `0` у сравнения — совпадение на этом корпусе, `1` — Swift
вернул валидный, но иной результат, `2` — ошибка запуска, протокола или эталона
(включая несовпадение Rust с корпусом). Ни один ненулевой статус не подтверждает
пригодность кандидата; успешный Python self-test — лишь синтетический контроль.

Здесь намеренно нет проверки числового минутного или неверного сохранённого
setting, чтения clock приложения, иных версий TZ-базы или исторических пределов.
Если у именованной зоны нет ни `00:00`, ни `01:00`, Swift сообщает ошибку, а
закреплённый Rust использует `Timestamp::now()`. Этот fallback отложен; для проверки
понадобятся внедрённые часы и отдельный детерминированный контроль. До нативного
сравнения не переносить helper из research и не подключать к приложению.
