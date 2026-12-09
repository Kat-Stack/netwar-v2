const fs = require('fs');
const path = require('path');

const STATE_FILE = path.join(__dirname, '..', 'netwar-v2-state.json');

function loadState() {
  if (fs.existsSync(STATE_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (!parsed.clips) parsed.clips = [];
      if (!parsed.nextClipId) parsed.nextClipId = 1;
      return parsed;
    } catch (e) {
      console.warn('State file corrupted, starting fresh.');
    }
  }
  return {
    nextFactionId: 4,
    nextPlayerId: 1,
    nextStructId: 1,
    nextEventId: 1,
    nextClipId: 1,
    factions: {
      1: { id: 1, name: 'Cyberia', color: '#00f0ff', parent_id: null, war_chest: 500 },
      2: { id: 2, name: 'Fangorn', color: '#39ff14', parent_id: null, war_chest: 500 },
      3: { id: 3, name: 'Crimson', color: '#ff2a6d', parent_id: null, war_chest: 500 }
    },
    players: [],
    structures: [],
    genealogy: [],
    clips: []
  };
}

const state = loadState();

function saveState() {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function randomBrightColor() {
  const hue = Math.floor(Math.random() * 360);
  return `hsl(${hue}, 90%, 58%)`;
}

function logEvent(type, summary) {
  state.genealogy.unshift({
    id: state.nextEventId++,
    type,
    summary,
    timestamp: new Date().toISOString()
  });
  state.genealogy = state.genealogy.slice(0, 25);
}

module.exports = { state, saveState, randomBrightColor, logEvent };