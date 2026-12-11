const express = require('express');
const path = require('path');

let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (e) {
  console.error('Модуль node:sqlite недоступен. Обновите Node.js до 22.5+');
  process.exit(1);
}

const app = express();
const PORT = process.env.PORT || 3000;
const db = new DatabaseSync('/data/padel.db');

db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS players (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  first_name TEXT NOT NULL,
  last_name  TEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(first_name, last_name)
);

CREATE TABLE IF NOT EXISTS tournaments (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  date          TEXT NOT NULL,
  time          TEXT NOT NULL,
  courts        INTEGER NOT NULL,
  players_count INTEGER NOT NULL,
  status        TEXT NOT NULL DEFAULT 'planned', -- planned, active, finished
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at   DATETIME
);

CREATE TABLE IF NOT EXISTS tournament_players (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tournament_id INTEGER NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  player_id     INTEGER NOT NULL REFERENCES players(id),
  points        INTEGER NOT NULL DEFAULT 0,
  wins          INTEGER NOT NULL DEFAULT 0,
  losses        INTEGER NOT NULL DEFAULT 0,
  UNIQUE(tournament_id, player_id)
);

CREATE TABLE IF NOT EXISTS matches (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tournament_id INTEGER NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  round_number  INTEGER NOT NULL,
  court_number  INTEGER NOT NULL,
  player1_id    INTEGER NOT NULL REFERENCES players(id),
  player2_id    INTEGER NOT NULL REFERENCES players(id),
  score1        INTEGER,
  score2        INTEGER
);

CREATE INDEX IF NOT EXISTS idx_matches_tournament ON matches(tournament_id);
`);

function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
}

app.use(express.json());
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/api/health', (req, res) => res.json({ ok: true }));

// Игроки
app.post('/api/players', (req, res) => {
  const { first_name, last_name } = req.body || {};
  const fn = String(first_name || '').trim();
  const ln = String(last_name || '').trim();
  if (!fn || !ln) return res.status(400).json({ error: 'Имя и фамилия обязательны' });

  let player = db.prepare('SELECT id, first_name, last_name FROM players WHERE first_name = ? AND last_name = ?').get(fn, ln);
  if (player) return res.json(player);

  const info = db.prepare('INSERT INTO players (first_name, last_name) VALUES (?, ?)').run(fn, ln);
  res.json({ id: Number(info.lastInsertRowid), first_name: fn, last_name: ln });
});

// Статистика всех игроков
app.get('/api/players/stats', (req, res) => {
  const rows = db.prepare(`
    SELECT p.id, p.first_name, p.last_name,
      COUNT(DISTINCT tp.tournament_id) as tournaments_played,
      COALESCE(SUM(tp.points), 0) as total_points
    FROM players p
    LEFT JOIN tournament_players tp ON p.id = tp.player_id
    LEFT JOIN tournaments t ON t.id = tp.tournament_id AND t.status = 'finished'
    GROUP BY p.id
    ORDER BY total_points DESC, tournaments_played DESC
  `).all();
  res.json(rows);
});

// Присоединение к турниру по ссылке
app.post('/api/tournaments/:id/join', (req, res) => {
  const tid = Number(req.params.id);
  const { first_name, last_name } = req.body || {};
  const fn = String(first_name || '').trim();
  const ln = String(last_name || '').trim();
  if (!fn || !ln) return res.status(400).json({ error: 'Имя и фамилия обязательны' });

  const t = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(tid);
  if (!t) return res.status(404).json({ error: 'Турнир не найден' });
  if (t.status !== 'planned') return res.status(400).json({ error: 'В этот турнир больше нельзя записаться' });

  const currentPlayers = db.prepare('SELECT COUNT(*) as c FROM tournament_players WHERE tournament_id = ?').get(tid).c;
  if (currentPlayers >= t.players_count) return res.status(400).json({ error: 'Турнир уже заполнен' });

  let player = db.prepare('SELECT id FROM players WHERE first_name = ? AND last_name = ?').get(fn, ln);
  if (!player) {
    const info = db.prepare('INSERT INTO players (first_name, last_name) VALUES (?, ?)').run(fn, ln);
    player = { id: Number(info.lastInsertRowid) };
  }
  db.prepare('INSERT OR IGNORE INTO tournament_players (tournament_id, player_id) VALUES (?, ?)').run(tid, player.id);
  res.json({ ok: true });
});

// Создание турнира (запланированного или активного)
app.post('/api/tournaments', (req, res) => {
  const { date, time, courts, players, rounds, players_count } = req.body || {};
  if (!date || !time || !courts) return res.status(400).json({ error: 'Не все данные заполнены' });

  const pCount = players_count || (players ? players.length : 0);
  const status = (players && rounds && players.length > 0) ? 'active' : 'planned';

  try {
    const tid = tx(() => {
      const t = db.prepare('INSERT INTO tournaments (date, time, courts, players_count, status) VALUES (?, ?, ?, ?, ?)').run(date, time, courts, pCount, status);
      const id = Number(t.lastInsertRowid);

      if (players && rounds) {
        const insTP = db.prepare('INSERT OR IGNORE INTO tournament_players (tournament_id, player_id) VALUES (?, ?)');
        for (const p of players) insTP.run(id, p.id);

        const insM = db.prepare('INSERT INTO matches (tournament_id, round_number, court_number, player1_id, player2_id) VALUES (?, ?, ?, ?, ?)');
        for (const r of rounds) {
          for (const m of r.matches) insM.run(id, r.roundNumber, m.court, m.player1Id, m.player2Id);
        }
      }
      return id;
    });
    res.json({ id: tid });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Список турниров (с фильтрацией)
app.get('/api/tournaments', (req, res) => {
  const status = req.query.status || 'active';
  
  let query = `
    SELECT t.*,
      (SELECT COUNT(*) FROM tournament_players WHERE tournament_id = t.id) AS players_total
  `;
  
  if (status === 'finished') {
    query += `,
      (SELECT p.last_name || ' ' || p.first_name
       FROM tournament_players tp JOIN players p ON p.id = tp.player_id
       WHERE tp.tournament_id = t.id
       ORDER BY tp.points DESC, tp.wins DESC, tp.losses ASC LIMIT 1) AS winner_name
    `;
  }
  
  query += ` FROM tournaments t WHERE t.status = ? ORDER BY t.created_at DESC`;
  
  const rows = db.prepare(query).all(status);
  res.json(rows);
});

// Детали турнира
app.get('/api/tournaments/:id', (req, res) => {
  const id = Number(req.params.id);
  const t = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(id);
  if (!t) return res.status(404).json({ error: 'not found' });

  const players = db.prepare(`
    SELECT tp.player_id AS id, p.first_name, p.last_name, tp.points, tp.wins, tp.losses
    FROM tournament_players tp JOIN players p ON p.id = tp.player_id
    WHERE tp.tournament_id = ?
    ORDER BY tp.points DESC, tp.wins DESC, tp.losses ASC
  `).all(id);

  const matches = db.prepare(`
    SELECT round_number, court_number, player1_id, player2_id, score1, score2
    FROM matches WHERE tournament_id = ?
    ORDER BY round_number, court_number
  `).all(id);

  res.json({ tournament: t, players, matches });
});

// Сохранение счетов
app.put('/api/tournaments/:id/scores', (req, res) => {
  const tid = Number(req.params.id);
  const { matches } = req.body || {};
  if (!Array.isArray(matches)) return res.status(400).json({ error: 'matches required' });
  try {
    tx(() => {
      const upd = db.prepare('UPDATE matches SET score1 = ?, score2 = ? WHERE tournament_id = ? AND round_number = ? AND court_number = ?');
      for (const m of matches) upd.run(m.score1, m.score2, tid, m.round_number, m.court_number);
    });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Завершение турнира
app.post('/api/tournaments/:id/finish', (req, res) => {
  const tid = Number(req.params.id);
  const { standings } = req.body || {};
  if (!Array.isArray(standings)) return res.status(400).json({ error: 'standings required' });
  try {
    tx(() => {
      const upd = db.prepare('UPDATE tournament_players SET points = ?, wins = ?, losses = ? WHERE tournament_id = ? AND player_id = ?');
      for (const s of standings) upd.run(s.points, s.wins, s.losses, tid, s.player_id);
      db.prepare("UPDATE tournaments SET status = 'finished', finished_at = CURRENT_TIMESTAMP WHERE id = ?").run(tid);
    });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.listen(PORT, () => console.log(`Сервер запущен на порту ${PORT}`));