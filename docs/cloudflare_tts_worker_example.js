/**
 * docs/cloudflare_tts_worker_example.js
 * Optional Tier-2 Cloud Neural TTS proxy template for Cloudflare Workers.
 * Deploy to Cloudflare Workers, configure secrets (AZURE_SPEECH_KEY, AZURE_SPEECH_REGION),
 * and set CONFIG.tts.cloudEndpoint in core/config.js to this Worker's HTTPS URL.
 *
 * Request JSON:  { "text": "第 1 步，审题与考点定位", "voice": "zh-CN-XiaoxiaoNeural", "rate": 0.95 }
 * Response:      audio/mpeg binary stream with CORS headers
 */

const ALLOWED_ORIGINS = [
  'https://fsnfs1.github.io',
  'http://127.0.0.1',
  'http://localhost',
];

function corsHeaders(origin) {
  const allowOrigin = ALLOWED_ORIGINS.some((prefix) => origin && origin.startsWith(prefix))
    ? origin
    : '*';
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
  };
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const headers = corsHeaders(origin);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers });
    }
    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405, headers });
    }

    let body;
    try {
      body = await request.json();
    } catch (_) {
      return new Response('Invalid JSON', { status: 400, headers });
    }

    const text = String((body && body.text) || '').trim().slice(0, 300);
    if (!text) {
      return new Response('Missing text', { status: 400, headers });
    }

    const voice = String((body && body.voice) || 'zh-CN-XiaoxiaoNeural').replace(/[^a-zA-Z0-9-]/g, '');
    const rateNum = Math.min(1.6, Math.max(0.6, Number(body && body.rate) || 0.95));
    const ratePct = Math.round((rateNum - 1) * 100);
    const rateAttr = (ratePct >= 0 ? '+' : '') + ratePct + '%';

    const region = env.AZURE_SPEECH_REGION || 'eastasia';
    const apiKey = env.AZURE_SPEECH_KEY;
    if (!apiKey) {
      return new Response('AZURE_SPEECH_KEY secret not configured', { status: 500, headers });
    }

    const ssml =
      `<speak version="1.0" xml:lang="zh-CN">` +
      `<voice name="${escapeXml(voice)}">` +
      `<prosody rate="${rateAttr}">${escapeXml(text)}</prosody>` +
      `</voice></speak>`;

    const ttsUrl = `https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`;
    const upstream = await fetch(ttsUrl, {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': apiKey,
        'Content-Type': 'application/ssml+xml',
        'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
        'User-Agent': 'AdaptiveQuizSystemTTS/1.0',
      },
      body: ssml,
    });

    if (!upstream.ok) {
      return new Response('Upstream TTS error: ' + upstream.status, { status: 502, headers });
    }

    return new Response(upstream.body, {
      status: 200,
      headers: {
        ...headers,
        'Content-Type': 'audio/mpeg',
        'Cache-Control': 'public, max-age=86400',
      },
    });
  },
};
