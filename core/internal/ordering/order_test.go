package ordering

import "testing"

func TestLegacyKeys(t *testing.T) {
	for _, c := range []struct{ lo, hi, want string }{
		{"", "", "V"}, {"", "V", "F"}, {"", "0V", "0F"},
		{"V", "", "k"}, {"V", "W", "VV"}, {"V", "V", "k"}, {"V", "A", "k"},
		{"z", "", "zV"}, {"", "0", "V"},
	} {
		if got := Between(c.lo, c.hi); got != c.want {
			t.Errorf("Between(%q, %q) = %q; want %q", c.lo, c.hi, got, c.want)
		}
	}
}

func TestRepeatedInsertions(t *testing.T) {
	a, b, lo, hi := "V", "V", "V", "k"
	for range 1000 {
		appendKey, prependKey, mid := Between(a, ""), Between("", b), Between(lo, hi)
		if !(a < appendKey && prependKey != "" && prependKey < b && lo < mid && mid < hi) {
			t.Fatal("keys did not preserve ordering")
		}
		if prependKey[len(prependKey)-1] == '0' || len(appendKey) >= 400 {
			t.Fatal("invalid or unexpectedly long key")
		}
		a, b, hi = appendKey, prependKey, mid
	}
}
