import { memo, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { supabase } from "./supabase";
import "./App.css";

const SETTINGS_KEY = "my-ai-chat-settings";
const DEFAULT_SETTINGS = {
  showSources: false,
  searchAlways: false,
  style: "balanced",
  instructions: "",
};
const remarkPlugins = [remarkGfm];
const mdComponents = {
  a: (props) => <a {...props} target="_blank" rel="noreferrer" />,
};

function loadSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function displayName(user) {
  const meta = user?.user_metadata || {};
  return meta.full_name || meta.name || (user?.email ? user.email.split("@")[0] : "You");
}

function initials(name) {
  return (
    name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0].toUpperCase())
      .join("") || "U"
  );
}

function hostname(url) {
  try {
    return new URL(url).hostname.replace("www.", "");
  } catch {
    return url;
  }
}

function makeTitle(text) {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "New chat";
  return clean.length > 40 ? clean.slice(0, 40) + "…" : clean;
}

const GROUP_ORDER = ["Today", "Yesterday", "Previous 7 days", "Older"];

function groupLabel(iso) {
  const d = new Date(iso);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startOfThatDay = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const days = Math.round((startOfToday - startOfThatDay) / 86400000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days <= 7) return "Previous 7 days";
  return "Older";
}

// Hides citation markers like [1] or [2, 3] (but never touches code blocks)
function stripCitations(text) {
  return text
    .split(/(```[\s\S]*?```)/g)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part
            .replace(/[ \t]+\[\d+(?:\s*,\s*\d+)*\]/g, "")
            .replace(/[ \t]+\[[\d,\s]*$/, "")
    )
    .join("");
}

// Sends the conversation to our backend and reads the answer as it streams in.
// Returns true if the server said it finished normally.
async function streamChat({
  messages, web, style, instructions, token, onToken, onStatus, onSources, signal,
}) {
  const res = await fetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ messages, web, style, instructions }),
    signal,
  });
  if (res.status === 401) throw new Error("Your session expired. Please log in again.");
  if (res.status === 429) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.detail || "Daily limit reached. Please come back tomorrow.");
  }
  if (!res.ok || !res.body) throw new Error(`Server error (${res.status})`);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finished = false;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const events = buffer.split("\n\n");
    buffer = events.pop();
    for (const event of events) {
      if (!event.startsWith("data: ")) continue;
      const msg = JSON.parse(event.slice(6));
      if (msg.error) throw new Error(msg.error);
      if (msg.status) onStatus(msg.status);
      if (msg.sources) onSources(msg.sources);
      if (msg.t) onToken(msg.t);
      if (msg.done) finished = true;
    }
  }
  return finished;
}

// One message. memo() means finished messages are not redrawn while a new one streams in.
const MessageView = memo(function MessageView({ m, showSources, isLastUser }) {
  if (m.role === "user") {
    return (
      <div className="msg user" id={isLastUser ? "last-user" : undefined}>
        <div className="bubble">{m.content}</div>
      </div>
    );
  }
  return (
    <div className="msg assistant">
      <div className="md">
        {m.content ? (
          <ReactMarkdown remarkPlugins={remarkPlugins} components={mdComponents}>
            {stripCitations(m.content)}
          </ReactMarkdown>
        ) : (
          <div className="status">{m.status || "Thinking…"}</div>
        )}
        {showSources && m.sources?.length > 0 && (
          <div className="sources">
            <span>Sources</span>
            {m.sources.map((s, j) => (
              <a key={j} href={s.url} target="_blank" rel="noreferrer">
                {hostname(s.url)}
              </a>
            ))}
          </div>
        )}
      </div>
    </div>
  );
});

function SettingsModal({ user, settings, onChange, onClose, onDeleteAll, onLogout }) {
  const name = displayName(user);
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>Settings</h2>
          <button className="ghost" onClick={onClose}>Close</button>
        </div>

        <div className="setting me">
          <div className="avatar big">{initials(name)}</div>
          <div>
            <div className="pname">{name}</div>
            <div className="pmail">{user.email}</div>
          </div>
        </div>

        <label className="setting row">
          <span>
            <b>Show sources</b>
            <small>List the websites an answer was based on, under the answer.</small>
          </span>
          <input
            type="checkbox"
            checked={settings.showSources}
            onChange={(e) => onChange({ showSources: e.target.checked })}
          />
        </label>

        <label className="setting row">
          <span>
            <b>Always search the web</b>
            <small>
              Otherwise it searches only for news and "who is" type questions. Uses your
              monthly search credits faster.
            </small>
          </span>
          <input
            type="checkbox"
            checked={settings.searchAlways}
            onChange={(e) => onChange({ searchAlways: e.target.checked })}
          />
        </label>

        <div className="setting">
          <b>Answer style</b>
          <select value={settings.style} onChange={(e) => onChange({ style: e.target.value })}>
            <option value="concise">Short and to the point</option>
            <option value="balanced">Balanced</option>
            <option value="detailed">Detailed</option>
          </select>
        </div>

        <div className="setting">
          <b>Custom instructions</b>
          <small>
            Tell the AI about you or how to answer. Example: "I'm a CSE student. Explain
            simply, with examples."
          </small>
          <textarea
            rows={4}
            maxLength={1000}
            value={settings.instructions}
            onChange={(e) => onChange({ instructions: e.target.value })}
            placeholder="Optional"
          />
        </div>

        <div className="setting">
          <b>Your data</b>
          <button className="danger" onClick={onDeleteAll}>Delete all my chats</button>
        </div>

        <div className="modal-foot">
          <button className="ghost" onClick={onLogout}>Log out</button>
        </div>
      </div>
    </div>
  );
}

function Login() {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  async function signInWithGoogle() {
    setBusy(true);
    setErr("");
    const { error } = await supabase.auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo: window.location.origin },
    });
    if (error) {
      setErr(error.message);
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <div className="login-card">
        <h1>My AI Chat</h1>
        <p>Sign in to chat and keep your conversations saved.</p>
        <button onClick={signInWithGoogle} disabled={busy}>
          {busy ? "Opening Google…" : "Continue with Google"}
        </button>
        {err && <div className="error">{err}</div>}
        <small>
          By continuing, you agree that your chats are stored and sent to AI providers to
          generate answers.
        </small>
      </div>
    </div>
  );
}

function ChatApp({ session }) {
  const user = session.user;
  const name = displayName(user);

  const [conversations, setConversations] = useState([]);
  const [activeId, setActiveId] = useState(null);
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [loadingChat, setLoadingChat] = useState(false);
  const [error, setError] = useState("");
  const [dbWarning, setDbWarning] = useState("");
  const [webOn, setWebOn] = useState(false);
  const [search, setSearch] = useState("");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [renamingId, setRenamingId] = useState(null);
  const [renameText, setRenameText] = useState("");
  const [settings, setSettings] = useState(loadSettings);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [showJump, setShowJump] = useState(false);
  const [scrollTick, setScrollTick] = useState(0);
  const abortRef = useRef(null);
  const streamSeq = useRef(0);
  const openSeq = useRef(0);
  const jumpToEndAfterLoad = useRef(false);
  const scrollRef = useRef(null);
  const bottomRef = useRef(null);
  const inputRef = useRef(null);

  // Load the list of past chats once
  useEffect(() => {
    supabase
      .from("conversations")
      .select("id, title, updated_at")
      .order("updated_at", { ascending: false })
      .limit(200)
      .then(({ data, error }) => {
        if (error) setDbWarning("Couldn't load your chats: " + error.message);
        else setConversations(data);
      });
  }, []);

  // After you send a message, put it at the top of the screen (once)
  useEffect(() => {
    if (scrollTick > 0) {
      document.getElementById("last-user")?.scrollIntoView({ block: "start" });
    }
  }, [scrollTick]);

  // After opening a saved chat, jump to its end (once)
  useEffect(() => {
    if (!loadingChat && jumpToEndAfterLoad.current && messages.length > 0) {
      jumpToEndAfterLoad.current = false;
      bottomRef.current?.scrollIntoView({ block: "end" });
    }
  }, [loadingChat, messages]);

  function onScroll() {
    const el = scrollRef.current;
    if (!el) return;
    setShowJump(el.scrollHeight - el.scrollTop - el.clientHeight > 300);
  }

  function jumpToBottom() {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }

  function changeSettings(patch) {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
      } catch {
        /* storage not available: settings just won't be remembered */
      }
      return next;
    });
  }

  function updateLast(fn) {
    setMessages((prev) => {
      if (prev.length === 0) return prev;
      const copy = [...prev];
      copy[copy.length - 1] = fn(copy[copy.length - 1]);
      return copy;
    });
  }

  function stop() {
    abortRef.current?.abort();
  }

  function newChat() {
    stop();
    streamSeq.current += 1;
    openSeq.current += 1;
    setActiveId(null);
    setMessages([]);
    setError("");
    setDbWarning("");
    setSidebarOpen(false);
  }

  async function openConversation(id) {
    if (id === activeId) {
      setSidebarOpen(false);
      return;
    }
    stop();
    streamSeq.current += 1;
    const seq = ++openSeq.current;
    setError("");
    setDbWarning("");
    setActiveId(id);
    setMessages([]);
    setSidebarOpen(false);
    setLoadingChat(true);
    jumpToEndAfterLoad.current = true;
    const { data, error } = await supabase
      .from("messages")
      .select("role, content, sources, created_at")
      .eq("conversation_id", id)
      .order("created_at", { ascending: true });
    if (seq !== openSeq.current) return; // the user clicked something else meanwhile
    setLoadingChat(false);
    if (error) {
      setDbWarning("Couldn't load this chat: " + error.message);
      return;
    }
    setMessages(
      data.map((m) => ({ role: m.role, content: m.content, sources: m.sources || undefined }))
    );
  }

  async function renameConv(id, title) {
    const clean = title.trim() || "New chat";
    setRenamingId(null);
    setConversations((prev) => prev.map((c) => (c.id === id ? { ...c, title: clean } : c)));
    const { error } = await supabase.from("conversations").update({ title: clean }).eq("id", id);
    if (error) setDbWarning("Couldn't rename: " + error.message);
  }

  async function deleteConv(id) {
    if (!window.confirm("Delete this chat? This can't be undone.")) return;
    const { error } = await supabase.from("conversations").delete().eq("id", id);
    if (error) {
      setDbWarning("Couldn't delete: " + error.message);
      return;
    }
    setConversations((prev) => prev.filter((c) => c.id !== id));
    if (id === activeId) newChat();
  }

  async function deleteAll() {
    if (!window.confirm("Delete ALL your chats? This can't be undone.")) return;
    const { error } = await supabase.from("conversations").delete().eq("user_id", user.id);
    if (error) {
      setDbWarning("Couldn't delete: " + error.message);
      return;
    }
    setConversations([]);
    newChat();
    setSettingsOpen(false);
  }

  async function send(overrideText, baseMessages, opts = {}) {
    const text = (overrideText ?? input).trim();
    if (!text || loading) return;

    setError("");
    setDbWarning("");
    const base = baseMessages ?? messages;
    const history = [...base, { role: "user", content: text }];
    const mySeq = ++streamSeq.current;
    setMessages([...history, { role: "assistant", content: "", status: "Thinking…" }]);
    setScrollTick((n) => n + 1);
    if (overrideText === undefined) setInput("");
    if (inputRef.current) inputRef.current.style.height = "auto";
    setLoading(true);

    // 1) Make sure this chat exists in the database and save the user's message
    let convId = activeId;
    try {
      if (!convId) {
        const { data, error } = await supabase
          .from("conversations")
          .insert({ user_id: user.id, title: makeTitle(text) })
          .select("id, title, updated_at")
          .single();
        if (error) throw error;
        convId = data.id;
        setActiveId(convId);
        setConversations((prev) => [data, ...prev]);
      }
      if (!opts.skipUserSave) {
        const { error } = await supabase
          .from("messages")
          .insert({ conversation_id: convId, role: "user", content: text });
        if (error) throw error;
      }
    } catch (e) {
      setDbWarning("Couldn't save this chat: " + (e.message || "unknown error"));
    }

    // 2) Stream the answer. Words are collected and shown about 15 times a second.
    let acc = "";
    let srcs = null;
    let finished = false;
    let timer = null;
    const live = () => mySeq === streamSeq.current;
    const flush = () => {
      timer = null;
      if (live() && acc) updateLast((m) => ({ ...m, status: "", content: acc }));
    };
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      finished = await streamChat({
        messages: history.map(({ role, content }) => ({ role, content })),
        web: webOn || settings.searchAlways,
        style: settings.style,
        instructions: settings.instructions,
        token: session.access_token,
        onToken: (t) => {
          acc += t;
          if (!timer) timer = setTimeout(flush, 60);
        },
        onStatus: (s) => {
          if (live()) updateLast((m) => (m.content ? m : { ...m, status: s }));
        },
        onSources: (s) => {
          srcs = s;
          if (live()) updateLast((m) => ({ ...m, sources: s }));
        },
        signal: controller.signal,
      });
      if (!finished && live()) setError("The response was cut off.");
    } catch (e) {
      if (e.name !== "AbortError" && live()) setError(e.message);
    } finally {
      if (timer) clearTimeout(timer);
      flush();
      setLoading(false);
      if (live()) {
        setMessages((prev) =>
          prev.length && prev[prev.length - 1].role === "assistant" &&
          prev[prev.length - 1].content === ""
            ? prev.slice(0, -1)
            : prev
        );
      }
    }
    const wasStopped = controller.signal.aborted;

    // 3) Save the answer (only if it finished, or you pressed Stop yourself)
    if (convId && acc.trim() && (finished || wasStopped)) {
      try {
        const { error } = await supabase
          .from("messages")
          .insert({ conversation_id: convId, role: "assistant", content: acc, sources: srcs });
        if (error) throw error;
        const now = new Date().toISOString();
        await supabase.from("conversations").update({ updated_at: now }).eq("id", convId);
        setConversations((prev) => {
          const cur = prev.find((c) => c.id === convId);
          if (!cur) return prev;
          return [{ ...cur, updated_at: now }, ...prev.filter((c) => c.id !== convId)];
        });
      } catch (e) {
        setDbWarning("Couldn't save the answer: " + (e.message || "unknown error"));
      }
    }
  }

  function retry() {
    const idx = messages.map((m) => m.role).lastIndexOf("user");
    if (idx < 0) return;
    const text = messages[idx].content;
    const base = messages.slice(0, idx);
    setMessages(base);
    send(text, base, { skipUserSave: true });
  }

  function onKeyDown(e) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  }

  const needle = search.trim().toLowerCase();
  const visible = conversations.filter((c) => c.title.toLowerCase().includes(needle));
  const groups = GROUP_ORDER.map((label) => [
    label,
    visible.filter((c) => groupLabel(c.updated_at) === label),
  ]).filter(([, items]) => items.length > 0);
  const activeTitle = conversations.find((c) => c.id === activeId)?.title;
  const lastUserIdx = messages.map((m) => m.role).lastIndexOf("user");

  return (
    <div className="layout">
      <aside className={`sidebar ${sidebarOpen ? "open" : ""}`}>
        <div className="sidebar-top">
          <button className="newchat" onClick={newChat}>+ New chat</button>
          <input
            className="searchbox"
            placeholder="Search chats"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <div className="navitems">
            <div className="navitem">Library <small>soon</small></div>
            <div className="navitem">Images <small>soon</small></div>
            <div className="navitem">Projects <small>soon</small></div>
          </div>
        </div>

        <div className="chatlist">
          {groups.map(([label, items]) => (
            <div key={label}>
              <div className="grouplabel">{label}</div>
              {items.map((c) => (
                <div key={c.id} className={`chatitem ${c.id === activeId ? "active" : ""}`}>
                  {renamingId === c.id ? (
                    <input
                      autoFocus
                      value={renameText}
                      onChange={(e) => setRenameText(e.target.value)}
                      onBlur={() => renameConv(c.id, renameText)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") renameConv(c.id, renameText);
                        if (e.key === "Escape") setRenamingId(null);
                      }}
                    />
                  ) : (
                    <>
                      <button className="chattitle" onClick={() => openConversation(c.id)}>
                        {c.title}
                      </button>
                      <button
                        className="iconbtn"
                        title="Rename"
                        onClick={() => {
                          setRenamingId(c.id);
                          setRenameText(c.title);
                        }}
                      >
                        ✎
                      </button>
                      <button className="iconbtn" title="Delete" onClick={() => deleteConv(c.id)}>
                        ✕
                      </button>
                    </>
                  )}
                </div>
              ))}
            </div>
          ))}
          {conversations.length === 0 && <div className="grouplabel">No chats yet</div>}
          {conversations.length > 0 && groups.length === 0 && (
            <div className="grouplabel">No matching chats</div>
          )}
        </div>

        <div className="sidebar-bottom">
          <button className="profile" onClick={() => setSettingsOpen(true)} title="Settings">
            <span className="avatar">{initials(name)}</span>
            <span className="pname">{name}</span>
            <span className="gear">⚙</span>
          </button>
        </div>
      </aside>

      {sidebarOpen && <div className="backdrop" onClick={() => setSidebarOpen(false)} />}

      <div className="app">
        <header className="topbar">
          <div className="topleft">
            <button className="ghost menubtn" onClick={() => setSidebarOpen(true)}>Menu</button>
            <h1>{activeTitle || "My AI Chat"}</h1>
          </div>
        </header>

        <main className="messages" ref={scrollRef} onScroll={onScroll}>
          <div className="messages-inner">
            {loadingChat && <div className="status">Loading chat…</div>}
            {!loadingChat && messages.length === 0 && (
              <div className="empty">What can I help with?</div>
            )}

            {messages.map((m, i) => (
              <MessageView
                key={i}
                m={m}
                showSources={settings.showSources}
                isLastUser={i === lastUserIdx}
              />
            ))}

            {dbWarning && <div className="warn">{dbWarning}</div>}
            {error && (
              <div className="error">
                {error}
                {!loading && <button onClick={retry}>Retry</button>}
              </div>
            )}
            <div ref={bottomRef} />
          </div>
        </main>

        {showJump && (
          <button className="jump" onClick={jumpToBottom} title="Jump to the latest">↓</button>
        )}

        <footer className="composer">
          <div className="composer-inner">
            <textarea
              ref={inputRef}
              rows={1}
              value={input}
              placeholder="Message My AI Chat"
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={onKeyDown}
              onInput={(e) => {
                e.target.style.height = "auto";
                e.target.style.height = e.target.scrollHeight + "px";
              }}
            />
            <button
              type="button"
              className={`toggle ${webOn ? "on" : ""}`}
              onClick={() => setWebOn(!webOn)}
              title="Always search the web for this message"
            >
              Web
            </button>
            {loading ? (
              <button onClick={stop}>Stop</button>
            ) : (
              <button onClick={() => send()} disabled={!input.trim()}>Send</button>
            )}
          </div>
        </footer>
      </div>

      {settingsOpen && (
        <SettingsModal
          user={user}
          settings={settings}
          onChange={changeSettings}
          onClose={() => setSettingsOpen(false)}
          onDeleteAll={deleteAll}
          onLogout={() => supabase.auth.signOut()}
        />
      )}
    </div>
  );
}

export default function App() {
  const [session, setSession] = useState(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setReady(true);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((_event, s) => setSession(s));
    return () => sub.subscription.unsubscribe();
  }, []);

  if (!ready) {
    return (
      <div className="login">
        <div className="status">Loading…</div>
      </div>
    );
  }
  return session ? <ChatApp session={session} /> : <Login />;
}