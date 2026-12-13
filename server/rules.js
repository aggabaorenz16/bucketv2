'use strict';

// Every rule of the list lives here. Each change returns null when it worked,
// or { title, text, field } describing what to show the person who tried it.

const crypto = require('crypto');

const MAX_GOALS = 10; // per year, shared by both people
// Not allowed in comments. Add more here, one word each, in lowercase.
const BLOCKED_WORDS = ['gago', 'tangina', 'bobo', 'baliw', 'gaga', 'kupal'];
const MAX_NAME = 20;
const MAX_TEXT = 120;
const MAX_COMMENT = 300;

const clean = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const normalize = (text) => text.trim().replace(/\s+/g, ' ').toLowerCase();
const hasLetterOrNumber = (text) => /[\p{L}\p{N}]/u.test(text);
const isPerson = (value) => value === 0 || value === 1;
const isYear = (value) => Number.isInteger(value) && value >= 1900 && value <= 9999;

// Rejected goals do not use up one of the ten spots.
const activeIn = (data, year) => data.goals.filter((g) => g.year === year && g.status !== 'rejected');

// Checks that a goal can take a spot in its year.
function checkSpot(data, text, year, field) {
  const active = activeIn(data, year);
  if (active.length >= MAX_GOALS) {
    return { title: 'List is full', text: `You already have ${MAX_GOALS} goals for ${year}.` };
  }
  if (active.some((g) => normalize(g.text) === normalize(text))) {
    return { title: 'Already on the list', text: `This goal is already on your ${year} list. Try a different one.`, field };
  }
  return null;
}

// Returns the first blocked word in the text, if any. Only whole words count, so "gagawin"
// is fine, but capitals, accents, stretched letters ("gagooo") and "-ng" endings are caught.
function findBlockedWord(text) {
  const plain = text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/(\p{L})\1+/gu, '$1');
  const words = plain.split(/[^\p{L}]+/u);
  return BLOCKED_WORDS.find((blocked) => words.includes(blocked) || words.includes(`${blocked}ng`));
}

function setNames(data, input) {
  const names = [0, 1].map((i) => clean(Array.isArray(input) ? input[i] : '', MAX_NAME));
  for (const i of [0, 1]) {
    if (!hasLetterOrNumber(names[i])) {
      return { title: 'Name needed', text: `Enter a name for the ${i === 0 ? 'first' : 'second'} person.`, field: `name-${i}` };
    }
  }
  if (normalize(names[0]) === normalize(names[1])) {
    return { title: 'Names must be different', text: 'Use two different names so you can tell each other apart.', field: 'name-1' };
  }
  data.names = names;
  return null;
}

function addGoal(data, { person, year, text: input }) {
  const field = 'goal-text';
  const text = clean(input, MAX_TEXT);
  if (!isPerson(person) || !isYear(year)) return { title: 'Goal not added', text: 'Reload the page and try again.' };
  if (!text) return { title: 'Goal needed', text: 'Type a goal before adding it.', field };
  if (!hasLetterOrNumber(text)) return { title: 'Goal needs words', text: 'Use at least one letter or number.', field };
  const problem = checkSpot(data, text, year, field);
  if (problem) return problem;
  data.goals.push({ id: crypto.randomUUID(), year, text, by: person, status: 'pending', done: false, addedAt: Date.now() });
  return null;
}

// who: which person may do it. when: the state the goal must be in.
const ACTIONS = {
  approve: { who: 'reviewer', when: (g) => g.status === 'pending' },
  reject: { who: 'reviewer', when: (g) => g.status === 'pending' },
  unapprove: { who: 'reviewer', when: (g) => g.status === 'approved' && !g.done },
  done: { who: 'anyone', when: (g) => g.status === 'approved' && !g.done },
  undone: { who: 'anyone', when: (g) => g.status === 'approved' && g.done },
  ask: { who: 'author', when: (g) => g.status === 'rejected' },
  remove: { who: 'author', when: (g) => g.status !== 'approved' },
};

function changeGoal(data, { person, id, action, comment: input }) {
  const goal = data.goals.find((g) => g.id === id);
  const rule = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : null;
  const role = goal && goal.by === person ? 'author' : 'reviewer';
  if (!goal || !rule || !isPerson(person) || !rule.when(goal) || (rule.who !== 'anyone' && rule.who !== role)) {
    return { title: 'This goal has changed', text: 'It was updated before your change arrived. Check it and try again.' };
  }

  if (action === 'approve') goal.status = 'approved';
  if (action === 'unapprove') goal.status = 'pending';
  if (action === 'done') goal.done = true;
  if (action === 'undone') goal.done = false;
  if (action === 'remove') data.goals.splice(data.goals.indexOf(goal), 1);
  if (action === 'reject') {
    const title = 'Comment needed';
    const comment = clean(input, MAX_COMMENT);
    if (!hasLetterOrNumber(comment)) return { title, text: 'Leave a comment to reject this goal.' };
    const blocked = findBlockedWord(comment);
    if (blocked) return { title, text: `“${blocked}” is not allowed. Please reword your comment.` };
    goal.status = 'rejected';
    goal.comment = comment;
  }
  if (action === 'ask') {
    const problem = checkSpot(data, goal.text, goal.year);
    if (problem) return problem;
    goal.status = 'pending';
    delete goal.comment;
  }
  return null;
}

// Goals made before dates were saved have the time they were added at the start of their id.
function timeFromOldId(id) {
  const time = parseInt(String(id).slice(0, 8), 36);
  return time > Date.UTC(2026, 0, 1) && time <= Date.now() ? time : null;
}

// Takes in a list saved in a browser before there was a server. Only fills an empty list.
function importList(data, list) {
  const failed = { title: 'Old goals not moved', text: 'The goals saved in this browser could not be moved.' };
  if (data.goals.length || !list || !Array.isArray(list.goals)) return failed;
  const next = { names: null, goals: [] };
  if (setNames(next, list.names)) return failed;
  for (const old of list.goals) {
    const text = clean(old && old.text, MAX_TEXT);
    if (!text || !isYear(old.year) || !isPerson(old.by)) continue;
    const status = ['pending', 'approved', 'rejected'].includes(old.status) ? old.status : 'pending';
    if (status !== 'rejected' && checkSpot(next, text, old.year)) continue;
    const goal = {
      id: crypto.randomUUID(), year: old.year, text, by: old.by, status, done: status === 'approved' && old.done === true,
    };
    const addedAt = timeFromOldId(old.id);
    if (addedAt) goal.addedAt = addedAt;
    const comment = clean(old.comment, MAX_COMMENT);
    if (status === 'rejected' && comment) goal.comment = comment;
    next.goals.push(goal);
  }
  Object.assign(data, next);
  return null;
}

module.exports = { MAX_GOALS, setNames, addGoal, changeGoal, importList, findBlockedWord };
