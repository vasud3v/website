package uploader

import (
	"os"
	"strings"
	"sync/atomic"

	"github.com/teacat/chaturbate-dvr/server"
)

var goFileTokenRotate atomic.Uint64

// GoFileTokens returns the configured GoFile account tokens in order.
// Tokens may be supplied as a comma-separated list in GOFILE_ACCOUNT_TOKENS
// or as a single token in GOFILE_ACCOUNT_TOKEN. Multiple tokens are existing
// GoFile accounts: uploads rotate across them, and the downloader tries all of
// them because a GoFile direct link is only downloadable by the owning account.
func GoFileTokens() []string {
	var out []string
	seen := map[string]bool{}
	for _, raw := range []string{os.Getenv("GOFILE_ACCOUNT_TOKENS"), os.Getenv("GOFILE_ACCOUNT_TOKEN")} {
		for _, t := range strings.FieldsFunc(raw, func(r rune) bool {
			return r == ',' || r == ';' || r == '\n' || r == '\r' || r == ' '
		}) {
			t = strings.TrimSpace(t)
			if t == "" || seen[t] {
				continue
			}
			seen[t] = true
			out = append(out, t)
		}
	}
	return out
}

// GoFileTokenConfigured reports whether at least one GoFile account token is set.
func GoFileTokenConfigured() bool { return len(GoFileTokens()) > 0 }

// nextGoFileToken round-robins uploads across the configured accounts.
func nextGoFileToken() string {
	toks := GoFileTokens()
	if len(toks) == 0 {
		return ""
	}
	n := goFileTokenRotate.Add(1) - 1
	return toks[int(n)%len(toks)]
}

// GoFileDownloadTokens returns every account token the processor should try:
// the configured upload tokens first, then the legacy published guest token
// (if any) so files uploaded before the pinned tokens existed remain readable.
func GoFileDownloadTokens() []string {
	out := append([]string{}, GoFileTokens()...)
	seen := map[string]bool{}
	for _, t := range out {
		seen[t] = true
	}
	if shared := strings.TrimSpace(server.LoadGoFileAccount()); shared != "" && !seen[shared] {
		out = append(out, shared)
	}
	return out
}
