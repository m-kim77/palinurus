package mcpserver

import (
	"encoding/json"
	"slices"
	"testing"

	"github.com/m-kim77/palinurus/helper/bridge"
)

var delegateTools = []string{"delegate_task", "get_delegate_result", "stop_delegate"}

func listedNames(r *rpcClient, id int) []string {
	r.send(id, "tools/list", nil)
	var names []string
	for _, tool := range r.result(id)["tools"].([]any) {
		names = append(names, tool.(bridge.Message)["name"].(string))
	}
	return names
}

func hasDelegate(names []string) bool {
	return slices.ContainsFunc(names, func(n string) bool { return slices.Contains(delegateTools, n) })
}

// The offline catalog is what a client sees with no panel: it never offers delegation.
func TestFallbackHasNoDelegateTools(t *testing.T) {
	var tools []bridge.Message
	if err := json.Unmarshal(fallback, &tools); err != nil {
		t.Fatal(err)
	}
	for _, tool := range tools {
		if slices.Contains(delegateTools, tool["name"].(string)) {
			t.Fatal("offline catalog offers", tool["name"])
		}
	}
}

// The panel adds the delegation tools to its list and takes them away again; the client is told
// each time and lists exactly what the panel offers, and the offline catalog once the panel goes.
func TestDelegateToolsFollowThePanel(t *testing.T) {
	c := testConfig(t)
	r, _, _ := terminal(t, c, "hub")
	ws := panel(t, c)
	r.read()
	offer := func(withDelegate bool) {
		tools := []bridge.Message{{"name": "get_page", "description": "read", "parameters": bridge.Message{}}}
		if withDelegate {
			for _, name := range delegateTools {
				tools = append(tools, bridge.Message{"name": name, "description": name, "parameters": bridge.Message{"properties": bridge.Message{"run": bridge.Message{"type": "string"}}}})
			}
		}
		ws.WriteJSON(bridge.Message{"type": "tools", "tools": tools})
		if n := r.read(); n["method"] != "notifications/tools/list_changed" {
			t.Fatal(n)
		}
	}
	offer(true)
	if names := listedNames(r, 3); !hasDelegate(names) || !slices.Contains(names, "get_page") {
		t.Fatal(names)
	}
	offer(false)
	if names := listedNames(r, 4); hasDelegate(names) {
		t.Fatal(names)
	}
	offer(true)
	ws.Close()
	if n := r.read(); n["method"] != "notifications/tools/list_changed" {
		t.Fatal(n)
	}
	if names := listedNames(r, 5); hasDelegate(names) || !slices.Contains(names, "screenshot") {
		t.Fatal(names)
	}
}
