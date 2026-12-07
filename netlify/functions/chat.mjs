const MODEL = "openai/gpt-oss-20b";
const MAX_MESSAGE_CHARS = 6000;
const MAX_HISTORY_MESSAGES = 30;
const MAX_OUTPUT_TOKENS = 1800;
const DAILY_LIMIT = 80;
const MINUTE_LIMIT = 10;
const minuteBuckets = new Map();

const PERSONAS = {
  friendly: "دوستانه و صمیمی صحبت کن؛ گرم، طبیعی و محترمانه باش.",
  formal: "رسمی، دقیق و حرفه‌ای پاسخ بده و از لحن محاوره‌ای پرهیز کن.",
  humorous: "شوخ‌طبع، بانمک و خوش‌انرژی باش؛ اما شوخی را به فهم پاسخ لطمه نزن.",
  genius: "تحلیلی، عمیق، خلاق و دقیق پاسخ بده؛ فرض‌ها را روشن کن و استدلال منظم داشته باش.",
  brief: "تا حد ممکن کوتاه، مستقیم و بدون مقدمه‌چینی پاسخ بده.",
  programmer: "مانند یک مهندس نرم‌افزار ارشد پاسخ بده؛ راه‌حل‌های اجرایی، کد امن، توضیح فنی و مثال ارائه کن."
};

const json = (statusCode, body) => ({
  statusCode,
  headers: {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": process.env.SITE_ORIGIN || "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin"
  },
  body: JSON.stringify(body)
});

async function supabaseFetch(path, token, anonKey, options = {}) {
  const response = await fetch(`${process.env.SUPABASE_URL}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: anonKey,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });
  const raw = await response.text();
  if (!response.ok) throw new Error(`Supabase database error (${response.status}): ${raw.slice(0, 300)}`);
  return raw ? JSON.parse(raw) : null;
}

function checkMinuteLimit(userId) {
  const now = Date.now();
  const bucket = minuteBuckets.get(userId);
  if (!bucket || now - bucket.start >= 60_000) {
    minuteBuckets.set(userId, { start: now, count: 1 });
    return true;
  }
  if (bucket.count >= MINUTE_LIMIT) return false;
  bucket.count += 1;
  return true;
}

export async function handler(event) {
  if (event.httpMethod === "OPTIONS") return json(204, {});
  if (event.httpMethod !== "POST") return json(405, { error: "فقط درخواست POST مجاز است." });

  const groqKey = process.env.GROQ_API_KEY;
  const supabaseUrl = process.env.SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!groqKey || !supabaseUrl || !anonKey || !serviceKey) {
    console.error("Missing required server environment variables.");
    return json(500, { error: "تنظیمات سرور کامل نیست. مدیر سایت باید متغیرهای محیطی را بررسی کند." });
  }

  const authHeader = event.headers.authorization || event.headers.Authorization || "";
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (!token || token.length > 5000) return json(401, { error: "برای استفاده از MOPO AI ابتدا وارد حساب خود شوید." });

  let user;
  try {
    const verify = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: { apikey: anonKey, Authorization: `Bearer ${token}` }
    });
    if (!verify.ok) return json(401, { error: "نشست ورود معتبر نیست؛ دوباره وارد حساب شوید." });
    user = await verify.json();
    if (!user?.id) return json(401, { error: "احراز هویت انجام نشد." });
  } catch {
    return json(503, { error: "ارتباط با سرویس احراز هویت برقرار نشد." });
  }

  if (typeof event.body === "string" && event.body.length > 220000) {
    return json(413, { error: "حجم درخواست بیش از حد مجاز است." });
  }

  let body;
  try { body = JSON.parse(event.body || "{}"); }
  catch { return json(400, { error: "بدنه درخواست JSON معتبر نیست." }); }

  const message = typeof body.message === "string" ? body.message.trim() : "";
  const chatId = typeof body.chatId === "string" ? body.chatId : "";
  const personality = typeof body.personality === "string" ? body.personality : "friendly";
  // The browser may send context, but client-supplied assistant messages are never trusted.
  const suppliedHistory = Array.isArray(body.history) ? body.history.slice(-MAX_HISTORY_MESSAGES) : [];
  if (suppliedHistory.some(m => !m || !["user", "assistant"].includes(m.role) || typeof m.content !== "string" || m.content.length > MAX_MESSAGE_CHARS)) {
    return json(400, { error: "ساختار تاریخچه گفتگو معتبر نیست." });
  }
  if (!message) return json(400, { error: "متن پیام خالی است." });
  if (message.length > MAX_MESSAGE_CHARS) return json(413, { error: `هر پیام حداکثر ${MAX_MESSAGE_CHARS} نویسه می‌تواند داشته باشد.` });
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(chatId)) {
    return json(400, { error: "شناسه گفتگو معتبر نیست." });
  }
  if (!Object.hasOwn(PERSONAS, personality)) return json(400, { error: "شخصیت انتخاب‌شده معتبر نیست." });
  if (!checkMinuteLimit(user.id)) return json(429, { error: "تعداد درخواست‌ها در یک دقیقه بیش از حد مجاز است. کمی بعد دوباره تلاش کنید." });

  try {
    // Verify chat ownership under the caller's JWT and RLS.
    const chats = await supabaseFetch(
      `mopo_ai_chats?id=eq.${encodeURIComponent(chatId)}&user_id=eq.${encodeURIComponent(user.id)}&select=id&limit=1`,
      token, anonKey
    );
    if (!chats?.length) return json(404, { error: "گفتگو پیدا نشد یا به این حساب تعلق ندارد." });

    // Conversation context is read from Supabase, not accepted from browser-supplied assistant messages.
    const rows = await supabaseFetch(
      `mopo_ai_messages?chat_id=eq.${encodeURIComponent(chatId)}&user_id=eq.${encodeURIComponent(user.id)}&select=role,content,created_at&order=created_at.desc&limit=${MAX_HISTORY_MESSAGES}`,
      token, anonKey
    );
    const history = (rows || []).reverse()
      .filter(m => ["user", "assistant"].includes(m.role) && typeof m.content === "string")
      .map(m => ({ role: m.role, content: m.content.slice(0, MAX_MESSAGE_CHARS) }));

    // The just-persisted message must be the final user turn. Reject mismatched chat/message requests.
    if (!history.length || history[history.length - 1].role !== "user" ||
        history[history.length - 1].content !== message) {
      return json(409, { error: "پیام در تاریخچه گفتگو پیدا نشد. صفحه را تازه‌سازی و دوباره تلاش کنید." });
    }

    // Consume a persistent daily quota atomically. This RPC is callable only with service role.
    const quotaResponse = await fetch(`${supabaseUrl}/rest/v1/rpc/mopo_ai_consume_quota`, {
      method: "POST",
      headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ p_user_id: user.id, p_daily_limit: DAILY_LIMIT })
    });
    if (!quotaResponse.ok) {
      console.error("Quota RPC failed:", quotaResponse.status, (await quotaResponse.text()).slice(0, 300));
      return json(503, { error: "سهمیه مصرف در دسترس نیست. مدیر سایت باید schema.sql جدید را در Supabase اجرا کند." });
    }
    const quotaAllowed = await quotaResponse.json();
    if (quotaAllowed !== true) return json(429, { error: `سهمیه روزانه شما (${DAILY_LIMIT} پیام) به پایان رسیده است. فردا دوباره تلاش کنید.` });

    const groqResponse = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${groqKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: "system", content: `تو دستیار هوشمند MOPO AI هستی. همیشه به زبان پیام کاربر پاسخ بده؛ اگر فارسی نوشت، فارسی روان و راست‌به‌چپ بنویس. پاسخ‌ها دقیق، مفید و ایمن باشند. برای کد از بلوک‌های Markdown استفاده کن.\nشخصیت انتخاب‌شده: ${PERSONAS[personality]}` },
          ...history
        ],
        temperature: personality === "humorous" ? 0.85 : 0.65,
        max_tokens: MAX_OUTPUT_TOKENS
      })
    });

    const result = await groqResponse.json().catch(() => ({}));
    if (!groqResponse.ok) {
      console.error("Groq API error:", groqResponse.status, JSON.stringify(result).slice(0, 500));
      const status = groqResponse.status === 429 ? 429 : 502;
      return json(status, { error: groqResponse.status === 429
        ? "ظرفیت یا سهمیه موقت Groq در دسترس نیست. کمی بعد دوباره تلاش کنید."
        : "موتور هوش مصنوعی فعلاً نتوانست پاسخ دهد. لطفاً دوباره تلاش کنید." });
    }
    const answer = result?.choices?.[0]?.message?.content;
    if (typeof answer !== "string" || !answer.trim()) return json(502, { error: "پاسخ معتبری از موتور هوش مصنوعی دریافت نشد." });
    return json(200, { reply: answer.slice(0, 16000), model: MODEL, remainingDaily: null });
  } catch (error) {
    console.error("MOPO chat function error:", error?.message || error);
    return json(500, { error: "در پردازش گفتگو خطایی رخ داد. لطفاً دوباره تلاش کنید." });
  }
                                        }
