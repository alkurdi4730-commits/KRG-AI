
const HORDE = "https://aihorde.net/api/v2";
const HORDE_KEY = "0000000000";
const BOT_NAME = "KRG-AI";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    try {
      if (url.pathname === "/") {
        return new Response("KRG AI is online.", {
          headers: { "content-type": "text/plain" }
        });
      }

      if (url.pathname === "/setup" && request.method === "GET") {
        return new Response(`
          <!doctype html>
          <html>
          <meta name="viewport" content="width=device-width,initial-scale=1">
          <title>KRG AI Setup</title>
          <body style="font:18px Arial;max-width:420px;margin:50px auto;padding:20px">
            <h2>KRG AI Telegram Setup</h2>
            <form method="POST">
              <input name="password" type="password" placeholder="Setup password" required style="padding:12px;width:95%">
              <button style="padding:12px;margin-top:12px">Connect Telegram</button>
            </form>
          </body></html>
        `, { headers: { "content-type": "text/html" } });
      }

      if (url.pathname === "/setup" && request.method === "POST") {
        const form = await request.formData();

        if (!env.SETUP_SECRET ||
            form.get("password") !== env.SETUP_SECRET) {
          return new Response("Incorrect setup password.", { status: 403 });
        }

        const payload = {
          url: `${url.origin}/telegram`,
          allowed_updates: ["message"],
          drop_pending_updates: true
        };

        if (env.TELEGRAM_WEBHOOK_SECRET) {
          payload.secret_token = env.TELEGRAM_WEBHOOK_SECRET;
        }

        const result = await telegram(env, "setWebhook", payload);
        return new Response(
          result ? "KRG AI Telegram webhook connected successfully!" : "Setup failed."
        );
      }

      if (url.pathname === "/telegram" && request.method === "POST") {
        if (
          env.TELEGRAM_WEBHOOK_SECRET &&
          request.headers.get("X-Telegram-Bot-Api-Secret-Token") !==
            env.TELEGRAM_WEBHOOK_SECRET
        ) {
          return new Response("Unauthorized", { status: 401 });
        }

        const update = await request.json();
        ctx.waitUntil(handleUpdate(update, env, url.origin));
        return new Response("OK");
      }

      if (url.pathname === "/ai-result" && request.method === "POST") {
        return await handleAIResult(request, env, url);
      }

      return new Response("Not found", { status: 404 });

    } catch (error) {
      console.error(error);
      return new Response("Worker error", { status: 500 });
    }
  }
};

// TELEGRAM

async function telegram(env, method, data) {
  if (!env.TELEGRAM_BOT_TOKEN) {
    throw new Error("Missing TELEGRAM_BOT_TOKEN");
  }

  const response = await fetch(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data)
    }
  );

  const result = await response.json();

  if (!response.ok || !result.ok) {
    throw new Error(result.description || "Telegram API error");
  }

  return result.result;
}

async function send(env, chat, text) {
  const chunks = String(text || "I couldn't generate an answer.")
    .match(/[\s\S]{1,3900}/g) || [" "];

  for (const chunk of chunks) {
    await telegram(env, "sendMessage", {
      chat_id: chat,
      text: chunk,
      disable_web_page_preview: true
    });
  }
}

async function handleUpdate(update, env, origin) {
  const message = update.message;
  if (!message?.chat?.id) return;

  const chat = String(message.chat.id);
  const text = (message.text || message.caption || "").trim();
  const command = text.split(/\s+/)[0].toLowerCase().split("@")[0];

  const photo =
    message.photo?.[message.photo.length - 1] ||
    message.reply_to_message?.photo?.slice(-1)[0];

  if (command === "/start" || command === "/help") {
    return send(env, chat,
      "Hey! I'm KRG AI — your personal AI assistant. 🤖\n\n" +
      "Ask me anything in English.\n\n" +
      "COMMANDS\n" +
      "/research topic — Wikipedia research and links\n" +
      "/historyideas — historical video edit ideas\n" +
      "/removebg — remove a photo background\n" +
      "/reset — clear conversation memory\n" +
      "/help — show this menu\n\n" +
      "You can also send a photo with /removebg in its caption."
    );
  }

  if (command === "/reset") {
    if (env.KRG_MEMORY) {
      await env.KRG_MEMORY.delete(`chat:${chat}`);
    }
    return send(env, chat, "Your conversation memory has been cleared.");
  }

  if (command === "/removebg") {
    if (!photo) {
      return send(env, chat,
        "Send a photo with /removebg in its caption, or reply to a photo with /removebg."
      );
    }
    return removeBackground(env, chat, photo.file_id);
  }

  if (photo) {
    return send(env, chat,
      "I received your photo! Reply to it with /removebg to make its background transparent."
    );
  }

  if (!text) return;

  if (command === "/historyideas") {
    return askAI(env, chat, origin,
      "Recommend five real historical events, battles, or wars for video editing. " +
      "For each include date, location, background, why it is visually interesting, " +
      "and reliable source links when possible. Only recommend historical subjects. " +
      "Never recommend music, editing apps, or software."
    );
  }

  if (command === "/research") {
    const topic = text.replace(/^\/research(@\w+)?\s*/i, "").trim();

    if (!topic) {
      return send(env, chat, "Usage: /research your topic");
    }

    const sources = await wikipediaSearch(topic);

    return askAI(env, chat, origin,
      "Research the following topic using these Wikipedia search results. " +
      "Explain important facts and include the source links. " +
      "Be honest that these are Wikipedia results, not a complete internet search. " +
      "Do not invent sources.\n\n" +
      `TOPIC: ${topic}\n\nSOURCES:\n${sources}`
    );
  }

  return askAI(env, chat, origin, text);
}

// AI CHAT

async function askAI(env, chat, origin, question) {
  try {
    if (!env.WEBHOOK_SECRET) {
      return send(env, chat, "Setup error: WEBHOOK_SECRET is missing.");
    }

    const history = await getMemory(env, chat);

    const prompt =
      "You are KRG AI, a friendly, intelligent, capable AI assistant. " +
      "Answer naturally in English. Be clear, useful and accurate. " +
      "Never pretend to have searched the whole internet. " +
      "Never invent facts or source links. " +
      "For historical edit suggestions, recommend only real historical events, wars and battles. " +
      "Do not recommend music, apps or editing software.\n\n" +
      `RECENT CONVERSATION:\n${history}\n\n` +
      `USER: ${question}\n\nASSISTANT:`;

    const nonce = crypto.randomUUID();
    const signature = await hmac(
      `${chat}:${nonce}`,
      env.WEBHOOK_SECRET
    );

    const callback = new URL("/ai-result", origin);
    callback.searchParams.set("chat", chat);
    callback.searchParams.set("nonce", nonce);
    callback.searchParams.set("sig", signature);

    const response = await fetch(`${HORDE}/generate/text/async`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "apikey": HORDE_KEY,
        "Client-Agent": "KRG-AI:1.0:telegram"
      },
      body: JSON.stringify({
        prompt,
        params: {
          max_length: 400,
          max_context_length: 2048,
          temperature: 0.7,
          top_p: 0.9,
          rep_pen: 1.08
        },
        models: [],
        n: 1,
        webhook: callback.toString()
      })
    });

    const data = await response.json();

    if (!response.ok || !data.id) {
      console.error("Horde error:", data);
      return send(env, chat,
        "The free AI service is busy or unavailable. Please try again later."
      );
    }

    await addMemory(env, chat, "user", question);

    return send(env, chat,
      "I'm working on your answer. The free AI queue may take a little while."
    );

  } catch (error) {
    console.error("AI error:", error);
    return send(env, chat, "I couldn't reach the AI service. Please try again later.");
  }
}

// AI CALLBACK

async function handleAIResult(request, env, url) {
  const chat = url.searchParams.get("chat");
  const nonce = url.searchParams.get("nonce");
  const signature = url.searchParams.get("sig");

  if (!chat || !nonce || !signature || !env.WEBHOOK_SECRET) {
    return new Response("Unauthorized", { status: 401 });
  }

  const expected = await hmac(
    `${chat}:${nonce}`,
    env.WEBHOOK_SECRET
  );

  if (!safeEqual(signature, expected)) {
    return new Response("Unauthorized", { status: 401 });
  }

  const data = await request.json();

  const answer =
    data.generations?.[0]?.text ||
    data.text ||
    "The AI finished but returned no text.";

  await addMemory(env, chat, "assistant", answer);
  await send(env, chat, answer);

  return new Response("OK");
}

// WIKIPEDIA RESEARCH

async function wikipediaSearch(topic) {
  try {
    const url = new URL("https://en.wikipedia.org/w/api.php");

    url.search = new URLSearchParams({
      action: "query",
      list: "search",
      srsearch: topic,
      srlimit: "5",
      format: "json"
    });

    const response = await fetch(url);
    if (!response.ok) return "Wikipedia search unavailable.";

    const data = await response.json();
    const results = data.query?.search || [];

    if (!results.length) return "No Wikipedia results found.";

    return results.map(item =>
      `Title: ${item.title}\n` +
      `Summary: ${item.snippet.replace(/<[^>]*>/g, "")}\n` +
      `Source: https://en.wikipedia.org/?curid=${item.pageid}`
    ).join("\n\n");

  } catch (error) {
    console.error("Wikipedia error:", error);
    return "Wikipedia search is temporarily unavailable.";
  }
}

// BACKGROUND REMOVAL

async function removeBackground(env, chat, fileId) {
  try {
    await send(env, chat, "Removing the background... ✂️");

    const fileInfo = await telegram(env, "getFile", {
      file_id: fileId
    });

    const fileUrl =
      `https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${fileInfo.file_path}`;

    const original = await fetch(fileUrl);

    if (!original.ok) {
      throw new Error("Could not download the Telegram photo.");
    }

    const form = new FormData();

    form.append(
      "file",
      await original.blob(),
      "photo"
    );

    form.append("src", "krg-ai");

    const result = await fetch(
      "https://bgninja.com/api/remove",
      {
        method: "POST",
        body: form
      }
    );

    if (!result.ok) {
      const errorText = await result.text();
      throw new Error(
        `Background service error ${result.status}: ${errorText.slice(0, 200)}`
      );
    }

    const png = await result.blob();

    const upload = new FormData();
    upload.append("chat_id", chat);
    upload.append(
      "document",
      png,
      "KRG-AI-transparent.png"
    );

    const sent = await fetch(
      `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendDocument`,
      {
        method: "POST",
        body: upload
      }
    );

    if (!sent.ok) {
      throw new Error("Telegram could not send the processed image.");
    }

  } catch (error) {
    console.error("Background removal error:", error);

    await send(env, chat,
      "I couldn't remove the background this time. " +
      "The image service may be busy, the image may be too large, " +
      "or its daily free limit may have been reached."
    );
  }
}

// CONVERSATION MEMORY

async function getMemory(env, chat) {
  if (!env.KRG_MEMORY) return "Memory is not configured.";

  try {
    const items =
      await env.KRG_MEMORY.get(`chat:${chat}`, "json") || [];

    return items.slice(-10)
      .map(item => `${item.role}: ${item.text}`)
      .join("\n");

  } catch {
    return "";
  }
}

async function addMemory(env, chat, role, text) {
  if (!env.KRG_MEMORY) return;

  try {
    const key = `chat:${chat}`;
    const items = await env.KRG_MEMORY.get(key, "json") || [];

    items.push({
      role,
      text: String(text).slice(0, 2500)
    });

    await env.KRG_MEMORY.put(
      key,
      JSON.stringify(items.slice(-10)),
      { expirationTtl: 60 * 60 * 24 * 30 }
    );

  } catch (error) {
    console.error("Memory error:", error);
  }
}

// SECURITY

async function hmac(value, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(value)
  );

  return [...new Uint8Array(signature)]
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;

  let difference = 0;

  for (let i = 0; i < a.length; i++) {
    difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }

  return difference === 0;
}
