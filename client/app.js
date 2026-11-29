
const SERVER_URL = "wss://exland-server-production.up.railway.app";

let catalog = null;
let socket = null;
let localStream = null;
let muted = false;
let speakerMuted = false;
let myName = null;
let connecting = false;

const peers = new Map();
const remoteAudios = new Map();
const connectedPlayers = new Set();

const ICE_CONFIG = {
  iceServers: [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" }
  ]
};

const $ = selector => document.querySelector(selector);

const choice = {
  outfit: 0,
  pants: 0,
  headwear: 0,
  accessory: 0
};

// --------------------------------------------------
// DURUM VE KONTROL DÜĞMELERİ
// --------------------------------------------------

function setStatus(message) {
  const element = $("#connection");
  if (element) element.textContent = message;
}

function updateMicButton() {
  const button = $("#mic");
  if (!button) return;

  const isOff = !localStream || muted;

  button.textContent = isOff ? "🎙️ MİKROFON KAPALI" : "🎙️ MİKROFON AÇIK";
  button.classList.toggle("muted", isOff);
  button.setAttribute("aria-label", isOff ? "Mikrofon kapalı" : "Mikrofon açık");
}

function updateSpeakerButton() {
  const button = $("#speaker");
  if (!button) return;

  button.textContent = speakerMuted ? "🔇 SES KAPALI" : "🔊 SES AÇIK";
  button.classList.toggle("muted", speakerMuted);
  button.setAttribute("aria-label", speakerMuted ? "Hoparlör kapalı" : "Hoparlör açık");
}

// --------------------------------------------------
// KARAKTER OLUŞTURUCU
// --------------------------------------------------

async function init() {
  updateMicButton();
  updateSpeakerButton();

  try {
    const response = await fetch("/assets/catalog/cosmetics.json");

    if (!response.ok) {
      throw new Error("Katalog yüklenemedi: " + response.status);
    }

    catalog = await response.json();

    fill("outfits", catalog.outfits, "outfit");
    fill("pants", catalog.pants, "pants");
    fill("headwear", catalog.headwear, "headwear");
    fill("accessories", catalog.accessories, "accessory");

    fillSelect("hair", catalog.hair);
    fillSelect("beard", catalog.beards);

    document.querySelectorAll(".tab").forEach(button => {
      button.addEventListener("click", () => {
        document.querySelectorAll(".tab, .pane").forEach(element => {
          element.classList.remove("active");
        });

        button.classList.add("active");

        const pane = $("#" + button.dataset.tab);
        if (pane) pane.classList.add("active");
      });
    });

    loadSaved();
  } catch (error) {
    console.error("Karakter sistemi:", error);
    setStatus("Karakter kataloğu yüklenemedi.");
  }
}

function fill(id, items, key) {
  const root = $("#" + id);
  if (!root || !Array.isArray(items)) return;

  root.innerHTML = "";

  items.forEach((name, index) => {
    const button = document.createElement("button");
    button.className = "item" + (index === 0 ? " selected" : "");
    button.textContent = name;

    const small = document.createElement("small");
    small.textContent = "ÜCRETSİZ";
    button.appendChild(small);

    button.addEventListener("click", () => {
      choice[key] = index;

      root.querySelectorAll(".item").forEach(item => {
        item.classList.remove("selected");
      });

      button.classList.add("selected");
      save();
    });

    root.appendChild(button);
  });
}

function fillSelect(id, items) {
  const select = $("#" + id);
  if (!select || !Array.isArray(items)) return;

  select.innerHTML = "";

  items.forEach(value => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = value;
    select.appendChild(option);
  });

  select.addEventListener("change", save);
}

function save() {
  if (!catalog) return;

  const data = {
    gender: $("#gender")?.value || "",
    hair: $("#hair")?.value || "",
    beard: $("#beard")?.value || "",
    outfit: catalog.outfits?.[choice.outfit] || "",
    pants: catalog.pants?.[choice.pants] || "",
    headwear: catalog.headwear?.[choice.headwear] || "",
    accessory: catalog.accessories?.[choice.accessory] || ""
  };

  try {
    localStorage.setItem("exland_character", JSON.stringify(data));
  } catch (error) {
    console.warn("Karakter kaydedilemedi:", error);
  }
}

function loadSaved() {
  if (!catalog) return;

  try {
    const raw = localStorage.getItem("exland_character");
    if (!raw) return;

    const data = JSON.parse(raw);
    if (!data || typeof data !== "object") return;

    ["gender", "hair", "beard"].forEach(key => {
      const element = $("#" + key);

      if (
        element &&
        [...element.options].some(option => option.value === data[key])
      ) {
        element.value = data[key];
      }
    });

    const groups = [
      ["outfit", "outfits", catalog.outfits],
      ["pants", "pants", catalog.pants],
      ["headwear", "headwear", catalog.headwear],
      ["accessory", "accessories", catalog.accessories]
    ];

    groups.forEach(([key, id, items]) => {
      if (!Array.isArray(items)) return;

      const index = items.indexOf(data[key]);
      if (index < 0) return;

      choice[key] = index;

      $("#" + id)?.querySelectorAll(".item").forEach((button, i) => {
        button.classList.toggle("selected", i === index);
      });
    });
  } catch (error) {
    console.warn("Karakter kaydı okunamadı:", error);
  }
}

$("#random")?.addEventListener("click", () => {
  if (!catalog) return;

  const groups = [
    ["outfit", "outfits"],
    ["pants", "pants"],
    ["headwear", "headwear"],
    ["accessory", "accessories"]
  ];

  groups.forEach(([key, id]) => {
    const items = catalog[id];

    if (!Array.isArray(items) || items.length === 0) return;

    choice[key] = Math.floor(Math.random() * items.length);

    $("#" + id)?.querySelectorAll(".item").forEach((button, index) => {
      button.classList.toggle("selected", index === choice[key]);
    });
  });

  const hair = $("#hair");
  if (hair?.options.length) {
    hair.selectedIndex = Math.floor(Math.random() * hair.options.length);
  }

  const beard = $("#beard");
  if (beard?.options.length) {
    beard.selectedIndex = Math.floor(Math.random() * beard.options.length);
  }

  save();
});

$("#save")?.addEventListener("click", () => {
  save();

  if ($("#creator")) $("#creator").hidden = true;
  if ($("#lobby")) $("#lobby").hidden = false;
});

// --------------------------------------------------
// WEBRTC SES SİSTEMİ
// --------------------------------------------------

function sendSignal(target, signal) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;

  socket.send(JSON.stringify({
    type: "webrtc-signal",
    target,
    signal
  }));
}

function addLocalTracks(peer) {
  if (!localStream) return;

  const pc = peer.pc;

  localStream.getAudioTracks().forEach(track => {
    const exists = pc.getSenders().some(sender => sender.track === track);

    if (!exists) {
      pc.addTrack(track, localStream);
    }
  });
}

function createPeer(remoteName) {
  if (peers.has(remoteName)) {
    return peers.get(remoteName);
  }

  const pc = new RTCPeerConnection(ICE_CONFIG);

  const peer = {
    pc,
    candidates: [],
    makingOffer: false
  };

  peers.set(remoteName, peer);

  addLocalTracks(peer);

  pc.onicecandidate = event => {
    if (event.candidate) {
      sendSignal(remoteName, {
        candidate: event.candidate
      });
    }
  };

  pc.ontrack = event => {
    let audio = remoteAudios.get(remoteName);

    if (!audio) {
      audio = document.createElement("audio");
      audio.autoplay = true;
      audio.playsInline = true;
      audio.className = "remote-voice";
      audio.dataset.player = remoteName;

      document.body.appendChild(audio);
      remoteAudios.set(remoteName, audio);
    }

    audio.srcObject = event.streams[0];
    audio.muted = speakerMuted;

    audio.play().catch(() => {
      setStatus("Diğer oyuncunun sesini açmak için sayfaya dokun.");
    });
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "connected") {
      setStatus("Ses bağlantısı kuruldu: " + remoteName);
    }

    if (
      pc.connectionState === "failed" ||
      pc.connectionState === "closed"
    ) {
      removePeer(remoteName);
    }
  };

  return peer;
}

async function startPeerConnection(remoteName) {
  if (!myName || !remoteName || remoteName === myName) return;

  // İki oyuncudan yalnızca alfabetik olarak önce gelen teklif gönderir.
  if (myName.localeCompare(remoteName) > 0) return;

  const peer = createPeer(remoteName);
  const pc = peer.pc;

  addLocalTracks(peer);

  if (!localStream || pc.signalingState !== "stable") return;
  if (peer.makingOffer) return;

  try {
    peer.makingOffer = true;

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    sendSignal(remoteName, {
      description: pc.localDescription
    });
  } catch (error) {
    console.error("WebRTC teklif hatası:", error);
  } finally {
    peer.makingOffer = false;
  }
}

async function handleSignal(from, signal) {
  if (!from || from === myName || !signal) return;

  const peer = createPeer(from);
  const pc = peer.pc;

  try {
    if (signal.description) {
      const description = signal.description;

      await pc.setRemoteDescription(description);

      while (peer.candidates.length > 0) {
        const candidate = peer.candidates.shift();
        await pc.addIceCandidate(candidate);
      }

      if (description.type === "offer") {
        addLocalTracks(peer);

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);

        sendSignal(from, {
          description: pc.localDescription
        });
      }
    }

    if (signal.candidate) {
      if (pc.remoteDescription) {
        await pc.addIceCandidate(signal.candidate);
      } else {
        peer.candidates.push(signal.candidate);
      }
    }
  } catch (error) {
    console.error("WebRTC sinyal hatası:", error);
  }
}

function removePeer(name) {
  const peer = peers.get(name);

  if (peer) {
    peer.pc.ontrack = null;
    peer.pc.onicecandidate = null;
    peer.pc.close();
    peers.delete(name);
  }

  const audio = remoteAudios.get(name);

  if (audio) {
    audio.pause();
    audio.srcObject = null;
    audio.remove();
    remoteAudios.delete(name);
  }
}

async function enableMicrophone() {
  if (localStream) {
    muted = !muted;

    localStream.getAudioTracks().forEach(track => {
      track.enabled = !muted;
    });

    updateMicButton();
    setStatus(muted ? "Mikrofon kapatıldı." : "Mikrofon açıldı.");
    return;
  }

  if (!navigator.mediaDevices?.getUserMedia) {
    setStatus("Bu tarayıcı mikrofon erişimini desteklemiyor.");
    return;
  }

  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      },
      video: false
    });

    muted = false;

    for (const name of connectedPlayers) {
      const peer = createPeer(name);
      addLocalTracks(peer);
    }

    for (const name of connectedPlayers) {
      await startPeerConnection(name);
    }

    updateMicButton();
    setStatus("Mikrofon açık. Ses bağlantıları kuruluyor...");
  } catch (error) {
    console.error("Mikrofon hatası:", error);

    localStream = null;
    muted = false;

    updateMicButton();
    setStatus("Mikrofon izni alınamadı. HTTPS ve mikrofon iznini kontrol et.");
  }
}

// --------------------------------------------------
// SUNUCU MESAJLARI
// --------------------------------------------------

function handleServerMessage(message) {
  if (!message || !message.type) return;

  if (message.type === "welcome") {
    myName = message.you?.name || null;
    connecting = false;

    setStatus(myName ? "Bağlandı: " + myName : "Sunucuya bağlandı.");
  }

  if (message.type === "error" || message.type === "voice-error") {
    connecting = false;
    setStatus(message.message || "Sunucu hatası.");
  }

  if (message.type === "playerList") {
    const currentNames = new Set();

    for (const player of message.players || []) {
      if (!player?.name || player.name === myName) continue;

      currentNames.add(player.name);
      connectedPlayers.add(player.name);
      createPeer(player.name);
      startPeerConnection(player.name);
    }

    for (const name of [...connectedPlayers]) {
      if (!currentNames.has(name)) {
        connectedPlayers.delete(name);
        removePeer(name);
      }
    }
  }

  if (message.type === "playerJoined") {
    if (message.name && message.name !== myName) {
      connectedPlayers.add(message.name);
      createPeer(message.name);
      startPeerConnection(message.name);
    }
  }

  if (message.type === "playerLeft") {
    connectedPlayers.delete(message.name);
    removePeer(message.name);
  }

  if (message.type === "webrtc-signal") {
    handleSignal(message.from, message.signal);
  }
}

// --------------------------------------------------
// SUNUCU BAĞLANTISI
// --------------------------------------------------

function connectToServer(name) {
  if (connecting) {
    setStatus("Bağlantı zaten deneniyor...");
    return;
  }

  if (
    socket &&
    (
      socket.readyState === WebSocket.OPEN ||
      socket.readyState === WebSocket.CONNECTING
    )
  ) {
    setStatus("Zaten bağlısın veya bağlanıyorsun.");
    return;
  }

  connecting = true;
  myName = null;

  setStatus("Sunucuya bağlanılıyor...");

  const newSocket = new WebSocket(SERVER_URL);
  socket = newSocket;

  newSocket.onopen = () => {
    if (socket !== newSocket) return;

    newSocket.send(JSON.stringify({
      type: "join",
      name
    }));

    window.ExlandGame?.start(newSocket);
  };

  newSocket.onmessage = event => {
    if (socket !== newSocket) return;

    try {
      const message = JSON.parse(event.data);
      handleServerMessage(message);
    } catch (error) {
      console.error("Sunucu mesajı okunamadı:", error);
    }
  };

  newSocket.onerror = () => {
    if (socket !== newSocket) return;

    connecting = false;
    setStatus("Sunucu bağlantı hatası.");
  };

  newSocket.onclose = () => {
    if (socket !== newSocket) return;

    connecting = false;
    socket = null;
    myName = null;

    setStatus("Sunucu bağlantısı kapandı.");

    for (const name of [...peers.keys()]) {
      removePeer(name);
    }

    connectedPlayers.clear();

    if (localStream) {
      localStream.getTracks().forEach(track => track.stop());
      localStream = null;
    }

    muted = false;
    updateMicButton();
  };
}

$("#connect")?.addEventListener("click", () => {
  const name = $("#playerName")?.value.trim() || "";

  if (!/^[a-zA-Z0-9_]{3,16}$/.test(name)) {
    setStatus("Oyuncu adı 3–16 karakter olmalı. Harf, sayı ve _ kullan.");
    return;
  }

  connectToServer(name);
});

// --------------------------------------------------
// OYUN DÜĞMELERİ
// --------------------------------------------------

$("#fire")?.addEventListener("click", () => {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    setStatus("Ateş etmek için önce sunucuya bağlan.");
    return;
  }

  socket.send(JSON.stringify({
    type: "shoot"
  }));
});

$("#reload")?.addEventListener("click", () => {
  setStatus("Şarjör sistemi henüz sunucuya eklenmedi.");
});

// Crouch düğmesinin tıklama olayı game.js tarafından yönetiliyor.
// Burada ikinci bir click listener eklemiyoruz.

$("#door")?.addEventListener("click", () => {
  setStatus("Kapı etkileşimi henüz oyuna eklenmedi.");
});

// --------------------------------------------------
// MİKROFON VE HOPARLÖR
// --------------------------------------------------

$("#mic")?.addEventListener("click", enableMicrophone);

$("#speaker")?.addEventListener("click", () => {
  speakerMuted = !speakerMuted;

  remoteAudios.forEach(audio => {
    audio.muted = speakerMuted;
  });

  updateSpeakerButton();
  setStatus(speakerMuted ? "Diğer oyuncuların sesi kapatıldı." : "Diğer oyuncuların sesi açıldı.");
});

// --------------------------------------------------
// BAŞLAT
// --------------------------------------------------

init();
