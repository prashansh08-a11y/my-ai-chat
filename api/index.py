import os
import re
import json
from datetime import date

import httpx
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from openai import AsyncOpenAI

load_dotenv()  # reads your .env file

app = FastAPI()

SUPABASE_URL = os.getenv("SUPABASE_URL", "").rstrip("/")
SUPABASE_SECRET_KEY = os.getenv("SUPABASE_SECRET_KEY")
SUPABASE_PUBLISHABLE_KEY = os.getenv("SUPABASE_PUBLISHABLE_KEY")
DAILY_LIMIT = int(os.getenv("DAILY_LIMIT", "30"))
AUTH_READY = bool(SUPABASE_URL and SUPABASE_SECRET_KEY and SUPABASE_PUBLISHABLE_KEY)


def build_providers() -> list[dict]:
    """Each provider is used only if its key exists in .env.
    They are tried in this order, and all speak the same OpenAI-style API."""
    providers = []
    if os.getenv("GEMINI_API_KEY"):
        providers.append({
            "name": "gemini",
            "base_url": "https://generativelanguage.googleapis.com/v1beta/openai/",
            "key": os.environ["GEMINI_API_KEY"],
            "model": os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite"),
        })
    if os.getenv("GITHUB_MODELS_TOKEN"):
        providers.append({
            "name": "github-models",
            "base_url": "https://models.github.ai/inference",
            "key": os.environ["GITHUB_MODELS_TOKEN"],
            "model": os.getenv("GITHUB_MODEL", "openai/gpt-4.1-mini"),
        })
    if os.getenv("OPENROUTER_API_KEY"):
        providers.append({
            "name": "openrouter",
            "base_url": "https://openrouter.ai/api/v1",
            "key": os.environ["OPENROUTER_API_KEY"],
            "model": os.getenv("OPENROUTER_MODEL", "openrouter/free"),
        })
    return providers


PROVIDERS = build_providers()
TAVILY_KEY = os.getenv("TAVILY_API_KEY")
TAVILY_DEPTH = os.getenv("TAVILY_DEPTH", "basic")  # "advanced" = deeper, uses more credits

# Words that suggest the question needs fresh or factual information from the web
SEARCH_HINTS = re.compile(
    r"\b(news|latest|today|tonight|yesterday|tomorrow|this (week|month|year)|"
    r"recent(ly)?|current(ly)?|right now|breaking|score|scores|price|prices|"
    r"weather|who won|released?|launch(ed)?|202[5-9]|"
    r"who is|who was|who's|tell me (about|abt)|what do you know (about|abt)|"
    r"info(rmation)? (about|on|abt)|biography|profile of|founder of|ceo of)\b",
    re.I,
)
NEWS_HINTS = re.compile(
    r"\b(news|latest|today|tonight|yesterday|breaking|this week|recent(ly)?)\b", re.I
)

STYLES = {
    "concise": "Keep answers short and to the point.",
    "balanced": "",
    "detailed": "Give thorough, well-structured answers with explanations and examples.",
}


# ---------- login check and daily limit ----------

async def current_user(authorization: str | None = Header(default=None)) -> dict:
    """Asks Supabase whether the login token sent by the website is real."""
    if not AUTH_READY:
        raise HTTPException(500, "The server is missing its Supabase settings.")
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(401, "Please log in.")
    token = authorization[7:].strip()
    async with httpx.AsyncClient(timeout=10) as http:
        r = await http.get(
            f"{SUPABASE_URL}/auth/v1/user",
            headers={"apikey": SUPABASE_PUBLISHABLE_KEY, "Authorization": f"Bearer {token}"},
        )
    if r.status_code != 200:
        raise HTTPException(401, "Your session expired. Please log in again.")
    return r.json()  # contains "id" and "email"


async def count_request(user_id: str) -> int:
    """Adds 1 to today's counter for this user and returns the new total.
    The secret key goes on the apikey header only."""
    async with httpx.AsyncClient(timeout=10) as http:
        r = await http.post(
            f"{SUPABASE_URL}/rest/v1/rpc/increment_usage",
            headers={"apikey": SUPABASE_SECRET_KEY, "Content-Type": "application/json"},
            json={"p_user": user_id},
        )
    r.raise_for_status()
    return int(r.json())


# ---------- prompt and search ----------

def system_prompt(search_block: str = "", style: str = "balanced", instructions: str = "") -> str:
    base = (
        f"Today's date is {date.today():%A, %d %B %Y}. "
        "Your built-in knowledge has a cutoff well before today, so it can be out of date. "
        "You are a helpful, honest assistant. Use markdown for formatting. "
        "If you are not sure about something, say so."
    )
    extra = STYLES.get(style, "")
    if extra:
        base += " " + extra
    instructions = (instructions or "").strip()[:1000]
    if instructions:
        base += "\n\nThe user's custom instructions (follow them when reasonable):\n" + instructions

    if search_block:
        return (
            base
            + "\n\nThe user's question needs current or factual information. Web search "
            "results are below. Base your answer on them and trust them over your memory. "
            "Do NOT write citation markers such as [1] or [2]; if useful, mention the "
            "publication name in words. If the question is about a person, summarize what the "
            "results say about them. If the results don't clearly refer to that same person, "
            "or don't contain the answer, say so plainly instead of guessing.\n\n"
            + search_block
        )
    return (
        base
        + " You cannot browse the internet in this reply, so for very recent events or "
        "little-known people say your information may be out of date or incomplete."
    )


async def web_search(query: str, news: bool) -> list[dict]:
    if not TAVILY_KEY:
        return []
    payload = {
        "query": query[:400],
        "search_depth": TAVILY_DEPTH if TAVILY_DEPTH in ("basic", "advanced") else "basic",
        "max_results": 6,
        "topic": "news" if news else "general",
    }
    if news:
        payload["time_range"] = "week"
    async with httpx.AsyncClient(timeout=15) as http:
        r = await http.post(
            "https://api.tavily.com/search",
            json=payload,
            headers={"Authorization": f"Bearer {TAVILY_KEY}"},
        )
        r.raise_for_status()
        data = r.json()
    return [
        {
            "title": x.get("title", ""),
            "url": x.get("url", ""),
            "content": (x.get("content") or "")[:800],
        }
        for x in data.get("results", [])
    ]


# ---------- AI providers with fallback ----------

async def stream_answer(messages: list[dict]):
    """Try each provider in order. If one fails before sending any text,
    move on to the next. Yields ("text", piece), then ("done", provider_name)."""
    for p in PROVIDERS:
        started = False
        try:
            client = AsyncOpenAI(
                base_url=p["base_url"], api_key=p["key"], timeout=30, max_retries=0
            )
            response = await client.chat.completions.create(
                model=p["model"], stream=True, messages=messages
            )
            async for chunk in response:
                if chunk.choices and chunk.choices[0].delta.content:
                    started = True
                    yield ("text", chunk.choices[0].delta.content)
            if started:
                yield ("done", p["name"])
                return
            print(f"PROVIDER {p['name']} returned no text, trying the next one")
        except Exception as e:
            print(f"PROVIDER {p['name']} FAILED:", e)
            if started:
                raise  # part of the answer was already sent, so we can't switch
    raise RuntimeError("No AI provider could answer")


class Message(BaseModel):
    role: str
    content: str


class ChatRequest(BaseModel):
    messages: list[Message]
    web: bool = False
    style: str = "balanced"
    instructions: str = ""


def sse(data: dict) -> str:
    return f"data: {json.dumps(data)}\n\n"


@app.get("/api/health")
def health():
    return {
        "ok": True,
        "providers": [p["name"] for p in PROVIDERS],
        "models": {p["name"]: p["model"] for p in PROVIDERS},
        "search": bool(TAVILY_KEY),
        "auth": AUTH_READY,
    }


@app.post("/api/chat")
async def chat(req: ChatRequest, user: dict = Depends(current_user)):
    # Daily limit per user (if counting fails, we let the message through)
    try:
        used = await count_request(user["id"])
    except Exception as e:
        print("USAGE COUNT ERROR:", e)
        used = 0
    if used > DAILY_LIMIT:
        raise HTTPException(
            429, f"You've used your {DAILY_LIMIT} free messages for today. Please come back tomorrow."
        )

    history = [m.model_dump() for m in req.messages if m.role in ("user", "assistant")][-20:]
    last_user = next((m["content"] for m in reversed(history) if m["role"] == "user"), "")
    wants_search = bool(TAVILY_KEY) and (req.web or bool(SEARCH_HINTS.search(last_user)))

    async def stream():
        try:
            if not PROVIDERS:
                raise RuntimeError("No AI provider is configured. Add a key to .env")
            yield sse({"status": "Thinking…"})

            search_block = ""
            if wants_search:
                yield sse({"status": "Searching the web…"})
                results = []
                try:
                    news = bool(NEWS_HINTS.search(last_user))
                    results = await web_search(last_user, news)
                    if not results and news:
                        results = await web_search(last_user, False)
                except Exception as e:
                    print("SEARCH ERROR:", e)
                if results:
                    search_block = "\n\n".join(
                        f"[{i}] {r['title']} ({r['url']})\n{r['content']}"
                        for i, r in enumerate(results, 1)
                    )
                    yield sse({"sources": [{"title": r["title"], "url": r["url"]} for r in results]})

            messages = [
                {"role": "system", "content": system_prompt(search_block, req.style, req.instructions)}
            ] + history
            async for kind, value in stream_answer(messages):
                if kind == "text":
                    yield sse({"t": value})
                else:
                    yield sse({"done": True, "provider": value})
        except Exception as e:
            print("ERROR:", e)
            yield sse({"error": "All AI services are busy right now. Please try again in a few minutes."})

    return StreamingResponse(
        stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )