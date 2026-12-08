#[path = "../../../core/src/hlc.rs"]
mod hlc;

#[test]
fn r167_native_clock_fixtures_match_reference() {
    let mut clock = hlc::Clock::new("aaaaaaaaaaaa", None);
    assert_eq!(clock.device(), "aaaaaaaaaaaa");
    for line in include_str!("../../../test-fixtures/hlc.txt").lines() {
        if line.starts_with('#') {
            continue;
        }
        let fields: Vec<_> = line.split('|').collect();
        match fields.as_slice() {
            ["tick", now, want] => assert_eq!(clock.tick(now.parse().unwrap()), *want, "{line}"),
            ["observe", stamp] => clock.observe(stamp),
            ["valid", stamp] => assert!(hlc::is_valid(stamp), "{line}"),
            ["invalid", stamp] => assert!(!hlc::is_valid(stamp), "{line}"),
            _ => panic!("unknown clock fixture: {line}"),
        }
    }
}
