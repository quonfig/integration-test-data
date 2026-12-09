package main

// The canonical output of one read, and the one place that drives sdk-go's
// public client. The generator (to produce expected outputs) and the replay
// (to check them) both call evaluateCase, so the oracle and the check take
// exactly the same path.

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"time"

	quonfig "github.com/quonfig/sdk-go/v2"
)

// canonicalDouble formats a binary64 as the corpus specifies (README,
// "Doubles"): the ECMAScript Number::toString form of the shortest
// round-trip digits, with ".0" appended when that form has no '.' or 'e'.
func canonicalDouble(f float64) (string, error) {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return "", fmt.Errorf("non-finite double %v has no canonical form", f)
	}
	if f == 0 {
		if math.Signbit(f) {
			return "-0.0", nil
		}
		return "0.0", nil
	}
	sign := ""
	if f < 0 {
		sign, f = "-", -f
	}
	// 'e' with precision -1 gives the shortest round-trip digits: d.ddde±XX.
	e := strconv.FormatFloat(f, 'e', -1, 64)
	mant, expPart, _ := strings.Cut(e, "e")
	digits := strings.Replace(mant, ".", "", 1)
	exp, err := strconv.Atoi(expPart)
	if err != nil {
		return "", err
	}
	k := len(digits)
	n := exp + 1 // value = 0.digits × 10^n
	var s string
	switch {
	case k <= n && n <= 21:
		s = digits + strings.Repeat("0", n-k) + ".0"
	case 0 < n && n <= 21:
		s = digits[:n] + "." + digits[n:]
	case -6 < n && n <= 0:
		s = "0." + strings.Repeat("0", -n) + digits
	default:
		s = digits[:1]
		if k > 1 {
			s += "." + digits[1:]
		}
		if n-1 >= 0 {
			s += "e+" + strconv.Itoa(n-1)
		} else {
			s += "e-" + strconv.Itoa(-(n - 1))
		}
	}
	return sign + s, nil
}

// jsonString encodes s as a JSON string without HTML escaping.
func jsonString(s string) string {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(s)
	return strings.TrimSuffix(b.String(), "\n")
}

const maxExactInt = 1 << 53

// canonicalJSONValue renders a json-typed value: objects with sorted keys, no
// whitespace, and every number as an integer when it is whole and within
// ±2^53, else as a canonical double (README, "JSON values").
func canonicalJSONValue(v interface{}) (string, error) {
	switch t := v.(type) {
	case nil:
		return "null", nil
	case bool:
		return strconv.FormatBool(t), nil
	case string:
		return jsonString(t), nil
	case json.Number:
		if i, err := t.Int64(); err == nil {
			return canonicalJSONValue(i)
		}
		f, err := t.Float64()
		if err != nil {
			return "", err
		}
		return canonicalJSONValue(f)
	case int:
		return canonicalJSONValue(int64(t))
	case int64:
		if t > -maxExactInt && t < maxExactInt {
			return strconv.FormatInt(t, 10), nil
		}
		return canonicalJSONValue(float64(t))
	case float64:
		if t == math.Trunc(t) && math.Abs(t) <= maxExactInt && !math.IsInf(t, 0) {
			return strconv.FormatInt(int64(t), 10), nil
		}
		return canonicalDouble(t)
	case []interface{}:
		parts := make([]string, len(t))
		for i, x := range t {
			s, err := canonicalJSONValue(x)
			if err != nil {
				return "", err
			}
			parts[i] = s
		}
		return "[" + strings.Join(parts, ",") + "]", nil
	case map[string]interface{}:
		keys := make([]string, 0, len(t))
		for k := range t {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		parts := make([]string, len(keys))
		for i, k := range keys {
			s, err := canonicalJSONValue(t[k])
			if err != nil {
				return "", err
			}
			parts[i] = jsonString(k) + ":" + s
		}
		return "{" + strings.Join(parts, ",") + "}", nil
	}
	return "", fmt.Errorf("json value of Go type %T has no canonical form", v)
}

// errorClass maps a typed getter's (ok, err) to the corpus error vocabulary,
// which is the vocabulary tests/eval already uses for get_or_raise.
func errorClass(ok bool, err error) (string, error) {
	switch {
	case err == nil && !ok:
		return "missing_default", nil // no matching rule
	case errors.Is(err, quonfig.ErrNotFound):
		return "missing_default", nil
	case errors.Is(err, quonfig.ErrTypeMismatch):
		return "type_mismatch", nil
	case errors.Is(err, quonfig.ErrUnableToCoerce):
		return "unable_to_coerce_env_var", nil
	case errors.Is(err, quonfig.ErrMissingEnvVar):
		return "missing_env_var", nil
	case errors.Is(err, quonfig.ErrUnableToDecrypt):
		return "unable_to_decrypt", nil
	}
	return "", fmt.Errorf("error outside the corpus vocabulary: %v", err)
}

// result renders one read's canonical output as a JSON object string.
func found(value string) string { return `{"found":true,"value":` + value + `}` }

func notFound(ok bool, err error) (string, error) {
	class, cerr := errorClass(ok, err)
	if cerr != nil {
		return "", cerr
	}
	return `{"found":false,"error":"` + class + `"}`, nil
}

// reader is the read surface shared by *quonfig.Client (with a per-call
// context) and *quonfig.ContextBoundClient.
type reader interface {
	str(key string) (string, bool, error)
	int(key string) (int64, bool, error)
	bool(key string) (bool, bool, error)
	float(key string) (float64, bool, error)
	list(key string) ([]string, bool, error)
	dur(key string) (time.Duration, bool, error)
	json(key string) (interface{}, bool, error)
	on(key string) (bool, bool)
}

type clientReader struct {
	c   *quonfig.Client
	ctx *quonfig.ContextSet
}

func (r clientReader) str(k string) (string, bool, error)    { return r.c.GetStringValue(k, r.ctx) }
func (r clientReader) int(k string) (int64, bool, error)     { return r.c.GetIntValue(k, r.ctx) }
func (r clientReader) bool(k string) (bool, bool, error)     { return r.c.GetBoolValue(k, r.ctx) }
func (r clientReader) float(k string) (float64, bool, error) { return r.c.GetFloatValue(k, r.ctx) }
func (r clientReader) list(k string) ([]string, bool, error) {
	return r.c.GetStringSliceValue(k, r.ctx)
}
func (r clientReader) dur(k string) (time.Duration, bool, error) {
	return r.c.GetDurationValue(k, r.ctx)
}
func (r clientReader) json(k string) (interface{}, bool, error) { return r.c.GetJSONValue(k, r.ctx) }
func (r clientReader) on(k string) (bool, bool)                 { return r.c.FeatureIsOn(k, r.ctx) }

type boundReader struct{ b *quonfig.ContextBoundClient }

func (r boundReader) str(k string) (string, bool, error)        { return r.b.GetStringValue(k) }
func (r boundReader) int(k string) (int64, bool, error)         { return r.b.GetIntValue(k) }
func (r boundReader) bool(k string) (bool, bool, error)         { return r.b.GetBoolValue(k) }
func (r boundReader) float(k string) (float64, bool, error)     { return r.b.GetFloatValue(k) }
func (r boundReader) list(k string) ([]string, bool, error)     { return r.b.GetStringSliceValue(k) }
func (r boundReader) dur(k string) (time.Duration, bool, error) { return r.b.GetDurationValue(k) }
func (r boundReader) json(k string) (interface{}, bool, error)  { return r.b.GetJSONValue(k) }
func (r boundReader) on(k string) (bool, bool)                  { return r.b.FeatureIsOn(k) }

// readerFor builds the receiver for a case: the client itself with the local
// tier as the per-call context, or client.WithContext(block) with the local
// tier bound on top (sdk-go's bound client takes no per-call context).
func readerFor(c *quonfig.Client, block, local *quonfig.ContextSet, hasBlock bool) reader {
	if !hasBlock {
		return clientReader{c: c, ctx: local}
	}
	b := c.WithContext(block)
	if local != nil {
		b = b.WithContext(local)
	}
	return boundReader{b: b}
}

// doRead performs one read and returns its canonical output.
func doRead(r reader, key string, rd read) (string, error) {
	if rd.Function == "enabled" {
		on, _ := r.on(key)
		return `{"value":` + strconv.FormatBool(on) + `}`, nil
	}
	switch rd.Type {
	case "STRING":
		v, ok, err := r.str(key)
		if ok && err == nil {
			return found(jsonString(v)), nil
		}
		return notFound(ok, err)
	case "INT":
		v, ok, err := r.int(key)
		if ok && err == nil {
			return found(strconv.FormatInt(v, 10)), nil
		}
		return notFound(ok, err)
	case "BOOLEAN":
		v, ok, err := r.bool(key)
		if ok && err == nil {
			return found(strconv.FormatBool(v)), nil
		}
		return notFound(ok, err)
	case "DOUBLE":
		v, ok, err := r.float(key)
		if ok && err == nil {
			s, ferr := canonicalDouble(v)
			if ferr != nil {
				return "", ferr
			}
			return found(s), nil
		}
		return notFound(ok, err)
	case "STRING_LIST":
		v, ok, err := r.list(key)
		if ok && err == nil {
			parts := make([]string, len(v))
			for i, s := range v {
				parts[i] = jsonString(s)
			}
			return found("[" + strings.Join(parts, ",") + "]"), nil
		}
		return notFound(ok, err)
	case "DURATION":
		v, ok, err := r.dur(key)
		if ok && err == nil {
			if v%time.Millisecond != 0 {
				return "", fmt.Errorf("duration %v is not a whole number of milliseconds", v)
			}
			return found(strconv.FormatInt(v.Milliseconds(), 10)), nil
		}
		return notFound(ok, err)
	case "JSON":
		v, ok, err := r.json(key)
		if ok && err == nil {
			s, jerr := canonicalJSONValue(v)
			if jerr != nil {
				return "", jerr
			}
			return found(s), nil
		}
		return notFound(ok, err)
	}
	return "", fmt.Errorf("unknown read %+v", rd)
}

// contextSetFrom turns a decoded context tier (JSON object of named
// contexts) into a ContextSet. nil means "no tier".
func contextSetFrom(tier map[string]interface{}) *quonfig.ContextSet {
	if tier == nil {
		return nil
	}
	cs := quonfig.NewContextSet()
	names := make([]string, 0, len(tier))
	for n := range tier {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		data, _ := tier[n].(map[string]interface{})
		vals := make(map[string]interface{}, len(data))
		for f, v := range data {
			vals[f] = neutralValue(v)
		}
		cs.WithNamedContextValues(n, vals)
	}
	return cs
}

// neutralValue converts a value decoded with json.Decoder.UseNumber into the
// corpus's value model (README, "Context values"): an integer token is an
// int64, a token with a fraction or exponent is a float64, a list is a
// []interface{}.
func neutralValue(v interface{}) interface{} {
	switch t := v.(type) {
	case json.Number:
		s := t.String()
		if strings.ContainsAny(s, ".eE") {
			f, _ := t.Float64()
			return f
		}
		i, _ := t.Int64()
		return i
	case []interface{}:
		out := make([]interface{}, len(t))
		for i, x := range t {
			out[i] = neutralValue(x)
		}
		return out
	}
	return v
}
