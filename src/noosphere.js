const NOOSPHERE_CLUSTERS = [
  { id: 'cyber', label: 'Cybernetics / Tech', x: -42, y: 52, z: -20, keywords: ['ai', 'bot', 'code', 'cyber', 'tech', 'net', 'data', 'hack', 'system', 'plur', 'virts', 'signal'] },
  { id: 'drama', label: 'IRL Drama / Beef', x: 0, y: 38, z: -24, keywords: ['beef', 'fight', 'drama', 'cops', 'kick', 'stream', 'irl', 'betray', 'split', 'ban', 'cancel', 'exposed'] },
  { id: 'memes', label: 'Memetics / Lore', x: 42, y: 58, z: -18, keywords: ['meme', 'lore', 'viral', 'edit', 'clip', 'ratio', 'npc', 'based', 'cringe', 'psyop', 'cult'] },
  { id: 'politics', label: 'Geopolitics / Turf', x: -36, y: 36, z: 22, keywords: ['war', 'state', 'border', 'flag', 'tax', 'empire', 'nebraska', 'texas', 'city', 'secede', 'merge', 'feudal'] },
  { id: 'culture', label: 'Music / Rave / Art', x: 4, y: 56, z: 24, keywords: ['music', 'rave', 'dj', 'rap', 'beat', 'art', 'film', 'vibe', 'party', 'club', 'outfit', 'song'] },
  { id: 'chaos', label: 'Chaos / Sabotage', x: 38, y: 40, z: 20, keywords: ['troll', 'sabotage', 'chaos', 'ooze', 'nuke', 'raid', 'swarm', 'bounty', 'steal', 'ambush', 'trap'] }
];

function vectorizeText3D(text) {
  const words = (text || '').toLowerCase().replace(/[^a-z0-9\s]/g, '').split(/\s+/).filter(Boolean);
  let wx = 0, wy = 0, wz = 0, totalWeight = 0;

  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) - hash) + text.charCodeAt(i);
  const jitterX = ((Math.abs(hash) % 100) / 100 - 0.5) * 16;
  const jitterY = ((Math.abs(hash >> 3) % 100) / 100 - 0.5) * 14;
  const jitterZ = ((Math.abs(hash >> 6) % 100) / 100 - 0.5) * 16;

  let bestCluster = NOOSPHERE_CLUSTERS[Math.abs(hash) % NOOSPHERE_CLUSTERS.length];
  let bestScore = 0;

  for (const c of NOOSPHERE_CLUSTERS) {
    let score = 0;
    for (const w of words) {
      if (c.keywords.some(k => w.includes(k) || k.includes(w))) score += 1;
    }
    if (score > 0) {
      wx += c.x * score;
      wy += c.y * score;
      wz += c.z * score;
      totalWeight += score;
      if (score > bestScore) {
        bestScore = score;
        bestCluster = c;
      }
    }
  }

  if (totalWeight > 0) {
    return {
      x: Math.max(-62, Math.min(62, wx / totalWeight + jitterX * 0.65)),
      y: Math.max(28, Math.min(68, wy / totalWeight + jitterY * 0.65)),
      z: Math.max(-36, Math.min(36, wz / totalWeight + jitterZ * 0.65)),
      clusterId: bestCluster.id,
      cluster: bestCluster.label
    };
  }

  return {
    x: Math.max(-62, Math.min(62, bestCluster.x + jitterX)),
    y: Math.max(28, Math.min(68, bestCluster.y + jitterY)),
    z: Math.max(-36, Math.min(36, bestCluster.z + jitterZ)),
    clusterId: bestCluster.id,
    cluster: bestCluster.label
  };
}

function getNoosphereStats(state) {
  const counts = {};
  let total = 0;
  for (const clip of state.clips) {
    // Base weight (1, or 2 with NYC/LA Media Hub) + 0.5 per upvote
    const power = (clip.weight || 1) + (clip.upvotes || 0) * 0.5;
    counts[clip.factionId] = (counts[clip.factionId] || 0) + power;
    total += power;
  }
  const shares = {};
  const multipliers = {};
  for (const id of Object.keys(state.factions)) {
    const share = total > 0 ? (counts[id] || 0) / total : 0;
    shares[id] = share;
    multipliers[id] = Number((1.0 + share * 1.5).toFixed(2));
  }
  return { shares, multipliers };
}

module.exports = { NOOSPHERE_CLUSTERS, vectorizeText3D, getNoosphereStats };
