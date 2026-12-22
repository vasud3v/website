package uploader

import "testing"

func TestGoFileTokenParsingAndRotation(t *testing.T) {
	t.Setenv("GOFILE_ACCOUNT_TOKENS", "aaa, bbb ,ccc")
	t.Setenv("GOFILE_ACCOUNT_TOKEN", "bbb")
	toks := GoFileTokens()
	if len(toks) != 3 || toks[0] != "aaa" || toks[1] != "bbb" || toks[2] != "ccc" {
		t.Fatalf("GoFileTokens() = %v, want [aaa bbb ccc]", toks)
	}
	if !GoFileTokenConfigured() {
		t.Fatal("GoFileTokenConfigured() must be true")
	}

	u := NewGoFileMasterUploader()
	seen := map[string]bool{}
	for i := 0; i < 6; i++ {
		tok, err := u.AccountToken()
		if err != nil {
			t.Fatalf("AccountToken: %v", err)
		}
		seen[tok] = true
	}
	for _, want := range toks {
		if !seen[want] {
			t.Fatalf("rotation never selected token %q (seen %v)", want, seen)
		}
	}
}

func TestGoFileSingleTokenEnv(t *testing.T) {
	t.Setenv("GOFILE_ACCOUNT_TOKENS", "")
	t.Setenv("GOFILE_ACCOUNT_TOKEN", "solo-token")
	toks := GoFileTokens()
	if len(toks) != 1 || toks[0] != "solo-token" {
		t.Fatalf("GoFileTokens() = %v", toks)
	}
}
