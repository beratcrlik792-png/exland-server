const API_BASE = "https://exland-server-production.up.railway.app";
const SERVER_URL = API_BASE + "/ws";

let token = localStorage.getItem("exland_token");
let socket = null;
let currentUser = null;
let localStream = null;
let muted = false;
let speakerMuted = false;
let connecting = false;
let catalog = null;

const peers = new Map();
const remoteAudios = new Map();
const connectedPlayers = new Map();

// EXLAND Competitive rütbeleri ve sunucudan gelen EC ilerlemesi.
const EXLAND_RANKS = [
  { name: "Bronz", min: 0, color: "#b8794d", icon: "https://www.svgrepo.com/show/547701/award.svg" },
  { name: "Gümüş", min: 100, color: "#c5d0dc", icon: "https://www.svgrepo.com/show/547698/award-and-badge.svg" },
  { name: "Altın", min: 250, color: "#f3c64e", icon: "https://www.svgrepo.com/show/547701/award.svg" },
  { name: "Platin", min: 500, color: "#75d6d0", icon: "https://www.svgrepo.com/show/547698/award-and-badge.svg" },
  { name: "Elmas", min: 850, color: "#70bfff", icon: "https://www.svgrepo.com/show/547701/award.svg" },
  { name: "Usta", min: 1300, color: "#ad8cff", icon: "https://www.svgrepo.com/show/547698/award-and-badge.svg" },
  { name: "Efsane", min: 1900, color: "#ff9d58", icon: "https://www.svgrepo.com/show/547701/award.svg" }
];

let competitiveData = { ec: 0, rank: { name: "Bronz", min: 0, next: EXLAND_RANKS[1] } };

function renderRanks() {
  const grid = $("#rankGrid");
  if (!grid) return;
  grid.replaceChildren();

  EXLAND_RANKS.forEach((rank, index) => {
    const card = document.createElement("article");
    card.className = "rank-card" + (competitiveData.rank.name === rank.name ? " current" : "");
    card.style.setProperty("--rank-color", rank.color);

    const image = document.createElement("img");
    image.className = "rank-icon";
    image.src = rank.icon;
    image.alt = rank.name + " rütbe arması";
    image.loading = "lazy";
    image.referrerPolicy = "no-referrer";

    const name = document.createElement("strong");
    name.textContent = rank.name;

    const threshold = document.createElement("small");
    threshold.textContent = rank.min.toLocaleString("tr-TR") + " EC";

    const status = document.createElement("small");
    status.textContent = competitiveData.rank.name === rank.name ? "MEVCUT RÜTBE" :
      (competitiveData.ec >= rank.min ? "TAMAMLANDI" : "KİLİTLİ");

    card.append(image, name, threshold, status);
    grid.appendChild(card);
  });

  const current = EXLAND_RANKS.find(rank => rank.name === competitiveData.rank.name) || EXLAND_RANKS[0];
  const label = $("#currentRankLabel");
  if (label) {
    label.textContent = current.name;
    label.style.borderColor = current.color;
    label.style.color = current.color;
  }

  const points = $("#ecPoints");
  if (points) points.textContent = competitiveData.ec.toLocaleString("tr-TR") + " EC";

  const next = competitiveData.rank.next;
  const progress = $("#rankProgress");
  const progressText = $("#rankProgressText");
  if (next) {
    const gained = Math.max(0, competitiveData.ec - current.min);
    const needed = next.min - current.min;
    const percent = Math.max(0, Math.min(100, (gained / needed) * 100));
    if (progress) progress.style.width = percent + "%";
    if (progressText) progressText.textContent =
      (next.min - competitiveData.ec).toLocaleString("tr-TR") + " EC sonra " + next.name;
  } else {
    if (progress) progress.style.width = "100%";
    if (progressText) progressText.textContent = "En yüksek rütbe: Efsane";
  }
}

async function loadCompetitive() {
  if (!token) return;
  try {
    const response = await fetch(API_BASE + "/api/competitive", {
      headers: { Authorization: "Bearer " + token }
    });
    if (!response.ok) throw new Error("EC bilgisi alınamadı.");
    competitiveData = await response.json();
    renderRanks();
  } catch (error) {
    console.warn("EXLAND Competitive:", error);
  }
}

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

function setStatus(message) {
  const el = $("#connection");
  if (el) el.textContent = message;
}

function setAuthStatus(message) {
  const el = $("#authStatus");
  if (el) el.textContent = message;
}

function showPanel(id) {
  ["authPanel", "creator", "lobby", "gamePanel"].forEach(name => {
    const el = $("#" + name);
    if (el) el.hidden = name !== id;
  });
}

function updateMicButton() {
  const button = $("#mic");
  if (!button) return;

  const off = !localStream || muted;
  button.textContent = off ? "MİKROFON KAPALI" : "MİKROFON AÇIK";
  button.classList.toggle("muted", off);
}

function updateSpeakerButton() {
  const button = $("#speaker");
  if (!button) return;

  button.textContent = speakerMuted ? "SES KAPALI" : "SES AÇIK";
  button.classList.toggle("muted", speakerMuted);
}

// AUTH

async function authRequest(endpoint) {
  const username = $("#authUsername")?.value.trim() || "";
  const password = $("#authPassword")?.value || "";

  if (!/^[A-Za-z0-9_]{3,16}$/.test(username)) {
    setAuthStatus("Kullanıcı adı 3-16 karakter olmalı.");
    return;
  }

  if (password.length < 8) {
    setAuthStatus("Şifre en az 8 karakter olmalı.");
    return;
  }

  try {
    setAuthStatus("İşlem yapılıyor...");

    const response = await fetch(API_BASE + "/api/" + endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password })
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error || "İşlem başarısız.");
    }

    token = data.token;
    currentUser = data.user;

    localStorage.setItem("exland_token", token);

    afterLogin();
  } catch (error) {
    setAuthStatus(error.message);
  }
}

$("#login")?.addEventListener("click", () => authRequest("login"));
$("#register")?.addEventListener("click", () => authRequest("register"));

async function checkSession() {
  if (!token) {
    showPanel("authPanel");
    return;
  }

  try {
    const response = await fetch(API_BASE + "/api/me", {
      headers: { Authorization: "Bearer " + token }
    });

    if (!response.ok) throw new Error("Oturum geçersiz.");

    const data = await response.json();
    currentUser = data.user;

    afterLogin();
  } catch {
    localStorage.removeItem("exland_token");
    token = null;
    showPanel("authPanel");
  }
}

function afterLogin() {
  $("#loggedUser").textContent = "Oyuncu: " + currentUser.username;

  try {
    const saved = localStorage.getItem("exland_character");

    if (saved) {
      showPanel("lobby");
    } else {
      showPanel("creator");
    }
  } catch {
    showPanel("creator");
  }
}

$("#logout")?.addEventListener("click", async () => {
  if (token) {
    try {
      await fetch(API_BASE + "/api/logout", {
        method: "POST",
        headers: { Authorization: "Bearer " + token }
      });
    } catch {}
  }

  disconnect();
  localStorage.removeItem("exland_token");
  token = null;
  currentUser = null;
  showPanel("authPanel");
});

// KARAKTER OLUŞTURUCU

async function initCreator() {
  try {
    const response = await fetch("./assets/catalog/cosmetics.json");

    if (!response.ok) throw new Error("Katalog bulunamadı.");

    catalog = await response.json();

    fill("outfits", catalog.outfits, "outfit");
    fill("pants", catalog.pants, "pants");
    fill("headwear", catalog.headwear, "headwear");
    fill("accessories", catalog.accessories, "accessory");

    fillSelect("hair", catalog.hair);
    fillSelect("beard", catalog.beards);

    loadSaved();
  } catch (error) {
    console.warn("Karakter kataloğu:", error);
  }

  document.querySelectorAll(".tab").forEach(button => {
    button.addEventListener("click", () => {
      document.querySelectorAll(".tab, .pane").forEach(el => {
        el.classList.remove("active");
      });

      button.classList.add("active");
      $("#" + button.dataset.tab)?.classList.add("active");
    });
  });
}

function fill(id, items, key) {
  const root = $("#" + id);
  if (!root || !Array.isArray(items)) return;

  root.replaceChildren();

  items.forEach((name, index) => {
    const button = document.createElement("button");
    button.className = "item" + (index === 0 ? " selected" : "");
    button.textContent = name;

    button.addEventListener("click", () => {
      choice[key] = index;

      root.querySelectorAll(".item").forEach((el, i) => {
        el.classList.toggle("selected", i === index);
      });

      saveCharacter();
    });

    root.appendChild(button);
  });
}

function fillSelect(id, items) {
  const select = $("#" + id);
  if (!select || !Array.isArray(items)) return;

  select.replaceChildren();

  items.forEach(value => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = value;
    select.appendChild(option);
  });

  select.addEventListener("change", saveCharacter);
}

function saveCharacter() {
  if (!catalog) return;

  const data = {
    gender: $("#gender")?.value || "male",
    hair: $("#hair")?.value || "",
    beard: $("#beard")?.value || "",
    outfit: catalog.outfits?.[choice.outfit] || "",
    pants: catalog.pants?.[choice.pants] || "",
    headwear: catalog.headwear?.[choice.headwear] || "",
    accessory: catalog.accessories?.[choice.accessory] || ""
  };

  localStorage.setItem("exland_character", JSON.stringify(data));
}

function loadSaved() {
  if (!catalog) return;

  try {
    const data = JSON.parse(localStorage.getItem("exland_character") || "null");
    if (!data) return;

    ["gender", "hair", "beard"].forEach(key => {
      const el = $("#" + key);
      if (el && [...el.options].some(option => option.value === data[key])) {
        el.value = data[key];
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
    console.warn(error);
  }
}

$("#random")?.addEventListener("click", () => {
  if (!catalog) return;

  [
    ["outfit", "outfits"],
    ["pants", "pants"],
    ["headwear", "headwear"],
    ["accessory", "accessories"]
  ].forEach(([key, id]) => {
    const items = catalog[id];
    if (!Array.isArray(items) || !items.length) return;

    choice[key] = Math.floor(Math.random() * items.length);

    $("#" + id)?.querySelectorAll(".item").forEach((button, i) => {
      button.classList.toggle("selected", i === choice[key]);
    });
  });

  ["hair", "beard"].forEach(id => {
    const el = $("#" + id);
    if (el?.options.length) {
      el.selectedIndex = Math.floor(Math.random() * el.options.length);
    }
  });

  saveCharacter();
});

$("#save")?.addEventListener("click", () => {
  saveCharacter();
  showPanel("lobby");
});

// WEBRTC

function sendSignal(to, signal) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;

  socket.send(JSON.stringify({
    type: "webrtc-signal",
    to,
    signal
  }));
}

function attachLocalTracks(pc) {
  if (!localStream) return;

  for (const track of localStream.getTracks()) {
    const alreadyAdded = pc.getSenders().some(sender => sender.track?.id === track.id);
    if (!alreadyAdded) pc.addTrack(track, localStream);
  }
}

function createPeer(id) {
  if (peers.has(id)) return peers.get(id);

  const pc = new RTCPeerConnection(ICE_CONFIG);
  const peer = { pc, candidates: [] };

  peers.set(id, peer);

  if (localStream) {
    attachLocalTracks(pc);
  }

  pc.onicecandidate = event => {
    if (event.candidate) {
      sendSignal(id, { candidate: event.candidate });
    }
  };

  pc.ontrack = event => {
    let audio = remoteAudios.get(id);

    if (!audio) {
      audio = document.createElement("audio");
      audio.autoplay = true;
      audio.playsInline = true;
      audio.muted = speakerMuted;
      document.body.appendChild(audio);
      remoteAudios.set(id, audio);
    }

    audio.srcObject = event.streams[0];
    audio.play().catch(() => {});
  };

  pc.onconnectionstatechange = () => {
    if (["failed", "closed"].includes(pc.connectionState)) {
      removePeer(id);
    }
  };

  return peer;
}

async function startPeer(id) {
  if (!localStream || !currentUser || id === currentUser.id) return;

  const peer = createPeer(id);
  const pc = peer.pc;

  // Sadece ID'si alfabetik olarak küçük olan teklif başlatır.
  if (currentUser.id.localeCompare(id) > 0) return;
  if (pc.signalingState !== "stable") return;

  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    sendSignal(id, { description: pc.localDescription });
  } catch (error) {
    console.error("WebRTC teklif hatası:", error);
  }
}

async function handleSignal(from, signal) {
  if (!from || !signal || from === currentUser?.id) return;

  const peer = createPeer(from);
  const pc = peer.pc;

  try {
    if (signal.description) {
      await pc.setRemoteDescription(signal.description);

      while (peer.candidates.length) {
        await pc.addIceCandidate(peer.candidates.shift());
      }

      if (signal.description.type === "offer") {
        // Teklif, mikrofon açılmadan geldiyse yerel ses izlerini şimdi ekle.
        attachLocalTracks(pc);

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);

        sendSignal(from, { description: pc.localDescription });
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

function removePeer(id) {
  const peer = peers.get(id);

  if (peer) {
    peer.pc.close();
    peers.delete(id);
  }

  const audio = remoteAudios.get(id);

  if (audio) {
    audio.srcObject = null;
    audio.remove();
    remoteAudios.delete(id);
  }
}

async function enableMicrophone() {
  if (localStream) {
    muted = !muted;

    localStream.getAudioTracks().forEach(track => {
      track.enabled = !muted;
    });

    updateMicButton();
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

    for (const id of connectedPlayers.keys()) {
      await startPeer(id);
    }

    updateMicButton();
    setStatus("Mikrofon açıldı.");
  } catch (error) {
    setStatus("Mikrofon izni alınamadı.");
    console.error(error);
  }
}

// SUNUCU MESAJLARI

function handleServerMessage(message) {
  if (message.type === "authenticated") {
    socket.send(JSON.stringify({ type: "join" }));
    return;
  }

  if (message.type === "welcome") {
    connecting = false;

    showPanel("gamePanel");
    setStatus("Sunucuya bağlandın: " + currentUser.username);

    window.ExlandGame?.start(socket);

    for (const player of message.players || []) {
      if (player.id !== currentUser.id) {
        connectedPlayers.set(player.id, player);
        window.ExlandGame?.updateRemotePlayer(
          player.id,
          player.x,
          player.z
        );
        if (localStream) startPeer(player.id);
      }
    }

    return;
  }

  if (message.type === "playerJoined") {
    const player = message.player;

    if (player?.id && player.id !== currentUser.id) {
      connectedPlayers.set(player.id, player);
      window.ExlandGame?.updateRemotePlayer(
        player.id,
        player.x,
        player.z
      );
      if (localStream) startPeer(player.id);
    }

    return;
  }

  if (message.type === "playerMoved") {
    const player = message.player;

    if (player?.id) {
      window.ExlandGame?.updateRemotePlayer(
        player.id,
        player.x,
        player.z
      );
    }

    return;
  }

  if (message.type === "playerLeft") {
    connectedPlayers.delete(message.id);
    removePeer(message.id);
    window.ExlandGame?.removeRemotePlayer(message.id);
    return;
  }

  if (message.type === "webrtc-signal") {
    handleSignal(message.from, message.signal);
    return;
  }

  if (message.type === "error") {
    setStatus(message.message || "Sunucu hatası.");
  }
}

// BAĞLANTI

function connectToServer() {
  if (!token || connecting) return;

  if (socket && socket.readyState <= WebSocket.OPEN) {
    setStatus("Zaten bağlısın.");
    return;
  }

  connecting = true;
  setStatus("Sunucuya bağlanılıyor...");

  const ws = new WebSocket(SERVER_URL);
  socket = ws;

  ws.onopen = () => {
    ws.send(JSON.stringify({
      type: "authenticate",
      token
    }));
  };

  ws.onmessage = event => {
    try {
      handleServerMessage(JSON.parse(event.data));
    } catch (error) {
      console.error("Mesaj okunamadı:", error);
    }
  };

  ws.onerror = () => {
    connecting = false;
    setStatus("Bağlantı hatası.");
  };

  ws.onclose = () => {
    connecting = false;
    socket = null;

    connectedPlayers.clear();

    for (const id of [...peers.keys()]) {
      removePeer(id);
    }

    if (localStream) {
      localStream.getTracks().forEach(track => track.stop());
      localStream = null;
    }

    muted = false;
    updateMicButton();

    setStatus("Sunucu bağlantısı kapandı.");
  };
}

function disconnect() {
  if (socket) socket.close();

  socket = null;
  connecting = false;
}

$("#connect")?.addEventListener("click", connectToServer);\nrenderRanks();

// OYUN DÜĞMELERİ

$("#fire")?.addEventListener("click", () => {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    setStatus("Önce sunucuya bağlan.");
    return;
  }

  socket.send(JSON.stringify({ type: "shoot" }));
});

$("#reload")?.addEventListener("click", () => {
  setStatus("Şarjör sistemi henüz etkin değil.");
});

$("#door")?.addEventListener("click", () => {
  setStatus("Kapı sistemi henüz etkin değil.");
});

$("#mic")?.addEventListener("click", enableMicrophone);

$("#speaker")?.addEventListener("click", () => {
  speakerMuted = !speakerMuted;

  remoteAudios.forEach(audio => {
    audio.muted = speakerMuted;
  });

  updateSpeakerButton();
});

updateMicButton();
updateSpeakerButton();

initCreator();
checkSession();
