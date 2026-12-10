//! Included only in the disposable pinned core, beside `store.rs`.
use super::*;

#[test]
fn emit_window() {
    let input: Value = serde_json::from_str(&std::env::var("R68_CASE").unwrap()).unwrap();
    match (input["offsetMinutes"].as_i64(), input["namedZone"].as_str()) {
        (Some(minutes), None) => {
            let offset = Offset::from_seconds(i32::try_from(minutes * 60).unwrap()).unwrap();
            ZONE.with(|zone| zone.set(Some(offset))); // same input as Store::in_zone
        }
        (None, Some(name)) => assert_eq!(system_time_zone().iana_name(), Some(name)),
        _ => panic!("need one clock zone"),
    }
    let now = input["nowUTCms"].as_i64().unwrap();
    let utc = Timestamp::from_millisecond(now).unwrap();
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch("CREATE TABLE fields (kind TEXT, id TEXT, field TEXT, value TEXT);")
        .unwrap();
    let keep = input["keep"].as_str().unwrap();
    if keep != "default" {
        conn.execute(
            "INSERT INTO fields VALUES (?1, ?2, 'keep_done', ?3)",
            params![KIND_SETTINGS, SETTINGS_ID, json!(keep).to_string()],
        )
        .unwrap();
    }
    let checks = input["checks"].as_array().unwrap();
    let result = match kept_at(&conn, local_time(utc), u64::try_from(now).unwrap(), false).unwrap()
    {
        None => {
            assert!(checks.is_empty());
            Value::Null
        }
        Some(kept) => {
            // Read the literal bounds of the actual SQL; fail if its shape changes.
            let parts: Vec<_> = kept.window.split('\'').collect();
            let ["(substr(t.done_stamp, 1, 12) BETWEEN ", lo, " AND ", hi, " AND t.done BETWEEN ", first, " AND ", last, ")"] =
                parts.as_slice()
            else {
                panic!("unexpected predicate: {}", kept.window);
            };
            // Use only synthetic bound parameters; no tasks table, reader, or timer.
            let sql = format!(
                "SELECT {} FROM (SELECT ?1 AS done_stamp, ?2 AS done) AS t",
                kept.window
            );
            for check in checks {
                let [stamp, civil, expected] = check.as_array().unwrap().as_slice() else {
                    panic!("invalid control: {check}");
                };
                let stamp = format!("{:012x}0000000000000000", stamp.as_u64().unwrap());
                let actual: bool = conn
                    .query_row(&sql, params![stamp, civil.as_str().unwrap()], |row| {
                        row.get(0)
                    })
                    .unwrap();
                assert_eq!(Some(actual), expected.as_bool(), "{check}");
            }
            json!({
                "utcMs": [u64::from_str_radix(lo, 16).unwrap(), u64::from_str_radix(hi, 16).unwrap()],
                "civilMinutes": [first, last],
            })
        }
    };
    println!("\nR68_WINDOW:{result}");
}
