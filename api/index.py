import os
import json
from dotenv import load_dotenv
from fastapi import FastAPI
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from openai import AsyncOpenAI

load_dotenv()  # reads your .env file

app = FastAPI()

SYSTEM_PROMPT = (
    "You are a helpful, honest assistant. Use markdown for formatting. "
    "If you are not sure about something, say so."
)

# The AI provider (Google Gemini, free tier). Only these 3 lines change if you switch providers.
client = AsyncOpenAI(
    base_url="https://generativelanguage.googleapis.com/v1beta/openai/",
    api_key=os.environ["GEMINI_API_KEY"],
)
MODEL = "gemini-3.5-flash-lite"


class Message(BaseModel):
    role: str
    content: str


class ChatRequest(BaseModel):
    messages: list[Message]


def sse(data: dict) -> str:
    # One small piece of the answer, sent to the browser
    return f"data: {json.dumps(data)}\n\n"


@app.get("/api/health")
def health():
    return {"ok": True}


@app.post("/api/chat")
async def chat(req: ChatRequest):
    # Keep only user/assistant messages, and only the last 20 (saves tokens)
    history = [m.model_dump() for m in req.messages if m.role in ("user", "assistant")][-20:]

    async def stream():
        try:
            response = await client.chat.completions.create(
                model=MODEL,
                stream=True,
                messages=[{"role": "system", "content": SYSTEM_PROMPT}] + history,
            )
            async for chunk in response:
                if chunk.choices and chunk.choices[0].delta.content:
                    yield sse({"t": chunk.choices[0].delta.content})
            yield sse({"done": True})
        except Exception as e:
            print("ERROR:", e)  # the real error shows only in your terminal
            yield sse({"error": "The AI service had a problem. Please try again."})

    return StreamingResponse(
        stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )