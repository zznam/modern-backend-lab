// Command compare runs the same bounded tasks as the Node companion script.
package main

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"runtime"
	"sync"
	"time"
)

type request struct {
	AtMs int64
	Cost float64
}
type workload struct {
	Counts         []int
	Capacity, Rate float64
	Requests       []request
}
type decision struct {
	Allowed   bool `json:"allowed"`
	Remaining int  `json:"remainingTokens"`
}

func primes(count int) []int {
	result := make([]int, 0, count)
candidates:
	for n := 2; len(result) < count; n++ {
		for divisor := 2; divisor*divisor <= n; divisor++ {
			if n%divisor == 0 {
				continue candidates
			}
		}
		result = append(result, n)
	}
	return result
}

// Each job owns its output slot. Completion order cannot change the report.
func pool(counts []int, workers int) [][]int {
	results := make([][]int, len(counts))
	jobs := make(chan int)
	var wg sync.WaitGroup
	for i := 0; i < min(workers, len(counts)); i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := range jobs {
				results[j] = primes(counts[j])
			}
		}()
	}
	for i := range counts {
		jobs <- i
	}
	close(jobs)
	wg.Wait()
	return results
}

func simulate(w workload) ([]decision, error) {
	if w.Capacity <= 0 || w.Rate <= 0 {
		return nil, fmt.Errorf("capacity and rate must be positive")
	}
	tokens := w.Capacity
	var previous int64
	out := make([]decision, 0, len(w.Requests))
	for _, r := range w.Requests {
		if r.AtMs < previous || r.Cost <= 0 {
			return nil, fmt.Errorf("expected ordered timestamps and positive costs")
		}
		tokens = math.Min(w.Capacity, tokens+float64(r.AtMs-previous)/1000*w.Rate)
		previous = r.AtMs
		allowed := tokens >= r.Cost
		if allowed {
			tokens -= r.Cost
		}
		out = append(out, decision{allowed, int(math.Floor(tokens))})
	}
	return out, nil
}

func run() error {
	var w workload
	if err := json.NewDecoder(os.Stdin).Decode(&w); err != nil {
		return err
	}
	if len(w.Counts) < 1 || len(w.Counts) > 16 {
		return fmt.Errorf("expected 1 to 16 prime tasks")
	}
	for _, count := range w.Counts {
		if count < 1 || count > 80000 {
			return fmt.Errorf("invalid prime count %d", count)
		}
	}
	start := time.Now()
	decisions, err := simulate(w)
	if err != nil {
		return err
	}
	lists := pool(w.Counts, 2)
	return json.NewEncoder(os.Stdout).Encode(map[string]any{"version": runtime.Version(), "elapsedMs": float64(time.Since(start).Microseconds()) / 1000, "primes": lists, "decisions": decisions})
}
func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
