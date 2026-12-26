const express = require('express');
const axios = require('axios');
const cors = require('cors');
const crypto = require('crypto');
const WebSocket = require('ws');
const rateLimit = require('express-rate-limit');
const ttsCache = new Map();                    // key → base64 mp3
const SIGN_SECRET = process.env.SIGN_SECRET || '6202TERCESYM';

const app = express();

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY;

if (!API_KEY) {
  console.error('❌ API_KEY is not set');
}

app.use(cors({
  origin: '*',                                 // при желании ограничим
  methods: ['POST', 'GET']
}));

app.use(express.json({ limit: '50kb' }));

app.set('trust proxy', 1);

app.use('/api/', rateLimit({                  // Rate limit для API 
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false
}));

const allowedMacAddresses = ['D85ED35351D2', '60189512073D', '08606E944B0C'];

const TOKEN_EXPIRY_TIME = 2 * 60 * 60 * 1000;        // 2 часа
const tokens = new Map();

function generateToken() {
  return crypto.randomBytes(32).toString('hex');     // 256-bit
}

function validateToken(token) {

  const data = tokens.get(token);

  if (!data) return false;

  const now = Date.now();

  if (now >= data.expiry) {
    tokens.delete(token);
    return false;
  }
                                           // Продлеваем срок действия токена
  data.expiry = now + TOKEN_EXPIRY_TIME;

  return true;
}

app.get('/health', (_, res) => res.send('ok'));      // Health check

function verifySignedMac(mac, timestamp, signature) {
  if (!mac || !timestamp || !signature) return false;

                                    // timestamp должен быть свежим (±60 сек)
  const now = Math.floor(Date.now() / 1000);
  const ts = parseInt(timestamp, 10);
  if (Math.abs(now - ts) > 60) return false;

  const expected = crypto
    .createHash('sha256')
    .update(mac + timestamp + SIGN_SECRET)
    .digest('hex');

  return crypto.timingSafeEqual(                     // timing-safe compare
    Buffer.from(expected),
    Buffer.from(signature)
  );
}

app.post('/checka', (req, res) => {                  // Получение токена
  const { aaa, t, s } = req.body;

  if (!aaa || typeof aaa !== 'string') {
    return res.status(400).json({ error: 'Invalid request' });
  }

  if (!verifySignedMac(aaa, t, s)) {
    return res.status(403).json({ error: 'Invalid signature' });
  }

  if (!allowedMacAddresses.includes(aaa)) {
    return res.status(403).json({ error: 'Unauthorized' });
  }

  const token = generateToken();

  tokens.set(token, {
    aaa,
    expiry: Date.now() + TOKEN_EXPIRY_TIME
  });

  res.json({
    success: true,
    token,
    expiresIn: TOKEN_EXPIRY_TIME / 1000
  });
});

app.post('/api/chat', async (req, res) => {              // Chat API
  const { messages, token } = req.body;

  if (!token || !Array.isArray(messages)) {
    return res.status(400).json({ error: 'Invalid request' });
  }

  if (!validateToken(token, req)) {
    return res.status(403).json({ error: 'Invalid or expired token' });
  }

  try {
    const response = await axios.post(
      'https://api.openai.com/v1/chat/completions',
      {
        model: 'gpt-5.4-mini',
        messages
      },
      {
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          'Content-Type': 'application/json'
        },
        timeout: 15000
      }
    );

    res.json(response.data);

  } catch (error) {
    console.error('OpenAI error:', error.response?.data || error.message);
    res.status(500).json({ error: 'OpenAI API error' });
  }
});

setInterval(() => {            // Очистка протухших токенов каждые 5 минут
  const now = Date.now();
  for (const [token, data] of tokens.entries()) {
    if (now > data.expiry) {
      tokens.delete(token);
    }
  }
}, 5 * 60 * 1000);

function pcmToWav(pcm) {
  const header = Buffer.alloc(44);

  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24000, 24);
  header.writeUInt32LE(48000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);

  return Buffer.concat([header, pcm]);
}

function prepareSpeechText(text) {
  return text
    .normalize('NFC')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/[\uFE0F\u200D]/g, '')
    .replace(/[*_`#]/g, '')
    .split(/\r?\n/)
    .map(line => {
      line = line.trim();

      if (/^[-•]\s*/.test(line)) {
        line = line.replace(/^[-•]\s*/, '');

        if (!/[.!?;,:]$/.test(line)) {
          line += ';';
        }
      }

      return line;
    })
    .filter(line => line.length > 0)
    .join('\n')
    .trim();
}

function normalizeSpeechText(text) {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[şș]/g, 'ș')
    .replace(/[ţț]/g, 'ț')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function generateRealtimeSpeech(text, speed) {
  return new Promise((resolve, reject) => {

    const ws = new WebSocket(
      'wss://api.openai.com/v1/realtime' +
      '?model=gpt-realtime-2.1-mini',
      {
        headers: {
          Authorization: `Bearer ${API_KEY}`
        }
      }
    );

    const chunks = [];
    let finished = false;
    let spokenText = '';

    function finish(error, result) {
      if (finished) return;

      finished = true;
      clearTimeout(timer);

      ws.close();

      if (error) reject(error);
      else resolve(result);
    }

    const timer = setTimeout(() => {
      finish(new Error('Realtime TTS timeout'));
    }, 60000);

    function send(data) {
      ws.send(JSON.stringify(data));
    }

    ws.on('message', (raw) => {
      try {
        const event = JSON.parse(raw.toString());

        if (event.type === 'session.created') {

          send({
            type: 'session.update',
            session: {
              type: 'realtime',

              output_modalities: ['audio'],

              instructions:
                'You are a professional text-to-speech reader. ' +
                'Read the entire supplied text from beginning to end. ' +
                'Read every sentence, every paragraph and every list item. ' +
                'Never skip any words or sentences. ' +
                'Never stop before reaching the end of the text. ' +
                'Do not summarize, translate or answer. ' +
                'Ignore emojis and formatting symbols only. ' +
                'Preserve the original language. ' +
                'Pronounce every word clearly.',

              audio: {
                input: {
                  turn_detection: null
                },
                output: {
                  format: {
                    type: 'audio/pcm',
                    rate: 24000
                  },
                  voice: 'alloy',
                  speed: speed
                }
              }
            }
          });
        }

        if (event.type === 'session.updated') {

         send({
           type: 'response.create',
           response: {
             conversation: 'none',
             input: [],
             output_modalities: ['audio'],

             instructions:
               'You are a text-to-speech engine, ' +
               'not a conversational assistant. ' +
               'Read aloud exactly the text between ' +
               'BEGIN_TEXT and END_TEXT. ' +
               'Start immediately with the first word. ' +
               'Do not introduce yourself. ' +
               'Do not acknowledge these instructions. ' +
               'Do not add any introductory remarks. ' +
               'Do not answer questions in the text. ' +
               'Do not add any closing remarks. ' +
               'Read every sentence and every paragraph. ' +
               'Read each list item separately. ' +
               'Make a short pause between list items. ' +
               'Never insert conjunctions between list items. ' +
               'Never add words such as "sau", "și", ' +
               '"or" or "and" unless they are present ' +
               'in the supplied text. ' +
               'Do not improve the grammar or style. ' +
               'Read even isolated words and short questions. ' +
               'Do not omit any word, even a single word. ' +
               'Preserve the original language. ' +
               'Use authentic native pronunciation. ' +
               'If the text is Romanian, pronounce it ' +
               'according to standard Romanian phonetic rules. ' +
               'In Romanian, pronounce CE and CI with the ' +
               'sound /tʃ/, never with the sound /k/. ' +
               'If the text is English, use natural ' +
               'native English pronunciation. ' +
               'Do not mix pronunciation rules of different languages. ' +
               'Ignore emojis and formatting symbols. ' +
               'Do not pronounce the delimiters.\n\n' +
               'BEGIN_TEXT\n' +
               text +
               '\nEND_TEXT'
           }
         });
        }

        if (
          event.type === 'response.output_audio.delta'
        ) {
          chunks.push(
            Buffer.from(event.delta, 'base64')
          );
        }

        if (
          event.type === 'response.output_audio_transcript.done'
        ) {
          spokenText += ' ' + (event.transcript || '');
        }

        if (event.type === 'response.done') {

          if (event.response?.status !== 'completed') {

           console.error(
             'TTS response status:',
            event.response?.status
          );

           console.error(
            'TTS status details:',
            JSON.stringify(
              event.response?.status_details
            )
          );

            finish(
              new Error('Incomplete audio response')
            );
            return;
          }

          if (chunks.length === 0) {
            finish(new Error('No audio received'));
            return;
          }

          const original = normalizeSpeechText(text);
          const spoken = normalizeSpeechText(spokenText);

          console.log('TTS original:', text);
          console.log('TTS spoken:', spokenText);

          if (original !== spoken) {

            console.warn('TTS TEXT MISMATCH');
            console.warn('Expected:', original);
            console.warn('Received:', spoken);

            finish(new Error('TTS text mismatch'));
            return;
          }

          console.log('TTS CHECK OK');

          const pcm = Buffer.concat(chunks);
          const wav = pcmToWav(pcm);

          const duration = pcm.length / (24000 * 2);

          console.log('TTS audio chunks:', chunks.length);
          console.log('TTS PCM bytes:', pcm.length);
          console.log('TTS WAV bytes:', wav.length);
          console.log(
            'TTS duration:',
            duration.toFixed(2),
            'seconds'
         );

         finish(null, wav);

        }

        if (event.type === 'error') {
          finish(
            new Error(
              event.error?.message ||
              'Realtime API error'
            )
          );
        }

      } catch (error) {
        finish(error);
      }
    });

    ws.on('error', (error) => {
      finish(error);
    });

    ws.on('close', () => {
      if (!finished) {
        finish(
          new Error('WebSocket closed unexpectedly')
        );
      }
    });
  });
}

async function generateSpeechWithRetry(text, speed) {

  const cleanText = prepareSpeechText(text);

  if (!cleanText) {
    throw new Error('Empty speech text');
  }

  const maxAttempts = 2;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {

    try {

      console.log('TTS attempt:', attempt);

      const wav = await generateRealtimeSpeech(
        cleanText,
        speed
      );

      console.log('TTS SUCCESS');

      return wav;

    } catch (error) {

      console.warn(
        'TTS attempt failed:',
        attempt,
        error.message
      );

      if (attempt === maxAttempts) {
        throw error;
      }

      console.log('TTS RETRY...');
    }
  }
}

async function generateSpeechBySentences(text, speed) {

  const cleanText = prepareSpeechText(text);

  const segmenter = new Intl.Segmenter('ro', {
    granularity: 'sentence'
  });

  const sentences = Array.from(
    segmenter.segment(cleanText),
    item => item.segment.trim()
  ).filter(Boolean);

  if (sentences.length === 0) {
    throw new Error('Empty speech text');
  }

  const pcmParts = [];

  // Пауза между предложениями: 0.15 секунды
  const pause = Buffer.alloc(7200);

  for (let i = 0; i < sentences.length; i++) {

    console.log(
      'TTS sentence:',
      i + 1,
      'of',
      sentences.length
    );

    console.log('Sentence text:', sentences[i]);

    const wav = await generateSpeechWithRetry(
      sentences[i],
      speed
    );

    // Удаляем 44-байтовый заголовок WAV
    const pcm = wav.subarray(44);

    if (i > 0) {
      pcmParts.push(pause);
    }

    pcmParts.push(pcm);
  }

  const completePCM = Buffer.concat(pcmParts);

  console.log(
    'TTS total duration:',
    (completePCM.length / 48000).toFixed(2),
    'seconds'
  );

  return pcmToWav(completePCM);
}

app.post('/api/tts', async (req, res) => {

  const { text, token, speed = 1.0 } = req.body;

  if (!text || typeof text !== 'string') {
    return res.status(400).json({
      error: 'No text'
    });
  }

  if (!validateToken(token)) {
    return res.status(403).json({
      error: 'Invalid or expired token'
    });
  }

  const speechSpeed = Math.max(
    0.25,
    Math.min(1.5, Number(speed) || 1.0)
  );

  const cacheKey = crypto
    .createHash('sha256')
    .update(
      'gpt-realtime-2.1-mini|' +
      text + '|' + speechSpeed
    )
    .digest('hex');

  if (ttsCache.has(cacheKey)) {
    return res.json({
      audio: ttsCache.get(cacheKey),
      cached: true
    });
  }

  try {

    const wav = await generateSpeechBySentences(
      text,
      speechSpeed
    );

    const base64Audio =
      'data:audio/wav;base64,' +
      wav.toString('base64');

    // Ограничиваем размер кэша
    if (ttsCache.size >= 50) {
      const firstKey =
        ttsCache.keys().next().value;

      ttsCache.delete(firstKey);
    }

    ttsCache.set(cacheKey, base64Audio);

    res.json({
      audio: base64Audio,
      cached: false
    });

  } catch (error) {

    console.error(
      'TTS error:',
      error.message
    );

    res.status(500).json({
      error: 'TTS failed'
    });
  }
});

app.listen(PORT, () => {                                 // Start
  console.log(`Server running on port ${PORT}`);
});
