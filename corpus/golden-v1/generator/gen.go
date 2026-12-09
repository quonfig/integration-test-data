package main

// Input generation. Everything in this file is a pure function of the seed:
// it builds the workspace documents and the cases (key, context tiers,
// reads) and never calls an SDK. The random stream is math/rand seeded with
// corpusSeed, whose sequence the Go 1 compatibility promise keeps stable.
//
// The generator started as sdk-go's eval_golden_test.go (qfg-d20qz) and keeps
// its shape: every operator, every value type, environment and default rules,
// weighted values with and without a hash property, ENV_VAR provided values,
// segments including missing ones and cycles. Where that generator relied on
// Go-only behavior, or produced input a normal datadir workspace cannot hold,
// it was reworked. Each rework is marked "REWORK" here and listed in the
// README.

import (
	"fmt"
	"math/rand"
	"sort"
	"strconv"
	"strings"
)

const (
	corpusSeed       = 20261204
	corpusCases      = 20000
	generatorVersion = "golden-v1.0.0"
	nSegments        = 24
	nConfigs         = 320
	corpusEnv        = "Production"
)

var operators = []string{
	"NOT_SET", "ALWAYS_TRUE",
	"PROP_IS_ONE_OF", "PROP_IS_NOT_ONE_OF",
	"PROP_STARTS_WITH_ONE_OF", "PROP_DOES_NOT_START_WITH_ONE_OF",
	"PROP_ENDS_WITH_ONE_OF", "PROP_DOES_NOT_END_WITH_ONE_OF",
	"PROP_CONTAINS_ONE_OF", "PROP_DOES_NOT_CONTAIN_ONE_OF",
	"PROP_MATCHES", "PROP_DOES_NOT_MATCH",
	"HIERARCHICAL_MATCH", "IN_INT_RANGE",
	"PROP_GREATER_THAN", "PROP_GREATER_THAN_OR_EQUAL",
	"PROP_LESS_THAN", "PROP_LESS_THAN_OR_EQUAL",
	"PROP_BEFORE", "PROP_AFTER",
	"PROP_SEMVER_LESS_THAN", "PROP_SEMVER_EQUAL", "PROP_SEMVER_GREATER_THAN",
	"IN_SEG", "NOT_IN_SEG",
	"IS_PRESENT", "IS_NOT_PRESENT",
	"NOT_A_REAL_OPERATOR",
}

// clockSafe lists the operators that give a stable answer for "now" against
// the far-past and far-future operands the generator uses. A current-time
// property is only ever paired with one of these.
var clockSafe = map[string]bool{
	"NOT_SET": true, "ALWAYS_TRUE": true, "IN_INT_RANGE": true,
	"PROP_GREATER_THAN": true, "PROP_GREATER_THAN_OR_EQUAL": true,
	"PROP_LESS_THAN": true, "PROP_LESS_THAN_OR_EQUAL": true,
	"PROP_BEFORE": true, "PROP_AFTER": true,
	"IN_SEG": true, "NOT_IN_SEG": true,
	"IS_PRESENT": true, "IS_NOT_PRESENT": true,
	"PROP_MATCHES": true, "PROP_DOES_NOT_MATCH": true,
	"PROP_SEMVER_LESS_THAN": true, "PROP_SEMVER_EQUAL": true, "PROP_SEMVER_GREATER_THAN": true,
	"NOT_A_REAL_OPERATOR": true,
}

// stringifyingOperators turn the context value into one string before
// comparing. A list-valued context property has no cross-SDK string form
// (sdk-go renders it with %v as "[a b]"), so these operators are never
// paired with the one list-valued property, user.tags. REWORK.
var stringifyingOperators = map[string]bool{
	"PROP_STARTS_WITH_ONE_OF": true, "PROP_DOES_NOT_START_WITH_ONE_OF": true,
	"PROP_ENDS_WITH_ONE_OF": true, "PROP_DOES_NOT_END_WITH_ONE_OF": true,
	"PROP_CONTAINS_ONE_OF": true, "PROP_DOES_NOT_CONTAIN_ONE_OF": true,
	"HIERARCHICAL_MATCH": true,
}

var props = []string{
	"user.id", "user.email", "user.age", "user.tags", "user.plan", "user.created",
	"user.version", "user.a.b", "user.a", "org.key", "org.tier", "org.id",
	"device.os", "device.version", "request.status", "request.method",
	"key", "plan", "ghost.prop", ".id", "user.", "",
	"quonfig.current-time", "prefab.current-time", "reforge.current-time",
}

// listProp is the only property whose context value may be a list. REWORK:
// sdk-go's generator put lists (and maps) under every field.
const listProp = "user.tags"
const listField = "tags"

// hashProps are the hashByPropertyName candidates: every property except the
// list-valued one, the empty name and the current-time properties. REWORK:
// the hash input is the property's string form, and a list has none that
// every SDK shares; sdk-go reads an empty hashByPropertyName as "no hash
// property" (random), which is a representation question, not an evaluation
// one; and SDKs disagree on whether a hash property resolves current-time to
// the wall clock (sdk-go hashes "", sdk-python and sdk-net hash the current
// millisecond), which would make the expected output depend on the clock. A
// weighted value with no hash property omits the field.
var hashProps = func() []string {
	var out []string
	for _, p := range props {
		if p != listProp && p != "" && !strings.HasSuffix(p, ".current-time") {
			out = append(out, p)
		}
	}
	return out
}()

var stringsPool = []string{
	"u1", "u2", "u3", "alice@example.com", "bob@corp.io", "pro", "free", "enterprise",
	"1.2.3", "2.0.0", "2.0.0-beta.1", "not-semver", "2020-01-01T00:00:00Z",
	"2999-01-01T00:00:00Z", "1577836800000", "", "42", "true", "OPTIONS", "GET",
	"1234567", "ios", "android",
}

var contextNames = []string{"user", "org", "device", "request", "", "ghost"}

var contextFields = []string{
	"id", "email", "age", "tags", "plan", "created", "version", "a.b", "a",
	"key", "tier", "os", "status", "method", "",
}

// envValues are the environment variables the replay sets for the whole run.
// REWORK: sdk-go's generator also set GOLD_EMPTY="". An empty environment
// variable cannot be set from inside a .NET process (SetEnvironmentVariable
// with "" deletes it), the same limit tests/eval/get.yaml documents, so it
// is gone.
var envValues = map[string]string{
	"GOLD_STR":     "hello",
	"GOLD_INT":     "42",
	"GOLD_BAD_INT": "forty-two",
	"GOLD_DOUBLE":  "2.5",
	"GOLD_BOOL":    "true",
	"GOLD_LIST":    "a, b ,c",
	"GOLD_JSON":    `{"a":1,"b":[true,null]}`,
	"GOLD_DUR":     "PT5S",
}

// envLookupNames are the names ENV_VAR provided values look up. GOLD_MISSING
// must be unset during the replay.
var envLookupNames = []string{
	"GOLD_STR", "GOLD_INT", "GOLD_BAD_INT", "GOLD_DOUBLE", "GOLD_BOOL",
	"GOLD_LIST", "GOLD_JSON", "GOLD_DUR", "GOLD_MISSING",
}

const unsetEnvName = "GOLD_MISSING"

var valueTypes = []string{
	"bool", "int", "double", "string", "log_level", "duration", "string_list", "json",
}

// obj is a JSON object whose keys marshal in sorted order (encoding/json
// sorts map keys), so every document and case line is byte-stable.
type obj = map[string]interface{}

type gen struct {
	r        *rand.Rand
	segments []string
}

func newGen() *gen { return &gen{r: rand.New(rand.NewSource(corpusSeed))} }

func (g *gen) chance(p float64) bool { return g.r.Float64() < p }

func (g *gen) str() string { return stringsPool[g.r.Intn(len(stringsPool))] }

func (g *gen) strs() []interface{} {
	out := make([]interface{}, g.r.Intn(4))
	for i := range out {
		out[i] = g.str()
	}
	return out
}

// storedDouble renders a double the way datadir files store numbers: as a
// JSON string. Whole numbers keep a ".0" so the string reads as a double.
func storedDouble(f float64) string {
	if f == 1e300 {
		return "1e300"
	}
	s := strconv.FormatFloat(f, 'f', -1, 64)
	if !strings.Contains(s, ".") {
		s += ".0"
	}
	return s
}

// plainValue returns the "value" field for a typed value of type vt.
// REWORK: datadir files store int and double values as JSON strings
// (tests/eval/datadir_value_type.yaml), so they are strings here too. sdk-go's
// generator mixed raw JSON numbers with strings.
func (g *gen) plainValue(vt string) interface{} {
	switch vt {
	case "bool":
		return g.chance(0.5)
	case "int":
		switch g.r.Intn(6) {
		case 0:
			return "12"
		case 1:
			return "not-an-int"
		case 2:
			// 2^53-1, the largest int every SDK holds exactly. REWORK: sdk-go's
			// generator stored 2^53+1, which a JavaScript number cannot hold
			// and which is outside the int grammar qfg verify accepts.
			return "9007199254740991"
		default:
			return strconv.Itoa(g.r.Intn(1000) - 100)
		}
	case "double":
		switch g.r.Intn(6) {
		case 0:
			return "2.5"
		case 1:
			return "not-a-double"
		case 2:
			return storedDouble(3.0)
		case 3:
			return storedDouble(1e300)
		default:
			return storedDouble(float64(g.r.Intn(1000)) / 8)
		}
	case "string":
		return g.str()
	case "log_level":
		return []string{"TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL"}[g.r.Intn(6)]
	case "duration":
		return []string{"PT5S", "P1D", "PT0.5S", "garbage", ""}[g.r.Intn(5)]
	case "string_list":
		return g.strs()
	case "json":
		switch g.r.Intn(4) {
		case 0:
			return obj{"a": g.r.Intn(5), "nested": obj{"l": g.strs()}}
		case 1:
			return []interface{}{g.str(), g.r.Intn(9), g.chance(0.5), nil}
		case 2:
			return g.r.Intn(100)
		default:
			return obj{}
		}
	}
	return g.str()
}

// weights returns n weights in the rollout data model: either all equal and
// positive, or summing to exactly 100000 (some may be zero, at least one is
// positive). REWORK: sdk-go's generator drew 0..999 per entry and allowed
// zero entries and all-zero lists, whose result is the evaluator's "should
// not normally be reached" fallback rather than a contract.
func (g *gen) weights(n int) []int {
	out := make([]int, n)
	if g.chance(0.5) {
		w := 1 + g.r.Intn(999)
		for i := range out {
			out[i] = w
		}
		return out
	}
	sum := 0
	for i := range out {
		out[i] = 1 + g.r.Intn(1000)
		if g.chance(0.1) {
			out[i] = 0
		}
		sum += out[i]
	}
	if sum == 0 {
		out[0], sum = 1, 1
	}
	total, last := 0, -1
	for i := range out {
		out[i] = out[i] * 100000 / sum
		total += out[i]
		if out[i] > 0 || last < 0 {
			last = i
		}
	}
	out[last] += 100000 - total
	return out
}

// value returns a typed value object for a config whose valueType is vt.
// depth stops weighted values nesting. inSegment marks a segment's rule
// value: segments only get hashed weighted values (see README, "Weighted
// values with no hash property").
func (g *gen) value(vt string, depth int, inSegment bool) obj {
	roll := g.r.Float64()
	switch {
	case roll < 0.12:
		vt = valueTypes[g.r.Intn(len(valueTypes))] // type mismatch
	case roll < 0.30 && depth == 0:
		n := 1 + g.r.Intn(3) // REWORK: never an empty list
		ws := g.weights(n)
		wvs := make([]interface{}, n)
		for i := range wvs {
			wvs[i] = obj{"weight": ws[i], "value": g.value(vt, depth+1, inSegment)}
		}
		wv := obj{"weightedValues": wvs}
		if g.chance(0.6) || inSegment {
			wv["hashByPropertyName"] = hashProps[g.r.Intn(len(hashProps))]
		}
		return obj{"type": "weighted_values", "value": wv}
	case roll < 0.38:
		source := "ENV_VAR"
		if g.chance(0.1) {
			source = "OTHER"
		}
		out := obj{
			"type":  "provided",
			"value": obj{"source": source, "lookup": envLookupNames[g.r.Intn(len(envLookupNames))]},
		}
		if g.chance(0.3) {
			out["confidential"] = true
		}
		return out
	case roll < 0.40:
		return obj{"type": "mystery_type", "value": g.plainValue("json")}
	case roll < 0.42:
		return obj{"type": vt, "value": nil}
	}
	out := obj{"type": vt, "value": g.plainValue(vt)}
	if g.chance(0.05) {
		out["confidential"] = true
	}
	if g.chance(0.02) {
		out["decryptWith"] = "some.key"
	}
	return out
}

func (g *gen) criterion(inSegment bool) obj {
	op := operators[g.r.Intn(len(operators))]
	if g.chance(0.25) {
		op = []string{"PROP_IS_ONE_OF", "ALWAYS_TRUE", "IN_SEG", "PROP_GREATER_THAN_OR_EQUAL"}[g.r.Intn(4)]
	}
	c := obj{"operator": op}
	if !g.chance(0.05) {
		prop := g.propFor(op)
		// The current-time properties resolve to the wall clock. Pair them
		// only with operators whose result cannot depend on the exact
		// millisecond.
		if strings.HasSuffix(prop, ".current-time") && !clockSafe[op] {
			prop = "user.created"
		}
		if prop == listProp && stringifyingOperators[op] {
			op = "PROP_IS_ONE_OF" // REWORK, see stringifyingOperators
			c["operator"] = op
		}
		c["propertyName"] = prop
	}
	if g.chance(0.05) {
		return c // no valueToMatch at all
	}
	var vtm obj
	switch {
	case g.chance(0.08):
		// Deliberately the wrong shape for the operator.
		vtm = g.value(valueTypes[g.r.Intn(len(valueTypes))], 1, inSegment)
	case strings.Contains(op, "ONE_OF"):
		vtm = obj{"type": "string_list", "value": g.strs()}
	case op == "PROP_MATCHES" || op == "PROP_DOES_NOT_MATCH":
		vtm = obj{"type": "string", "value": []string{
			`^u\d$`, `.*@example\.com`, `(`, `pro|free`, ``, `^\d+$`,
		}[g.r.Intn(6)]}
	case strings.Contains(op, "SEMVER") && g.chance(0.7):
		vtm = obj{"type": "string", "value": semvers[g.r.Intn(len(semvers))]}
	case op == "HIERARCHICAL_MATCH" || strings.Contains(op, "SEMVER"):
		vtm = obj{"type": "string", "value": g.str()}
	case op == "IN_INT_RANGE":
		rng := obj{}
		near := g.chance(0.5) // bounds on the values contexts use
		if g.chance(0.8) {
			if near {
				rng["start"] = []int{0, 18, 100, 400}[g.r.Intn(4)]
			} else {
				rng["start"] = g.r.Intn(50)
			}
		}
		if g.chance(0.8) {
			if near {
				rng["end"] = []int{21, 400, 404, 500}[g.r.Intn(4)]
			} else {
				rng["end"] = 40 + g.r.Intn(500)
			}
		}
		vtm = obj{"type": "int_range", "value": rng}
	case (strings.Contains(op, "GREATER") || strings.Contains(op, "LESS")) && g.chance(0.5):
		// An operand the contexts' typical values sit on and around.
		if g.chance(0.7) {
			vtm = obj{"type": "int", "value": strconv.Itoa(numBoundaries[g.r.Intn(len(numBoundaries))])}
		} else {
			vtm = obj{"type": "double", "value": storedDouble(fracBoundaries[g.r.Intn(len(fracBoundaries))])}
		}
	case strings.Contains(op, "GREATER") || strings.Contains(op, "LESS"):
		if g.chance(0.5) {
			vtm = obj{"type": "int", "value": strconv.Itoa(g.r.Intn(600))}
		} else {
			vtm = obj{"type": "double", "value": storedDouble(float64(g.r.Intn(600)) / 4)}
		}
	case op == "PROP_BEFORE" || op == "PROP_AFTER":
		switch g.r.Intn(4) {
		case 0:
			vtm = obj{"type": "string", "value": "2020-01-01T00:00:00Z"}
		case 1:
			vtm = obj{"type": "string", "value": "2999-01-01T00:00:00Z"}
		case 2:
			vtm = obj{"type": "int", "value": "1577836800000"}
		default:
			vtm = obj{"type": "string", "value": g.str()}
		}
	case op == "IN_SEG" || op == "NOT_IN_SEG":
		seg := "seg.missing"
		if len(g.segments) > 0 && !g.chance(0.1) {
			seg = g.segments[g.r.Intn(len(g.segments))]
		}
		vtm = obj{"type": "string", "value": seg}
	default:
		vtm = obj{"type": "string", "value": g.str()}
	}
	c["valueToMatch"] = vtm
	return c
}

func (g *gen) rules(vt string, inSegment bool) []interface{} {
	n := g.r.Intn(5)
	rules := make([]interface{}, 0, n)
	for i := 0; i < n; i++ {
		// 0 to 3 criteria, mostly 1 or 2, so rules match often enough for
		// each criterion to decide the outcome.
		nc := []int{0, 1, 1, 1, 1, 1, 2, 2, 2, 3}[g.r.Intn(10)]
		crit := make([]interface{}, nc)
		for j := range crit {
			crit[j] = g.criterion(inSegment)
		}
		if i == n-1 && g.chance(0.7) {
			crit = []interface{}{obj{"operator": "ALWAYS_TRUE"}}
		}
		rules = append(rules, obj{"criteria": crit, "value": g.value(vt, 0, inSegment)})
	}
	return rules
}

// doc is one workspace document. Field order follows data/integration-tests.
type doc struct {
	ID              string        `json:"id,omitempty"`
	ProjectID       string        `json:"projectId"`
	Key             string        `json:"key"`
	Type            string        `json:"type"`
	ValueType       string        `json:"valueType"`
	SendToClientSdk bool          `json:"sendToClientSdk"`
	Environments    []interface{} `json:"environments,omitempty"`
	Default         obj           `json:"default"`
}

// dirFor maps a document type to its workspace directory.
func dirFor(typ string) string {
	switch typ {
	case "feature_flag":
		return "feature-flags"
	case "segment":
		return "segments"
	case "log_level":
		return "log-levels"
	}
	return "configs"
}

// workspace builds the segments and configs. keys is the pool cases draw
// from: every document key plus a key that does not exist and the empty key.
func (g *gen) workspace() (docs []*doc, keys []string) {
	for i := 0; i < nSegments; i++ {
		g.segments = append(g.segments, fmt.Sprintf("seg.%d", i))
	}
	for _, key := range g.segments {
		keys = append(keys, key)
		docs = append(docs, &doc{
			ID: "s-" + key, ProjectID: "golden", Key: key, Type: "segment", ValueType: "bool",
			Default: obj{"rules": g.rules("bool", true)},
		})
	}
	// REWORK: sdk-go's generator also drew the types "schema" and "" (empty).
	// A datadir document's type must match its directory and schemas/ is not
	// loaded by any SDK, so both are drawn as "config". The draw itself is
	// kept so the random stream has the same shape.
	types := []string{"feature_flag", "config", "config", "log_level", "config", "config"}
	for i := 0; i < nConfigs; i++ {
		key := fmt.Sprintf("cfg.%d", i)
		keys = append(keys, key)
		cfgType := types[g.r.Intn(len(types))]
		vt := valueTypes[g.r.Intn(len(valueTypes))]
		switch cfgType {
		case "feature_flag":
			if g.chance(0.8) {
				vt = "bool"
			}
		case "log_level":
			vt = "log_level"
		}
		d := &doc{
			ProjectID: "golden", Key: key, Type: cfgType, ValueType: vt,
			SendToClientSdk: g.chance(0.3),
			Default:         obj{"rules": g.rules(vt, false)},
		}
		if !g.chance(0.1) {
			d.ID = fmt.Sprintf("%d", 1000+i)
		}
		if g.chance(0.5) {
			envID := "Production"
			if g.chance(0.3) {
				envID = "Staging"
			}
			d.Environments = []interface{}{obj{"id": envID, "rules": g.rules(vt, false)}}
		}
		docs = append(docs, d)
	}
	keys = append(keys, "cfg.does-not-exist", "")
	return docs, keys
}

// contextValue returns a context property value in the corpus's neutral
// value model: string, int64, float64 with a fractional part, bool, nil, or
// (only under listField) a list. REWORK: sdk-go's generator also used int,
// uint8, float32, json.Number and whole-number float64 (all one JSON integer
// here: JSON cannot tell them apart), maps (no cross-SDK string or hash form)
// and lists under every field.
func (g *gen) contextValue(field string) interface{} {
	// Half the time, a value typical for the field, so the rules' operators
	// reach their real comparison (a valid semver on both sides, an email
	// against a suffix, a timestamp against a date) instead of only the
	// "not applicable" path.
	if g.chance(0.5) {
		if v, ok := g.typical(field); ok {
			return v
		}
	}
	switch g.r.Intn(16) {
	case 0, 1, 8, 10:
		return int64(g.r.Intn(600))
	case 2:
		n := g.r.Intn(600)
		if n%4 == 0 {
			return int64(n / 4) // a whole double is an integer in JSON
		}
		return float64(n) / 4
	case 3:
		return int64(g.r.Intn(2000000))
	case 4:
		return g.chance(0.5)
	case 5:
		if field != listField {
			return g.str()
		}
		return g.strs()
	case 6:
		if field != listField {
			return g.str()
		}
		return []interface{}{g.str(), int64(g.r.Intn(50)), g.chance(0.5)}
	case 7:
		return nil
	case 9:
		return int64(1577836800000) + int64(g.r.Intn(3))*1000000000000
	case 11:
		return int64(g.r.Intn(100))
	case 12:
		return g.str() // REWORK: was a map
	default:
		return g.str()
	}
}

var semvers = []string{"1.2.3", "1.10.0", "2.0.0", "2.0.0-beta.1", "2.0.0-rc.1", "1.2.3+build.5", "not-semver"}

// numBoundaries and fracBoundaries are numeric operands and context values
// chosen to meet: equal values exercise the strict and non-strict
// comparisons and the half-open IN_INT_RANGE end. The fractions are never
// whole (see contextValue).
var numBoundaries = []int{0, 17, 18, 21, 100, 399, 400, 404, 500}
var fracBoundaries = []float64{0.25, 17.75, 18.25, 399.5}

// propsByOperator lists the properties whose typical context values suit an
// operator. Half the criteria draw from here, the rest from every property.
var propsByOperator = map[string][]string{
	"semver":  {"user.version", "device.version"},
	"date":    {"user.created"},
	"number":  {"user.age", "request.status"},
	"regex":   {"user.email", "user.id", "user.plan", "org.tier"},
	"string":  {"user.email", "user.id", "user.plan", "org.key", "org.tier", "device.os", "request.method", "user.tags", "key", "plan"},
	"present": {"user.id", "user.email", "org.key", "device.os"},
}

func (g *gen) propFor(op string) string {
	if g.chance(0.5) {
		var family string
		switch {
		case strings.Contains(op, "SEMVER"):
			family = "semver"
		case op == "PROP_BEFORE" || op == "PROP_AFTER":
			family = "date"
		case op == "IN_INT_RANGE" || strings.Contains(op, "GREATER") || strings.Contains(op, "LESS"):
			family = "number"
		case strings.Contains(op, "MATCH"):
			family = "regex"
		case strings.Contains(op, "ONE_OF"):
			family = "string"
		case strings.Contains(op, "PRESENT"):
			family = "present"
		}
		if ps := propsByOperator[family]; len(ps) > 0 {
			return ps[g.r.Intn(len(ps))]
		}
	}
	return props[g.r.Intn(len(props))]
}

// typical returns a value shaped for the field, or false for a field with
// no typical shape.
func (g *gen) typical(field string) (interface{}, bool) {
	pick := func(xs ...interface{}) interface{} { return xs[g.r.Intn(len(xs))] }
	switch field {
	case "version":
		return semvers[g.r.Intn(len(semvers))], true
	case "email":
		return pick("alice@example.com", "bob@corp.io", "carol@example.com", "dave@EXAMPLE.com"), true
	case "created":
		return pick(int64(1577836800000), int64(1577836800000)+int64(g.r.Intn(3))*1000000000000,
			"2020-01-01T00:00:00Z", "2999-01-01T00:00:00Z", "2024-06-01T12:00:00Z", "2024-06-01"), true
	case "age", "status":
		switch g.r.Intn(4) {
		case 0:
			return fracBoundaries[g.r.Intn(len(fracBoundaries))], true
		case 1:
			return int64(g.r.Intn(600)), true
		default:
			return int64(numBoundaries[g.r.Intn(len(numBoundaries))]), true
		}
	case "plan", "tier":
		return pick("pro", "free", "enterprise", "Pro", "pro-annual"), true
	case "id", "key":
		return pick("u1", "u2", "u3", "u10", int64(g.r.Intn(50))), true
	case "os":
		return pick("ios", "android", "ios-17"), true
	case "method":
		return pick("GET", "OPTIONS", "get"), true
	case listField:
		return g.strs(), true
	}
	return nil, false
}

// contextSet returns one context tier: nil (no tier), an empty object, or
// named contexts. REWORK: sdk-go's nil-data NamedContext and zero-value
// ContextSet are both the empty object here.
func (g *gen) contextSet() obj {
	if g.chance(0.04) {
		return nil
	}
	if g.chance(0.02) {
		return obj{}
	}
	cs := obj{}
	for _, name := range contextNames {
		if !g.chance(0.6) {
			continue
		}
		if g.chance(0.03) {
			cs[name] = obj{}
			continue
		}
		data := obj{}
		for _, f := range contextFields {
			if g.chance(0.4) {
				data[f] = g.contextValue(f)
			}
		}
		cs[name] = data
	}
	return cs
}

// globals are the three client-level contexts, as in sdk-go's generator.
var globals = []obj{
	nil,
	{"org": obj{"key": "acme", "tier": "pro", "id": int64(7)}},
	{"user": obj{"id": "u-global", "plan": "free"}, "": obj{"key": "global-key", "plan": "pro"}},
}

// read is one public read of a case.
type read struct {
	Function string `json:"function"`
	Type     string `json:"type,omitempty"`
}

// reads is the fixed list every case performs, in this order.
var reads = []read{
	{"get", "STRING"}, {"get", "INT"}, {"get", "BOOLEAN"}, {"get", "DOUBLE"},
	{"get", "STRING_LIST"}, {"get", "DURATION"}, {"get", "JSON"}, {"enabled", ""},
}

// caseInput is a case without its expected outputs.
type caseInput struct {
	N       int
	Key     string
	Global  obj
	Block   obj
	Local   obj
	Bound   bool // read through client.withContext(block)
	Aligned bool // context set from the key's operands (see cases)
}

// cases draws the case inputs. Every 7th case reads through a context-bound
// client: block is the bound context, local the per-call context. About a
// third of the cases are "aligned": properties the key's rules test are set
// to values on or next to the rules' operands, so the comparisons decide the
// outcome instead of falling through to "not applicable".
func (g *gen) cases(keys []string, byKey map[string]*doc) []caseInput {
	out := make([]caseInput, corpusCases)
	for n := range out {
		gi := g.r.Intn(len(globals))
		key := keys[g.r.Intn(len(keys))]
		ctx := g.contextSet()
		c := caseInput{N: n, Key: key, Global: globals[gi]}
		if n%7 == 0 {
			c.Bound = true
			c.Block = ctx
			c.Local = g.contextSet()
		} else {
			c.Local = ctx
		}
		if g.chance(0.35) {
			c.Aligned = true
			target := &c.Local
			if c.Bound && g.chance(0.5) {
				target = &c.Block
			}
			if *target == nil {
				*target = obj{}
			}
			g.align(*target, key, byKey, map[string]bool{})
		}
		out[n] = c
	}
	return out
}

// splitProp splits a property name the way contexts are addressed: the part
// before the first dot names the context, the rest is the field; with no dot
// the unnamed ("") context holds the field.
func splitProp(p string) (string, string) {
	if i := strings.Index(p, "."); i >= 0 {
		return p[:i], p[i+1:]
	}
	return "", p
}

// align sets, in tier, values for properties the document's criteria (and
// the segments they reference) test.
func (g *gen) align(tier obj, key string, byKey map[string]*doc, seen map[string]bool) {
	d, ok := byKey[key]
	if !ok || seen[key] {
		return
	}
	seen[key] = true
	var crits []obj
	collect := func(ruleSet obj) {
		rules, _ := ruleSet["rules"].([]interface{})
		for _, r := range rules {
			for _, c := range r.(obj)["criteria"].([]interface{}) {
				crits = append(crits, c.(obj))
			}
		}
	}
	for _, e := range d.Environments {
		collect(e.(obj))
	}
	collect(d.Default)
	for _, c := range crits {
		if !g.chance(0.6) {
			continue
		}
		op, _ := c["operator"].(string)
		vtm, _ := c["valueToMatch"].(obj)
		if op == "IN_SEG" || op == "NOT_IN_SEG" {
			if vtm != nil {
				if seg, ok := vtm["value"].(string); ok {
					g.align(tier, seg, byKey, seen)
				}
			}
			continue
		}
		prop, ok := c["propertyName"].(string)
		if !ok || prop == "" || strings.HasSuffix(prop, ".current-time") {
			continue
		}
		v, ok := g.nearOperand(op, vtm, prop == listProp)
		if !ok {
			continue
		}
		name, field := splitProp(prop)
		nc, _ := tier[name].(obj)
		if nc == nil {
			nc = obj{}
			tier[name] = nc
		}
		nc[field] = v
	}
}

// number turns a candidate into the corpus's context number model: whole
// values are integers, the rest doubles.
func number(f float64) interface{} {
	if f == float64(int64(f)) {
		return int64(f)
	}
	return f
}

// nearOperand returns a context value on or next to a criterion's operand.
func (g *gen) nearOperand(op string, vtm obj, list bool) (interface{}, bool) {
	if vtm == nil {
		return nil, false
	}
	typ, _ := vtm["type"].(string)
	val := vtm["value"]
	switch {
	case typ == "string_list":
		xs, _ := val.([]interface{})
		if len(xs) == 0 {
			return nil, false
		}
		s := xs[g.r.Intn(len(xs))].(string)
		if list {
			return []interface{}{g.str(), s}, true
		}
		switch g.r.Intn(4) {
		case 0:
			return s + "x", true
		case 1:
			return "x" + s, true
		case 2:
			return "x" + s + "x", true
		}
		return s, true
	case typ == "int_range":
		m, _ := val.(obj)
		var cands []float64
		if st, ok := m["start"].(int); ok {
			cands = append(cands, float64(st), float64(st-1))
		}
		if en, ok := m["end"].(int); ok {
			cands = append(cands, float64(en), float64(en-1), float64(en)-0.5)
		}
		if len(cands) == 0 {
			return nil, false
		}
		return number(cands[g.r.Intn(len(cands))]), true
	case typ == "int" || typ == "double":
		sv, _ := val.(string)
		f, err := strconv.ParseFloat(sv, 64)
		if err != nil || f > 1e15 && op != "PROP_BEFORE" && op != "PROP_AFTER" {
			return nil, false
		}
		if op == "PROP_BEFORE" || op == "PROP_AFTER" {
			return number(f + float64(g.r.Intn(3)-1)), true // ms on and around
		}
		return number(f + []float64{0, 0, 1, -1, 0.25, -0.25}[g.r.Intn(6)]), true
	case typ == "string":
		sv, _ := val.(string)
		switch {
		case strings.Contains(op, "SEMVER"):
			if g.chance(0.5) {
				return sv, true
			}
			return semvers[g.r.Intn(len(semvers))], true
		case op == "PROP_BEFORE" || op == "PROP_AFTER":
			return pickOf(g, sv, "2020-01-01T00:00:00Z", int64(1577836800000), int64(1577836800001)), true
		case op == "HIERARCHICAL_MATCH":
			return pickOf(g, sv, sv+".child", sv+"x"), true
		case strings.Contains(op, "MATCH"):
			return pickOf(g, "u1", "u10", "alice@example.com", "carol@example.com", "pro", "pro-annual", "Pro", "42"), true
		}
		return sv, true
	}
	return nil, false
}

func pickOf(g *gen, xs ...interface{}) interface{} { return xs[g.r.Intn(len(xs))] }

// envNamesIn returns the sorted ENV_VAR lookups reachable from a document:
// its own values and criteria, and every segment it references, transitively.
func envNamesIn(key string, byKey map[string]*doc) []string {
	seen := map[string]bool{}
	names := map[string]bool{}
	var walkDoc func(k string)
	var walk func(v interface{})
	walk = func(v interface{}) {
		switch t := v.(type) {
		case obj:
			if t["type"] == "provided" {
				if pv, ok := t["value"].(obj); ok && pv["source"] == "ENV_VAR" {
					names[pv["lookup"].(string)] = true
				}
			}
			if op, ok := t["operator"].(string); ok && (op == "IN_SEG" || op == "NOT_IN_SEG") {
				if vtm, ok := t["valueToMatch"].(obj); ok {
					if s, ok := vtm["value"].(string); ok {
						walkDoc(s)
					}
				}
			}
			ks := make([]string, 0, len(t))
			for k := range t {
				ks = append(ks, k)
			}
			sort.Strings(ks)
			for _, k := range ks {
				walk(t[k])
			}
		case []interface{}:
			for _, x := range t {
				walk(x)
			}
		}
	}
	walkDoc = func(k string) {
		if seen[k] {
			return
		}
		seen[k] = true
		d, ok := byKey[k]
		if !ok {
			return
		}
		walk(d.Default)
		walk(d.Environments)
	}
	walkDoc(key)
	out := make([]string, 0, len(names))
	for n := range names {
		out = append(out, n)
	}
	sort.Strings(out)
	return out
}

// operatorsIn returns the operators reachable from a document, segments
// included, for the coverage table.
func operatorsIn(key string, byKey map[string]*doc) map[string]bool {
	seen := map[string]bool{}
	ops := map[string]bool{}
	var walkDoc func(k string)
	var walk func(v interface{})
	walk = func(v interface{}) {
		switch t := v.(type) {
		case obj:
			if op, ok := t["operator"].(string); ok {
				ops[op] = true
				if op == "IN_SEG" || op == "NOT_IN_SEG" {
					if vtm, ok := t["valueToMatch"].(obj); ok {
						if s, ok := vtm["value"].(string); ok {
							walkDoc(s)
						}
					}
				}
			}
			for _, x := range t {
				walk(x)
			}
		case []interface{}:
			for _, x := range t {
				walk(x)
			}
		}
	}
	walkDoc = func(k string) {
		if seen[k] {
			return
		}
		seen[k] = true
		if d, ok := byKey[k]; ok {
			walk(d.Default)
			walk(d.Environments)
		}
	}
	walkDoc(key)
	return ops
}
