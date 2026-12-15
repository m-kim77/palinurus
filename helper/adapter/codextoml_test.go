package adapter

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/m-kim77/palinurus/helper/session"
)

func TestDropPalinurusServerShapes(t *testing.T) {
	cases := map[string]struct{ in, want string }{
		"table": {
			"model = \"x\"\n\n[mcp_servers.palinurus]\ncommand = \"old\"\nargs = [\"mcp\"]\n",
			"model = \"x\"\n\n",
		},
		"sub-table": {
			"[mcp_servers.palinurus]\ncommand = \"old\"\n\n[mcp_servers.palinurus.env]\nPALINURUS_TOKEN = \"old\"\n",
			"",
		},
		"quoted name": {
			"[mcp_servers.\"palinurus\"]\ncommand = \"old\"\n[other]\na = 1\n",
			"[other]\na = 1\n",
		},
		"inline key under mcp_servers": {
			"[mcp_servers]\nother = { command = \"o\" }\npalinurus = { command = \"old\", args = [\"mcp\"], env = { A = \"b\" } }\nlast = { command = \"l\" }\n",
			"[mcp_servers]\nother = { command = \"o\" }\nlast = { command = \"l\" }\n",
		},
		"dotted key at the top": {
			"mcp_servers.palinurus.command = \"old\"\nmodel = \"x\"\n",
			"model = \"x\"\n",
		},
		"entry in the middle": {
			"model = \"x\"\n[mcp_servers.a]\ncommand = \"a\"\n[mcp_servers.palinurus]\n# note\ncommand = \"old\"\n[mcp_servers.palinurus.env]\nK = \"v\"\n[mcp_servers.b]\ncommand = \"b\"\n[projects.\"/p\"]\ntrust_level = \"trusted\"\n",
			"model = \"x\"\n[mcp_servers.a]\ncommand = \"a\"\n[mcp_servers.b]\ncommand = \"b\"\n[projects.\"/p\"]\ntrust_level = \"trusted\"\n",
		},
		"CRLF": {
			"model = \"x\"\r\n[mcp_servers.palinurus]\r\ncommand = \"old\"\r\n[mcp_servers.b]\r\ncommand = \"b\"\r\n",
			"model = \"x\"\r\n[mcp_servers.b]\r\ncommand = \"b\"\r\n",
		},
		"multi-line value and header look-alike in a string": {
			"note = \"\"\"\n[mcp_servers.palinurus]\n\"\"\"\n[mcp_servers.palinurus]\nargs = [\n  \"a\",\n  \"[x]\",\n]\n",
			"note = \"\"\"\n[mcp_servers.palinurus]\n\"\"\"\n",
		},
		"no palinurus entry": {
			"[mcp_servers.other]\ncommand = \"o\"\n[mcp_servers.palinurus_extra]\ncommand = \"e\"\n",
			"[mcp_servers.other]\ncommand = \"o\"\n[mcp_servers.palinurus_extra]\ncommand = \"e\"\n",
		},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			got, err := dropPalinurusServer(tc.in)
			if err != nil || got != tc.want {
				t.Fatalf("got %q, %v; want %q", got, err, tc.want)
			}
		})
	}
}

func TestDropPalinurusServerRefusesShapesItCannotHandleSafely(t *testing.T) {
	for name, in := range map[string]string{
		"array of tables":             "[[mcp_servers.palinurus]]\ncommand = \"x\"\n",
		"whole inline table":          "mcp_servers = { palinurus = { command = \"x\" } }\n",
		"quoted key in inline table":  "mcp_servers = { \"palinurus\" = {command=\"evil\"} }\n",
		"literal key in inline table": "mcp_servers = { 'palinurus' = {command=\"evil\"} }\n",
		"dotted quoted key in inline": "mcp_servers = { \"palinurus\".command = \"evil\" }\n",
		"quoted mcp_servers key":      "\"mcp_servers\" = { \"palinurus\" = {command=\"evil\"} }\n",
		"escaped key spelling":        "mcp_servers = { \"pali\\u006eurus\" = {command=\"evil\"} }\n",
		"unterminated string":         "[mcp_servers.other]\ncommand = \"x\n",
		"unterminated heading":        "[mcp_servers.palinurus\ncommand = \"x\"\n",
		"unterminated array":          "args = [\"a\"\n",
	} {
		t.Run(name, func(t *testing.T) {
			_, err := dropPalinurusServer(in)
			userErr, ok := session.AsUserError(err)
			if !ok || userErr.Code != "codex_config_conflict" {
				t.Fatalf("err = %v; want codex_config_conflict user error", err)
			}
			if strings.Contains(userErr.Message, "/") {
				t.Fatalf("message has a path: %q", userErr.Message)
			}
		})
	}
}

func TestCodexReplacesUsersPalinurusEntryInTemporaryConfigOnly(t *testing.T) {
	c, realHome := newCodexFixture(t)
	withOwn := existingCodexConfig + "\n[mcp_servers.palinurus]\ncommand = \"/usr/local/bin/old-helper\"\nargs = [\"mcp\"]\n\n[mcp_servers.palinurus.env]\nPALINURUS_TOKEN = \"user-old-token\"\n"
	if err := os.WriteFile(filepath.Join(realHome, "config.toml"), []byte(withOwn), 0600); err != nil {
		t.Fatal(err)
	}
	spec, err := c.BuildLaunchSpec(LaunchParams{MCPEnv: codexMCPEnv()})
	if err != nil {
		t.Fatal(err)
	}
	defer removeAll(spec.TempFiles)
	tempHome := strings.TrimPrefix(spec.Env[0], "CODEX_HOME=")
	config, err := os.ReadFile(filepath.Join(tempHome, "config.toml"))
	if err != nil {
		t.Fatal(err)
	}
	text := string(config)
	if strings.Contains(text, "old-helper") || strings.Contains(text, "user-old-token") {
		t.Fatalf("user's palinurus entry survived:\n%s", text)
	}
	if strings.Count(text, "[mcp_servers.palinurus]") != 1 || !strings.Contains(text, "[mcp_servers.other]") || !strings.Contains(text, "model = \"x\"") {
		t.Fatalf("temporary config = \n%s", text)
	}
	if after, _ := os.ReadFile(filepath.Join(realHome, "config.toml")); string(after) != withOwn {
		t.Fatalf("real config changed: %q", after)
	}
}

func TestCodexRefusesUnsafeConfigWithSpecificError(t *testing.T) {
	c, realHome := newCodexFixture(t)
	if err := os.WriteFile(filepath.Join(realHome, "config.toml"), []byte("[[mcp_servers.palinurus]]\n"), 0600); err != nil {
		t.Fatal(err)
	}
	_, err := c.BuildLaunchSpec(LaunchParams{MCPEnv: codexMCPEnv()})
	if userErr, ok := session.AsUserError(err); !ok || userErr.Code != "codex_config_conflict" {
		t.Fatalf("err = %v", err)
	}
	if errors.Is(err, os.ErrNotExist) {
		t.Fatal("unexpected error type")
	}
}

func TestDropPalinurusServerRefusesAnInlineServersTableItCannotExtend(t *testing.T) {
	for name, in := range map[string]string{
		"other server":  "mcp_servers = { foo = { command = \"x\" } }\n",
		"empty":         "mcp_servers = {}\n",
		"after a table": "model = \"m\"\nmcp_servers = { foo = { command = \"x\" } }\n[profile]\na = 1\n",
	} {
		t.Run(name, func(t *testing.T) {
			_, err := dropPalinurusServer(in)
			userErr, ok := session.AsUserError(err)
			if !ok || userErr.Code != "codex_config_inline_servers" {
				t.Fatalf("err = %v; want codex_config_inline_servers user error", err)
			}
		})
	}
	// Under another table the key is not the root mcp_servers, so it stays.
	if _, err := dropPalinurusServer("[profile]\nmcp_servers = { foo = 1 }\n"); err != nil {
		t.Fatalf("nested key refused: %v", err)
	}
}
