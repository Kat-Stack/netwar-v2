const { state, saveState, randomBrightColor, logEvent } = require('./state');
const { convertFactionOoze } = require('./fluidSim');

let activeProposal = null;

function getPublicProposal() {
  if (!activeProposal) return null;
  return {
    id: activeProposal.id,
    type: activeProposal.type,
    initiatorHandle: activeProposal.initiatorHandle,
    affectedFactions: activeProposal.affectedFactions,
    options: activeProposal.options,
    votes: activeProposal.votes,
    endsAt: activeProposal.endsAt
  };
}

function resolveProposal(onComplete) {
  if (!activeProposal) return;
  const p = activeProposal;
  clearTimeout(p.timer);
  activeProposal = null;

  if (p.type === 'SPLIT') {
    const sourceId = p.affectedFactions[0];
    const sourceName = state.factions[sourceId]?.name || 'Unknown';
    const members = state.players.filter(pl => pl.faction_id === sourceId);

    const buckets = {};
    let stayers = 0;
    for (const m of members) {
      const choice = p.votes[m.id] || 'STAY';
      if (choice === 'STAY') stayers++;
      else {
        if (!buckets[choice]) buckets[choice] = [];
        buckets[choice].push(m);
      }
    }

    const createdNames = [];
    for (const [optName, defectors] of Object.entries(buckets)) {
      if (defectors.length === 0) continue;
      const newFactionId = state.nextFactionId++;
      state.factions[newFactionId] = {
        id: newFactionId,
        name: optName,
        color: randomBrightColor(),
        parent_id: sourceId,
        war_chest: 0
      };
      createdNames.push(`${optName} (${defectors.length})`);

      for (const d of defectors) {
        d.faction_id = newFactionId;
        for (const s of state.structures) {
          if (s.ownerPlayerId === d.id) s.factionId = newFactionId;
        }
      }
    }

    if (createdNames.length > 0) {
      logEvent('SPLIT', `SPLIT: ${sourceName} fractured → ${createdNames.join(', ')} (${stayers} stayed)`);
    } else {
      logEvent('SPLIT', `SPLIT FAILED: Nobody left ${sourceName}`);
    }
  } else if (p.type === 'MERGE') {
    const [facA, facB] = p.affectedFactions;
    const mergedName = p.options[0];
    const membersA = state.players.filter(pl => pl.faction_id === facA);
    const membersB = state.players.filter(pl => pl.faction_id === facB);

    const yesA = membersA.filter(m => p.votes[m.id] === mergedName);
    const yesB = membersB.filter(m => p.votes[m.id] === mergedName);

    if (yesA.length > 0 && yesB.length > 0) {
      const chestA = state.factions[facA]?.war_chest || 0;
      const chestB = state.factions[facB]?.war_chest || 0;
      const shareA = Math.round(chestA * (yesA.length / membersA.length));
      const shareB = Math.round(chestB * (yesB.length / membersB.length));

      state.factions[facA].war_chest = chestA - shareA;
      state.factions[facB].war_chest = chestB - shareB;

      const newFactionId = state.nextFactionId++;
      state.factions[newFactionId] = {
        id: newFactionId,
        name: mergedName,
        color: randomBrightColor(),
        parent_id: null,
        war_chest: shareA + shareB
      };

      const allYes = [...yesA, ...yesB];
      for (const m of allYes) {
        m.faction_id = newFactionId;
        for (const s of state.structures) {
          if (s.ownerPlayerId === m.id) s.factionId = newFactionId;
        }
      }

      if (yesA.length === membersA.length) {
        convertFactionOoze(facA, newFactionId);
        for (const c of state.clips) if (c.factionId === facA) c.factionId = newFactionId;
      }
      if (yesB.length === membersB.length) {
        convertFactionOoze(facB, newFactionId);
        for (const c of state.clips) if (c.factionId === facB) c.factionId = newFactionId;
      }

      const leftBehind = (membersA.length - yesA.length) + (membersB.length - yesB.length);
      logEvent('MERGE', `MERGE: ${state.factions[facA].name} + ${state.factions[facB].name} → ${mergedName} (${leftBehind} stayed behind)`);
    } else {
      logEvent('MERGE', `MERGE FAILED: Needed at least 1 member from both factions`);
    }
  }

  saveState();
  if (onComplete) onComplete();
}

function checkAutoResolve(onlinePlayers, onComplete) {
  if (!activeProposal) return;
  const onlineIds = new Set(onlinePlayers.values());
  const affectedPlayers = state.players.filter(
    pl => activeProposal.affectedFactions.includes(pl.faction_id) && onlineIds.has(pl.id)
  );
  if (affectedPlayers.length > 0 && affectedPlayers.every(pl => activeProposal.votes[pl.id])) {
    resolveProposal(onComplete);
  }
}

function startSplit(player, sourceFacId, options, onlinePlayers, onUpdate) {
  if (activeProposal || options.length === 0) return false;
  activeProposal = {
    id: Date.now(),
    type: 'SPLIT',
    initiatorHandle: player.handle,
    affectedFactions: [sourceFacId],
    options,
    votes: player.faction_id === sourceFacId ? { [player.id]: options[0] } : {},
    endsAt: Date.now() + 30000,
    timer: setTimeout(() => resolveProposal(onUpdate), 30000)
  };
  onUpdate();
  checkAutoResolve(onlinePlayers, onUpdate);
  return true;
}

function startMerge(player, sourceFacId, targetFacId, mergedName, onlinePlayers, onUpdate) {
  if (activeProposal || sourceFacId === targetFacId || !mergedName) return false;
  activeProposal = {
    id: Date.now(),
    type: 'MERGE',
    initiatorHandle: player.handle,
    affectedFactions: [sourceFacId, targetFacId],
    options: [mergedName],
    votes: player.faction_id === sourceFacId ? { [player.id]: mergedName } : {},
    endsAt: Date.now() + 30000,
    timer: setTimeout(() => resolveProposal(onUpdate), 30000)
  };
  onUpdate();
  checkAutoResolve(onlinePlayers, onUpdate);
  return true;
}

function castVote(playerId, choice, onlinePlayers, onUpdate) {
  if (!activeProposal) return;
  activeProposal.votes[playerId] = choice;
  onUpdate();
  checkAutoResolve(onlinePlayers, onUpdate);
}

module.exports = {
  getPublicProposal,
  startSplit,
  startMerge,
  castVote,
  resolveProposal
};