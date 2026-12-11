// Package contract gives tests access to sdks/contract, the files every BugBuster SDK is
// tested against, whatever its language (see sdks/contract/README.md).
//
// Only tests import it, so its JSON Schema validator never ends up in an app's binary.
package contract

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

// Dir is the absolute path of sdks/contract.
func Dir() string {
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		panic("contract: cannot locate this source file")
	}
	// this file is sdks/go/internal/contract/contract.go
	return filepath.Join(filepath.Dir(file), "..", "..", "..", "contract")
}

// Load decodes one of the contract's JSON files into v.
func Load(t testing.TB, name string, v any) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(Dir(), name))
	if err != nil {
		t.Fatalf("reading the contract: %v", err)
	}
	if err := json.Unmarshal(data, v); err != nil {
		t.Fatalf("decoding %s: %v", name, err)
	}
}

// Lines returns the non-empty lines of one of the contract's NDJSON files.
func Lines(t testing.TB, name string) [][]byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(Dir(), name))
	if err != nil {
		t.Fatalf("reading the contract: %v", err)
	}
	var lines [][]byte
	for _, line := range bytes.Split(data, []byte("\n")) {
		line = bytes.TrimSuffix(line, []byte("\r"))
		if len(line) > 0 {
			lines = append(lines, line)
		}
	}
	return lines
}

// Schema is envelope-item.schema.json, compiled.
type Schema struct{ schema *jsonschema.Schema }

// LoadSchema compiles envelope-item.schema.json.
func LoadSchema(t testing.TB) *Schema {
	t.Helper()
	path := filepath.Join(Dir(), "envelope-item.schema.json")
	compiler := jsonschema.NewCompiler()
	schema, err := compiler.Compile(path)
	if err != nil {
		t.Fatalf("compiling %s: %v", path, err)
	}
	return &Schema{schema}
}

// Validate checks one NDJSON line against the schema.
func (s *Schema) Validate(line []byte) error {
	value, err := jsonschema.UnmarshalJSON(bytes.NewReader(line))
	if err != nil {
		return fmt.Errorf("not JSON: %w", err)
	}
	return s.schema.Validate(value)
}
