import { randomBrightColor } from './store.js';

const PROPOSAL_FEE = 50;
const COOLDOWN_MS = 60_000;
const VOTE_DURATION_MS = 35_000;

export class DiplomacyController {
  constructor(store, sim) {
    this.store = store;
    this.sim = sim;
    this.activeProposal = null;
    this.factionCooldowns = {};
  }

  getPublicProposal() {
    if (!this.activeProposal) return null;
    const p = this.activeProposal;
    const eligibleTotal = this.store.state.players.filter(
      (pl) => !pl.is_bot && p.affectedFactions.includes(pl.faction_id)
    ).length;

    return {
      id: p.id,
      type: p.type,
      initiatorHandle: p.initiatorHandle,
      affectedFactions: p.affectedFactions,
      options: p.options,
      votes: p.votes,
      eligibleTotal,
      endsAt: p.endsAt
    };
  }

  _checkGate(factionId, adminMode) {
    if (this.activeProposal) {
      return { ok: false, reason: 'A diplomacy vote is already in progress.' };
    }
    if (adminMode) return { ok: true };

    const now = Date.now();
    const cd = this.factionCooldowns[factionId] || 0;
    if (now < cd) {
      return { ok: false, reason: `Faction diplomacy on cooldown (${Math.ceil((cd - now) / 1000)}s left).` };
    }

    const fac = this.store.state.factions[factionId];
    if (!fac || fac.war_chest < PROPOSAL_FEE) {
      return { ok: false, reason: `Need $${PROPOSAL_FEE} in War Chest to propose diplomacy.` };
    }
    return { ok: true };
  }

  /**
   * Anti-troll early resolution:
   * Only resolves early when EVERY human member of ALL affected factions has voted
   * (and at least 2 human voters exist across the vote, so a solo click never auto-resolves silently!).
   */
  _checkAutoResolve(onUpdate) {
    if (!this.activeProposal) return;
    const p = this.activeProposal;
    const humanEligible = this.store.state.players.filter(
      (pl) => !pl.is_bot && p.affectedFactions.includes(pl.faction_id)
    );
    if (humanEligible.length >= 2 && humanEligible.every((pl) => Boolean(p.votes[pl.id]))) {
      this.resolveProposal(onUpdate);
    }
  }

  async startSplit(player, sourceFacId, options, adminMode, _onlinePlayers, onUpdate) {
    const uniqueOpts = [...new Set(options)].slice(0, 4);
    if (uniqueOpts.length < 2) {
      return { ok: false, reason: 'Provide at least 2 distinct splinter faction names.' };
    }

    const gate = this._checkGate(sourceFacId, adminMode);
    if (!gate.ok) return gate;

    if (!adminMode) {
      const fac = this.store.state.factions[sourceFacId];
      await this.store.updateWarChest(sourceFacId, fac.war_chest - PROPOSAL_FEE);
      this.factionCooldowns[sourceFacId] = Date.now() + COOLDOWN_MS;
    }

    this.activeProposal = {
      id: Date.now(),
      type: 'SPLIT',
      adminForce: false,
      initiatorHandle: player.handle,
      affectedFactions: [sourceFacId],
      options: uniqueOpts,
      // Initiator opens the vote — must explicitly cast their ballot too so everyone sees the live modal!
      votes: {},
      endsAt: Date.now() + VOTE_DURATION_MS,
      timer: setTimeout(() => this.resolveProposal(onUpdate, false), VOTE_DURATION_MS)
    };

    if (onUpdate) onUpdate();
    return { ok: true };
  }

  async startMerge(player, sourceFacId, targetFacId, mergedName, adminMode, _onlinePlayers, onUpdate) {
    if (!targetFacId || sourceFacId === targetFacId || !mergedName) {
      return { ok: false, reason: 'Invalid merge target or name.' };
    }

    const gate = this._checkGate(sourceFacId, adminMode);
    if (!gate.ok) return gate;

    const membersA = this.store.state.players.filter((pl) => pl.faction_id === sourceFacId);
    const membersB = this.store.state.players.filter((pl) => pl.faction_id === targetFacId);
    if (!adminMode && (membersA.length === 0 || membersB.length === 0)) {
      return { ok: false, reason: 'Both factions must have at least 1 member to merge.' };
    }

    if (!adminMode) {
      const fac = this.store.state.factions[sourceFacId];
      await this.store.updateWarChest(sourceFacId, fac.war_chest - PROPOSAL_FEE);
      this.factionCooldowns[sourceFacId] = Date.now() + COOLDOWN_MS;
    }

    this.activeProposal = {
      id: Date.now(),
      type: 'MERGE',
      adminForce: false,
      initiatorHandle: player.handle,
      affectedFactions: [sourceFacId, targetFacId],
      options: [mergedName],
      votes: {},
      endsAt: Date.now() + VOTE_DURATION_MS,
      timer: setTimeout(() => this.resolveProposal(onUpdate, false), VOTE_DURATION_MS)
    };

    if (onUpdate) onUpdate();
    return { ok: true };
  }

  castVote(playerId, choice, _onlinePlayers, onUpdate) {
    if (!this.activeProposal) return;
    const player = this.store.state.players.find((pl) => pl.id === playerId);
    if (!player || !this.activeProposal.affectedFactions.includes(player.faction_id)) return;
    this.activeProposal.votes[playerId] = choice;
    if (onUpdate) onUpdate();
    this._checkAutoResolve(onUpdate);
  }

  async resolveProposal(onUpdate, forceAdmin = false) {
    if (!this.activeProposal) return;
    const p = this.activeProposal;
    clearTimeout(p.timer);
    this.activeProposal = null;

    const { state } = this.store;

    try {
      if (p.type === 'SPLIT') {
        const sourceFacId = p.affectedFactions[0];
        const sourceFac = state.factions[sourceFacId];
        const members = state.players.filter((pl) => pl.faction_id === sourceFacId);
        const humanMembers = members.filter((m) => !m.is_bot);
        const groups = {};

        for (const opt of p.options) groups[opt] = [];
        let humanVoterCount = 0;

        for (const m of members) {
          let pick = p.votes[m.id];
          if (pick && !m.is_bot && pick !== '__STAY__') humanVoterCount++;
          if (!pick && forceAdmin && m.is_bot) {
            pick = p.options[m.id % p.options.length];
          }
          if (pick && groups[pick]) groups[pick].push(m);
        }

        // Anti-troll quorum: if a faction has >= 2 human members, at least 2 humans (or >=50%) must vote to split!
        const minQuorum = humanMembers.length >= 2 ? Math.max(2, Math.ceil(humanMembers.length * 0.5)) : 1;
        const activeGroups = Object.entries(groups).filter(([, list]) => list.length > 0);

        if (!forceAdmin && humanMembers.length > 0 && humanVoterCount < minQuorum) {
          await this.store.logEvent(
            'SPLIT',
            `SPLIT REJECTED: ${sourceFac?.name || 'Faction'} needed at least ${minQuorum} voter(s) (got ${humanVoterCount}).`
          );
        } else if (activeGroups.length === 0) {
          await this.store.logEvent('SPLIT', `SPLIT FAILED: No votes cast in ${sourceFac?.name || 'faction'}.`);
        } else {
          const totalChest = sourceFac?.war_chest || 0;
          const distributable = Math.round(totalChest * 0.9); // 10% schism tax
          const totalMoved = activeGroups.reduce((sum, [, list]) => sum + list.length, 0);
          const createdNames = [];
          const splinterSeeds = [];

          for (const [name, list] of activeGroups) {
            const share =
              members.length > 0 ? Math.round(distributable * (list.length / members.length)) : 0;
            const newFac = await this.store.createFaction(name, randomBrightColor(), sourceFacId, share);
            createdNames.push(newFac.name);
            for (const m of list) {
              await this.store.updatePlayerFaction(m.id, newFac.id);
              if (m.x != null && m.y != null) {
                splinterSeeds.push({ factionId: newFac.id, x: m.x, y: m.y });
              }
            }
          }

          // Any loyalists staying in the original faction keep their territory seed too!
          const loyalists = state.players.filter((pl) => pl.faction_id === sourceFacId && pl.x != null);
          for (const l of loyalists) {
            splinterSeeds.push({ factionId: sourceFacId, x: l.x, y: l.y });
          }

          if (splinterSeeds.length > 0) {
            this.sim.splitFactionOoze(sourceFacId, splinterSeeds);
          }

          if (sourceFac) {
            const remaining =
              members.length > totalMoved
                ? Math.round(distributable * ((members.length - totalMoved) / members.length))
                : 0;
            await this.store.updateWarChest(sourceFacId, remaining);
          }

          await this.store.logEvent(
            'SPLIT',
            `SCHISM: ${sourceFac?.name || 'Faction'} fractured into ${createdNames.join(' & ')}`
          );
        }
      } else if (p.type === 'MERGE') {
        const [facA, facB] = p.affectedFactions;
        const mergedName = p.options[0];
        const nameA = state.factions[facA]?.name || `Faction ${facA}`;
        const nameB = state.factions[facB]?.name || `Faction ${facB}`;

        const membersA = state.players.filter((pl) => pl.faction_id === facA);
        const membersB = state.players.filter((pl) => pl.faction_id === facB);
        const humansA = membersA.filter((m) => !m.is_bot);
        const humansB = membersB.filter((m) => !m.is_bot);

        const yesHumansA = humansA.filter((m) => p.votes[m.id] === mergedName);
        const yesHumansB = humansB.filter((m) => p.votes[m.id] === mergedName);

        // Majority (>=50%) YES required from BOTH sides!
        const neededA = humansA.length > 0 ? Math.ceil(humansA.length * 0.5) : 0;
        const neededB = humansB.length > 0 ? Math.ceil(humansB.length * 0.5) : 0;
        const approvedA = forceAdmin || (humansA.length > 0 && yesHumansA.length >= neededA);
        const approvedB = forceAdmin || (humansB.length > 0 && yesHumansB.length >= neededB);

        if (approvedA && approvedB) {
          const chestA = state.factions[facA]?.war_chest || 0;
          const chestB = state.factions[facB]?.war_chest || 0;
          const newFac = await this.store.createFaction(mergedName, randomBrightColor(), facA, chestA + chestB);

          if (state.factions[facA]) await this.store.updateWarChest(facA, 0);
          if (state.factions[facB]) await this.store.updateWarChest(facB, 0);

          for (const m of [...membersA, ...membersB]) {
            await this.store.updatePlayerFaction(m.id, newFac.id);
          }

          this.sim.convertFactionOoze(facA, newFac.id);
          this.sim.convertFactionOoze(facB, newFac.id);

          await this.store.logEvent('MERGE', `ALLIANCE: ${nameA} + ${nameB} united as ${newFac.name}`);
        } else {
          await this.store.logEvent(
            'MERGE',
            `MERGE REJECTED: ${nameA} (${yesHumansA.length}/${neededA}) & ${nameB} (${yesHumansB.length}/${neededB}) needed majority YES from both factions.`
          );
        }
      }
    } catch (err) {
      console.error('resolveProposal error:', err);
    }

    if (onUpdate) onUpdate();
  }
}
