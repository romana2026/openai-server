let token = null;
let lastAudio = null;
let speechSpeed = 0.7;  

function repeatLast() {
  if (!lastAudio) return;
  new Audio(lastAudio).play();
}
 
const API_BASE = 'https://openai-server-853z.onrender.com';
const params = new URLSearchParams(window.location.search);

fetch(`${API_BASE}/checka`,
{
 method: 'POST',
 headers: { 'Content-Type': 'application/json' },
 body: JSON.stringify({
  aaa: params.get('aaa'),
  t: params.get('t'),
  s: params.get('s')
 })
})

.then(response => response.json())
.then(data => {
 if (data.success) token = data.token;
 else alert('Scuzati - nu aveti acces...');
})
.catch(error => console.error('Eroare:', error));

let sendButton = window.document.getElementById('sendButton');
let inp = window.document.getElementById('textInput');
let outp = window.document.getElementById('textOutput');

const schoolClass = document.getElementById('schoolClass');

function createInitialPrompt() {
  const selectedClass = schoolClass.value;

  return `
Ești un profesor prietenos de limba română.

Vorbești cu un elev din clasa ${selectedClass}.

Adaptează vocabularul, întrebările și explicațiile
la nivelul unui elev din clasa ${selectedClass}.

Folosește propoziții clare și ușor de înțeles.

Pune întrebări scurte și interesante.

Corectează cu blândețe greșelile elevului.

Încurajează elevul să vorbească în limba română.

Continuă conversația în limba română.
`;
}

let conversation = [
  {
    role: "system",
    content: createInitialPrompt()
  }
];

schoolClass.addEventListener('change', () => {
  conversation = [
    {
      role: "system",
      content: createInitialPrompt()
    }
  ];

  inp.value = '';
  outp.value = '';
  lastAudio = null;
});

let speech2text = new webkitSpeechRecognition();

function correctRomanianText(text) {

  return text
    .normalize('NFC')

    .replace(
      /\b(m|s|l|mi|ți|i|ne|v|le)\s+(am|ai|a|au)\b/giu,
      '$1-$2'
    )

    .replace(/\bnu\s+i\b/giu, 'nu-i')
    .replace(/\bnu\s+s\b/giu, 'nu-s')
    .replace(/\bnu\s+l\b/giu, 'nu-l')
    .replace(/\bnu\s+mă\b/giu, 'nu mă')
    .replace(/\bîntr\s+(o|un)\b/giu, 'într-$1')
    .replace(/\bdintr\s+(o|un)\b/giu, 'dintr-$1')
    .replace(/\bprintr\s+(o|un)\b/giu, 'printr-$1')
    .replace(/\bde\s+a\b/giu, 'de a');

}

const speech = () => {
 speech2text.lang = 'ro-RO';
 speech2text.start();
 sendButton.innerText = 'Vorbiți...';
}

const talk = async (text) => {
  try {
    const res = await axios.post(`${API_BASE}/api/tts`, {
      text: text,
      token: token,
      speed: speechSpeed
    });

    lastAudio = res.data.audio;

    const audio = new Audio(lastAudio);

    audio.addEventListener('loadedmetadata', () => {
      console.log(
        'Audio duration:',
        audio.duration,
        'seconds'
      );
    });

    audio.addEventListener('ended', () => {
      console.log(
        'Audio ended:',
        audio.currentTime,
        'of',
        audio.duration,
        'seconds'
      );
    });

    audio.addEventListener('pause', () => {
      console.log(
        'Audio paused:',
        audio.currentTime,
        'seconds'
      );
    });

    audio.addEventListener('error', () => {
      console.error('Audio error:', audio.error);
    });

    audio.onerror = () => {
      console.error('Audio playback error');

      sendButton.innerText =
        'Doriți să mai spuneți ceva? ' +
        'Apăsați aici - și vorbiți';
    };

    await audio.play();

    audio.onended = () => {
      sendButton.innerText =
        'Doriți să mai spuneți ceva? Apăsați aici - și vorbiți';
    };

  } catch (e) {
    console.error('TTS error:', e);
    sendButton.innerText = 'Eroare TTS';
  }
};

speech2text.onresult = (event) => {                    
 inp.value = correctRomanianText(
              event.results[0][0].transcript
             );
 requestFunc();
}

const requestFunc = () => {
 if (inp.value && token) {
  sendButton.innerText = 'O clipă...';
  let message = { "role": "user", "content": inp.value };
  conversation.push(message);

  axios.post(`${API_BASE}/api/chat`, 
  {
   messages: conversation,
   token: token
  })
   
  .then(response => {
   let aiResponse = response.data.choices[0].message.content;
   outp.value = aiResponse;
   conversation.push({ "role": "assistant", "content": aiResponse });
   talk(aiResponse);
  })
   .catch(error => {
  console.error("Error request:", error);
  sendButton.innerText = 'Eroare server';
  });
 }
}
