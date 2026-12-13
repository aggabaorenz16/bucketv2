'use strict';

const SERVER_PORT = 8765; // server/server.js uses the same number
const SESSION_KEY = 'bucket-list-session';
const OLD_LIST_KEY = 'bucket-list'; // where goals were saved before there was a server

const $ = (id) => document.getElementById(id);

// The server sends the whole list after every change:
// names: [first, second] or null
// goal:  { id, year, text, by: 0 | 1, status: 'pending' | 'approved' | 'rejected', done,
//          addedAt (milliseconds, missing if unknown), comment (why it was rejected) }
let data = null; // null until the server has sent it
let maxGoals = 10;

function loadSession() {
  try {
    return JSON.parse(sessionStorage.getItem(SESSION_KEY)) || {};
  } catch {
    return {};
  }
}

function setSession(next) {
  session = next;
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

let session = loadSession(); // { token, person }
let year = new Date().getFullYear();
let editingNames = false;

// ---------- Connection ----------

const OFFLINE = {
  title: 'Not connected',
  text: 'The list can’t reach its server. Make sure start.bat is running, then try again.',
};
const ANSWER_TIMEOUT = 8000;

let socket = null;
let retryTimer = null;
let retryDelay = 1000;
let lastRequest = 0;
const waiting = new Map(); // request number -> function that takes the answer

const isOpen = () => socket !== null && socket.readyState === WebSocket.OPEN;

function connect() {
  clearTimeout(retryTimer);
  const secure = location.protocol === 'https:';
  const host = secure ? location.host : `${location.hostname || 'localhost'}:${SERVER_PORT}`;
  const current = new WebSocket(`${secure ? 'wss' : 'ws'}://${host}/ws`);
  socket = current;

  current.onopen = async () => {
    retryDelay = 1000;
    showConnection();
    if (!session.token) return;
    const answer = await request({ type: 'resume', token: session.token });
    if (answer.expired) lock();
  };
  current.onmessage = (event) => {
    if (socket !== current) return;
    const message = JSON.parse(event.data);
    if (message.type === 'state') receive(message);
    if (message.type === 'answer' && waiting.has(message.request)) waiting.get(message.request)(message);
  };
  current.onclose = () => {
    if (socket !== current) return;
    for (const answer of [...waiting.values()]) answer({ problem: OFFLINE });
    showConnection();
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 10000);
  };
}

// Sends a change and waits for the server's answer, which has a problem when it was refused.
function request(message) {
  if (!isOpen()) return Promise.resolve({ problem: OFFLINE });
  const current = socket;
  return new Promise((resolve) => {
    const id = ++lastRequest;
    const finish = (answer) => {
      clearTimeout(timer);
      waiting.delete(id);
      resolve(answer);
    };
    const timer = setTimeout(() => {
      finish({ problem: OFFLINE });
      current.close(); // no answer means the line is dead: start a new one
    }, ANSWER_TIMEOUT);
    waiting.set(id, finish);
    current.send(JSON.stringify({ ...message, request: id }));
  });
}

function receive(message) {
  data = message.data;
  maxGoals = message.maxGoals;
  moveOldList();
  render();
  if (message.event) announce(message.event);
}

// Goals saved in this browser before there was a server move over once, if the shared list is empty.
// The browser keeps its own copy.
async function moveOldList() {
  const movedKey = `${OLD_LIST_KEY}-moved`;
  const raw = localStorage.getItem(OLD_LIST_KEY);
  if (!raw || data.goals.length || localStorage.getItem(movedKey)) return;
  let list;
  try {
    list = JSON.parse(raw);
  } catch {
    return;
  }
  if (!list || !list.names || !Array.isArray(list.goals) || (data.names && !list.goals.length)) return;
  localStorage.setItem(movedKey, 'yes');
  const { problem } = await request({ type: 'import', list });
  if (problem) localStorage.removeItem(movedKey);
}

function showConnection() {
  $('offline').hidden = isOpen();
}

// Back to the password screen, on a new connection that no longer receives the list.
function lock() {
  $('goal-text').value = '';
  editingNames = false;
  data = null;
  setSession({});
  render();
  const old = socket;
  connect();
  if (old) old.close();
}

// Phones pause pages in the background: reconnect as soon as the page is looked at again.
function wake() {
  if (document.visibilityState === 'visible' && socket.readyState === WebSocket.CLOSED) connect();
}
document.addEventListener('visibilitychange', wake);
window.addEventListener('online', wake);

// ---------- Goals ----------

const goalsIn = (y) => data.goals.filter((g) => g.year === y);
// Rejected goals do not use up one of the ten spots.
const activeIn = (y) => goalsIn(y).filter((g) => g.status !== 'rejected');
const hasRoom = (y) => activeIn(y).length < maxGoals;

// Buttons the current person gets for a goal, as [label, action, style].
// The server checks every action again: see ACTIONS in server/rules.js.
function actionsFor(goal) {
  const mine = goal.by === session.person;
  if (goal.status === 'pending') {
    return mine ? [['Remove', 'remove', 'link']] : [['Approve', 'approve', 'primary'], ['Reject', 'reject']];
  }
  if (goal.status === 'approved') {
    if (goal.done) return [['Mark as not done', 'undone', 'link']];
    const actions = [['Mark as done', 'done']];
    if (!mine) actions.push(['Undo approval', 'unapprove', 'link']);
    return actions;
  }
  if (!mine) return [];
  const actions = [['Remove', 'remove', 'link']];
  if (hasRoom(goal.year)) actions.unshift(['Ask again', 'ask']);
  return actions;
}

function statusText(goal) {
  const me = session.person;
  const author = goal.by === me ? 'you' : data.names[goal.by];
  const reviewer = goal.by === me ? data.names[1 - me] : 'you';
  if (goal.status === 'approved') return `Added by ${author}, approved by ${reviewer}`;
  if (goal.status === 'rejected') return `Added by ${author}, rejected by ${reviewer}`;
  return `Added by ${author}, waiting for ${reviewer} to approve`;
}

// Shown in the time zone of the device.
const dateFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' });

// ---------- Alerts ----------

const alertBox = Swal.mixin({
  heightAuto: false,
  buttonsStyling: false,
  customClass: { popup: 'alert', confirmButton: 'primary' },
});

// Shows the problem, then puts the cursor in the field that needs fixing.
function showProblem({ title, text, field }) {
  alertBox.fire({
    icon: 'warning',
    title,
    text,
    returnFocus: !field,
    didClose: () => { if (field) $(field).focus(); },
  });
}

// A short message when the other person changes something.
const NEWS = {
  add: (name, goal) => `${name} added ${goal}`,
  approve: (name, goal) => `${name} approved ${goal}`,
  reject: (name, goal) => `${name} rejected ${goal}`,
  unapprove: (name, goal) => `${name} undid the approval of ${goal}`,
  done: (name, goal) => `${name} marked ${goal} as done`,
  undone: (name, goal) => `${name} marked ${goal} as not done`,
  ask: (name, goal) => `${name} asked again about ${goal}`,
  remove: (name, goal) => `${name} removed ${goal}`,
};

function announce({ person, action, text }) {
  const fromOther = session.person !== undefined && person === 1 - session.person;
  const questionOpen = Swal.isVisible() && !Swal.getPopup().classList.contains('swal2-toast');
  if (!fromOther || !NEWS[action] || questionOpen) return; // never replace an open question
  Swal.fire({
    toast: true,
    position: 'top',
    titleText: NEWS[action](data.names[person], `“${text}”`),
    showConfirmButton: false,
    timer: 5000,
    customClass: { popup: 'news' },
  });
}

// Actions that ask first.
const CONFIRM = {
  reject: {
    title: 'Reject this goal?',
    confirmButtonText: 'Reject goal',
    input: 'textarea',
    inputLabel: 'Why are you rejecting it?',
    inputAttributes: { maxlength: 300 },
    allowOutsideClick: false, // a stray tap should not throw away the comment
  },
  remove: { title: 'Remove this goal?', confirmButtonText: 'Remove goal', focusCancel: true },
};

async function runAction(goal, action) {
  const act = async (extra) => {
    const { problem } = await request({ type: 'goal', person: session.person, id: goal.id, action, ...extra });
    return problem;
  };

  if (CONFIRM[action]) {
    const options = { icon: 'question', text: goal.text, showCancelButton: true, ...CONFIRM[action] };
    if (action === 'reject') {
      // The question stays open, comment included, until the server accepts the rejection.
      options.inputValidator = async (comment) => {
        const problem = await act({ comment });
        return problem ? problem.text : null;
      };
    }
    const answer = await alertBox.fire(options);
    if (!answer.isConfirmed) return;
  }
  if (action !== 'reject') {
    const problem = await act();
    if (problem) {
      showProblem(problem);
      return;
    }
  }
  // The clicked button is gone, so give keyboard users a steady place to continue from.
  $('summary').focus({ preventScroll: true });
}

// ---------- Rendering ----------

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const initial = (person) => [...data.names[person]][0].toUpperCase();
const hasAgreed = (goal, person) => goal.by === person || goal.status === 'approved';

function goalRow(goal) {
  const row = el('li', goal.done ? 'goal done' : 'goal');

  const marks = el('div', 'marks');
  marks.setAttribute('aria-hidden', 'true'); // the status line says the same thing
  for (const person of [0, 1]) {
    marks.append(el('span', `mark p${person}${hasAgreed(goal, person) ? ' signed' : ''}`, initial(person)));
  }

  const body = el('div');
  body.append(el('p', 'text', goal.text), el('p', 'status', statusText(goal)));
  if (goal.addedAt) {
    const added = new Date(goal.addedAt);
    const time = el('time', 'status added', `Added on ${dateFormat.format(added)}`);
    time.dateTime = added.toISOString();
    body.append(time);
  }
  if (goal.status === 'rejected' && goal.comment) {
    const comment = el('p', 'comment');
    comment.append(el('strong', '', `${data.names[1 - goal.by]}: `), goal.comment);
    body.append(comment);
  }
  row.append(marks, body);

  const actions = actionsFor(goal);
  if (actions.length) {
    const bar = el('div', 'actions');
    for (const [label, action, style] of actions) {
      const button = el('button', style, label);
      button.setAttribute('aria-label', `${label}: ${goal.text}`);
      button.onclick = () => runAction(goal, action);
      bar.append(button);
    }
    row.append(bar);
  }
  return row;
}

function group(title, goals, className = '') {
  const section = el('section', `group ${className}`);
  const list = el('ul');
  list.append(...goals.map(goalRow));
  const heading = el('h2', '', title);
  heading.append(' ', el('span', 'count', goals.length));
  section.append(heading, list);
  return section;
}

function renderGroups() {
  const goals = goalsIn(year);
  const me = session.person;
  const other = data.names[1 - me];
  const pending = goals.filter((g) => g.status === 'pending');

  const groups = [
    ['Waiting for your approval', pending.filter((g) => g.by !== me), 'yours'],
    ['Agreed goals', goals.filter((g) => g.status === 'approved' && !g.done)],
    [`Waiting for ${other}`, pending.filter((g) => g.by === me)],
    ['Done', goals.filter((g) => g.done)],
    ['Not approved', goals.filter((g) => g.status === 'rejected')],
  ].filter(([, list]) => list.length);

  if (groups.length) {
    // Goals that need a decision stand apart; everything else shares one sheet.
    const sections = groups.map((args) => group(...args));
    const rest = sections.filter((section) => !section.classList.contains('yours'));
    const sheet = el('div', 'sheet');
    sheet.append(...rest);
    $('groups').replaceChildren(...sections.filter((s) => !rest.includes(s)), ...(rest.length ? [sheet] : []));
    return;
  }
  const empty = el('div', 'empty');
  empty.append(
    el('h2', '', `No goals for ${year} yet`),
    el('p', '', `Add the first one, and ${other} can approve or reject it.`),
  );
  $('groups').replaceChildren(empty);
}

// What the tracker showed last time, so only spots that changed animate.
let shown = { key: '', looks: new Map() };

function renderTracker(active) {
  const key = `${year}/${session.person}`;
  const looks = new Map();
  const spots = buildSpots(active);
  for (const { goal, spot } of spots) {
    if (!goal) continue;
    const look = spot.className + spot.textContent;
    looks.set(goal.id, look);
    if (shown.key === key && shown.looks.get(goal.id) !== look) spot.classList.add('changed');
  }
  $('tracker').replaceChildren(...spots.map(({ spot }) => spot));
  shown = { key, looks };
}

// One tile per spot: done goals first, then agreed, then waiting, then empty.
function buildSpots(active) {
  const rank = (g) => (g.done ? 0 : g.status === 'approved' ? 1 : 2);
  const sorted = [...active].sort((a, b) => rank(a) - rank(b));
  return Array.from({ length: maxGoals }, (_, i) => {
    const goal = sorted[i];
    const spot = el('span', 'spot', goal && goal.done ? '✓' : '');
    for (const person of [0, 1]) {
      if (goal && hasAgreed(goal, person)) spot.classList.add(`s${person}`);
    }
    return { goal, spot };
  });
}

function summaryText(active) {
  const done = active.filter((g) => g.done).length;
  return `${active.length} of ${maxGoals} goals${done ? `, ${done} done` : ''}`;
}

function renderWho() {
  const active = activeIn(year);
  $('who-tracker').replaceChildren(...buildSpots(active).map(({ spot }) => spot));
  $('who-summary').textContent = `${year}: ${summaryText(active)}`;

  document.querySelectorAll('.person').forEach((button, person) => {
    const waiting = active.filter((g) => g.status === 'pending' && g.by !== person).length;
    let note = 'Nothing waiting for you';
    if (waiting) note = `${waiting} ${waiting === 1 ? 'goal' : 'goals'} waiting for you`;
    button.style.setProperty('--letters', Math.max(6, [...data.names[person]].length)); // sizes the name
    button.replaceChildren(el('span', 'person-name', data.names[person]), ' ', el('span', 'person-note', note));
  });
}

function renderList() {
  const active = activeIn(year);

  $('me-mark').className = `mark signed p${session.person}`;
  $('me-mark').textContent = initial(session.person);
  $('me-name').textContent = data.names[session.person];
  $('year').textContent = year;
  $('summary').textContent = summaryText(active);
  $('goal-label').textContent = `New goal for ${year}`;
  $('add-form').hidden = !hasRoom(year);
  $('full').hidden = hasRoom(year);

  renderTracker(active);
  renderGroups();
}

let lastScreen = '';

function render() {
  let screen = 'app';
  if (!session.token) screen = 'login';
  else if (!data) screen = 'loading';
  else if (!data.names || editingNames) screen = 'names';
  else if (session.person === undefined) screen = 'who';

  for (const id of ['login', 'loading', 'names', 'who', 'app']) $(id).hidden = id !== screen;

  // Buttons and highlights take the colour of whoever is using the app.
  document.documentElement.dataset.me = screen === 'app' ? session.person : '';

  if (screen === 'app') renderList();
  if (screen === 'who') renderWho();

  // Only when the screen first opens, so a live update never disturbs someone typing.
  if (screen === lastScreen) return;
  lastScreen = screen;
  if (screen === 'login') $('password').focus();
  if (screen === 'names') {
    for (const i of [0, 1]) $(`name-${i}`).value = data.names ? data.names[i] : '';
    $('name-0').focus();
  }
}

// ---------- Events ----------

// Sends a form's change once, however many times the button is pressed.
function onSubmit(id, send) {
  let busy = false;
  $(id).onsubmit = async (event) => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    try {
      await send();
    } finally {
      busy = false;
    }
  };
}

onSubmit('login-form', async () => {
  const answer = await request({ type: 'login', password: $('password').value });
  if (answer.problem) {
    if (answer.problem !== OFFLINE) $('password').value = '';
    showProblem({ field: 'password', ...answer.problem });
    return;
  }
  $('password').value = '';
  setSession({ token: answer.token });
  render();
});

onSubmit('names-form', async () => {
  const { problem } = await request({ type: 'names', names: [$('name-0').value, $('name-1').value] });
  if (problem) {
    showProblem(problem);
    return;
  }
  editingNames = false;
  render();
});

onSubmit('add-form', async () => {
  const text = $('goal-text').value;
  const { problem } = await request({ type: 'add', person: session.person, year, text });
  if (problem) {
    showProblem(problem);
    return;
  }
  if ($('goal-text').value === text) $('goal-text').value = '';
  if (data && hasRoom(year)) $('goal-text').focus();
});

document.querySelectorAll('.person').forEach((button) => {
  button.onclick = () => {
    setSession({ ...session, person: Number(button.dataset.person) });
    render();
  };
});

$('edit-names').onclick = () => { editingNames = true; render(); };
$('switch').onclick = () => { $('goal-text').value = ''; setSession({ token: session.token }); render(); };
$('logout').onclick = lock;
$('prev').onclick = () => { year--; render(); };
$('next').onclick = () => { year++; render(); };

render();
connect();
