// Command generator writes and checks the golden evaluation corpus.
//
//	go run . generate -out ..   # rewrite ../workspace, ../cases.jsonl.gz and the README coverage table
//	go run . replay -corpus ..  # replay the checked-in corpus through sdk-go's public client
//
// Inputs come from a seeded generator (gen.go). Expected outputs come from
// sdk-go's public client at the version pinned in go.mod: sdk-go is the
// oracle. See ../README.md.
package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime/debug"
	"sort"
	"strings"
	"sync/atomic"

	quonfig "github.com/quonfig/sdk-go/v2"
)

const sdkModule = "github.com/quonfig/sdk-go/v2"

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: generator generate -out DIR | replay -corpus DIR")
		os.Exit(2)
	}
	var err error
	switch os.Args[1] {
	case "generate":
		fs := flag.NewFlagSet("generate", flag.ExitOnError)
		out := fs.String("out", "..", "corpus directory to write")
		_ = fs.Parse(os.Args[2:])
		err = generate(*out)
	case "replay":
		fs := flag.NewFlagSet("replay", flag.ExitOnError)
		dir := fs.String("corpus", "..", "corpus directory to replay")
		maxFail := fs.Int("show", 20, "failures to print")
		_ = fs.Parse(os.Args[2:])
		err = replay(*dir, *maxFail)
	default:
		err = fmt.Errorf("unknown command %q", os.Args[1])
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

// sdkVersion reports the sdk-go version this binary was built against.
func sdkVersion() string {
	if bi, ok := debug.ReadBuildInfo(); ok {
		for _, d := range bi.Deps {
			if d.Path == sdkModule {
				if d.Replace != nil {
					return d.Version + " (replaced by " + d.Replace.Path + ")"
				}
				return d.Version
			}
		}
	}
	return "unknown"
}

// header is the first line of cases.jsonl.
type header struct {
	Corpus           string            `json:"corpus"`
	Format           int               `json:"format"`
	GeneratorVersion string            `json:"generator_version"`
	Seed             int64             `json:"seed"`
	Cases            int               `json:"cases"`
	Oracle           string            `json:"oracle"`
	Workspace        string            `json:"workspace"`
	Environment      string            `json:"environment"`
	EnvVars          map[string]string `json:"env_vars"`
	UnsetEnvVars     []string          `json:"unset_env_vars"`
	Reads            []read            `json:"reads"`
}

type readLine struct {
	Function      string            `json:"function"`
	Type          string            `json:"type,omitempty"`
	Expected      json.RawMessage   `json:"expected,omitempty"`
	ExpectedOneOf []json.RawMessage `json:"expected_one_of,omitempty"`
}

type caseLine struct {
	ID       string                 `json:"id"`
	Key      string                 `json:"key"`
	Contexts map[string]interface{} `json:"contexts"`
	EnvVars  []string               `json:"env_vars"`
	Reads    []readLine             `json:"reads"`
}

// marshal encodes v as compact JSON with sorted object keys and no HTML
// escaping.
func marshal(v interface{}) ([]byte, error) {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(b.Bytes(), []byte("\n")), nil
}

func marshalIndent(v interface{}) ([]byte, error) {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return b.Bytes(), nil
}

// setProcessEnv puts the corpus environment into the process environment, as
// every SDK's replay must, and clears every QUONFIG_* variable so a
// developer's shell cannot change the client.
func setProcessEnv() error {
	for _, kv := range os.Environ() {
		name, _, _ := strings.Cut(kv, "=")
		if strings.HasPrefix(name, "QUONFIG_") {
			if err := os.Unsetenv(name); err != nil {
				return err
			}
		}
	}
	for k, v := range envValues {
		if err := os.Setenv(k, v); err != nil {
			return err
		}
	}
	return os.Unsetenv(unsetEnvName)
}

// newClient builds a datadir client the way the README requires: public
// constructor, environment Production, telemetry at default settings sending
// to a no-op sink, dev-context injection off.
func newClient(workspace, sinkURL string, global *quonfig.ContextSet, logger *slog.Logger) (*quonfig.Client, error) {
	opts := []quonfig.Option{
		quonfig.WithDataDir(workspace),
		quonfig.WithEnvironment(corpusEnv),
		quonfig.WithSdkKey(replaySdkKey),
		quonfig.WithTelemetryURL(sinkURL),
		quonfig.WithQuonfigUserContext(false),
		quonfig.WithLogger(logger),
	}
	if global != nil {
		opts = append(opts, quonfig.WithGlobalContext(global))
	}
	return quonfig.NewClient(opts...)
}

// replaySdkKey is a dummy key in the <id>-<environment>-<secret>-SDK shape
// (some SDKs check the shape), as bench/README.md uses. It never leaves the
// machine: telemetry goes to the local sink.
const replaySdkKey = "123-production-golden-SDK"

// sink is the local telemetry endpoint: it answers 200 to everything,
// discards the body and counts POSTs.
type sink struct {
	*httptest.Server
	posts atomic.Int64
}

func noopSink() *sink {
	s := &sink{}
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		if r.Method == http.MethodPost {
			s.posts.Add(1)
		}
		w.WriteHeader(http.StatusOK)
	}))
	return s
}

func writeWorkspace(dir string, docs []*doc) error {
	if err := os.RemoveAll(dir); err != nil {
		return err
	}
	for _, sub := range []string{"configs", "feature-flags", "segments", "log-levels"} {
		if err := os.MkdirAll(filepath.Join(dir, sub), 0o755); err != nil {
			return err
		}
	}
	qj, err := marshalIndent(obj{"environments": []string{"Production", "Staging"}})
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(dir, "quonfig.json"), qj, 0o644); err != nil {
		return err
	}
	for _, d := range docs {
		b, err := marshalIndent(d)
		if err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(dir, dirFor(d.Type), d.Key+".json"), b, 0o644); err != nil {
			return err
		}
	}
	return nil
}

// forcedWorld returns a copy of the documents in which every weighted value
// with no hash property (outside segments, which never have one) is replaced
// by its w-th eligible variant alone. One evaluation picks at most one
// weighted value, so the union of a read's outputs over the worlds is exactly
// the set a correct SDK may return (README, "Weighted values with no hash
// property").
func forcedWorld(docs []*doc, w int) ([]*doc, error) {
	out := make([]*doc, len(docs))
	for i, d := range docs {
		b, err := json.Marshal(d)
		if err != nil {
			return nil, err
		}
		var c doc
		if err := json.Unmarshal(b, &c); err != nil {
			return nil, err
		}
		if c.Type != "segment" {
			forceRules(c.Default, w)
			for _, e := range c.Environments {
				forceRules(e.(map[string]interface{}), w)
			}
		}
		out[i] = &c
	}
	return out, nil
}

func forceRules(ruleSet map[string]interface{}, w int) {
	rules, _ := ruleSet["rules"].([]interface{})
	for _, r := range rules {
		rule := r.(map[string]interface{})
		val, _ := rule["value"].(map[string]interface{})
		if val == nil || val["type"] != "weighted_values" {
			continue
		}
		wv := val["value"].(map[string]interface{})
		// sdk-go hashes only on a non-empty property name; "" is random.
		if h, _ := wv["hashByPropertyName"].(string); h != "" {
			continue
		}
		entries := wv["weightedValues"].([]interface{})
		var eligible []interface{}
		for _, e := range entries {
			if e.(map[string]interface{})["weight"].(float64) > 0 {
				eligible = append(eligible, e)
			}
		}
		pick := eligible[w%len(eligible)].(map[string]interface{})
		wv["weightedValues"] = []interface{}{obj{"weight": 100000, "value": pick["value"]}}
	}
}

// maxVariants is the most variants a weighted value can have (gen.go draws
// 1 to 3), so three worlds cover every eligible variant.
const maxVariants = 3

// realRuns is how many times the generator reads each case from the real
// workspace to check the forced-world sets.
const realRuns = 8

// decodeTiers round-trips the contexts object through JSON exactly as a
// replay reads it, so the oracle evaluates the decoded form.
func decodeTiers(raw []byte) (map[string]map[string]interface{}, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var tiers map[string]interface{}
	if err := dec.Decode(&tiers); err != nil {
		return nil, err
	}
	out := map[string]map[string]interface{}{}
	for k, v := range tiers {
		m, ok := v.(map[string]interface{})
		if !ok {
			return nil, fmt.Errorf("context tier %q is not an object", k)
		}
		out[k] = m
	}
	return out, nil
}

func tiersOf(c caseInput) map[string]interface{} {
	t := map[string]interface{}{}
	if c.Global != nil {
		t["global"] = c.Global
	}
	if c.Block != nil {
		t["block"] = c.Block
	}
	if c.Local != nil {
		t["local"] = c.Local
	}
	return t
}

// clientPool builds one client per distinct global context per workspace.
type clientPool struct {
	workspace string
	sinkURL   string
	logger    *slog.Logger
	clients   map[string]*quonfig.Client
}

func (p *clientPool) get(global map[string]interface{}) (*quonfig.Client, error) {
	key := "<none>"
	if global != nil {
		b, err := marshal(global)
		if err != nil {
			return nil, err
		}
		key = string(b)
	}
	if c, ok := p.clients[key]; ok {
		return c, nil
	}
	c, err := newClient(p.workspace, p.sinkURL, contextSetFrom(global), p.logger)
	if err != nil {
		return nil, err
	}
	p.clients[key] = c
	return c, nil
}

func (p *clientPool) close() {
	for _, c := range p.clients {
		c.Close()
	}
}

// evaluateCase runs every read of a case against one client pool and returns
// the canonical outputs in read order.
func evaluateCase(p *clientPool, key string, tiers map[string]map[string]interface{}) ([]string, error) {
	c, err := p.get(tiers["global"])
	if err != nil {
		return nil, err
	}
	block, hasBlock := tiers["block"]
	r := readerFor(c, contextSetFrom(block), contextSetFrom(tiers["local"]), hasBlock)
	out := make([]string, len(reads))
	for i, rd := range reads {
		if out[i], err = doRead(r, key, rd); err != nil {
			return nil, fmt.Errorf("key %q read %s %s: %w", key, rd.Function, rd.Type, err)
		}
	}
	return out, nil
}

// collectHandler is a slog.Handler that keeps every message, so the
// generator can refuse a workspace that sdk-go only partly loads. Logged
// warnings are not part of the corpus.
type collectHandler struct{ msgs *[]string }

func (h *collectHandler) Enabled(context.Context, slog.Level) bool { return true }
func (h *collectHandler) WithAttrs([]slog.Attr) slog.Handler       { return h }
func (h *collectHandler) WithGroup(string) slog.Handler            { return h }
func (h *collectHandler) Handle(_ context.Context, r slog.Record) error {
	*h.msgs = append(*h.msgs, r.Message)
	return nil
}

func generate(out string) error {
	if err := setProcessEnv(); err != nil {
		return err
	}
	g := newGen()
	docs, keys := g.workspace()
	byKey := map[string]*doc{}
	for _, d := range docs {
		byKey[d.Key] = d
	}
	cases := g.cases(keys, byKey)

	wsDir := filepath.Join(out, "workspace")
	if err := writeWorkspace(wsDir, docs); err != nil {
		return err
	}
	tmp, err := os.MkdirTemp("", "golden-worlds-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)

	sink := noopSink()
	defer sink.Close()
	var loadMsgs []string
	logger := slog.New(&collectHandler{msgs: &loadMsgs})

	real := &clientPool{workspace: wsDir, sinkURL: sink.URL, logger: logger, clients: map[string]*quonfig.Client{}}
	defer real.close()
	worlds := make([]*clientPool, maxVariants)
	for w := range worlds {
		wd, err := forcedWorld(docs, w)
		if err != nil {
			return err
		}
		dir := filepath.Join(tmp, fmt.Sprintf("world%d", w))
		if err := writeWorkspace(dir, wd); err != nil {
			return err
		}
		worlds[w] = &clientPool{workspace: dir, sinkURL: sink.URL, logger: logger, clients: map[string]*quonfig.Client{}}
		defer worlds[w].close()
	}

	var buf bytes.Buffer
	cov := newCoverage()
	hdr := header{
		Corpus: "golden-v1", Format: 1, GeneratorVersion: generatorVersion, Seed: corpusSeed,
		Cases: corpusCases, Oracle: sdkModule + " " + sdkVersion(), Workspace: "workspace",
		Environment: corpusEnv, EnvVars: envValues, UnsetEnvVars: []string{unsetEnvName}, Reads: reads,
	}
	hb, err := marshal(hdr)
	if err != nil {
		return err
	}
	buf.Write(hb)
	buf.WriteByte('\n')

	for _, c := range cases {
		tiersObj := tiersOf(c)
		raw, err := marshal(tiersObj)
		if err != nil {
			return err
		}
		tiers, err := decodeTiers(raw)
		if err != nil {
			return err
		}
		// The real workspace is read several times: every answer must be in
		// the forced-world set, or the set is not exact.
		var realOuts [][]string
		for i := 0; i < realRuns; i++ {
			ro, err := evaluateCase(real, c.Key, tiers)
			if err != nil {
				return err
			}
			realOuts = append(realOuts, ro)
		}
		realOut := realOuts[0]
		worldOuts := make([][]string, len(worlds))
		for w, p := range worlds {
			if worldOuts[w], err = evaluateCase(p, c.Key, tiers); err != nil {
				return err
			}
		}
		line := caseLine{
			ID: fmt.Sprintf("golden-v1-%05d", c.N), Key: c.Key, Contexts: tiersObj,
			EnvVars: envNamesIn(c.Key, byKey),
		}
		for _, n := range line.EnvVars {
			if n != unsetEnvName {
				cov.add("env var read", n)
			}
		}
		for i, rd := range reads {
			set := map[string]bool{}
			for w := range worlds {
				set[worldOuts[w][i]] = true
			}
			for _, ro := range realOuts {
				if !set[ro[i]] {
					return fmt.Errorf("case %d key %q read %s %s: real client returned %s, not in the forced-world set %v",
						c.N, c.Key, rd.Function, rd.Type, ro[i], set)
				}
			}
			rl := readLine{Function: rd.Function, Type: rd.Type}
			if len(set) == 1 {
				rl.Expected = json.RawMessage(realOut[i])
				cov.outcome(rd, realOut[i], false)
			} else {
				vals := make([]string, 0, len(set))
				for v := range set {
					vals = append(vals, v)
				}
				sort.Strings(vals)
				for _, v := range vals {
					rl.ExpectedOneOf = append(rl.ExpectedOneOf, json.RawMessage(v))
				}
				cov.outcome(rd, "", true)
			}
			line.Reads = append(line.Reads, rl)
		}
		cov.caseOf(c, byKey)
		lb, err := marshal(line)
		if err != nil {
			return err
		}
		buf.Write(lb)
		buf.WriteByte('\n')
	}

	// Every document must be loaded: a key sdk-go skipped would turn into a
	// silent "missing_default" expectation.
	for _, p := range append([]*clientPool{real}, worlds...) {
		c, err := p.get(nil)
		if err != nil {
			return err
		}
		if n := len(c.Keys()); n != len(docs) {
			return fmt.Errorf("sdk-go loaded %d of %d documents from %s", n, len(docs), p.workspace)
		}
	}
	for _, m := range loadMsgs {
		if strings.Contains(m, "datadir") {
			return fmt.Errorf("sdk-go did not load the whole workspace: %s", m)
		}
	}

	var gz bytes.Buffer
	zw, err := gzip.NewWriterLevel(&gz, gzip.BestCompression)
	if err != nil {
		return err
	}
	if _, err := zw.Write(buf.Bytes()); err != nil {
		return err
	}
	if err := zw.Close(); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(out, "cases.jsonl.gz"), gz.Bytes(), 0o644); err != nil {
		return err
	}
	table := cov.markdown(buf.Bytes())
	if err := spliceReadme(filepath.Join(out, "README.md"), table); err != nil {
		return err
	}
	fmt.Printf("wrote %d cases (%d bytes, %d gzipped) and %d documents\n", corpusCases, buf.Len(), gz.Len(), len(docs))
	return nil
}

const (
	coverageBegin = "<!-- coverage:begin (written by `go run . generate`) -->"
	coverageEnd   = "<!-- coverage:end -->"
)

// spliceReadme replaces the coverage section of the README, if the README
// has the markers. It never creates the README.
func spliceReadme(path, table string) error {
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		fmt.Println(table)
		return nil
	}
	if err != nil {
		return err
	}
	s := string(b)
	i := strings.Index(s, coverageBegin)
	j := strings.Index(s, coverageEnd)
	if i < 0 || j < i {
		return fmt.Errorf("%s has no coverage markers", path)
	}
	s = s[:i+len(coverageBegin)] + "\n\n" + table + "\n" + s[j:]
	return os.WriteFile(path, []byte(s), 0o644)
}

func replay(dir string, maxFail int) error {
	if err := setProcessEnv(); err != nil {
		return err
	}
	f, err := os.Open(filepath.Join(dir, "cases.jsonl.gz"))
	if err != nil {
		return err
	}
	defer f.Close()
	zr, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	sc := bufio.NewScanner(zr)
	sc.Buffer(make([]byte, 1<<20), 1<<24)
	if !sc.Scan() {
		return fmt.Errorf("empty corpus")
	}
	var hdr header
	if err := json.Unmarshal(sc.Bytes(), &hdr); err != nil {
		return fmt.Errorf("header: %w", err)
	}
	for k, v := range hdr.EnvVars {
		if err := os.Setenv(k, v); err != nil {
			return err
		}
	}
	for _, k := range hdr.UnsetEnvVars {
		if err := os.Unsetenv(k); err != nil {
			return err
		}
	}
	sink := noopSink()
	defer sink.Close()
	pool := &clientPool{
		workspace: filepath.Join(dir, hdr.Workspace), sinkURL: sink.URL,
		logger: slog.New(slog.NewTextHandler(io.Discard, nil)), clients: map[string]*quonfig.Client{},
	}
	closed := false
	defer func() {
		if !closed {
			pool.close()
		}
	}()

	total, passed, readsN, shown := 0, 0, 0, 0
	for sc.Scan() {
		var cl struct {
			ID       string          `json:"id"`
			Key      string          `json:"key"`
			Contexts json.RawMessage `json:"contexts"`
			Reads    []readLine      `json:"reads"`
		}
		if err := json.Unmarshal(sc.Bytes(), &cl); err != nil {
			return fmt.Errorf("line %d: %w", total+2, err)
		}
		tiers, err := decodeTiers(cl.Contexts)
		if err != nil {
			return err
		}
		got, err := evaluateCase(pool, cl.Key, tiers)
		if err != nil {
			return fmt.Errorf("%s: %w", cl.ID, err)
		}
		if len(cl.Reads) != len(got) {
			return fmt.Errorf("%s: %d reads in the corpus, the replay runs %d", cl.ID, len(cl.Reads), len(got))
		}
		total++
		ok := true
		for i, rl := range cl.Reads {
			readsN++
			if rl.Function != reads[i].Function || rl.Type != reads[i].Type {
				return fmt.Errorf("%s: read %d is %s %s, want %s %s", cl.ID, i, rl.Function, rl.Type, reads[i].Function, reads[i].Type)
			}
			match := false
			if rl.Expected != nil {
				match = string(rl.Expected) == got[i]
			}
			for _, e := range rl.ExpectedOneOf {
				if string(e) == got[i] {
					match = true
				}
			}
			if !match {
				ok = false
				if shown < maxFail {
					shown++
					want := string(rl.Expected)
					if want == "" {
						parts := make([]string, len(rl.ExpectedOneOf))
						for j, e := range rl.ExpectedOneOf {
							parts[j] = string(e)
						}
						want = "one of [" + strings.Join(parts, ", ") + "]"
					}
					fmt.Printf("FAIL %s key=%q %s %s: got %s want %s\n", cl.ID, cl.Key, rl.Function, rl.Type, got[i], want)
				}
			}
		}
		if ok {
			passed++
		}
	}
	if err := sc.Err(); err != nil {
		return err
	}
	// Closing flushes telemetry. A replay whose client sent none did not run
	// with telemetry at default settings.
	pool.close()
	closed = true
	fmt.Printf("sdk-go %s: %d/%d cases passed (%d reads); telemetry sink received %d POSTs\n",
		sdkVersion(), passed, total, readsN, sink.posts.Load())
	if sink.posts.Load() == 0 {
		return fmt.Errorf("the telemetry sink received no POST: telemetry was not at default settings")
	}
	if total != hdr.Cases {
		return fmt.Errorf("corpus header says %d cases, file has %d", hdr.Cases, total)
	}
	if passed != total {
		return fmt.Errorf("%d cases failed", total-passed)
	}
	return nil
}
