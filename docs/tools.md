# Tools and how it works

## Tools

| Tool | What it does |
|---|---|
| `canvas_open` | Show this chat's board, give it a title, open another chat's board (this project first, then any folder), or load a saved copy |
| `canvas_draw` | Create or update shapes, text, labelled arrows bound to shapes, frames |
| `canvas_read` | Describe the board (or one area of it), plus what you changed and noted since the agent last looked |
| `canvas_threads` | Comment threads pinned to spots on the board: list what needs the agent, read one, reply in it, open one, set its status (below) |
| `canvas_focus` | Scroll your view to some elements and pulse a highlight around them |
| `canvas_screenshot` | PNG of the board, some elements, or exactly one area, so the agent can check its layout |
| `canvas_mermaid` | Turn a Mermaid diagram into hand-drawn elements |
| `canvas_image` | Put a picture from a file (PNG, JPEG, GIF, WebP, SVG: a plot, screenshot, figure) on the board, or a video (MP4, WebM, animated GIF: a training timelapse, a simulation) that plays in the board and that the human can pause and seek. Videos stay on disk inside the workspace; `poster` gives exports and screenshots a picture to show instead |
| `canvas_delete` | Delete elements, or clear the board |
| `canvas_export` | Save the board as `.excalidraw` or `.png` in your project, or its threads as markdown (`.md`) |
| `canvas_save` | Save a frozen copy of the board to your library, so later chats can find it |
| `canvas_search` | Find other chats' boards and saved copies, in every folder, by name or the text on them |
| `canvas_preferences` | List, add, turn on or off, and remove your board preferences (below) |
| `canvas_guide` | Short guide for the agent on explaining well (layout, colours, sizes) |

Every tool result also tells the agent when you've changed something since its last `canvas_read`, or written in a thread it hasn't read.

## When you draw back

It's your board too. Circle something, scribble a question, move a box, or press **Note** to send a message. On its next look the agent gets a short list of exactly what you changed:

<img src="media/draw-back.png" alt="A hand-drawn red circle around Redis with the note 'single point of failure?'" width="720">

```text
Human changes since your last read:
Added (2):
  freedraw "RSPj…" hand sketch (1345,193) 254×140 stroke #e03131
  text "2CLo…" "single point of failure?" (1090,92) stroke #e03131
```

> MCP can't interrupt the agent mid-turn, so after you draw, just tell it to "look at the board", or use **Send to agent** below.

## Board preferences

Tell the agent how you like boards once, and every board follows it. There is one list of preferences for all your boards and projects; each board shows which are on and lets you turn any of them on or off just for that board.

- **Drawing preferences** fix a default for new drawings: font (hand-drawn, normal, monospace), lines (clean, hand-drawn, sketchy), text alignment (left, centred, right; shape labels too), and where labels sit in a shape (top or middle). The server applies them, so they hold even if the agent forgets. Anything the agent sets on purpose still wins, and turning one on or off never restyles what's already drawn. Your own drawing tools in the viewer follow them too.
- **Instruction preferences** are sentences for the agent, such as "Number the steps of a procedure, with a worked example" or "When I ask from the board what something means, answer in chat". The agent gets them when it opens a board, the first time it touches a board in a chat, after they change, and with every Send to agent.

Press the sliders button on the status pill to see this board's preferences: what's on, what's off, a switch for each, **reset** to go back to the default, and **+ Add a preference**. Or just tell the agent: when you state a new preference it asks whether it's for all boards or only this one, then adds it with `canvas_preferences`.

Shape labels can be left-aligned and at the top (`textAlign`, `verticalAlign`), indentation included, so a box can hold an indented list.

The list lives in `~/.whiteboard-mcp/preferences.json`; each board keeps its own choices in its file.

## Send to agent

Right-click the board and press **Send to agent** (or **Add instruction…** to say what you want). The agent session working on that board starts a turn at once, even if it was idle, already told what you pointed at:

- **A shape or a selection:** right-click it. The agent gets those elements.
- **An area:** drag a box with the selection tool, even over empty space. It stays marked with a dashed outline until your next click, Escape, or until you send it. Right-click inside it: the agent gets the area and every element touching it, and can look at exactly that area with `canvas_screenshot {region}` and `canvas_read {region}`.
- **A spot:** right-click empty space. The agent gets the point and what's near it.

Strokes you just drew are sent first, so the agent sees them. The message reaches the agent as one from another session, not as typed by you, so it can't approve anything on your behalf.

It works with Claude Code, which gives each session an inbox the MCP server can write to (`CLAUDE_CODE_MESSAGING_SOCKET`). The session gets clicks for a board once one of its tool calls has used that board; with several sessions on one board, the most recently active one gets them. When no session can take it (another agent app, no tool call on that board yet, `WHITEBOARD_HANDOFF=off`), what you sent is kept as a note on the board instead, and the toast says so.

### Which session it goes to

The status pill shows the session Send to agent goes to, by its Claude Code name (what `/rename` called it, else the title Claude Code gave it; else its folder). Click it to pick another:

- **Auto** (the default): the session that used this board last.
- **A session on this board**, or **one that hasn't opened it yet**: it gets the board's id with what you sent.

A pick holds for that browser tab only, and the pill shows a pin while it does. If the picked session closes, the tab goes back to auto and a toast says so. The toast after sending names the session that got it.

A session drops off the list when its inbox is gone or the agent app that started its MCP server has exited, so a server left behind by a closed chat can't take what you send. Names are read from Claude Code's session transcript (`~/.claude/projects/…/<session id>.jsonl`), whose format isn't documented; if it changes, sessions show their folder instead.

Right-clicking does nothing while a drawing tool is active (Excalidraw's own behaviour): press V for the selection tool first.

## Comment threads

When you have several questions at once, ask each one where it belongs and keep its conversation there. Right-click a shape, a selection or a marked area and press **Comment…**: a thread opens, pinned to that spot, with a numbered marker that follows the shape when it moves. The agent session on the board is told at once (as with Send to agent) and answers in the thread, so you don't have to scroll a chat to find which answer goes with which question.

- **Status at a glance.** Each thread is **open** (waiting for the agent, orange), **agent working** (blue: the agent, a subagent or a run is on it), **answered** (green: waiting for you), or **resolved** (grey, hidden unless you show all). A reply from you reopens it.
- **The threads button** in the footer opens the panel beside the board: this board's threads first, then those of boards nested in it, with unread answers marked. The button turns green with the count of threads whose answer you haven't read. Click a thread or its marker to read and reply; **Show on board** brings its spot into view, **Open its board** goes to the nested board it is on.
- **Parked items.** The agent opens threads too (`canvas_threads {action:"open"}`), one per question that needs more than a reply: what would settle it and how (a discussion, a research subagent, a new run). It sets the thread to working while that runs; a subagent can answer in the same thread with `whiteboard-mcp call canvas_threads '{"action":"reply","board":"<id>","thread":"t3","text":"…"}'`.
- **Kept with the board.** Threads live in the board's file, travel with saved copies (loading one brings them back to a board with none), are included in `.excalidraw` exports, and `canvas_export {path:"notes/threads.md"}` writes them as markdown for a log or ledger to link to.

When no session takes a thread message (no agent on the board, another agent app), nothing is lost: the thread stays unread for the agent, and every tool result tells it so until it reads it. Limits: 200 threads per board, 200 messages per thread, 4000 characters per message.

## Mermaid

For sequence diagrams and quick flowcharts the agent can write Mermaid and get an editable hand-drawn diagram:

<img src="media/mermaid.png" alt="An OAuth login sequence diagram converted from Mermaid" width="480">

## How it works

```
 you ◀──── chat ────▶ coding agent
  │                        │ MCP (stdio) or CLI
  │                        ▼
  │                whiteboard-mcp ── HTTP + token ──▶ canvas daemon (127.0.0.1)
  │                                                     │  JSON files on disk
  └──── draws / watches ◀──── WebSocket ──── Excalidraw viewer
```

Each agent session runs its own small MCP server. They all talk to one shared daemon on `127.0.0.1`, which stores boards as JSON and syncs them live with the [Excalidraw](https://github.com/excalidraw/excalidraw) viewer in your browser or editor.

## Light and local

- One runtime dependency (`ws`), no native addons, nothing to compile.
- A small shared background process serves every agent session. It starts when your agent app connects and keeps running (about 60 MB, no CPU while idle), so a board you come back to hours later, or after a restart, is still live. After an update, the first session on the new version replaces it on its own; `whiteboard-mcp stop` ends it.
- Everything stays on your machine: local-only server, token-protected, fonts bundled. Details in [security.md](security.md).
- Eleven compact tools, about 7 KB of schema per turn, so it barely touches your context window.
