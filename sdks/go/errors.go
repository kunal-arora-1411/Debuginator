package bugbuster

import (
	"fmt"
	"reflect"
	"unicode/utf8"
)

// maxMessageBytes caps an error's message, as MAX_LOG_MESSAGE_CHARS does for logs.
const maxMessageBytes = 8 * 1024

// messageType is the error type of CaptureMessage, as in the Node and Python SDKs.
const messageType = "Message"

// panicType is the error type of a panic whose value is not an error, such as panic("boom").
const panicType = "panic"

// typeName names an error's type, as in "*fs.PathError". It is part of the fingerprint.
//
// Wrappers that only add text or a stack are seen through, and the type is read from the error
// they wrap: fmt.Errorf("open config: %w", err) with a *fs.PathError is a *fs.PathError. Those
// are the wrappers made by fmt.Errorf with %w, errors.Join, WithStack, and pkg/errors' Wrap,
// WithStack and WithMessage. Errors from errors.New are all *errors.errorString, and are told
// apart by their stack.
func typeName(err error) string {
	for range maxChain {
		if !isTextWrapper(err) {
			break
		}
		next := unwrapFirst(err)
		if next == nil {
			break
		}
		err = next
	}
	return reflect.TypeOf(err).String()
}

func isTextWrapper(err error) bool {
	t := reflect.TypeOf(err)
	return t != nil && t.Kind() == reflect.Pointer && textWrappers[typeID{t.Elem().PkgPath(), t.Elem().Name()}]
}

type typeID struct{ pkg, name string }

var textWrappers = map[typeID]bool{
	{"fmt", "wrapError"}:                     true,
	{"fmt", "wrapErrors"}:                    true,
	{"errors", "joinError"}:                  true,
	{sdkPackage, "withStack"}:                true,
	{"github.com/pkg/errors", "withStack"}:   true,
	{"github.com/pkg/errors", "withMessage"}: true,
}

// messageOf returns err.Error(), capped, without letting a faulty Error method crash the app.
func messageOf(err error) (message string) {
	defer func() {
		if recover() != nil {
			message = "<the error's message could not be read>"
		}
	}()
	return truncate(err.Error())
}

// describePanic returns the type and message of a recovered panic value.
func describePanic(value any) (string, string) {
	if err, ok := value.(error); ok {
		return typeName(err), messageOf(err)
	}
	return panicType, sprint(value)
}

func sprint(value any) (text string) {
	defer func() {
		if recover() != nil {
			text = "<the panic's value could not be read>"
		}
	}()
	return truncate(fmt.Sprint(value))
}

func truncate(text string) string {
	if len(text) <= maxMessageBytes {
		return text
	}
	cut := maxMessageBytes
	for cut > 0 && !utf8.RuneStart(text[cut]) {
		cut--
	}
	return text[:cut]
}
