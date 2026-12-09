package main

import "testing"

func TestCanonicalDouble(t *testing.T) {
	for _, tc := range []struct {
		in   float64
		want string
	}{
		{3, "3.0"}, {-2.5, "-2.5"}, {0.5, "0.5"}, {125.875, "125.875"},
		{1e300, "1e+300"}, {9007199254740992, "9007199254740992.0"},
		{1e20, "100000000000000000000.0"}, {1e21, "1e+21"}, {1.5e21, "1.5e+21"},
		{0.000001, "0.000001"}, {1e-7, "1e-7"}, {1.25e-7, "1.25e-7"},
		{0, "0.0"}, {0.1, "0.1"}, {123456789.125, "123456789.125"},
	} {
		got, err := canonicalDouble(tc.in)
		if err != nil || got != tc.want {
			t.Errorf("canonicalDouble(%v) = %q, %v; want %q", tc.in, got, err, tc.want)
		}
	}
}

func TestCanonicalJSONValue(t *testing.T) {
	got, err := canonicalJSONValue(map[string]interface{}{
		"b": []interface{}{true, nil, float64(3), 2.5, "x<y"}, "a": float64(9007199254740993),
	})
	want := `{"a":9007199254740992,"b":[true,null,3,2.5,"x<y"]}`
	if err != nil || got != want {
		t.Fatalf("got %s, %v; want %s", got, err, want)
	}
}
