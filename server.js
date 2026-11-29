
import express from "express";
import http from "node:http";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import pg from "pg";
import rateLimit from "express-rate-limit";
import { WebSocketServer, WebSocket } from "ws";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

const PORT = process.env.PORT || 3000;
const DATABASE_URL = process.env.DATABASE_URL;
const SESSION_SECRET = process.env.SESSION_SECRET;

if (!DATABASE_URL || !SESSION_SECRET) {
  throw new Error("DATABASE_URL ve SESSION_SECRET gerekli.");
}

const pool = new pg.Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

app.use(express.json({ limit: "32kb" }));
app.use(rateLimit({ windowMs: 15 * 60 * 1000, limit: 180 }));
app.use(express.static(path.join(__dirname, "client")));

const sockets = new Map();
const players = new Map();
const rooms = new Map();

const makeId = () => crypto.randomUUID();
const validName = name => /^[A-Za-z0-9_]{3,16}$/.test(name);
const hashToken = token => crypto.createHmac("sha256", SESSION_SECRET).update(token).digest("hex");

function send(ws, data) {
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

function roomInfo(room) {
  return {
    code: room.code,
    name: room.name,
    owner: room.owner,
    private: room.private,
    locked: room.locked,
    maxPlayers: room.maxPlayers,
    players: [...room.players.values()].map(p => ({
      id: p.id,
      name: p.name,
      team: p.team,
      x: p.x,
      y: p.y,
      z: p.z
    })),
    playerCount: room.players.size
  };
}

function sendRoom(room, data, except = null) {
  for (const player of room.players.values()) {
    const ws = sockets.get(player.id);
    if (ws && ws !== except) send(ws, data);
  }
}

function publicRooms() {
  return [...rooms.values()]
    .filter(room => !room.private)
    .map(roomInfo);
}

function updateRoom(room) {
  sendRoom(room, {
    type: "roomUpdated",
    room: roomInfo(room)
  });
}

function broadcastRoomList() {
  for (const ws of wss.clients) {
    if (ws.readyState === WebSocket.OPEN && ws.user) {
      send(ws, { type: "roomList", rooms: publicRooms() });
    }
  }
}

function createCode() {
  let code;
  do {
    code = String(Math.floor(100000 + Math.random() * 900000));
  } while (rooms.has(code));
  return code;
}

function leaveRoom(ws) {
  const code = ws.roomCode;
  if (!code) return;

  const room = rooms.get(code);
  if (!room) {
    ws.roomCode = null;
    return;
  }

  const player = room.players.get(ws.user.id);
  room.players.delete(ws.user.id);
  ws.roomCode = null;

  if (room.owner === ws.user.id && room.players.size) {
    room.owner = room.players.keys().next().value;
  }

  if (room.players.size === 0) {
    rooms.delete(code);
  } else {
    sendRoom(room, {
      type: "playerLeft",
      id: ws.user.id,
      name: player?.name
    });
    updateRoom(room);
  }

  broadcastRoomList();
}

function joinRoom(ws, code) {
  const room = rooms.get(String(code || "").trim());

  if (!room) {
    return send(ws, { type: "error", message: "Oda bulunamadı." });
  }

  if (room.locked) {
    return send(ws, { type: "error", message: "Bu oda kilitli." });
  }

  if (room.players.size >= room.maxPlayers) {
    return send(ws, { type: "error", message: "Oda dolu." });
  }

  leaveRoom(ws);

  const player = players.get(ws.user.id) || {
    id: ws.user.id,
    name: ws.user.username,
    x: 0,
    y: 0,
    z: 0
  };

  player.team = room.players.size % 2 === 0 ? "red" : "blue";

  room.players.set(player.id, player);
  players.set(player.id, player);
  ws.roomCode = room.code;

  send(ws, {
    type: "roomJoined",
    room: roomInfo(room),
    playerId: player.id
  });

  sendRoom(room, {
    type: "playerJoined",
    player
  }, ws);

  updateRoom(room);
  broadcastRoomList();
}

async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS exland_accounts (
      id UUID PRIMARY KEY,
      username VARCHAR(16) UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role VARCHAR(16) DEFAULT 'player',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS exland_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id UUID REFERENCES exland_accounts(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL
    );

    CREATE TABLE IF NOT EXISTS exland_bans (
      user_id UUID PRIMARY KEY REFERENCES exland_accounts(id) ON DELETE CASCADE,
      reason TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS exland_competitive_stats (
      user_id UUID PRIMARY KEY REFERENCES exland_accounts(id) ON DELETE CASCADE,
      ec INTEGER NOT NULL DEFAULT 0 CHECK (ec >= 0),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const adminName = process.env.ADMIN_USERNAME;
  const adminPassword = process.env.ADMIN_INITIAL_PASSWORD;

  if (adminName && adminPassword && validName(adminName)) {
    const exists = await pool.query(
      "SELECT id FROM exland_accounts WHERE username=$1",
      [adminName]
    );

    if (!exists.rowCount) {
      await pool.query(
        `INSERT INTO exland_accounts (id, username, password_hash, role)
         VALUES ($1,$2,$3,'admin')`,
        [makeId(), adminName, await bcrypt.hash(adminPassword, 12)]
      );
    }
  }
}

async function getUser(token) {
  if (!token) return null;

  const result = await pool.query(`
    SELECT a.id, a.username, a.role
    FROM exland_sessions s
    JOIN exland_accounts a ON a.id=s.user_id
    WHERE s.token_hash=$1 AND s.expires_at>NOW()
  `, [hashToken(token)]);

  return result.rows[0] || null;
}

function getToken(req) {
  const header = req.headers.authorization || "";
  return header.startsWith("Bearer ") ? header.slice(7) : "";
}

async function auth(req, res, next) {
  try {
    const user = await getUser(getToken(req));
    if (!user) return res.status(401).json({ error: "Oturum geçersiz." });
    req.user = user;
    next();
  } catch (error) {
    next(error);
  }
}

function admin(req, res, next) {
  if (req.user.role !== "admin") {
    return res.status(403).json({ error: "Yönetici yetkisi gerekli." });
  }
  next();
}

app.post("/api/register", async (req, res, next) => {
  try {
    const username = String(req.body.username || "").trim();
    const password = String(req.body.password || "");

    if (!validName(username)) {
      return res.status(400).json({ error: "Kullanıcı adı 3-16 karakter olmalı." });
    }

    if (password.length < 8) {
      return res.status(400).json({ error: "Şifre en az 8 karakter olmalı." });
    }

    const id = makeId();

    await pool.query(
      "INSERT INTO exland_accounts(id,username,password_hash) VALUES($1,$2,$3)",
      [id, username, await bcrypt.hash(password, 12)]
    );

    const token = crypto.randomBytes(32).toString("hex");

    await pool.query(
      "INSERT INTO exland_sessions(token_hash,user_id,expires_at) VALUES($1,$2,NOW()+INTERVAL '30 days')",
      [hashToken(token), id]
    );

    res.status(201).json({
      token,
      user: { id, username, role: "player" }
    });
  } catch (error) {
    if (error.code === "23505") {
      return res.status(409).json({ error: "Bu kullanıcı adı alınmış." });
    }
    next(error);
  }
});

app.post("/api/login", async (req, res, next) => {
  try {
    const username = String(req.body.username || "").trim();
    const password = String(req.body.password || "");

    const result = await pool.query(
      "SELECT * FROM exland_accounts WHERE username=$1",
      [username]
    );

    const account = result.rows[0];

    if (!account || !(await bcrypt.compare(password, account.password_hash))) {
      return res.status(401).json({ error: "Kullanıcı adı veya şifre hatalı." });
    }

    const ban = await pool.query(
      "SELECT reason FROM exland_bans WHERE user_id=$1",
      [account.id]
    );

    if (ban.rowCount) {
      return res.status(403).json({ error: "Hesap yasaklanmış: " + ban.rows[0].reason });
    }

    const token = crypto.randomBytes(32).toString("hex");

    await pool.query(
      "INSERT INTO exland_sessions(token_hash,user_id,expires_at) VALUES($1,$2,NOW()+INTERVAL '30 days')",
      [hashToken(token), account.id]
    );

    res.json({
      token,
      user: {
        id: account.id,
        username: account.username,
        role: account.role
      }
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/me", auth, (req, res) => res.json({ user: req.user }));

const COMPETITIVE_RANKS = [
  { name: "Bronz", min: 0 },
  { name: "Gümüş", min: 100 },
  { name: "Altın", min: 250 },
  { name: "Platin", min: 500 },
  { name: "Elmas", min: 850 },
  { name: "Usta", min: 1300 },
  { name: "Efsane", min: 1900 }
];

function competitiveRank(ec) {
  let rank = COMPETITIVE_RANKS[0];
  for (const tier of COMPETITIVE_RANKS) {
    if (ec >= tier.min) rank = tier;
  }
  const index = COMPETITIVE_RANKS.findIndex(tier => tier.name === rank.name);
  return {
    name: rank.name,
    min: rank.min,
    next: COMPETITIVE_RANKS[index + 1] || null
  };
}

app.get("/api/competitive", auth, async (req, res, next) => {
  try {
    await pool.query(
      "INSERT INTO exland_competitive_stats(user_id) VALUES($1) ON CONFLICT(user_id) DO NOTHING",
      [req.user.id]
    );
    const result = await pool.query(
      "SELECT ec FROM exland_competitive_stats WHERE user_id=$1",
      [req.user.id]
    );
    const ec = result.rows[0].ec;
    res.json({ ec, rank: competitiveRank(ec), ranks: COMPETITIVE_RANKS });
  } catch (error) {
    next(error);
  }
});

// EC ödülü yalnızca yönetici yetkisiyle verilebilir; istemci kendi puanını artıramaz.
app.post("/api/admin/competitive/:id/award", auth, admin, async (req, res, next) => {
  try {
    const amount = Number(req.body.amount);
    if (!Number.isInteger(amount) || amount < 1 || amount > 10000) {
      return res.status(400).json({ error: "EC miktarı 1-10000 arasında tam sayı olmalı." });
    }
    const target = await pool.query("SELECT id FROM exland_accounts WHERE id=$1", [req.params.id]);
    if (!target.rowCount) return res.status(404).json({ error: "Oyuncu bulunamadı." });

    const result = await pool.query(
      `INSERT INTO exland_competitive_stats(user_id,ec)
       VALUES($1,$2)
       ON CONFLICT(user_id) DO UPDATE
       SET ec=exland_competitive_stats.ec + EXCLUDED.ec, updated_at=NOW()
       RETURNING ec`,
      [req.params.id, amount]
    );
    const ec = result.rows[0].ec;
    res.json({ ok: true, ec, rank: competitiveRank(ec) });
  } catch (error) {
    next(error);
  }
});

app.post("/api/logout", auth, async (req, res, next) => {
  try {
    await pool.query(
      "DELETE FROM exland_sessions WHERE token_hash=$1",
      [hashToken(getToken(req))]
    );
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/players", auth, admin, async (req, res, next) => {
  try {
    const result = await pool.query(`
      SELECT a.id,a.username,a.role,a.created_at,
      EXISTS(SELECT 1 FROM exland_bans b WHERE b.user_id=a.id) AS banned
      FROM exland_accounts a ORDER BY a.created_at DESC
    `);
    res.json({ players: result.rows });
  } catch (error) {
    next(error);
  }
});

app.post("/api/admin/ban/:id", auth, admin, async (req, res, next) => {
  try {
    const target = await pool.query(
      "SELECT id,role FROM exland_accounts WHERE id=$1",
      [req.params.id]
    );

    if (!target.rowCount) return res.status(404).json({ error: "Oyuncu bulunamadı." });

    if (target.rows[0].id === req.user.id || target.rows[0].role === "admin") {
      return res.status(400).json({ error: "Bu hesap yasaklanamaz." });
    }

    const reason = String(req.body.reason || "Yönetici kararı").slice(0, 240);

    await pool.query(`
      INSERT INTO exland_bans(user_id,reason) VALUES($1,$2)
      ON CONFLICT(user_id) DO UPDATE SET reason=EXCLUDED.reason
    `, [req.params.id, reason]);

    for (const ws of wss.clients) {
      if (ws.user?.id === req.params.id) {
        send(ws, { type: "error", message: "Hesabınız yasaklandı." });
        ws.close();
      }
    }

    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/admin/ban/:id", auth, admin, async (req, res, next) => {
  try {
    await pool.query("DELETE FROM exland_bans WHERE user_id=$1", [req.params.id]);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

server.on("upgrade", (request, socket, head) => {
  if (request.url !== "/ws") return socket.destroy();
  wss.handleUpgrade(request, socket, head, ws => wss.emit("connection", ws, request));
});

wss.on("connection", ws => {
  ws.user = null;
  ws.roomCode = null;
  ws.lastMove = 0;

  ws.on("message", async raw => {
    try {
      const msg = JSON.parse(raw.toString());

      if (!ws.user) {
        if (msg.type !== "authenticate") return ws.close(4001);

        const user = await getUser(msg.token);
        if (!user) return ws.close(4001);

        const ban = await pool.query(
          "SELECT 1 FROM exland_bans WHERE user_id=$1",
          [user.id]
        );

        if (ban.rowCount) return ws.close(4003);

        ws.user = user;
        sockets.set(user.id, ws);

        send(ws, { type: "authenticated", user });
        return;
      }

      if (msg.type === "join") {
        const name = String(msg.name || ws.user.username).trim();

        if (!validName(name)) {
          return send(ws, { type: "error", message: "Geçersiz oyuncu adı." });
        }

        const player = {
          id: ws.user.id,
          name,
          team: "red",
          x: 0,
          y: 0,
          z: 0
        };

        players.set(player.id, player);

        // İstemci oda seçimi ekranı sunmuyorsa otomatik olarak açık bir odaya katıl.
        let room = [...rooms.values()].find(candidate =>
          !candidate.private &&
          !candidate.locked &&
          candidate.players.size < candidate.maxPlayers
        );

        if (!room) {
          const code = createCode();
          room = {
            code,
            name: "EXLAND Genel Oda",
            owner: ws.user.id,
            private: false,
            locked: false,
            maxPlayers: 16,
            players: new Map()
          };
          rooms.set(code, room);
        }

        joinRoom(ws, room.code);

        const joinedRoom = rooms.get(ws.roomCode);
        send(ws, {
          type: "welcome",
          id: player.id,
          players: joinedRoom
            ? [...joinedRoom.players.values()].filter(p => p.id !== player.id)
            : []
        });
        return;
      }

      if (msg.type === "listRooms") {
        return send(ws, { type: "roomList", rooms: publicRooms() });
      }

      if (msg.type === "createRoom") {
        leaveRoom(ws);

        const code = createCode();
        const room = {
          code,
          name: String(msg.name || "EXLAND Odası").slice(0, 28),
          owner: ws.user.id,
          private: Boolean(msg.private),
          locked: false,
          maxPlayers: Math.max(2, Math.min(16, Number(msg.maxPlayers) || 10)),
          players: new Map()
        };

        rooms.set(code, room);
        joinRoom(ws, code);
        send(ws, { type: "roomCreated", code });
        return;
      }

      if (msg.type === "joinRoom") {
        joinRoom(ws, msg.code);
        return;
      }

      if (msg.type === "leaveRoom") {
        leaveRoom(ws);
        send(ws, { type: "leftRoom" });
        return;
      }

      if (msg.type === "selectTeam") {
        const room = rooms.get(ws.roomCode);
        if (!room) return;

        const team = msg.team === "blue" ? "blue" : "red";
        const player = room.players.get(ws.user.id);
        if (!player) return;

        player.team = team;

        sendRoom(room, {
          type: "teamChanged",
          id: player.id,
          team
        });

        updateRoom(room);
        return;
      }

      if (msg.type === "roomSettings") {
        const room = rooms.get(ws.roomCode);
        if (!room || room.owner !== ws.user.id) return;

        if (typeof msg.locked === "boolean") room.locked = msg.locked;
        if (typeof msg.private === "boolean") room.private = msg.private;

        if (Number.isFinite(msg.maxPlayers)) {
          room.maxPlayers = Math.max(2, Math.min(16, msg.maxPlayers));
        }

        updateRoom(room);
        broadcastRoomList();
        return;
      }

      if (msg.type === "move") {
        const room = rooms.get(ws.roomCode);
        const player = room?.players.get(ws.user.id);
        if (!player) return;

        const now = Date.now();
        if (now - ws.lastMove < 35) return;
        ws.lastMove = now;

        for (const key of ["x", "y", "z"]) {
          if (Number.isFinite(msg[key])) {
            player[key] = Math.max(-10000, Math.min(10000, msg[key]));
          }
        }

        sendRoom(room, { type: "playerMoved", player }, ws);
        return;
      }

      if (msg.type === "shoot") {
        const room = rooms.get(ws.roomCode);
        if (room) sendRoom(room, { type: "playerShot", id: ws.user.id }, ws);
        return;
      }

      if (msg.type === "webrtc-signal") {
        const room = rooms.get(ws.roomCode);
        if (!room) return;

        const targetId = msg.to || msg.target;
        if (!room.players.has(targetId)) return;

        const target = sockets.get(targetId);
        if (target) {
          send(target, {
            type: "webrtc-signal",
            from: ws.user.id,
            signal: msg.signal
          });
        }
      }
    } catch {
      send(ws, { type: "error", message: "Geçersiz mesaj." });
    }
  });

  ws.on("close", () => {
    leaveRoom(ws);

    if (ws.user && sockets.get(ws.user.id) === ws) {
      sockets.delete(ws.user.id);
      players.delete(ws.user.id);
    }
  });
});

app.use((error, req, res, next) => {
  console.error(error);
  res.status(500).json({ error: "Sunucu hatası." });
});

await initializeDatabase();

server.listen(PORT, () => {
  console.log("EXLAND sunucusu çalışıyor:", PORT);
});
