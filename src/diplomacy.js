const {
  state,
  randomBrightColor,
  createFaction,
  updateWarChest,
  updatePlayerFaction,
  logEvent
} = require('./state');
const sim = require('./fluidSim');

const PROPOSAL_FEE = 50;
const COOLDOWN_MS = 60000;
const VOTE_DURATION_MS = 30000;

let activeProposal = null;
const factionCooldowns = {};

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

function checkGate(factionId, adminMode) {
  if (activeProposal) {
    return { ok: false, reason: 'A diplomacy vote is already in progress.' };
  }
  if (adminMode) return { ok: true };

  const now = Date.now();
  const cd = factionCooldowns[factionId] || 0;
  if (now < cd) {
    const secs = Math.ceil((cd - now) / 1000);
    return { ok: false, reason: `Faction diplomacy on cooldown (${secs}s left).` };
  }

  const fac = state.factions[factionId];
  if (!fac || fac.war_chest < PROPOSAL_FEE) {
    return { ok: false, reason: `Need $${PROPOSAL_FEE} in War Chest to propose diplomacy.` };
  }

  return { ok: true };
}

function checkAutoResolve(onlinePlayers, onUpdate) {
  if (!activeProposal) return;
  const onlineIds = new Set(onlinePlayers.values());
  const eligibleOnline = state.players.filter(
    pl => onlineIds.has(pl.id) && activeProposal.affectedFactions.includes(pl.faction_id)
  );
  if (eligibleOnline.length > 0 && eligibleOnline.every(pl => activeProposal.votes[pl.id])) {
    resolveProposal(onUpdate);
  }
}

async function startSplit(player, sourceFacId, options, adminMode, onlinePlayers, onUpdate) {
  const uniqueOpts = [...new Set(options)].slice(0, 4);
  if (uniqueOpts.length < 2) {
    return { ok: false, reason: 'Provide at least 2 distinct splinter faction names.' };
  }

  const gate = checkGate(sourceFacId, adminMode);
  if (!gate.ok) return gate;

  if (!adminMode) {
    const fac = state.factions[sourceFacId];
    await updateWarChest(sourceFacId, fac.war_chest - PROPOSAL_FEE);
    factionCooldowns[sourceFacId] = Date.now() + COOLDOWN_MS;
  }

  activeProposal = {
    id: Date.now(),
    type: 'SPLIT',
    adminMode: Boolean(adminMode),
    initiatorHandle: player.handle,
    affectedFactions: [sourceFacId],
    options: uniqueOpts,
    votes: player.faction_id === sourceFacId ? { [player.id]: uniqueOpts[0] } : {},
    endsAt: Date.now() + VOTE_DURATION_MS,
    timer: setTimeout(() => resolveProposal(onUpdate), VOTE_DURATION_MS)
  };

  onUpdate();
  checkAutoResolve(onlinePlayers, onUpdate);
  return { ok: true };
}

async function startMerge(player, sourceFacId, targetFacId, mergedName, adminMode, onlinePlayers, onUpdate) {
  if (!targetFacId || sourceFacId === targetFacId || !mergedName) {
    return { ok: false, reason: 'Invalid merge target or name.' };
  }

  const gate = checkGate(sourceFacId, adminMode);
  if (!gate.ok) return gate;

  const membersA = state.players.filter(pl => pl.faction_id === sourceFacId);
  const membersB = state.players.filter(pl => pl.faction_id === targetFacId);
  if (!adminMode && (membersA.length === 0 || membersB.length === 0)) {
    return { ok: false, reason: 'Both factions must have at least 1 member to merge.' };
  }

  if (!adminMode) {
    const fac = state.factions[sourceFacId];
    await updateWarChest(sourceFacId, fac.war_chest - PROPOSAL_FEE);
    factionCooldowns[sourceFacId] = Date.now() + COOLDOWN_MS;
  }

  activeProposal = {
    id: Date.now(),
    type: 'MERGE',
    adminMode: Boolean(adminMode),
    initiatorHandle: player.handle,
    affectedFactions: [sourceFacId, targetFacId],
    options: [mergedName],
    votes: player.faction_id === sourceFacId ? { [player.id]: mergedName } : {},
    endsAt: Date.now() + VOTE_DURATION_MS,
    timer: setTimeout(() => resolveProposal(onUpdate), VOTE_DURATION_MS)
  };

  onUpdate();
  checkAutoResolve(onlinePlayers, onUpdate);
  return { ok: true };
}

function castVote(playerId, choice, onlinePlayers, onUpdate) {
  if (!activeProposal) return;
  const player = state.players.find(pl => pl.id === playerId);
  if (!player || !activeProposal.affectedFactions.includes(player.faction_id)) return;

  activeProposal.votes[playerId] = choice;
  onUpdate();
  checkAutoResolve(onlinePlayers, onUpdate);
}

async function resolveProposal(onUpdate) {
  if (!activeProposal) return;
  const p = activeProposal;
  clearTimeout(p.timer);
  activeProposal = null;

  try {
    if (p.type === 'SPLIT') {
      const sourceFacId = p.affectedFactions[0];
      const sourceFac = state.factions[sourceFacId];
      const members = state.players.filter(pl => pl.faction_id === sourceFacId);
      const groups = {};

      for (const opt of p.options) groups[opt] = [];
      for (const m of members) {
        const pick = p.votes[m.id];
        if (pick && groups[pick]) groups[pick].push(m);
      }

      const activeGroups = Object.entries(groups).filter(([, list]) => list.length > 0);
      if (activeGroups.length === 0) {
        await logEvent('SPLIT', `SPLIT FAILED: No votes cast in ${sourceFac?.name || 'faction'}.`);
      } else {
        const totalChest = sourceFac?.war_chest || 0;
        const distributable = Math.round(totalChest * 0.9); // 10% split tax
        const totalVoters = activeGroups.reduce((sum, [, list]) => sum + list.length, 0);
        const createdNames = [];

        for (const [name, list] of activeGroups) {
          const share = totalVoters > 0 ? Math.round(distributable * (list.length / totalVoters)) : 0;
          const newFac = await createFaction(name, randomBrightColor(), sourceFacId, share);
          createdNames.push(newFac.name);
          for (const m of list) {
            await updatePlayerFaction(m.id, newFac.id);
          }
        }

        if (sourceFac) {
          const remaining = members.length > totalVoters
            ? Math.round(distributable * ((members.length - totalVoters) / members.length))
            : 0;
          await updateWarChest(sourceFacId, remaining);
        }

        await logEvent('SPLIT', `SPLIT: ${sourceFac?.name || 'Faction'} fractured into ${createdNames.join(' & ')}`);
      }
    } else if (p.type === 'MERGE') {
      const [facA, facB] = p.affectedFactions;
      const mergedName = p.options[0];
      const nameA = state.factions[facA]?.name || `Faction ${facA}`;
      const nameB = state.factions[facB]?.name || `Faction ${facB}`;

      const membersA = state.players.filter(pl => pl.faction_id === facA);
      const membersB = state.players.filter(pl => pl.faction_id === facB);

      const yesA = p.adminMode ? membersA : membersA.filter(m => p.votes[m.id] === mergedName);
      const yesB = p.adminMode ? membersB : membersB.filter(m => p.votes[m.id] === mergedName);

      if (p.adminMode || (yesA.length > 0 && yesB.length > 0)) {
        const chestA = state.factions[facA]?.war_chest || 0;
        const chestB = state.factions[facB]?.war_chest || 0;
        const shareA = membersA.length > 0 ? Math.round(chestA * (yesA.length / membersA.length)) : chestA;
        const shareB = membersB.length > 0 ? Math.round(chestB * (yesB.length / membersB.length)) : chestB;

        const newFac = await createFaction(mergedName, randomBrightColor(), facA, shareA + shareB);

        if (state.factions[facA]) await updateWarChest(facA, Math.max(0, chestA - shareA));
        if (state.factions[facB]) await updateWarChest(facB, Math.max(0, chestB - shareB));

        for (const m of [...yesA, ...yesB]) {
          await updatePlayerFaction(m.id, newFac.id);
        }

        if (yesA.length === membersA.length) sim.convertFactionOoze(facA, newFac.id);
        if (yesB.length === membersB.length) sim.convertFactionOoze(facB, newFac.id);

        await logEvent('MERGE', `MERGED: ${nameA} + ${nameB} united as ${newFac.name}`);
      } else {
        await logEvent('MERGE', `MERGE FAILED: ${nameA} + ${nameB} needed at least 1 YES vote from both sides.`);
      }
    }
  } catch (err) {
    console.error('resolveProposal error:', err);
  }

  onUpdate();
}

module.exports = {
  getPublicProposal,
  startSplit,
  startMerge,
  castVote,
  resolveProposal
};
