package hlc

import "testing"

func TestClockOrdering(t *testing.T) {
	c := New("aaaaaaaaaaaa", "")
	for _, step := range []struct {
		now  uint64
		want string
	}{
		{1000, "0000000003e8-0000-aaaaaaaaaaaa"},
		{1000, "0000000003e8-0001-aaaaaaaaaaaa"},
		{999, "0000000003e8-0002-aaaaaaaaaaaa"},
		{1001, "0000000003e9-0000-aaaaaaaaaaaa"},
	} {
		if got := c.Tick(step.now); got != step.want || !Valid(got) {
			t.Fatalf("tick(%d) = %q; want valid %q", step.now, got, step.want)
		}
	}
}

func TestRestoredClockObservesAndCarries(t *testing.T) {
	c := New("aaaaaaaaaaaa", "000000000009-fffe-bbbbbbbbbbbb")
	c.Observe("000000000008-ffff-bbbbbbbbbbbb")
	c.Observe("invalid")
	if got, want := c.Tick(5), "000000000009-ffff-aaaaaaaaaaaa"; got != want {
		t.Fatalf("tick = %q; want %q", got, want)
	}
	if got, want := c.Tick(5), "00000000000a-0000-aaaaaaaaaaaa"; got != want {
		t.Fatalf("carried tick = %q; want %q", got, want)
	}
	c.Observe("000000000100-0007-bbbbbbbbbbbb")
	if got, want := c.Tick(5), "000000000100-0008-aaaaaaaaaaaa"; got != want {
		t.Fatalf("tick after observation = %q; want %q", got, want)
	}
}

func TestWireValidation(t *testing.T) {
	for _, stamp := range []string{
		"", "00000000000A-0000-0123456789ab", "000000000001-0000-0123456789aB",
		"000000000001:0000-0123456789ab", "000000000001-00000-0123456789ab",
		"000000000001-0000-0123456789ä", "000000000001-0000-0123456789a",
	} {
		if Valid(stamp) {
			t.Errorf("accepted noncanonical stamp %q", stamp)
		}
	}
	if !Valid("000000000001-0000-0123456789ab") {
		t.Fatal("rejected canonical stamp")
	}
}
