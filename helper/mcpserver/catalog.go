package mcpserver

import (
	"maps"
	"slices"

	"github.com/m-kim77/palinurus/helper/bridge"
	"github.com/m-kim77/palinurus/helper/memory"
)

// Local tool names are reserved even when a panel offers a name collision.
var historyTools = historyCatalog()

func historyTool(name string) bool {
	return slices.ContainsFunc(historyTools, func(tool bridge.Message) bool { return tool["name"] == name })
}

func historyCatalog() []bridge.Message {
	type M = bridge.Message
	str := M{"type": "string"}
	flag := M{"type": "boolean"}
	object := func(props M, required ...string) M {
		schema := M{"type": "object", "properties": props, "additionalProperties": false}
		if len(required) > 0 {
			schema["required"] = required
		}
		return schema
	}
	array := func(items M) M { return M{"type": "array", "items": items} }
	var tools []M
	add := func(name, desc string, props M, required ...string) {
		tools = append(tools, M{"name": name, "description": desc, "inputSchema": object(props, required...)})
	}

	step := object(M{"at": str, "summary": str, "irreversible": flag, "verified": flag}, "summary")
	task := M{"title": str, "user_request": str, "current_agent": str,
		"agent_sessions":  M{"type": "object", "additionalProperties": str},
		"status":          M{"type": "string", "enum": []string{"running", "queued", "paused", "quota_exhausted", "failed", "completed"}},
		"completed_steps": array(step), "next_step": str, "artifacts": array(str),
		"related_tabs": array(object(M{"url": str, "title": str}, "url", "title"))}
	add("task_create", "Create the active task. Defaults to running. Never include credentials.", task, "title", "user_request")
	add("task_get", "Read a task. Verify any unconfirmed irreversible steps before retrying.", M{"task_id": str}, "task_id")
	add("task_list", "List workspace tasks, optionally by status.", M{"status": M{"type": "string", "enum": memory.Statuses}})
	update := maps.Clone(task)
	update["task_id"] = str
	add("task_update", "Patch a task. Supply the complete completed_steps list. Mark irreversible actions and set verified only after checking the outcome.", update, "task_id")
	add("task_handoff", "Hand off to the named agent and summarize recent steps, outstanding verification and what to do next.", M{"task_id": str, "to_agent": str}, "task_id", "to_agent")
	entry := M{"task_id": str, "category": M{"type": "string", "enum": []string{"action", "decision", "note", "error"}}, "status": str, "summary": str, "details": str}
	add("memory_log", "Record a workspace history entry. Exclude credentials and private identifiers.", entry, "category", "status", "summary")
	date := M{"type": "string", "description": "Inclusive UTC date (YYYY-MM-DD) or RFC 3339 timestamp"}
	add("memory_query", "Search history summaries, newest first. Text matches summaries and details.", M{"task_id": str, "category": entry["category"], "status": str, "from": date, "to": date, "month": M{"type": "string", "description": "UTC month (YYYY-MM)"}, "text": str, "limit": M{"type": "integer", "minimum": 1, "maximum": 500, "default": 50}})
	add("memory_get", "Get one history entry including its details.", M{"id": str}, "id")
	patch := maps.Clone(entry)
	patch["id"] = str
	add("memory_update", "Patch the supplied fields of a history entry.", patch, "id")
	add("memory_delete", "Soft-delete a history entry.", M{"id": str}, "id")
	return tools
}
