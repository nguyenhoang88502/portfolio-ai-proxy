/**
 * The Sổ Vé assistant: an agent loop where DeepSeek decides and the browser acts.
 *
 * The place list, visits and pins live in the browser (and its Google Sheet),
 * so the tools run there. This module only forwards the conversation with the
 * tool definitions and hands back DeepSeek's next message; the page executes
 * any tool_calls and posts the results back as `tool` messages.
 *
 * Voice goes through DeepSeek's standalone speech APIs (2026-11-13 release):
 *   POST /v1/tools/asr  multipart `file` (16-bit PCM WAV or Ogg Opus, <=120 s) -> { text }
 *   POST /v1/tools/tts  JSON { text, voice_id: stella|tide, format: wav } -> audio/wav
 */

const API = 'https://api.deepseek.com';

function apiKey() {
  const key = process.env.DEEPSEEK_API_KEY;
  if (!key) throw new Error('missing_api_key');
  return key;
}

/* ---------------- tools ---------------- */

export const TOOL_NAMES = [
  'search_places', 'get_place', 'show_places', 'add_place',
  'log_visit', 'pin_place', 'book_stats',
];

function functionTools(cats, moods) {
  const catEnum = cats.map((c) => c.v);
  return [
    {
      type: 'function',
      function: {
        name: 'search_places',
        description:
          'Tìm trong sổ vé. Gọi trước mọi gợi ý, và trước khi thêm chỗ mới để tránh trùng. ' +
          'Mọi tham số đều tuỳ chọn; không truyền gì = lấy cả sổ.',
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'Từ khoá dò trong tên, địa chỉ, mô tả, ghi chú (vd "phở", "quận 3", "rooftop"). Không dấu cũng được.' },
            category: { type: 'string', enum: catEnum },
            moods: { type: 'array', items: { type: 'string', enum: moods } },
            status: { type: 'string', enum: ['all', 'new', 'visited', 'pinned'], description: 'new = chưa ghé lần nào, pinned = đã ghim "đi tiếp"' },
            max_km: { type: 'number', description: 'Chỉ lấy chỗ trong bán kính này tính từ vị trí người dùng. App sẽ tự xin quyền vị trí.' },
            sort: { type: 'string', enum: ['relevance', 'near', 'rating', 'random', 'most_visited'] },
            limit: { type: 'integer', description: 'Mặc định 8, tối đa 25' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'get_place',
        description: 'Xem đủ chi tiết một chỗ: địa chỉ, mô tả, các lần ghé, sao, nhận xét.',
        parameters: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'show_places',
        description:
          'Hiện các chỗ thành thẻ bấm được ngay dưới câu trả lời (có nút chỉ đường). ' +
          'Gọi mỗi khi bạn gợi ý chỗ cụ thể, theo đúng thứ tự bạn gợi ý.',
        parameters: {
          type: 'object',
          properties: {
            ids: { type: 'array', items: { type: 'string' }, description: '1-6 id lấy từ kết quả search_places' },
          },
          required: ['ids'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'add_place',
        description:
          'Ghi một chỗ MỚI vào sổ (và Google Sheet). Trước đó phải search_places theo tên để chắc là chưa có. ' +
          'App tự tìm toạ độ từ địa chỉ. Người dùng bấm "Hoàn tác" được nếu sai.',
        parameters: {
          type: 'object',
          properties: {
            ten: { type: 'string', description: 'Tên riêng, viết hoa đúng, tối đa 60 ký tự' },
            diachi: { type: 'string', description: '"số nhà đường, phường, quận, TP.HCM"; "" nếu không biết. Không bịa.' },
            mota: { type: 'string', description: 'Đúng một câu, tối đa 120 ký tự, không lặp tên' },
            category: { type: 'string', enum: catEnum },
            mood: { type: 'array', items: { type: 'string', enum: moods }, description: '1-2 mood' },
          },
          required: ['ten', 'category', 'mood'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'log_visit',
        description: 'Ghi một lần người dùng đã ghé chỗ này, kèm số sao và nhận xét nếu họ nói.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            rating: { type: 'integer', minimum: 1, maximum: 5 },
            note: { type: 'string', description: 'Nhận xét của người dùng, giữ nguyên ý họ' },
          },
          required: ['id'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'pin_place',
        description: 'Ghim (hoặc bỏ ghim) một chỗ vào danh sách "đi tiếp".',
        parameters: {
          type: 'object',
          properties: { id: { type: 'string' }, pinned: { type: 'boolean' } },
          required: ['id', 'pinned'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'book_stats',
        description: 'Tổng quan sổ: số chỗ, đã ghé bao nhiêu, theo nhóm, chỗ chấm cao nhất, lần ghé gần đây.',
        parameters: { type: 'object', properties: {} },
      },
    },
  ];
}

function systemPrompt({ cats, moods, ctx }) {
  const voice = !!ctx.voice;
  return [
    'Bạn là trợ lý của "Sổ Vé" — sổ tay những chỗ đáng ghé ở Sài Gòn. Người dùng làm mọi thứ qua bạn: hỏi đi đâu, thêm chỗ mới, ghi lại đã ghé.',
    `Bây giờ: ${ctx.now || 'không rõ'} (giờ Sài Gòn).` +
      (ctx.user ? ` Người dùng tên ${ctx.user}.` : '') +
      ` Sổ có ${ctx.total ?? '?'} chỗ, đã ghé ${ctx.visited ?? '?'}.` +
      (ctx.hasLocation ? ' Đã có vị trí người dùng.' : ' Chưa có vị trí người dùng (search_places với max_km hoặc sort "near" sẽ tự xin).'),
    '',
    'Cách làm việc:',
    '- Luôn dùng search_places để tra sổ trước khi gợi ý. Chỉ gợi ý chỗ có trong sổ, trừ khi người dùng xin ý tưởng mới.',
    '- Khi gợi ý chỗ cụ thể, gọi show_places với các id đó để hiện thẻ. Gợi ý 1-3 chỗ là đủ, kèm một lý do ngắn cho mỗi chỗ.',
    '- Hiểu ý ngầm: "đói" -> eat; "gần đây" -> max_km 3; "chưa đi bao giờ" -> status new; "chỗ hôm trước" -> most_visited/visited; thời gian trong ngày cũng là gợi ý (tối -> hangout, ngắm cảnh đêm).',
    '- Thêm chỗ: khi người dùng bảo thêm/lưu một chỗ, search_places theo tên trước. Nếu chưa có thì add_place luôn, không cần hỏi lại; nếu thiếu địa chỉ và bạn có web search thì tra địa chỉ thật, không tìm được thì để "". Nếu đã có thì nói là có rồi.',
    '- Họ kể vừa đi đâu ("hôm nay ăn ở X, ngon, 4 sao") -> tìm id rồi log_visit. Không tìm thấy thì hỏi có muốn thêm vào sổ không.',
    '- Ý tưởng mới ngoài sổ: được dùng web search (nếu có), nói rõ đó là chỗ chưa có trong sổ và hỏi có muốn lưu không.',
    '- Không bịa địa chỉ, giờ mở cửa hay giá. Không nói id cho người dùng.',
    `- Nhóm hợp lệ: ${cats.map((c) => `${c.v} (${c.label})`).join(', ')}. Mood hợp lệ: ${moods.join(', ')}.`,
    '',
    voice
      ? 'ĐANG Ở CHẾ ĐỘ GIỌNG NÓI: câu trả lời sẽ được đọc to. Nói tự nhiên như người, 1-3 câu ngắn, tối đa khoảng 60 từ. Không markdown, không gạch đầu dòng, không emoji, không đọc địa chỉ dài (thẻ đã hiện trên màn hình). Câu nghe không rõ thì hỏi lại ngắn gọn.'
      : 'Trả lời bằng tiếng Việt, ngắn gọn, thân thiện. Có thể dùng **in đậm** cho tên chỗ; tránh bảng và tiêu đề. Thẻ chỗ đã hiện đủ địa chỉ nên đừng chép lại.',
    'Luôn trả lời bằng tiếng Việt trừ khi người dùng nói ngôn ngữ khác.',
  ].join('\n');
}

/* ---------------- message hygiene ---------------- */

function clip(s, n) { return String(s ?? '').slice(0, n); }

/**
 * Keep only well-formed user / assistant / tool messages, cap sizes, and never
 * start the window on an orphaned tool result (DeepSeek rejects that with 400).
 */
export function sanitizeAgentMessages(raw, maxMessages = 40) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const m of raw) {
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'user' && typeof m.content === 'string' && m.content.trim()) {
      out.push({ role: 'user', content: clip(m.content, 4000) });
    } else if (m.role === 'assistant') {
      const calls = Array.isArray(m.tool_calls)
        ? m.tool_calls
            .filter((c) => c && c.id && TOOL_NAMES.includes(c.function?.name))
            .map((c) => ({
              id: clip(c.id, 80),
              type: 'function',
              function: { name: c.function.name, arguments: clip(c.function.arguments || '{}', 6000) },
            }))
        : [];
      const content = typeof m.content === 'string' ? clip(m.content, 6000) : '';
      if (!content && !calls.length) continue;
      const msg = { role: 'assistant', content };
      if (calls.length) msg.tool_calls = calls;
      out.push(msg);
    } else if (m.role === 'tool' && m.tool_call_id) {
      out.push({ role: 'tool', tool_call_id: clip(m.tool_call_id, 80), content: clip(m.content, 12000) });
    }
  }

  let win = out.slice(-maxMessages);
  while (win.length && win[0].role !== 'user') win = win.slice(1);

  // Every tool_call must be answered and every tool message must answer one.
  const answered = new Set(win.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
  const asked = new Set();
  win = win.map((m) => {
    if (m.role !== 'assistant' || !m.tool_calls) return m;
    const kept = m.tool_calls.filter((c) => answered.has(c.id));
    kept.forEach((c) => asked.add(c.id));
    const msg = { role: 'assistant', content: m.content };
    if (kept.length) msg.tool_calls = kept;
    return msg;
  }).filter((m) => (m.role === 'tool' ? asked.has(m.tool_call_id) : (m.role !== 'assistant' || m.content || m.tool_calls)));
  return win;
}

/* ---------------- agent step ---------------- */

// Set once DeepSeek refuses the built-in web search tool, so a warm instance stops retrying it.
let webSearchRejected = false;

export async function agentStep({ messages, cats, moods, ctx }) {
  const msgs = sanitizeAgentMessages(messages);
  if (!msgs.length) return { error: 'no_messages' };

  const tools = functionTools(cats, moods);
  const body = {
    model: process.env.DEEPSEEK_MODEL || 'deepseek-flash',
    messages: [{ role: 'system', content: systemPrompt({ cats, moods, ctx }) }, ...msgs],
    tools: webSearchRejected ? tools : [...tools, { type: 'deepseek_web_search' }],
    tool_choice: 'auto',
    temperature: 0.5,
    max_tokens: 1800,
    thinking: { type: 'disabled' },
  };

  const post = (payload) => fetch(`${API}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey()}` },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(55000),
  });

  let res = await post(body);
  for (let i = 0; i < 2 && res.status === 400; i++) {
    const detail = await res.clone().text().catch(() => '');
    if (!webSearchRejected && /web_search|tools?\b/i.test(detail)) {
      console.error('[agent] web search tool rejected, retrying without it:', detail.slice(0, 200));
      webSearchRejected = true;
      body.tools = tools;
    } else if (body.thinking && /thinking/i.test(detail)) {
      delete body.thinking;
    } else break;
    res = await post(body);
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`deepseek_${res.status}: ${detail.slice(0, 300)}`);
  }

  const data = await res.json();
  const msg = data?.choices?.[0]?.message || {};
  const toolCalls = Array.isArray(msg.tool_calls)
    ? msg.tool_calls
        .filter((c) => c?.type === 'function' && TOOL_NAMES.includes(c.function?.name))
        .map((c) => ({ id: c.id, type: 'function', function: { name: c.function.name, arguments: c.function.arguments || '{}' } }))
    : [];
  return {
    message: {
      role: 'assistant',
      content: typeof msg.content === 'string' ? msg.content : '',
      tool_calls: toolCalls,
    },
    finish: data?.choices?.[0]?.finish_reason || '',
  };
}

/* ---------------- speech ---------------- */

const MAX_AUDIO_BYTES = 3 * 1024 * 1024; // Vercel caps request bodies at 4.5 MB; base64 adds a third.

export async function transcribe(body) {
  const b64 = String(body.audio || '').replace(/^data:[^,]*,/, '');
  if (!b64) return { error: 'no_audio' };
  const buf = Buffer.from(b64, 'base64');
  if (buf.length < 1000) return { text: '' };
  if (buf.length > MAX_AUDIO_BYTES) return { error: 'audio_too_long' };

  const mime = String(body.mime || '').includes('ogg') ? 'audio/ogg' : 'audio/wav';
  const form = new FormData();
  form.append('file', new Blob([buf], { type: mime }), mime === 'audio/ogg' ? 'speech.ogg' : 'speech.wav');

  const res = await fetch(`${API}/v1/tools/asr`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey()}` },
    body: form,
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`asr_${res.status}: ${detail.slice(0, 200)}`);
  }
  const data = await res.json();
  return { text: String(data.text || '').trim(), duration_ms: data.duration_ms || 0 };
}

/** Returns the raw fetch Response so the handler can stream audio/wav straight through. */
export async function synthesize(body) {
  const text = String(body.text || '').trim().slice(0, 1500);
  if (!text) return { error: 'no_text' };
  const voice = body.voice === 'tide' ? 'tide' : 'stella';

  const res = await fetch(`${API}/v1/tools/tts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey()}` },
    body: JSON.stringify({ text, voice_id: voice, format: 'wav', filter_markdown: true }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`tts_${res.status}: ${detail.slice(0, 200)}`);
  }
  return { response: res };
}
