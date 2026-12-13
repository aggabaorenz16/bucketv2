'use strict';

// Serves the page, keeps the shared list, and pushes every change to all open devices.

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { WebSocketServer, WebSocket } = require('ws');
const rules = require('./rules');

const PASSWORD = process.env.PASSWORD || '172516';
const PORT = 8765; // app.js uses the same number
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'bucket-list.json');
const SECRET_FILE = path.join(DATA_DIR, 'secret');

// ---------- Saved list ----------

fs.mkdirSync(DATA_DIR, { recursive: true });

// A damaged file stops the server here rather than being replaced by an empty list.
let data = fs.existsSync(DATA_FILE)
  ? JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))
  : { names: null, goals: [] };

// Write to a second file first, so a crash midway cannot damage the saved list.
function save(next) {
  fs.writeFileSync(`${DATA_FILE}.tmp`, JSON.stringify(next, null, 2));
  fs.renameSync(`${DATA_FILE}.tmp`, DATA_FILE);
}

// ---------- Login ----------

if (!fs.existsSync(SECRET_FILE)) fs.writeFileSync(SECRET_FILE, crypto.randomBytes(32).toString('hex'));

// Proof of login kept by the browser. Changing the password makes old ones useless.
const TOKEN = crypto.createHmac('sha256', fs.readFileSync(SECRET_FILE, 'utf8')).update(PASSWORD).digest('hex');

function matches(given, expected) {
  const hash = (text) => crypto.createHash('sha256').update(text).digest();
  return typeof given === 'string' && crypto.timingSafeEqual(hash(given), hash(expected));
}

const MAX_TRIES = 5;
const LOCK_MS = 60_000;
const failures = new Map(); // address -> { count, until }

function login(socket, password) {
  const field = 'password';
  if (!password) return { title: 'Enter the password', text: 'Type your password to open the list.', field };

  const failed = failures.get(socket.address);
  const recent = failed && failed.until > Date.now() ? failed : { count: 0 };
  if (recent.count >= MAX_TRIES) {
    return { title: 'Too many tries', text: 'Wait a minute, then try again.', field };
  }
  if (!matches(password, PASSWORD)) {
    failures.set(socket.address, { count: recent.count + 1, until: Date.now() + LOCK_MS });
    return { title: 'Wrong password', text: 'That password is not right. Try again.', field };
  }
  failures.delete(socket.address);
  socket.allowed = true;
  return null;
}

// ---------- Page files ----------

// Only these are served, so the password and the saved list stay private.
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.woff2': 'font/woff2' };
const FILES = [
  'index.html', 'style.css', 'theme.js', 'app.js',
  'vendor/sweetalert2.min.css', 'vendor/sweetalert2.min.js', 'vendor/bricolage-grotesque.woff2',
];

const server = http.createServer((request, response) => {
  const asked = request.url.split('?')[0].slice(1) || 'index.html';
  if (!FILES.includes(asked)) {
    response.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
    return;
  }
  fs.readFile(path.join(__dirname, '..', asked), (error, content) => {
    if (error) {
      response.writeHead(500, { 'Content-Type': 'text/plain' }).end('Could not read the file');
      return;
    }
    const type = TYPES[path.extname(asked)];
    response.writeHead(200, {
      'Content-Type': type.startsWith('text/') ? `${type}; charset=utf-8` : type,
      'Cache-Control': 'no-cache',
    }).end(content);
  });
});

// ---------- Realtime ----------

const sockets = new WebSocketServer({ server, path: '/ws', maxPayload: 1024 * 1024 });

function send(socket, message) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

const state = (event) => ({ type: 'state', data, maxGoals: rules.MAX_GOALS, event });

// Runs one change on a copy, so a refused change or a failed save leaves the list as it was.
function change(message) {
  const next = structuredClone(data);
  const goal = next.goals.find((g) => g.id === message.id);

  let problem;
  if (message.type === 'names') problem = rules.setNames(next, message.names);
  else if (message.type === 'add') problem = rules.addGoal(next, message);
  else if (message.type === 'goal') problem = rules.changeGoal(next, message);
  else if (message.type === 'import') problem = rules.importList(next, message.list);
  else problem = { title: 'Something went wrong', text: 'Reload the page and try again.' };
  if (problem) return problem;

  save(next);
  data = next;

  const event = {
    person: message.person,
    action: message.type === 'goal' ? message.action : message.type,
    text: goal ? goal.text : message.text,
  };
  for (const socket of sockets.clients) {
    if (socket.allowed) send(socket, state(event));
  }
  return null;
}

function handle(socket, message) {
  if (message.type === 'login') {
    const problem = login(socket, message.password);
    if (problem) return { problem };
    send(socket, state());
    return { token: TOKEN };
  }
  if (message.type === 'resume') {
    if (!matches(message.token, TOKEN)) return { expired: true };
    socket.allowed = true;
    send(socket, state());
    return {};
  }
  if (!socket.allowed) return { expired: true };
  return { problem: change(message) };
}

sockets.on('connection', (socket, request) => {
  socket.address = request.socket.remoteAddress;
  socket.allowed = false;
  socket.alive = true;
  socket.on('pong', () => { socket.alive = true; });
  socket.on('error', () => socket.terminate());
  socket.on('message', (raw) => {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    let answer;
    try {
      answer = handle(socket, message);
    } catch (error) {
      console.error(error);
      answer = { problem: { title: 'Not saved', text: 'The server could not save that. Try again.' } };
    }
    send(socket, { type: 'answer', request: message.request, ...answer });
  });
});

// Drop devices that went away without saying so.
setInterval(() => {
  for (const socket of sockets.clients) {
    if (!socket.alive) {
      socket.terminate();
      continue;
    }
    socket.alive = false;
    socket.ping();
  }
}, 30_000);

function stop(error) {
  console.error(error.code === 'EADDRINUSE'
    ? `Port ${PORT} is already in use. The bucket list may already be running in another window.`
    : error);
  process.exit(1);
}
server.on('error', stop);
sockets.on('error', stop);

server.listen(PORT, () => {
  console.log('The bucket list is running. Keep this window open.\n');
  console.log(`  On this computer:    http://localhost:${PORT}`);
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const { family, internal, address } of addresses) {
      if (family === 'IPv4' && !internal && !address.startsWith('169.254.')) {
        console.log(`  On the same Wi-Fi:   http://${address}:${PORT}`);
      }
    }
  }
});
