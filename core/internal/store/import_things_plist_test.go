package store

import "testing"

func TestThingsRepeatPlist(t *testing.T) {
	const valid = `<?xml version="1.0"?><!DOCTYPE plist SYSTEM "http://example.invalid/plist.dtd"><plist><dict>
	<key>fu</key><integer>256</integer><key>fa</key><integer>2</integer>
	<key>of</key><array><dict><key>wd</key><integer>0</integer></dict><dict><key>wd</key><integer>1</integer></dict></array>
	<key>tp</key><integer>1</integer><key>ed</key><real>86400</real></dict></plist>`
	rule := thingsRepeat(thingsPlist([]byte(valid)))
	if rule == nil || rule.Freq != "weekly" || *rule.Interval != 2 || !rule.FromDone || len(rule.Weekdays) != 2 || rule.Weekdays[0] != 1 || rule.Weekdays[1] != 7 || rule.Until == nil || *rule.Until != "1970-01-02" {
		t.Fatalf("unexpected repeat: %+v", rule)
	}
	for _, xml := range []string{valid + "<string>extra</string>", `<plist><dict><key>fu</key></dict></plist>`, `<plist><array>&unexpected;</array></plist>`} {
		if value := thingsPlist([]byte(xml)); value != nil {
			t.Fatalf("invalid plist accepted: %v", value)
		}
	}
}
