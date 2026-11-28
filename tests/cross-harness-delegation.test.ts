import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatRunManager } from "../server/chat-run-manager.ts";
import { finalizeTurnSubagents } from "../server/cli-stream-parser.ts";
import { startRelaydeskMcpServer } from "../server/relaydesk-mcp.ts";
import { Store } from "../server/store.ts";
import { aggregateSessionSubagents } from "../app/lib/subagents.ts";
import type { ChatMessageRecord, ChatStreamEvent, ChatToolEvent } from "../app/lib/types.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

async function mcpRpc(url: string, token: string, method: string, params: Record<string, unknown> = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { result?: Record<string, unknown>; error?: { message: string } };
}

describe("cross-harness app-owned subagents", () => {
  it("tracks parent-child session lineage in Store and hides subagents from root session list by default", () => {
    const dir = makeTempDir("rd-subagent-store-");
    const store = new Store(join(dir, "relaydesk.sqlite3"));
    const project = store.createProject({ name: "Demo", repo: "org/demo" });

    const parent = store.createChatSession(project.id, {
      title: "主会话",
      runtime: "claude",
      sandbox_mode: "workspace-write",
    });
    expect(parent.parent_session_id).toBeNull();
    expect(parent.delegation_depth).toBe(0);
    expect(parent.session_role).toBe("root");

    const child = store.createChatSession(project.id, {
      parent_session_id: parent.id,
      delegation_depth: 1,
      session_role: "subagent",
      title: "Agy 代码审查",
      runtime: "agy",
      model: "gemini-3-pro",
      sandbox_mode: "read-only",
    });
    expect(child.parent_session_id).toBe(parent.id);
    expect(child.delegation_depth).toBe(1);
    expect(child.session_role).toBe("subagent");
    expect(child.runtime).toBe("agy");

    // Main sidebar list excludes subagent sessions by default
    const rootSessions = store.listChatSessions(project.id, "chat");
    expect(rootSessions.map((s) => s.id)).toEqual([parent.id]);

    // Explicitly including subagents returns both
    const allSessions = store.listChatSessions(project.id, "chat", { includeSubagents: true });
    expect(allSessions.map((s) => s.id).sort()).toEqual([child.id, parent.id].sort());

    // Dedicated child lookup returns children ordered by creation time
    const children = store.listChildChatSessions(project.id, parent.id);
    expect(children.map((s) => s.id)).toEqual([child.id]);
  });

  it("exposes delegation MCP tools for root sessions and omits them for subagent workers", async () => {
    const spaceDir = makeTempDir("rd-mcp-delegate-");
    const delegateCall = vi.fn().mockResolvedValue({
      session_id: "child-123",
      runtime: "agy",
      status: "running",
      mode: "async",
    });

    const rootMcp = await startRelaydeskMcpServer({
      projectId: "proj-1",
      spaceDir,
      databases: [],
      allowDatasourceSecrets: false,
      delegateClient: { call: delegateCall },
    });

    const workerMcp = await startRelaydeskMcpServer({
      projectId: "proj-1",
      spaceDir,
      databases: [],
      allowDatasourceSecrets: false,
    });

    try {
      const rootList = await mcpRpc(rootMcp.url, rootMcp.token, "tools/list");
      const rootToolNames = ((rootList.result?.tools as Array<{ name: string }>) ?? []).map((t) => t.name);
      expect(rootToolNames).toContain("delegate_task");
      expect(rootToolNames).toContain("check_delegated_task");
      expect(rootToolNames).toContain("wait_delegated_task");
      expect(rootToolNames).toContain("cancel_delegated_task");

      const workerList = await mcpRpc(workerMcp.url, workerMcp.token, "tools/list");
      const workerToolNames = ((workerList.result?.tools as Array<{ name: string }>) ?? []).map((t) => t.name);
      expect(workerToolNames).not.toContain("delegate_task");
      expect(workerToolNames).not.toContain("check_delegated_task");

      const callRes = await mcpRpc(rootMcp.url, rootMcp.token, "tools/call", {
        name: "delegate_task",
        arguments: {
          runtime: "agy",
          prompt: "Check cache invalidation paths",
          mode: "async",
        },
      });
      expect(callRes.error).toBeUndefined();
      expect(delegateCall).toHaveBeenCalledWith("delegate_task", {
        runtime: "agy",
        prompt: "Check cache invalidation paths",
        mode: "async",
      });
    } finally {
      await rootMcp.close();
      await workerMcp.close();
    }
  });

  it("inherits parent sandbox_mode and network_access by default and narrows only when read-only is requested", async () => {
    const dir = makeTempDir("rd-delegate-perms-");
    const store = new Store(join(dir, "relaydesk.sqlite3"));
    const project = store.createProject({ name: "Demo", repo: "org/demo" });
    const manager = new ChatRunManager(store, null);

    const startTurnSpy = vi.spyOn(manager, "startTurn").mockImplementation(({ sessionId }) => {
      const now = new Date().toISOString();
      return {
        runId: `run-${sessionId}`,
        userMessage: {
          id: "msg-1",
          session_id: sessionId,
          role: "user",
          content: "mock",
          events: [],
          attachments: [],
          status: "done",
          created_at: now,
        },
        assistantMessage: {
          id: "msg-2",
          session_id: sessionId,
          role: "assistant",
          content: "",
          events: [],
          attachments: [],
          status: "streaming",
          created_at: now,
        },
        session: store.getChatSession(project.id, sessionId),
        alreadyRunning: false,
        completion: Promise.resolve(),
        subscribe: () => () => {},
        unsubscribe: () => {},
      };
    });

    const runsMap = (manager as unknown as { runs: Map<string, Record<string, unknown>> }).runs;
    const registerParentRun = (sessionId: string, runId: string) => {
      runsMap.set(sessionId, {
        id: runId,
        projectId: project.id,
        sessionId,
        session: store.getChatSession(project.id, sessionId),
        projectInfo: {
          id: project.id,
          name: project.name,
          repo: project.repo,
          delivery_mode: "direct_push",
          target_branch: "main",
          branch_prefix: "relaydesk",
        },
        text: "",
        events: new Map(),
        statusMessage: "",
        subscribers: new Set(),
        done: false,
        cancel: () => {},
      });
    };

    const writableParent = store.createChatSession(project.id, {
      title: "Writable Parent",
      runtime: "agy",
      sandbox_mode: "workspace-write",
      network_access: true,
    });
    registerParentRun(writableParent.id, "parent-run-w");

    const inherited = (await manager.handleDelegateRpc({
      projectId: project.id,
      sessionId: writableParent.id,
      runId: "parent-run-w",
      action: "delegate_task",
      params: { runtime: "codex", prompt: "Edit a file", mode: "async" },
    })) as { session_id: string };
    const inheritedChild = store.getChatSession(project.id, inherited.session_id);
    expect(inheritedChild.sandbox_mode).toBe("workspace-write");
    expect(inheritedChild.network_access).toBe(true);

    const narrowed = (await manager.handleDelegateRpc({
      projectId: project.id,
      sessionId: writableParent.id,
      runId: "parent-run-w",
      action: "delegate_task",
      params: { runtime: "codex", prompt: "Read only check", sandbox_mode: "read-only", mode: "async" },
    })) as { session_id: string };
    const narrowedChild = store.getChatSession(project.id, narrowed.session_id);
    expect(narrowedChild.sandbox_mode).toBe("read-only");
    expect(narrowedChild.network_access).toBe(true);

    const readOnlyParent = store.createChatSession(project.id, {
      title: "ReadOnly Parent",
      runtime: "agy",
      sandbox_mode: "read-only",
      network_access: false,
    });
    registerParentRun(readOnlyParent.id, "parent-run-ro");

    const capped = (await manager.handleDelegateRpc({
      projectId: project.id,
      sessionId: readOnlyParent.id,
      runId: "parent-run-ro",
      action: "delegate_task",
      params: { runtime: "codex", prompt: "Try write", sandbox_mode: "workspace-write", mode: "async" },
    })) as { session_id: string };
    const cappedChild = store.getChatSession(project.id, capped.session_id);
    expect(cappedChild.sandbox_mode).toBe("read-only");
    expect(cappedChild.network_access).toBe(false);

    expect(startTurnSpy).toHaveBeenCalledTimes(3);
  });

  it("keeps delegated subagents running across parent follow-up aborts and syncs terminal status back to the original message and active turn", async () => {
    const dir = makeTempDir("rd-delegate-sync-");
    const store = new Store(join(dir, "relaydesk.sqlite3"));
    const project = store.createProject({ name: "Demo", repo: "org/demo" });
    const manager = new ChatRunManager(store, null);

    // 1. finalizeTurnSubagents & aggregateSessionSubagents must NOT mark delegated subagents interrupted when parent turn aborts
    const delegatedRunning: ChatToolEvent = {
      id: "delegated:child-1",
      tool: "delegate:codex",
      summary: "后端实现",
      status: "running",
      subagent: {
        status: "running",
        activity: "正在运行",
        session_id: "child-1",
        runtime: "codex",
        delegated: true,
      },
    };
    const inlineRunning: ChatToolEvent = {
      id: "inline-1",
      tool: "subagent",
      summary: "内置子代理",
      status: "running",
      subagent: {
        status: "running",
      },
    };
    const finalized = finalizeTurnSubagents([delegatedRunning, inlineRunning], "aborted");
    expect(finalized[0]?.subagent?.status).toBe("running");
    expect(finalized[0]?.status).toBe("running");
    expect(finalized[1]?.subagent?.status).toBe("interrupted");
    expect(finalized[1]?.status).toBe("error");

    const aggregated = aggregateSessionSubagents([
      {
        id: "parent-msg-1",
        session_id: "parent-1",
        role: "assistant",
        content: "",
        events: [delegatedRunning, inlineRunning],
        attachments: [],
        status: "aborted",
        stop_reason: "follow_up",
        created_at: new Date().toISOString(),
      },
    ]);
    expect(aggregated.items.find((i) => i.id === "delegated:child-1")?.status).toBe("running");
    expect(aggregated.items.find((i) => i.id === "inline-1")?.status).toBe("interrupted");

    // 2. Delegated child finishing after parent moved to a new run persists to original parent message AND emits to new parent run
    const parent = store.createChatSession(project.id, {
      title: "主对话",
      runtime: "agy",
      sandbox_mode: "workspace-write",
    });
    const origAssistant = store.addChatMessage(parent.id, {
      role: "assistant",
      runtime: "agy",
      content: "第一轮回复",
      events: [],
      status: "streaming",
    });

    let capturedChildSubscriber: ((ev: ChatStreamEvent) => void) | undefined;
    let resolveChildDone!: () => void;
    const childDonePromise = new Promise<void>((resolve) => {
      resolveChildDone = resolve;
    });

    vi.spyOn(manager, "startTurn").mockImplementation(({ sessionId, initialSubscriber }) => {
      capturedChildSubscriber = initialSubscriber?.onEvent;
      const now = new Date().toISOString();
      return {
        runId: `run-${sessionId}`,
        userMessage: {
          id: "u1",
          session_id: sessionId,
          role: "user",
          content: "brief",
          events: [],
          attachments: [],
          status: "done",
          created_at: now,
        },
        assistantMessage: {
          id: "a1",
          session_id: sessionId,
          role: "assistant",
          content: "",
          events: [],
          attachments: [],
          status: "streaming",
          created_at: now,
        },
        session: store.getChatSession(project.id, sessionId),
        unsubscribe: () => {},
        completion: childDonePromise,
      };
    });

    const runsMap = (manager as unknown as { runs: Map<string, Record<string, unknown>> }).runs;
    runsMap.set(parent.id, {
      id: "parent-run-1",
      projectId: project.id,
      sessionId: parent.id,
      assistantMessageId: origAssistant.id,
      session: parent,
      projectInfo: {
        id: project.id,
        name: project.name,
        repo: project.repo,
        repos: [project.repo],
        automation_paused: false,
        delivery_mode: "direct_push",
        deploy_policy: {
          runtime: null,
          model: null,
          mode: "none",
          window_start: "",
          window_end: "",
          timezone: "UTC",
          allow_urgent_override: false,
          doc_path: "",
        },
        widget_code_context: false,
        agent_instructions: "",
      },
      content: "",
      events: new Map(),
      reasoning: "",
      statusLine: "",
      startedAt: Date.now(),
      lastLeaseTouchAt: Date.now(),
      subscribers: new Set(),
      controller: new AbortController(),
    });

    const delegatedRes = (await manager.handleDelegateRpc({
      projectId: project.id,
      sessionId: parent.id,
      runId: "parent-run-1",
      action: "delegate_task",
      params: { runtime: "codex", prompt: "Implement backend", title: "后端实现", mode: "async" },
    })) as { session_id: string };

    // Simulate parent turn 1 aborting (follow_up) and parent turn 2 taking over with a new runId
    const origRun = runsMap.get(parent.id) as { events: Map<string, ChatToolEvent> };
    store.updateChatMessage(origAssistant.id, {
      status: "aborted",
      stop_reason: "follow_up",
      events: finalizeTurnSubagents(Array.from(origRun.events.values()), "aborted"),
    });

    const turn2Received: ChatStreamEvent[] = [];
    runsMap.set(parent.id, {
      ...runsMap.get(parent.id)!,
      id: "parent-run-2",
      assistantMessageId: "parent-msg-2",
      events: new Map(),
      subscribers: new Set([{ onEvent: (ev: ChatStreamEvent) => turn2Received.push(ev) }]),
    });

    // Child emits terminal done event while parent is on run 2
    const doneChildMsg: ChatMessageRecord = {
      id: "child-msg-done",
      session_id: delegatedRes.session_id,
      role: "assistant",
      content: "后端实现已完成，测试全绿",
      events: [],
      attachments: [],
      status: "done",
      created_at: new Date().toISOString(),
    };
    capturedChildSubscriber?.({
      type: "done",
      message: doneChildMsg,
      session: store.getChatSession(project.id, delegatedRes.session_id),
    });
    resolveChildDone();

    // Turn 2 live stream received the delegated done update
    const streamedTool = turn2Received.find(
      (ev) => ev.type === "tool" && ev.event.id === `delegated:${delegatedRes.session_id}`,
    );
    expect(streamedTool?.type === "tool" ? streamedTool.event.subagent?.status : null).toBe("done");

    // Original parent message persisted snapshot also updated to done
    const persistedMsgs = store.listChatMessages(project.id, parent.id);
    const updatedOrig = persistedMsgs.find((m) => m.id === origAssistant.id);
    const persistedEv = updatedOrig?.events.find((e) => e.id === `delegated:${delegatedRes.session_id}`);
    expect(persistedEv?.subagent?.status).toBe("done");
    expect(persistedEv?.status).toBe("done");

    // 3. Authoritative reconciliation corrects stale interrupted snapshots from child session truth
    store.addChatMessage(delegatedRes.session_id, {
      role: "assistant",
      runtime: "codex",
      content: "后端已全部交付",
      status: "done",
    });
    store.updateChatMessage(origAssistant.id, {
      events: [
        {
          id: `delegated:${delegatedRes.session_id}`,
          tool: "delegate:codex",
          summary: "后端实现",
          status: "error",
          subagent: {
            status: "interrupted",
            session_id: delegatedRes.session_id,
            runtime: "codex",
            delegated: true,
          },
        },
      ],
    });
    const reconciled = manager.reconcileDelegatedEvents(
      project.id,
      parent.id,
      store.listChatMessages(project.id, parent.id),
    );
    const reconciledEv = reconciled
      .find((m) => m.id === origAssistant.id)
      ?.events.find((e) => e.id === `delegated:${delegatedRes.session_id}`);
    expect(reconciledEv?.subagent?.status).toBe("done");
    expect(reconciledEv?.status).toBe("done");
    expect(reconciledEv?.output).toContain("后端已全部交付");
  });
});
