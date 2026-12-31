package masker

import (
	"bytes"
	"encoding/base64"
	"net/url"
	"strings"
	"testing"
)

func TestMasksRawBase64URLEncodedAndMultiLine(t *testing.T) {
	secret := "s3cr3t/val+with=chars"
	multi := "-----BEGIN KEY-----\nLINE_ONE_SECRET_ABC\nLINE_TWO_SECRET_XYZ\n-----END KEY-----"
	var out bytes.Buffer
	sw := NewStreamWriter(&out, []string{secret, multi})

	input := strings.Join([]string{
		"raw=" + secret,
		"b64=" + base64.StdEncoding.EncodeToString([]byte(secret)),
		"url=" + url.QueryEscape(secret),
		"line=" + "LINE_ONE_SECRET_ABC",
		"line_b64=" + base64.StdEncoding.EncodeToString([]byte("LINE_TWO_SECRET_XYZ")),
		"safe=hello-world",
	}, "\n")

	// Feed 3 bytes at a time to aggressively stress cross-chunk boundaries.
	for i := 0; i < len(input); i += 3 {
		end := i + 3
		if end > len(input) {
			end = len(input)
		}
		if _, err := sw.Write([]byte(input[i:end])); err != nil {
			t.Fatal(err)
		}
	}
	if err := sw.Flush(); err != nil {
		t.Fatal(err)
	}

	got := out.String()
	for _, forbidden := range []string{
		secret,
		base64.StdEncoding.EncodeToString([]byte(secret)),
		url.QueryEscape(secret),
		"LINE_ONE_SECRET_ABC",
		"LINE_TWO_SECRET_XYZ",
	} {
		if strings.Contains(got, forbidden) {
			t.Fatalf("output leaked %q:\n%s", forbidden, got)
		}
	}
	if !strings.Contains(got, "safe=hello-world") {
		t.Fatalf("non-secret text corrupted:\n%s", got)
	}
	if strings.Count(got, Replacement) != 5 {
		t.Fatalf("expected 5 masked markers, got %d:\n%s", strings.Count(got, Replacement), got)
	}
}
