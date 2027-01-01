import { randomBrightColor } from './store.js';
import { CONFIG } from './config.js';

const PROPOSAL_FEE = 50;
const COOLDOWN_MS = 60_000;
const BETRAY_COOLDOWN_MS = 10 * 60_000; // 10 min cooldown (prevents spam-splitting)
const VOTE_DURATION_MS = 35_000;

export class DiplomacyController {
  constructor(store, sim) {
    this.store = store;
    this.sim = sim;
    this.activeProposal = null;
    this.factionCooldowns = {};
    this.playerBetrayCooldowns = {};
    this.pacts = []; // [{ id, facA, facB, createdAt, expiresAt }]
    this.pendingPacts = []; // [{ id, fromFacId, toFacId, initiatorHandle, expiresAt }]
    this.nextPactId = 1;
  }

  reset() {
    if (this.activeProposal?.timer) clearTimeout(this.activeProposal.timer);
    this.activeProposal = null;
    this.pacts = [];
    this.pendingPacts = [];
    this.factionCooldowns = {};
    this.playerBetrayCooldowns = {};
  }

  _stripFactionsFromPacts(facIds) {
    const dead = new Set(facIds.map(Number));
    if (dead.size === 0) return;
    this.pacts = this.pacts.filter((p) => !dead.has(p.facA) && !dead.has(p.facB));
    this.pendingPacts = this.pendingPacts.filter((p) => !dead.has(p.fromFacId) && !dead.has(p.toFacId));
  }

  exportPacts(now = Date.now()) {
    this.prunePacts(now);
    return {
      nextPactId: this.nextPactId,
      pacts: this.pacts.map((p) => ({ ...p })),
      pendingPacts: this.pendingPacts.map((p) => ({ ...p }))
    };
  }

  importPacts(data, now = Date.now()) {
    if (!data || typeof data !== 'object') return false;
    const validFac = (id) => Boolean(this.store.state.factions[id]);
    this.pacts = Array.isArray(data.pacts)
      ? data.pacts
          .filter(
            (p) =>
              p &&
              Number.isFinite(Number(p.expiresAt)) &&
              Number(p.expiresAt) > now &&
              validFac(Number(p.facA)) &&
              validFac(Number(p.facB)) &&
              Number(p.facA) !== Number(p.facB)
          )
          .map((p) => ({
            id: Number(p.id) || this.nextPactId++,
            facA: Number(p.facA),
            facB: Number(p.facB),
            createdAt: Number(p.createdAt) || now,
            expiresAt: Number(p.expiresAt)
          }))
      : [];
    this.pendingPacts = Array.isArray(data.pendingPacts)
      ? data.pendingPacts
          .filter(
            (p) =>
              p &&
              Number.isFinite(Number(p.expiresAt)) &&
              Number(p.expiresAt) > now &&
              validFac(Number(p.fromFacId)) &&
              validFac(Number(p.toFacId)) &&
              Number(p.fromFacId) !== Number(p.toFacId)
          )
          .map((p) => ({
            id: Number(p.id) || this.nextPactId++,
            fromFacId: Number(p.fromFacId),
            toFacId: Number(p.toFacId),
            initiatorHandle: String(p.initiatorHandle || 'Commander').slice(0, 24),
            expiresAt: Number(p.expiresAt)
          }))
      : [];
    const maxId = Math.max(
      0,
      Number(data.nextPactId || 0) - 1,
      ...this.pacts.map((p) => p.id),
      ...this.pendingPacts.map((p) => p.id)
    );
    this.nextPactId = maxId + 1;
    return true;
  }

  // --- 24-Hour Coalition Pacts ("Enemy of My Enemy" Non-Aggression + Instant Backstab!) ---
  prunePacts(now = Date.now()) {
    const facs = this.store.state.factions || {};
    const hasAnyPlayers = (this.store.state.players || []).length > 0;
    const isAliveFac = (id) => {
      if (!facs[id]) return false;
      if (!hasAnyPlayers) return true;
      return this.store.state.players.some((pl) => pl.faction_id === id);
    };
    this.pacts = this.pacts.filter((p) => p.expiresAt > now && isAliveFac(p.facA) && isAliveFac(p.facB));
    this.pendingPacts = this.pendingPacts.filter(
      (p) => p.expiresAt > now && isAliveFac(p.fromFacId) && isAliveFac(p.toFacId)
    );
    for (const [k, ts] of Object.entries(this.factionCooldowns)) {
      if (ts <= now) delete this.factionCooldowns[k];
    }
    for (const [k, ts] of Object.entries(this.playerBetrayCooldowns)) {
      if (ts <= now) delete this.playerBetrayCooldowns[k];
    }
  }

  arePactAllies(facA, facB, now = Date.now()) {
    if (!facA || !facB || facA === facB) return false;
    for (const p of this.pacts) {
      if (p.expiresAt <= now) continue;
      if ((p.facA === facA && p.facB === facB) || (p.facA === facB && p.facB === facA)) {
        return true;
      }
    }
    return false;
  }

  getActivePactForFaction(facId, now = Date.now()) {
    return this.pacts.find((p) => p.expiresAt > now && (p.facA === facId || p.facB === facId)) || null;
  }

  proposePact(player, fromFacId, toFacId, { crownFactionId = null, adminMode = false, now = Date.now() } = {}) {
    this.prunePacts(now);
    if (!toFacId || fromFacId === toFacId) return { ok: false, reason: 'Pick another faction for a Coalition Pact.' };
    if (!this.store.state.factions[fromFacId] || !this.store.state.factions[toFacId]) {
      return { ok: false, reason: 'Invalid faction.' };
    }
    if (!adminMode && crownFactionId != null && (fromFacId === crownFactionId || toFacId === crownFactionId)) {
      return { ok: false, reason: 'The #1 Crown Leader cannot join Coalition Pacts — underdogs unite against the Crown!' };
    }
    if (this.arePactAllies(fromFacId, toFacId, now)) {
      return { ok: false, reason: 'You already have an active Coalition Pact with this faction.' };
    }
    if (!adminMode && (this.getActivePactForFaction(fromFacId, now) || this.getActivePactForFaction(toFacId, now))) {
      return { ok: false, reason: 'Each faction can hold at most 1 active Coalition Pact at a time.' };
    }

    // If the target faction already proposed to us (or adminMode), activate the Pact immediately!
    const reciprocalIdx = this.pendingPacts.findIndex(
      (p) => p.fromFacId === toFacId && p.toFacId === fromFacId
    );
    if (reciprocalIdx >= 0 || adminMode) {
      if (reciprocalIdx >= 0) this.pendingPacts.splice(reciprocalIdx, 1);
      const pact = {
        id: this.nextPactId++,
        facA: fromFacId,
        facB: toFacId,
        createdAt: now,
        expiresAt: now + (CONFIG.PACT_DURATION_MS || 24 * 60 * 60_000)
      };
      this.pacts.push(pact);
      return { ok: true, activated: true, pact };
    }

    const existing = this.pendingPacts.find((p) => p.fromFacId === fromFacId && p.toFacId === toFacId);
    if (existing) return { ok: false, reason: 'Coalition Pact offer already pending.' };

    const offer = {
      id: this.nextPactId++,
      fromFacId,
      toFacId,
      initiatorHandle: player?.handle || 'Commander',
      expiresAt: now + 5 * 60_000
    };
    this.pendingPacts.push(offer);
    return { ok: true, activated: false, offer };
  }

  breakPact(facId, now = Date.now()) {
    this.prunePacts(now);
    const idx = this.pacts.findIndex((p) => p.facA === facId || p.facB === facId);
    if (idx < 0) return { ok: false, reason: 'No active Coalition Pact to break.' };
    const [broken] = this.pacts.splice(idx, 1);
    const otherFacId = broken.facA === facId ? broken.facB : broken.facA;
    return { ok: true, broken, otherFacId };
  }

  getPublicPacts(now = Date.now()) {
    this.prunePacts(now);
    return {
      active: this.pacts.map((p) => ({ ...p })),
      pending: this.pendingPacts.map((p) => ({ ...p }))
    };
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

  getMaxFactionStreamers() {
    const totalStreamers = this.store.state.players.filter((pl) => pl.role === 'streamer').length;
    return Math.max(3, Math.ceil(totalStreamers * 0.45));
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
   * Dramatic On-Stream Betrayal ("Order 66"):
   * A streamer defects from their faction live on stream, carving their local territory via Voronoi
   * into a brand-new rebel faction and triggering a theater-wide Betrayal alert!
   */
  async executeBetrayal(player, newFactionName, adminMode = false) {
    if (!player || player.role !== 'streamer') {
      return { ok: false, reason: 'Only deployed streamers can execute a Betrayal.' };
    }
    const cleanName = String(newFactionName || '').trim().slice(0, 24);
    if (!cleanName) return { ok: false, reason: 'Give your rebel faction a name!' };

    const oldFacId = player.faction_id;
    const oldFac = this.store.state.factions[oldFacId];
    const teammates = this.store.state.players.filter(
      (pl) => pl.faction_id === oldFacId && pl.id !== player.id
    );
    if (!adminMode && teammates.length === 0) {
      return { ok: false, reason: 'You are the only member of your faction — nobody to betray!' };
    }

    const now = Date.now();
    const cd = this.playerBetrayCooldowns[player.id] || 0;
    if (!adminMode && now < cd) {
      return { ok: false, reason: `Betrayal on cooldown (${Math.ceil((cd - now) / 1000)}s left).` };
    }

    if (!adminMode) this.playerBetrayCooldowns[player.id] = now + BETRAY_COOLDOWN_MS;

    // Take a modest 15% cut of the old faction's War Chest (min $150 starter)
    const oldChest = oldFac?.war_chest || 0;
    const stolenCut = Math.min(oldChest, Math.round(oldChest * 0.15));
    if (oldFac && stolenCut > 0) {
      await this.store.updateWarChest(oldFacId, oldChest - stolenCut);
    }

    const rebelFac = await this.store.createFaction(
      cleanName,
      randomBrightColor(),
      oldFacId,
      Math.max(150, stolenCut)
    );

    await this.store.updatePlayerFaction(player.id, rebelFac.id);
    if (!this.store.state.players.some((pl) => pl.faction_id === oldFacId)) {
      this._stripFactionsFromPacts([oldFacId]);
    }

    // Carve local goo around the betrayer via Voronoi vs remaining loyalist nodes
    const seeds = [];
    if (player.x != null && player.y != null) {
      seeds.push({ factionId: rebelFac.id, x: player.x, y: player.y });
    }
    for (const mate of teammates) {
      if (mate.x != null && mate.y != null) {
        seeds.push({ factionId: oldFacId, x: mate.x, y: mate.y });
      }
    }
    if (seeds.length > 0 && player.x != null) {
      this.sim.splitFactionOoze(oldFacId, seeds);
      this.sim.applySurge(player.x, player.y, rebelFac.id, 4, 10, { clearEnemyFirst: true });
    }

    const summary = `🗡️ BETRAYAL! ${player.handle} defected from ${oldFac?.name || 'Faction'} and founded ${rebelFac.name}!`;
    await this.store.logEvent('BETRAYAL', summary);

    return { ok: true, rebelFaction: rebelFac, oldFaction: oldFac, summary };
  }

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
    const rawOpts = Array.isArray(options) ? options : [];
    const uniqueOpts = [...new Set(rawOpts)]
      .map((s) => String(s ?? '').trim().slice(0, 24))
      .filter((s) => s && s !== '__STAY__')
      .slice(0, 4);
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

    // Anti-mega-alliance cap: prevent the entire server merging into one unstoppable faction
    const combinedStreamers = [...membersA, ...membersB].filter((pl) => pl.role === 'streamer').length;
    const cap = this.getMaxFactionStreamers();
    if (!adminMode && combinedStreamers > cap) {
      return {
        ok: false,
        reason: `Alliance too large (${combinedStreamers} streamers > season cap of ${cap}).`
      };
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
          const distributable = Math.round(totalChest * 0.9);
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

          if (!state.players.some((pl) => pl.faction_id === sourceFacId)) {
            this._stripFactionsFromPacts([sourceFacId]);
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

        const neededA = humansA.length > 0 ? Math.ceil(humansA.length * 0.5) : 0;
        const neededB = humansB.length > 0 ? Math.ceil(humansB.length * 0.5) : 0;
        const approvedA = forceAdmin || (humansA.length > 0 && yesHumansA.length >= neededA);
        const approvedB = forceAdmin || (humansB.length > 0 && yesHumansB.length >= neededB);

        if (approvedA && approvedB) {
          const chestA = state.factions[facA]?.war_chest || 0;
          const chestB = state.factions[facB]?.war_chest || 0;
          const scoreA = state.factions[facA]?.war_score || 0;
          const scoreB = state.factions[facB]?.war_score || 0;
          const newFac = await this.store.createFaction(mergedName, randomBrightColor(), facA, chestA + chestB);
          // Carry over average (not doubled sum!) of War Score so merging isn't a score-duplication exploit
          const mergedScore = Number(((scoreA + scoreB) * 0.65).toFixed(1));
          if (mergedScore > 0) {
            await this.store.addWarScore(newFac.id, mergedScore, 0);
          }

          if (state.factions[facA]) await this.store.updateWarChest(facA, 0);
          if (state.factions[facB]) await this.store.updateWarChest(facB, 0);

          for (const m of [...membersA, ...membersB]) {
            await this.store.updatePlayerFaction(m.id, newFac.id);
          }

          this._stripFactionsFromPacts([facA, facB]);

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
