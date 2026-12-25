package main

import (
	"reflect"
	"testing"
)

func TestPool(t *testing.T) {
	for _, workers := range []int{1, 2, 8} {
		got := pool([]int{5, 1, 3, 1}, workers)
		want := [][]int{{2, 3, 5, 7, 11}, {2}, {2, 3, 5}, {2}}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("%d workers returned %v", workers, got)
		}
	}
}
func TestBucket(t *testing.T) {
	for _, tc := range []struct {
		name     string
		requests []request
		want     []decision
	}{
		{"burst", []request{{0, 2}, {0, 1}}, []decision{{true, 0}, {false, 0}}},
		{"fractional refill", []request{{0, 2}, {250, 1}, {500, 1}}, []decision{{true, 0}, {false, 0}, {true, 0}}},
		{"capacity", []request{{0, 2}, {10000, 3}, {10000, 1}}, []decision{{true, 0}, {false, 2}, {true, 1}}},
		{"invalid cost", []request{{0, 0}}, nil},
		{"reverse clock", []request{{10, 1}, {5, 1}}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := simulate(workload{Capacity: 2, Rate: 2, Requests: tc.requests})
			if (err != nil) != (tc.want == nil) || !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("got %v, %v", got, err)
			}
		})
	}
}
func BenchmarkPool(b *testing.B) {
	for i := 0; i < b.N; i++ {
		pool([]int{500, 1000, 1500}, 2)
	}
}
func BenchmarkBucket(b *testing.B) {
	w := workload{Capacity: 2, Rate: 2, Requests: []request{{0, 2}, {250, 1}, {500, 1}}}
	for i := 0; i < b.N; i++ {
		_, _ = simulate(w)
	}
}
