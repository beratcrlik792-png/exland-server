
"use strict";

const express = require("express");
const http = require("http");
const WebSocket = require("ws");
const path = require("path");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const { Pool } = require("pg");
const rateLimit = require("express-rate-limit");

for (const key of [
  "DATABASE_URL",
  "SESSION_SECRET",
  "ADMIN_USERNAME",
  "ADMIN_INITIAL_PASSWORD"
]) {
  if (!process.env[key]) {
    throw new Error("Eksik Railway değişkeni: " + key);
  }
}

if (process.env.SESSION_SECRET.length < 32) {
  throw new Error("SESSION_SECRET en az 32 karakter olmalı.");
}

const app = express();
const server = http.createServer(app);

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === "disable"
    ? false
    : { rejectUnauthorized: false }
});

const wss = new WebSocket.Server({
  server,
  maxPayload: 16384
});

const players = new Map();

app.disable("x-powered-by");
app.use(express.json({ limit: "16kb" }));
app.use(express.static(path.join(__dirname, "client")));
app.use("/assets", express.static(path.join(__dirname, "assets")));

const hashToken = token =>
  crypto.createHmac("sha256", process.env.SESSION_SECRET)
    .update(token)
    .digest("hex");

const createToken = () =>
  crypto.randomBytes(32).toString("base64url");

const safeUser = account => ({
  id: account.id,
  username: account.username,
  isAdmin: account.is_admin
});

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false
});

const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-7",
  legacyHeaders: false
});

// DATABASE
async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS exland_accounts (
      id BIGSERIAL PRIMARY KEY,
      username VARCHAR(16) NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      is_admin BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS exland_sessions (
      token_hash CHAR(64) PRIMARY KEY,
      account_id BIGINT NOT NULL
        REFERENCES exland_accounts(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS exland_bans (
      account_id BIGINT PRIMARY KEY
        REFERENCES exland_accounts(id) ON DELETE CASCADE,
      reason TEXT NOT NULL DEFAULT 'Yönetici tarafından yasaklandı',
      banned_by BIGINT REFERENCES exland_accounts(id),
      banned_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS exland_audit (
      id BIGSERIAL PRIMARY KEY,
      actor_id BIGINT REFERENCES exland_accounts(id),
      action TEXT NOT NULL,
      target_id BIGINT,
      details JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const username = process.env.ADMIN_USERNAME.trim();

  const result = await pool.query(
    "SELECT id FROM exland_accounts WHERE LOWER(username)=LOWER($1)",
    [username]
  );

  if (result.rowCount === 0) {
    const passwordHash = await bcrypt.hash(
      process.env.ADMIN_INITIAL_PASSWORD,
      12
    );

    await pool.query(
      `INSERT INTO exland_accounts
       (username, password_hash, is_admin)
       VALUES ($1, $2, TRUE)`,
      [username, passwordHash]
    );

    console.log("[EXLAND] İlk yönetici oluşturuldu.");
  } else {
    await pool.query(
      "UPDATE exland_accounts SET is_admin=TRUE WHERE id=$1",
      [result.rows[0].id]
    );
  }

  await pool.query(
    "DELETE FROM exland_sessions WHERE expires_at < NOW()"
  );
}

// SESSION
async function getSession(token) {
  if (
    typeof token !== "string" ||
    token.length < 30 ||
    token.length > 200
  ) {
    return null;
  }

  const result = await pool.query(`
    SELECT a.id, a.username, a.is_admin
    FROM exland_sessions s
    JOIN exland_accounts a ON a.id = s.account_id
    WHERE s.token_hash = $1
      AND s.expires_at > NOW()
  `, [hashToken(token)]);

  return result.rows[0] || null;
}

// AUTH MIDDLEWARE
async function requireAuth(req, res, next) {
  try {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ")
      ? header.slice(7)
      : "";

    const account = await getSession(token);

    if (!account) {
      return res.status(401).json({
        error: "Oturum geçersiz veya süresi dolmuş."
      });
    }

    req.account = account;
    req.token = token;
    next();
  } catch (error) {
    console.error("[AUTH]", error);
    res.status(500).json({
      error: "Oturum kontrolü yapılamadı."
    });
  }
}

function requireAdmin(req, res, next) {
  if (!req.account?.is_admin) {
    return res.status(403).json({
      error: "Bu işlem yalnızca yöneticilere açık."
    });
  }

  next();
}

function audit(actor, action, target, details = {}) {
  pool.query(
    `INSERT INTO exland_audit
     (actor_id, action, target_id, details)
     VALUES ($1, $2, $3, $4)`,
    [actor, action, target || null, details]
  ).catch(console.error);
}

// HELPERS
function send(ws, data) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

function broadcast(data, except = null) {
  for (const client of wss.clients) {
    if (client !== except) send(client, data);
  }
}

function playerList() {
  return [...players.values()].map(player => ({
    name: player.name,
    x: player.x,
    y: player.y,
    z: player.z,
    health: player.health,
    score: player.score,
    isAdmin: player.isAdmin
  }));
}

function disconnectAccount(accountId) {
  for (const [ws, player] of players) {
    if (String(player.accountId) === String(accountId)) {
      send(ws, {
        type: "error",
        message: "Hesabın yönetici tarafından yasaklandı."
      });

      ws.close(4003, "Banned");
    }
  }
}

// PUBLIC ROUTES
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "client", "index.html"));
});

app.get("/status", (req, res) => {
  res.json({
    game: "EXLAND",
    online: true,
    players: players.size
  });
});

// REGISTER
app.post("/api/register", registerLimiter, async (req, res) => {
  try {
    const username = String(req.body.username || "").trim();
    const password = String(req.body.password || "");

    if (!/^[A-Za-z0-9_]{3,16}$/.test(username)) {
      return res.status(400).json({
        error: "Kullanıcı adı 3-16 karakter olmalı."
      });
    }

    if (password.length < 8 || password.length > 72) {
      return res.status(400).json({
        error: "Parola 8-72 karakter olmalı."
      });
    }

    const passwordHash = await bcrypt.hash(password, 12);

    const result = await pool.query(
      `INSERT INTO exland_accounts
       (username, password_hash)
       VALUES ($1, $2)
       RETURNING id, username, is_admin`,
      [username, passwordHash]
    );

    const account = result.rows[0];
    const token = createToken();

    await pool.query(
      `INSERT INTO exland_sessions
       (token_hash, account_id, expires_at)
       VALUES ($1, $2, NOW() + INTERVAL '7 days')`,
      [hashToken(token), account.id]
    );

    audit(account.id, "register", account.id);

    res.status(201).json({
      token,
      user: safeUser(account)
    });
  } catch (error) {
    if (error.code === "23505") {
      return res.status(409).json({
        error: "Bu kullanıcı adı zaten alınmış."
      });
    }

    console.error("[REGISTER]", error);

    res.status(500).json({
      error: "Kayıt oluşturulamadı."
    });
  }
});

// LOGIN
app.post("/api/login", loginLimiter, async (req, res) => {
  try {
    const username = String(req.body.username || "").trim();
    const password = String(req.body.password || "");

    const result = await pool.query(
      "SELECT * FROM exland_accounts WHERE LOWER(username)=LOWER($1)",
      [username]
    );

    const account = result.rows[0];

    if (
      !account ||
      !(await bcrypt.compare(password, account.password_hash))
    ) {
      return res.status(401).json({
        error: "Kullanıcı adı veya parola hatalı."
      });
    }

    const ban = await pool.query(
      "SELECT reason FROM exland_bans WHERE account_id=$1",
      [account.id]
    );

    if (ban.rowCount) {
      return res.status(403).json({
        error: "Hesabın yasaklandı: " + ban.rows[0].reason
      });
    }

    const token = createToken();

    await pool.query(
      `INSERT INTO exland_sessions
       (token_hash, account_id, expires_at)
       VALUES ($1, $2, NOW() + INTERVAL '7 days')`,
      [hashToken(token), account.id]
    );

    audit(account.id, "login", account.id);

    res.json({
      token,
      user: safeUser(account)
    });
  } catch (error) {
    console.error("[LOGIN]", error);

    res.status(500).json({
      error: "Giriş yapılamadı."
    });
  }
});

// CURRENT ACCOUNT
app.get("/api/me", requireAuth, async (req, res) => {
  const ban = await pool.query(
    "SELECT reason FROM exland_bans WHERE account_id=$1",
    [req.account.id]
  );

  if (ban.rowCount) {
    return res.status(403).json({
      error: "Hesabın yasaklandı."
    });
  }

  res.json({
    user: safeUser(req.account)
  });
});

// LOGOUT
app.post("/api/logout", requireAuth, async (req, res) => {
  await pool.query(
    "DELETE FROM exland_sessions WHERE token_hash=$1",
    [hashToken(req.token)]
  );

  audit(req.account.id, "logout", req.account.id);

  res.json({ ok: true });
});

// ADMIN PLAYER LIST
app.get(
  "/api/admin/players",
  requireAuth,
  requireAdmin,
  async (req, res) => {
    const result = await pool.query(`
      SELECT
        a.id,
        a.username,
        a.is_admin,
        (b.account_id IS NOT NULL) AS banned,
        b.reason
      FROM exland_accounts a
      LEFT JOIN exland_bans b ON b.account_id = a.id
      ORDER BY a.created_at DESC
      LIMIT 500
    `);

    const online = new Set(
      [...players.values()].map(p => String(p.accountId))
    );

    res.json({
      players: result.rows.map(player => ({
        ...player,
        online: online.has(String(player.id))
      }))
    });
  }
);

// BAN PLAYER
app.post(
  "/api/admin/ban/:id",
  requireAuth,
  requireAdmin,
  async (req, res) => {
    try {
      const id = String(req.params.id);

      if (!/^\d+$/.test(id)) {
        return res.status(400).json({
          error: "Geçersiz hesap."
        });
      }

      if (String(req.account.id) === id) {
        return res.status(400).json({
          error: "Kendi hesabını yasaklayamazsın."
        });
      }

      const target = await pool.query(
        "SELECT id, is_admin FROM exland_accounts WHERE id=$1",
        [id]
      );

      if (!target.rowCount) {
        return res.status(404).json({
          error: "Oyuncu bulunamadı."
        });
      }

      if (target.rows[0].is_admin) {
        return res.status(403).json({
          error: "Yönetici hesabı yasaklanamaz."
        });
      }

      const reason = String(
        req.body.reason || "Yönetici tarafından yasaklandı"
      ).slice(0, 200);

      await pool.query(
        `INSERT INTO exland_bans
         (account_id, reason, banned_by)
         VALUES ($1, $2, $3)
         ON CONFLICT (account_id)
         DO UPDATE SET
           reason=EXCLUDED.reason,
           banned_by=EXCLUDED.banned_by,
           banned_at=NOW()`,
        [id, reason, req.account.id]
      );

      await pool.query(
        "DELETE FROM exland_sessions WHERE account_id=$1",
        [id]
      );

      audit(req.account.id, "ban", id, { reason });

      disconnectAccount(id);

      res.json({ ok: true });
    } catch (error) {
      console.error("[BAN]", error);

      res.status(500).json({
        error: "Oyuncu yasaklanamadı."
      });
    }
  }
);

// UNBAN PLAYER
app.delete(
  "/api/admin/ban/:id",
  requireAuth,
  requireAdmin,
  async (req, res) => {
    const id = String(req.params.id);

    if (!/^\d+$/.test(id)) {
      return res.status(400).json({
        error: "Geçersiz hesap."
      });
    }

    const result = await pool.query(
      "DELETE FROM exland_bans WHERE account_id=$1 RETURNING account_id",
      [id]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        error: "Hesap zaten yasaklı değil."
      });
    }

    audit(req.account.id, "unban", id);

    res.json({ ok: true });
  }
);

// WEBSOCKET
wss.on("connection", ws => {
  let playerName = null;
  let account = null;
  let authenticated = false;
  let authBusy = false;

  const authTimer = setTimeout(() => {
    if (!authenticated) {
      ws.close(4001, "Authentication required");
    }
  }, 10000);

  ws.on("message", async raw => {
    try {
      const data = JSON.parse(raw.toString());

      // AUTHENTICATION FIRST
      if (!authenticated) {
        if (data.type !== "authenticate" || authBusy) return;

        authBusy = true;

        try {
          account = await getSession(String(data.token || ""));

          if (!account) {
            send(ws, {
              type: "error",
              message: "Oturum doğrulanamadı."
            });

            ws.close(4001, "Invalid session");
            return;
          }

          const ban = await pool.query(
            "SELECT reason FROM exland_bans WHERE account_id=$1",
            [account.id]
          );

          if (ban.rowCount) {
            send(ws, {
              type: "error",
              message: "Hesabın yasaklandı."
            });

            ws.close(4003, "Banned");
            return;
          }

          authenticated = true;
          clearTimeout(authTimer);

          send(ws, {
            type: "authenticated",
            user: safeUser(account)
          });
        } finally {
          authBusy = false;
        }

        return;
      }

      // JOIN
      if (data.type === "join") {
        if (playerName) return;

        const name = account.username;

        const alreadyOnline = [...players.values()].some(
          player => player.name.toLowerCase() === name.toLowerCase()
        );

        if (alreadyOnline) {
          return send(ws, {
            type: "error",
            message: "Bu hesap zaten oyunda."
          });
        }

        playerName = name;

        players.set(ws, {
          accountId: account.id,
          name,
          isAdmin: account.is_admin,
          x: 0,
          y: 0,
          z: 0,
          health: 100,
          score: 0
        });

        send(ws, {
          type: "welcome",
          you: {
            name,
            health: 100,
            isAdmin: account.is_admin
          }
        });

        send(ws, {
          type: "playerList",
          players: playerList()
        });

        broadcast({
          type: "playerJoined",
          name
        }, ws);

        return;
      }

      if (!playerName) return;

      const player = players.get(ws);
      if (!player) return;

      // MOVEMENT
      if (data.type === "move") {
        const x = Number(data.x);
        const y = Number(data.y);
        const z = Number(data.z);

        if (![x, y, z].every(Number.isFinite)) return;

        player.x = Math.max(-10000, Math.min(10000, x));
        player.y = Math.max(-10000, Math.min(10000, y));
        player.z = Math.max(-10000, Math.min(10000, z));

        broadcast({
          type: "playerMoved",
          name: playerName,
          x: player.x,
          y: player.y,
          z: player.z
        }, ws);
      }

      // SHOOT
      else if (data.type === "shoot") {
        broadcast({
          type: "shot",
          shooter: playerName,
          target: data.target || null,
          weapon: data.weapon || "Classic"
        }, ws);
      }

      // WEBRTC VOICE
      else if (data.type === "webrtc-signal") {
        const target = String(data.target || "");

        if (!target || !data.signal || typeof data.signal !== "object") {
          return;
        }

        const targetSocket = [...players.keys()].find(
          client => players.get(client)?.name === target
        );

        if (!targetSocket) {
          return send(ws, {
            type: "voice-error",
            message: "Ses bağlantısı kurulacak oyuncu bulunamadı."
          });
        }

        send(targetSocket, {
          type: "webrtc-signal",
          from: playerName,
          signal: data.signal
        });
      }

    } catch (error) {
      console.error("[WS]", error);

      send(ws, {
        type: "error",
        message: "Geçersiz mesaj."
      });
    }
  });

  ws.on("close", () => {
    clearTimeout(authTimer);

    if (!playerName) return;

    players.delete(ws);

    broadcast({
      type: "playerLeft",
      name: playerName
    });

    broadcast({
      type: "playerList",
      players: playerList()
    });
  });
});

// START
const PORT = process.env.PORT || 3000;

initializeDatabase()
  .then(() => {
    server.listen(PORT, "0.0.0.0", () => {
      console.log("EXLAND SERVER ONLINE:", PORT);
    });
  })
  .catch(error => {
    console.error("[EXLAND DATABASE]", error);
    process.exit(1);
  });
